// In-process variant of the Gate 0 VideoToolbox/AudioToolbox decoder.
import Foundation
import AVFAudio
import AudioToolbox
import CoreMedia
import CoreVideo
import VideoToolbox

enum MediaError: Error, CustomStringConvertible {
    case invalid(String)
    case system(String, OSStatus)
    var description: String {
        switch self {
        case .invalid(let field): return field
        case .system(let op, let status): return "\(op) failed (\(status))"
        }
    }
}

func checked(_ status: OSStatus, _ name: String) throws {
    if status != noErr { throw MediaError.system(name, status) }
}

func word(_ bytes: [UInt8], _ offset: Int, _ count: Int) -> Int {
    var value = 0
    for byte in bytes[offset..<(offset + count)] { value = (value << 8) | Int(byte) }
    return value
}

import CoreImage

func splitAnnexBNALUs(_ bytes: [UInt8]) -> [[UInt8]] {
    var nalus = [[UInt8]]()
    var i = 0
    var start: Int?
    let count = bytes.count
    while i < count {
        if i + 2 < count && bytes[i] == 0 && bytes[i + 1] == 0 {
            if bytes[i + 2] == 1 {
                if let s = start, s < i { nalus.append(Array(bytes[s..<i])) }
                start = i + 3
                i += 3
                continue
            } else if i + 3 < count && bytes[i + 2] == 0 && bytes[i + 3] == 1 {
                if let s = start, s < i { nalus.append(Array(bytes[s..<i])) }
                start = i + 4
                i += 4
                continue
            }
        }
        i += 1
    }
    if let s = start, s < count { nalus.append(Array(bytes[s..<count])) }
    return nalus
}

/// Reassembles Pocket 3 UDP:9004 pktType=0x02 Annex-B H.264 frames framed by `00 00 01 FF`.
struct PocketUDPMediaReassembler {
    private var buffer = [UInt8]()
    private var active = false
    private let maxFrameBytes = 1_048_576

    mutating func reset() {
        buffer.removeAll(keepingCapacity: false)
        active = false
    }

    mutating func push(_ body: [UInt8]) -> [UInt8]? {
        if body.count >= 16 && body[0] == 0 && body[1] == 0 && body[2] == 1 && body[3] == 0xFF {
            let completed = active && !buffer.isEmpty ? buffer : nil
            buffer.removeAll(keepingCapacity: true)
            active = true
            if body.count > 16 && body.count - 16 <= maxFrameBytes {
                buffer.append(contentsOf: body[16...])
            }
            return completed
        }
        guard active else { return nil }
        if buffer.count + body.count <= maxFrameBytes {
            buffer.append(contentsOf: body)
        } else {
            reset()
        }
        return nil
    }
}

/// Session creation is not a successful decode. Only reset after a real picture.
struct PocketDecodeRecovery {
    private var consecutiveErrors = 0
    mutating func canRetryAfterError() -> Bool {
        consecutiveErrors += 1
        return consecutiveErrors < 10
    }
    mutating func decodedPicture() { consecutiveErrors = 0 }
}

final class VideoDecoder {
    // JPEG conversion is throttled on the receiver. All compressed frames still go through VT.
    let emit: (CVPixelBuffer, Int) -> Void
    init(emit: @escaping (CVPixelBuffer, Int) -> Void) { self.emit = emit }
    var session: VTDecompressionSession?
    var format: CMVideoFormatDescription?
    var nalLength = 4
    /// When true (e.g. off-screen tab or backgrounded on iOS), skip non-IDR P/B-frames to save ~95% VideoToolbox power
    /// while still decoding every periodic keyframe (IDR) so AI tools (`pocket_look`) always have a fresh picture.
    var keyframesOnly = false
    private var awaitingKeyframe = false
    private var hevc = false
    private var lastConfig = [UInt8]()
    private var recovery = PocketDecodeRecovery()
    private var lastSPS = [UInt8]()
    private var lastPPS = [UInt8]()

    deinit { if let session { VTDecompressionSessionInvalidate(session) } }

    func configureParameterSets(_ params: [NSData], nalLength n: Int, hevc: Bool = false, maxDim: Int32 = 1920, minDim: Int32 = 1080) throws {
        let addresses = params.map { $0.bytes.assumingMemoryBound(to: UInt8.self) }
        let lengths = params.map { $0.length }
        var desc: CMVideoFormatDescription?
        let status = withExtendedLifetime(params) {
            if hevc {
                return CMVideoFormatDescriptionCreateFromHEVCParameterSets(allocator: nil, parameterSetCount: params.count,
                    parameterSetPointers: addresses, parameterSetSizes: lengths, nalUnitHeaderLength: Int32(n),
                    extensions: nil, formatDescriptionOut: &desc)
            }
            return CMVideoFormatDescriptionCreateFromH264ParameterSets(allocator: nil, parameterSetCount: params.count,
                parameterSetPointers: addresses, parameterSetSizes: lengths, nalUnitHeaderLength: Int32(n), formatDescriptionOut: &desc)
        }
        try checked(status, "video parameters")
        guard let desc else { throw MediaError.invalid("empty video description") }
        let size = CMVideoFormatDescriptionGetDimensions(desc)
        guard size.width > 0, size.height > 0, max(size.width,size.height) <= maxDim, min(size.width,size.height) <= minDim else {
            throw MediaError.invalid("unsupported video dimensions")
        }
        let attributes = [kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange] as CFDictionary
        var next: VTDecompressionSession?
        try checked(VTDecompressionSessionCreate(allocator: nil, formatDescription: desc,
            decoderSpecification: nil, imageBufferAttributes: attributes, outputCallback: nil,
            decompressionSessionOut: &next), "system video decoder")
        guard let next else { throw MediaError.invalid("empty video session") }
        if let old = session { VTDecompressionSessionInvalidate(old) }
        format = desc
        session = next
        nalLength = n
        self.hevc = hevc
    }

    func configure(_ bytes: [UInt8], hevc: Bool = false) throws {
        if hevc {
            let config = try PocketHEVCConfig(bytes)
            try configureParameterSets(config.parameterSets, nalLength:config.nalLength, hevc:true)
            lastConfig = bytes
            return
        }
        guard bytes.count >= 7, bytes[0] == 1 else { throw MediaError.invalid("invalid AVC configuration") }
        let n = Int(bytes[4] & 3) + 1
        guard [1, 2, 4].contains(n) else { throw MediaError.invalid("unsupported AVC NAL length") }
        var offset = 6
        var params = [NSData]()
        func collect(_ count: Int, _ type: UInt8) throws {
            guard count > 0 else { throw MediaError.invalid("missing AVC parameter sets") }
            for _ in 0..<count {
                guard offset + 2 <= bytes.count else { throw MediaError.invalid("short AVC parameter length") }
                let size = word(bytes, offset, 2)
                offset += 2
                guard size > 0, offset + size <= bytes.count, bytes[offset] & 31 == type else {
                    throw MediaError.invalid("invalid AVC parameter")
                }
                params.append(Data(bytes[offset..<(offset+size)]) as NSData)
                offset += size
            }
        }
        try collect(Int(bytes[5] & 31), 7)
        guard offset < bytes.count else { throw MediaError.invalid("missing AVC PPS count") }
        let ppsCount = Int(bytes[offset])
        offset += 1
        try collect(ppsCount, 8)
        try configureParameterSets(params, nalLength: n, maxDim: 1920, minDim: 1080)
        lastConfig = bytes
    }

    /// Best-effort Annex-B H.264 decoder for UDP:9004 AP liveview.
    /// Pocket 3 emits periodic SPS/PPS (~1.5 s) with gradual intra-refresh rather than frequent IDRs,
    /// so once SPS/PPS are configured every slice is decoded best-effort without blocking on an IDR.
    func decodeAnnexB(_ accessUnit: [UInt8], ptsMs: Int) {
        let nalus = splitAnnexBNALUs(accessUnit)
        guard !nalus.isEmpty else { return }
        var spsChanged = false
        var ppsChanged = false
        var slices = [[UInt8]]()
        for nal in nalus {
            guard let first = nal.first else { continue }
            let kind = first & 0x1F
            switch kind {
            case 7:
                if nal != lastSPS { lastSPS = nal; spsChanged = true }
            case 8:
                if nal != lastPPS { lastPPS = nal; ppsChanged = true }
            case 5, 1:
                slices.append(nal)
            default:
                break
            }
        }
        if !lastSPS.isEmpty, !lastPPS.isEmpty, (session == nil || spsChanged || ppsChanged) {
            let params = [Data(lastSPS) as NSData, Data(lastPPS) as NSData]
            do {
                try configureParameterSets(params, nalLength: 4, maxDim: 1920, minDim: 1080)
            } catch {
                return
            }
        }
        guard !slices.isEmpty, let format, let session else { return }
        var sample = [UInt8]()
        sample.reserveCapacity(slices.reduce(0) { $0 + 4 + $1.count })
        for nal in slices {
            let n = nal.count
            sample.append(UInt8((n >> 24) & 0xFF))
            sample.append(UInt8((n >> 16) & 0xFF))
            sample.append(UInt8((n >> 8) & 0xFF))
            sample.append(UInt8(n & 0xFF))
            sample.append(contentsOf: nal)
        }
        var timing = CMSampleTimingInfo(duration: .invalid,
                                         presentationTimeStamp: CMTime(value: Int64(ptsMs), timescale: 1000),
                                         decodeTimeStamp: CMTime(value: Int64(ptsMs), timescale: 1000))
        var block: CMBlockBuffer?
        guard CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: sample.count,
            blockAllocator: nil, customBlockSource: nil, offsetToData: 0, dataLength: sample.count,
            flags: 0, blockBufferOut: &block) == noErr, let block else { return }
        let copied = sample.withUnsafeBytes { bytes in
            CMBlockBufferReplaceDataBytes(with: bytes.baseAddress!, blockBuffer: block,
                offsetIntoDestination: 0, dataLength: sample.count)
        }
        guard copied == noErr else { return }
        var length = sample.count
        var buf: CMSampleBuffer?
        guard CMSampleBufferCreateReady(allocator: nil, dataBuffer: block, formatDescription: format,
            sampleCount: 1, sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleSizeEntryCount: 1,
            sampleSizeArray: &length, sampleBufferOut: &buf) == noErr, let buf else { return }
        var result: CVPixelBuffer?
        var callbackError: OSStatus = noErr
        let status = VTDecompressionSessionDecodeFrame(session, sampleBuffer: buf, flags: [], infoFlagsOut: nil) {
            err, _, image, _, _ in callbackError = err; result = image
        }
        guard status == noErr, callbackError == noErr else { return }
        if let result { emit(result, ptsMs) }
    }

    func process(_ body: [UInt8], _ timestamp: Int) throws {
        let tag = try PocketVideoTag(body)
        let sample = Array(body.dropFirst(tag.payloadOffset))
        if tag.packet == 0 {
            try configure(sample, hevc:tag.hevc)
            awaitingKeyframe = false
            return
        }
        guard tag.hevc == hevc else { throw MediaError.invalid("codec changed without configuration") }
        if tag.packet == 2 {
            if let old = session { VTDecompressionSessionInvalidate(old) }
            session = nil; format = nil; lastConfig.removeAll()
            return
        }
        guard let format, let session else { throw MediaError.invalid("video sample before configuration") }
        var offset = 0
        var hasIDR = !hevc && tag.keyframe
        while offset < sample.count {
            guard offset + nalLength <= sample.count else { throw MediaError.invalid("incomplete NAL length") }
            let size = word(sample, offset, nalLength)
            offset += nalLength
            guard size > 0, size <= sample.count - offset else { throw MediaError.invalid("invalid NAL size") }
            if hevc {
                let type = try PocketHEVCConfig.nalType(sample, offset, size)
                if PocketHEVCConfig.isKeyframe(type) { hasIDR = true }
            } else if sample[offset] & 31 == 5 { hasIDR = true }
            offset += size
        }
        if keyframesOnly {
            if !hasIDR {
                awaitingKeyframe = true
                return
            }
            awaitingKeyframe = false
        } else if awaitingKeyframe {
            guard hasIDR else { return }
            awaitingKeyframe = false
        }
        let pts = timestamp + tag.compositionMs
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: CMTime(value: Int64(pts), timescale: 1000),
                                         decodeTimeStamp: CMTime(value: Int64(timestamp), timescale: 1000))
        var block: CMBlockBuffer?
        try checked(CMBlockBufferCreateWithMemoryBlock(allocator: nil, memoryBlock: nil, blockLength: sample.count,
            blockAllocator: nil, customBlockSource: nil, offsetToData: 0, dataLength: sample.count,
            flags: 0, blockBufferOut: &block), "video block")
        guard let block else { throw MediaError.invalid("missing video block") }
        try sample.withUnsafeBytes { bytes in
            try checked(CMBlockBufferReplaceDataBytes(with: bytes.baseAddress!, blockBuffer: block,
                offsetIntoDestination: 0, dataLength: sample.count), "video block copy")
        }
        var length = sample.count
        var buf: CMSampleBuffer?
        try checked(CMSampleBufferCreateReady(allocator: nil, dataBuffer: block, formatDescription: format,
            sampleCount: 1, sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleSizeEntryCount: 1,
            sampleSizeArray: &length, sampleBufferOut: &buf), "video sample buffer")
        guard let buf else { throw MediaError.invalid("empty video buffer") }
        var result: CVPixelBuffer?
        var callbackError: OSStatus = noErr
        let decodeStatus = VTDecompressionSessionDecodeFrame(session, sampleBuffer: buf, flags: [], infoFlagsOut: nil) {
            status, _, image, _, _ in callbackError = status; result = image
        }
        if decodeStatus != noErr || callbackError != noErr {
            // iOS frequently invalidates hardware VTDecompressionSession (-12903 / -12911) across app/tab
            // transitions or transient Wi-Fi frame corruption. Rebuild the session from saved SPS/PPS and wait
            // for the next IDR instead of tearing down the live RTMP/STA stream.
            if recovery.canRetryAfterError() && !lastConfig.isEmpty {
                let saved = lastConfig
                if let old = self.session { VTDecompressionSessionInvalidate(old) }
                self.session = nil
                self.format = nil
                do {
                    try configure(saved, hevc:hevc)
                    awaitingKeyframe = true
                    return
                } catch {
                    // Fall through to throw the decode error below if reconfiguration fails.
                }
            }
            if decodeStatus != noErr { try checked(decodeStatus, "video decode") }
            try checked(callbackError, "video picture")
        }
        if let result {
            recovery.decodedPicture()
            emit(result, pts)
        }
    }
}

final class AudioDecoder {
    let emit: (Data, Int, Int) -> Void
    init(emit: @escaping (Data, Int, Int) -> Void) { self.emit = emit }
    var input: AVAudioFormat?
    var output: AVAudioFormat?
    var converter: AVAudioConverter?

    func configure(_ asc: [UInt8]) throws {
        guard asc.count >= 2 && asc.count <= 128 else { throw MediaError.invalid("invalid AAC configuration size") }
        let rates = [96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000,7350]
        let frequency = Int((asc[0] & 7) << 1 | (asc[1] >> 7))
        let channels = UInt32((asc[1] >> 3) & 15)
        guard asc[0] >> 3 == 2, frequency < rates.count, [16000, 48000].contains(rates[frequency]), (1...2).contains(channels),
                asc[1] & 7 == 0 else { throw MediaError.invalid("expected AAC-LC mono or stereo") }
        // AudioToolbox's MPEG-4 magic cookie is the ES descriptor, not the bare
        // AudioSpecificConfig carried by FLV. Let the system parse the wrapped cookie.
        func descriptor(_ tag: UInt8, _ body: [UInt8]) -> [UInt8] {
            let length: [UInt8] = body.count < 128 ? [UInt8(body.count)] :
                [0x80 | UInt8(body.count >> 7), UInt8(body.count & 127)]
            return [tag] + length + body
        }
        let configHeader: [UInt8] = [0x40, 0x15] + Array(repeating: 0, count: 11)
        let decoderConfig = descriptor(4, configHeader + descriptor(5, asc))
        let cookie = Data(descriptor(3, [0, 1, 0] + decoderConfig + descriptor(6, [2])))
        var asbd = AudioStreamBasicDescription()
        var descSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        try cookie.withUnsafeBytes { bytes in
            try checked(AudioFormatGetProperty(kAudioFormatProperty_ASBDFromESDS, UInt32(bytes.count),
                bytes.baseAddress, &descSize, &asbd), "AAC ES descriptor")
        }
        guard asbd.mFormatID == kAudioFormatMPEG4AAC, asbd.mChannelsPerFrame == channels,
              asbd.mSampleRate == Double(rates[frequency]), asbd.mFramesPerPacket == 1024 else {
            throw MediaError.invalid("inconsistent AAC stream description")
        }
        guard let compressed = AVAudioFormat(streamDescription: &asbd),
              let pcm = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: asbd.mSampleRate,
                  channels: channels, interleaved: true) else { throw MediaError.invalid("invalid AAC formats") }
        compressed.magicCookie = cookie
        guard let decode = AVAudioConverter(from: compressed, to: pcm) else { throw MediaError.invalid("AAC decoder unavailable") }
        decode.magicCookie = cookie
        decode.primeMethod = .none
        input = compressed; output = pcm; converter = decode
    }

    func process(_ body: [UInt8], _ timestamp: Int) throws {
        guard body.count >= 3, body[0] >> 4 == 10 else { throw MediaError.invalid("expected AAC audio tag") }
        let packet = Array(body.dropFirst(2))
        if body[1] == 0 { try configure(packet); return }
        guard body[1] == 1, packet.count <= 8192, let input, let output, let converter,
              let pcm = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: 1024) else {
            throw MediaError.invalid("invalid AAC sample or missing configuration")
        }
        let compressed = AVAudioCompressedBuffer(format: input, packetCapacity: 1, maximumPacketSize: packet.count)
        packet.withUnsafeBytes { compressed.data.copyMemory(from: $0.baseAddress!, byteCount: packet.count) }
        compressed.byteLength = UInt32(packet.count); compressed.packetCount = 1
        guard let description = compressed.packetDescriptions else { throw MediaError.invalid("missing AAC packet description") }
        description[0] = AudioStreamPacketDescription(mStartOffset: 0, mVariableFramesInPacket: 1024, mDataByteSize: UInt32(packet.count))
        var supplied = false
        var error: NSError?
        let state = converter.convert(to: pcm, error: &error) { _, status in
            if supplied { status.pointee = .noDataNow; return nil }
            supplied = true; status.pointee = .haveData; return compressed
        }
        guard state != .error, error == nil, supplied, pcm.frameLength > 0,
              let bytes = pcm.audioBufferList.pointee.mBuffers.mData else {
            throw MediaError.invalid("AAC decoding yielded no PCM")
        }
        let count = Int(pcm.frameLength) * Int(output.channelCount) * 2
        guard count == Int(pcm.audioBufferList.pointee.mBuffers.mDataByteSize) else { throw MediaError.invalid("PCM byte count") }
        emit(Data(bytes: bytes, count: count), Int(output.sampleRate), Int(output.channelCount))
    }
}
