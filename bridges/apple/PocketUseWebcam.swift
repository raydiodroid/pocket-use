#if os(macOS)
import Foundation
import Darwin
import IOKit
import IOKit.usb
import CoreImage
@preconcurrency import AVFoundation

// Desktop-only Webcam helper. This process never opens a network socket or a BLE session.
// Only the Webcam configuration supplies UVC and UAC. A location, UID, device name or
// driver error must never leave the helper over the parent pipe.
private enum WebcamFault: String, Error {
    case unavailable, ambiguous, permission, format, audio, disconnected, invalid = "protocol"
}

private struct WebcamSettings {
    let edge: Int
    let fps: Int
    let audio: Bool
    let readback: Bool

    init?(_ args: [String], readbackFlag: String? = nil) {
        guard args.count == 4, args[0] == "--pocket-use-webcam-v1",
              ["720p", "1080p", "4k"].contains(args[1]), ["24", "25", "30"].contains(args[2]),
              ["audio", "silent"].contains(args[3]) else { return nil }
        if args[1] == "720p" && args[2] == "24" { return nil }
        edge = args[1] == "720p" ? 1280 : args[1] == "1080p" ? 1920 : 3840
        fps = args[2] == "24" ? 24 : args[2] == "25" ? 25 : 30
        audio = args[3] == "audio"
        readback = readbackFlag == "1"
    }

    func accepts(width: Int, height: Int) -> Bool {
        max(width, height) == edge && min(width, height) == edge * 9 / 16
    }

    // UVC descriptor intervals are in 100 ns units. Use the advertised time
    // exactly when its quantization makes 1/30 fall just outside a fixed range.
    func interval(shortest: CMTime, longest: CMTime) -> CMTime? {
        guard shortest.isNumeric, longest.isNumeric, shortest > .zero, shortest <= longest else { return nil }
        let desired = CMTime(value:1, timescale:Int32(fps))
        let supported = min(max(desired, shortest), longest)
        return abs(desired.seconds - supported.seconds) <= 0.0000001 ? supported : nil
    }
}

private final class WebcamUSB {
    let service: io_service_t
    let location: UInt32
    private let registryID: UInt64

    private init(_ service: io_service_t, location: UInt32, id: UInt64) {
        self.service = service
        self.location = location
        registryID = id
    }

    deinit { IOObjectRelease(service) }

    private static func property(_ entry: io_service_t, _ key: String) -> Any? {
        IORegistryEntryCreateCFProperty(entry, key as CFString, nil, 0)?.takeRetainedValue()
    }

    static func select() throws -> WebcamUSB {
        var iterator: io_iterator_t = 0
        guard IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOUSBHostDevice"),
                                           &iterator) == KERN_SUCCESS else { throw WebcamFault.unavailable }
        defer { IOObjectRelease(iterator) }
        var selected: WebcamUSB?
        while true {
            let entry = IOIteratorNext(iterator)
            guard entry != 0 else { break }
            guard (property(entry, "idVendor") as? NSNumber)?.intValue == 0x2ca3,
                  (property(entry, "idProduct") as? NSNumber)?.intValue == 0x0023 else {
                IOObjectRelease(entry)
                continue
            }
            var id: UInt64 = 0
            guard selected == nil else { IOObjectRelease(entry); throw WebcamFault.ambiguous }
            guard let port = (property(entry, "locationID") as? NSNumber)?.uint32Value, port != 0,
                  IORegistryEntryGetRegistryEntryID(entry, &id) == KERN_SUCCESS else {
                IOObjectRelease(entry)
                throw WebcamFault.unavailable
            }
            selected = WebcamUSB(entry, location:port, id:id)
        }
        guard let selected, IOIteratorIsValid(iterator) != 0 else { throw WebcamFault.unavailable }
        return selected
    }

    func revalidate() throws {
        guard try Self.select().registryID == registryID else { throw WebcamFault.disconnected }
    }

    static func matchesVideo(location: UInt32, uid: String, model: String, usb: Bool) -> Bool {
        guard usb, location != 0 else { return false }
        // The usual UVC ID consists of the location followed by VID and PID. Never
        // overlook an explicit location mismatch even if the model string matches.
        if uid.lowercased().hasPrefix("0x") {
            let expected = UInt64(location) << 32 | 0x2ca30023
            return UInt64(uid.dropFirst(2), radix:16) == expected
        }
        // Some devices use an opaque UID. Require the exact UVC model identifier
        // AND a single matching device in both registries.
        return model == "UVC Camera VendorID_\(0x2ca3) ProductID_\(0x0023)"
    }

    func camera() throws -> AVCaptureDevice {
        let scan = AVCaptureDevice.DiscoverySession(deviceTypes:[.external], mediaType:.video, position:.unspecified)
        let matches = scan.devices.filter { device in
            device.isConnected && Self.matchesVideo(location:location, uid:device.uniqueID, model:device.modelID,
                usb:UInt32(bitPattern:device.transportType) == kAudioDeviceTransportTypeUSB)
        }
        guard matches.count == 1 else { throw matches.isEmpty ? WebcamFault.unavailable : WebcamFault.ambiguous }
        return matches[0]
    }

    // Newer USB audio drivers may publish no IOAudioEngine child. In that case
    // match Core Audio's full engine UID against the selected device and one
    // of its actual AudioStreaming interfaces. Never select by name or order.
    static func matchesAudio(uid: String, model: String, vendor: String, product: String,
                             serial: String, interfaces: Set<Int>) -> Bool {
        guard model.uppercased().hasSuffix(":2CA3:0023"),
              [vendor, product, serial].allSatisfy({
                  !$0.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty && !$0.contains(":")
              }) else { return false }
        let prefix = "AppleUSBAudioEngine:\(vendor):\(product):\(serial):"
        return interfaces.contains { (1...255).contains($0) && uid == prefix + String($0) }
    }

    func microphone(for camera: AVCaptureDevice) throws -> AVCaptureDevice {
        // Accept a physically linked input. If AVFoundation did not establish a link,
        // require an exact audio-engine UID below this USB device in the registry.
        func eligible(_ mic: AVCaptureDevice) -> Bool {
            mic.isConnected && mic.hasMediaType(.audio) &&
                UInt32(bitPattern:mic.transportType) == kAudioDeviceTransportTypeUSB
        }
        let linked = camera.linkedDevices.filter(eligible)
        if linked.count == 1 { return linked[0] }
        guard linked.isEmpty else { throw WebcamFault.ambiguous }
        var iterator: io_iterator_t = 0
        guard IORegistryEntryCreateIterator(service, kIOServicePlane, IOOptionBits(kIORegistryIterateRecursively),
                                            &iterator) == KERN_SUCCESS else { throw WebcamFault.audio }
        defer { IOObjectRelease(iterator) }
        var uids = Set<String>()
        var interfaces = Set<Int>()
        while true {
            let child = IOIteratorNext(iterator)
            guard child != 0 else { break }
            defer { IOObjectRelease(child) }
            if let uid = Self.property(child, "IOAudioEngineGlobalUniqueID") as? String, !uid.isEmpty {
                uids.insert(uid)
            }
            if IOObjectConformsTo(child, "IOUSBHostInterface") != 0,
               Self.property(child, "bInterfaceClass") as? Int == 1,
               Self.property(child, "bInterfaceSubClass") as? Int == 2,
               let number = Self.property(child, "bInterfaceNumber") as? Int {
                interfaces.insert(number)
            }
        }
        guard IOIteratorIsValid(iterator) != 0 else { throw WebcamFault.audio }
        let vendor = Self.property(service, "USB Vendor Name") as? String ?? ""
        let product = Self.property(service, "USB Product Name") as? String ?? ""
        let serial = Self.property(service, "USB Serial Number") as? String ?? ""
        let scan = AVCaptureDevice.DiscoverySession(deviceTypes:[.microphone], mediaType:.audio, position:.unspecified)
        let inputs = scan.devices.filter { input in
            guard eligible(input) else { return false }
            if !uids.isEmpty { return uids.contains(input.uniqueID) }
            return Self.matchesAudio(uid:input.uniqueID, model:input.modelID, vendor:vendor,
                                     product:product, serial:serial, interfaces:interfaces)
        }
        guard inputs.count == 1 else { throw inputs.isEmpty ? WebcamFault.audio : WebcamFault.ambiguous }
        return inputs[0]
    }
}

private enum WebcamAxis: String, CaseIterable {
    case panTilt, roll, zoom

    var selector: UInt16 {
        switch self { case .panTilt: return 13; case .roll: return 15; case .zoom: return 11 }
    }

    var size: Int { self == .panTilt ? 8 : 2 }

    var ranges: [ClosedRange<Int>] {
        switch self {
        case .panTilt: return [-35...215, -90...90]
        case .roll: return [-30...30]
        case .zoom: return [100...400]
        }
    }

    var units: Int { self == .panTilt ? 3600 : 1 }

    func decode(_ bytes: [UInt8]) -> [Int]? {
        guard bytes.count == size else { return nil }
        return bytes.withUnsafeBytes { raw in
            switch self {
            case .panTilt:
                return [0,4].map { Int(Int32(littleEndian:raw.loadUnaligned(fromByteOffset:$0, as:Int32.self))) }
            case .roll: return [Int(Int16(littleEndian:raw.loadUnaligned(as:Int16.self)))]
            case .zoom: return [Int(UInt16(littleEndian:raw.loadUnaligned(as:UInt16.self)))]
            }
        }
    }

    func encode(_ values: [Int]) -> [UInt8]? {
        guard values.count == ranges.count,
              zip(ranges, values).allSatisfy({ $0.contains($1) }) else { return nil }
        switch self {
        case .panTilt:
            return values.flatMap { withUnsafeBytes(of:Int32($0 * units).littleEndian) { Array($0) } }
        case .roll:
            return withUnsafeBytes(of:Int16(values[0]).littleEndian) { Array($0) }
        case .zoom:
            return withUnsafeBytes(of:UInt16(values[0]).littleEndian) { Array($0) }
        }
    }
}

// Standard Camera Terminal requests only. DeviceRequestTO can address the default
// control endpoint without seizing the device or detaching AVFoundation's driver.
private final class WebcamEndpoint {
    private typealias DeviceRef = UnsafeMutablePointer<UnsafeMutablePointer<IOUSBDeviceInterface182>?>
    private let device: DeviceRef

    init?(_ usb: WebcamUSB) {
        // IOKit macros kIOUSBDeviceUserClientTypeID, kIOCFPlugInInterfaceID and
        // kIOUSBDeviceInterfaceID182 are not exposed by the Swift importer.
        let user = CFUUIDCreateFromString(nil, "9DC7B780-9EC0-11D4-A54F-000A27052861" as CFString)
        let pluginID = CFUUIDCreateFromString(nil, "C244E858-109C-11D4-91D4-0050E4C6426F" as CFString)
        let deviceID = CFUUIDCreateFromString(nil, "152FC496-4891-11D5-9D52-000A27801E86" as CFString)
        var plugin: UnsafeMutablePointer<UnsafeMutablePointer<IOCFPlugInInterface>?>?
        var score: Int32 = 0
        guard IOCreatePlugInInterfaceForService(usb.service, user, pluginID, &plugin, &score) == kIOReturnSuccess,
              let plugin, let table = plugin.pointee else { return nil }
        defer { _ = table.pointee.Release(plugin) }
        var raw: UnsafeMutableRawPointer?
        guard table.pointee.QueryInterface(plugin, CFUUIDGetUUIDBytes(deviceID), &raw) == 0, let raw else { return nil }
        device = raw.assumingMemoryBound(to:UnsafeMutablePointer<IOUSBDeviceInterface182>?.self)
    }

    deinit { _ = device.pointee?.pointee.Release(device) }

    func transfer(axis: WebcamAxis, op: UInt8, bytes: [UInt8]) -> [UInt8]? {
        guard [0x86,0x81,0x82,0x83,0x84,0x01].contains(op),
              bytes.count == (op == 0x86 ? 1 : axis.size) else { return nil }
        var result = bytes
        let ok = result.withUnsafeMutableBytes { raw in
            // Camera Terminal unit 1 in VideoControl interface 0.
            var request = IOUSBDevRequestTO(bmRequestType:op == 1 ? 0x21 : 0xa1, bRequest:op,
                wValue:axis.selector << 8, wIndex:0x0100, wLength:UInt16(raw.count), pData:raw.baseAddress,
                wLenDone:0, noDataTimeout:150, completionTimeout:250)
            return device.pointee?.pointee.DeviceRequestTO(device, &request) == kIOReturnSuccess &&
                   request.wLenDone == raw.count
        }
        return ok ? result : nil
    }
}

private struct WebcamControls {
    private struct Bounds {
        let lower: Int, upper: Int, step: Int
        func accepts(_ value: Int) -> Bool {
            value >= lower && value <= upper && (value - lower).isMultiple(of:step)
        }
    }
    private var limits = [WebcamAxis:[Bounds]]()
    private let transfer: (WebcamAxis, UInt8, [UInt8]) -> [UInt8]?
    var supported: [String] { WebcamAxis.allCases.filter { limits[$0] != nil }.map(\.rawValue) }

    init(_ transfer: @escaping (WebcamAxis, UInt8, [UInt8]) -> [UInt8]?) {
        self.transfer = transfer
        for axis in WebcamAxis.allCases {
            let zeros = [UInt8](repeating:0, count:axis.size)
            guard let flags = transfer(axis, 0x86, [0])?.first, flags & 7 == 3,
                  let min = transfer(axis, 0x82, zeros).flatMap(axis.decode),
                  let max = transfer(axis, 0x83, zeros).flatMap(axis.decode),
                  let step = transfer(axis, 0x84, zeros).flatMap(axis.decode),
                  min.indices.allSatisfy({ min[$0] < max[$0] && step[$0] > 0 }) else { continue }
            let bounds = min.indices.map { Bounds(lower:min[$0], upper:max[$0], step:step[$0]) }
            guard zip(bounds, axis.ranges).allSatisfy({ limit, range in
                range.contains(where:{ limit.accepts($0 * axis.units) })
            }) else { continue }
            limits[axis] = bounds
        }
    }

    func set(_ axis: WebcamAxis, _ values: [Int]) -> Bool {
        guard let bounds = limits[axis], let bytes = axis.encode(values), let raw = axis.decode(bytes),
              zip(bounds, raw).allSatisfy({ $0.accepts($1) }) else { return false }
        return transfer(axis, 0x01, bytes) != nil
    }

    // GET_CUR may report fractional degrees despite a whole-degree SET_CUR
    // resolution. Preserve the raw signed arcseconds and enforce both ranges.
    func read() -> [String:Int]? {
        guard !limits.isEmpty else { return nil }
        var result = [String:Int]()
        for axis in WebcamAxis.allCases {
            guard let bounds = limits[axis] else { continue }
            let zeros = [UInt8](repeating:0, count:axis.size)
            guard let values = transfer(axis, 0x81, zeros).flatMap(axis.decode) else { return nil }
            let ranges = axis.ranges
            for (i, value) in values.enumerated() {
                guard value >= bounds[i].lower, value <= bounds[i].upper,
                      value >= ranges[i].lowerBound * axis.units,
                      value <= ranges[i].upperBound * axis.units else { return nil }
            }
            switch axis {
            case .panTilt:
                result["panArcsec"] = values[0]
                result["tiltArcsec"] = values[1]
            case .roll, .zoom: result[axis.rawValue] = values[0]
            }
        }
        return result
    }
}

private struct WebcamCommand {
    enum Action {
        case pause, resume, stop, read, set(WebcamAxis, [Int]), invalid
    }
    let id: Int
    let action: Action

    init?(_ line: Data) {
        guard line.count <= 512,
              let obj = try? JSONSerialization.jsonObject(with:line) as? [String:Any] else { return nil }
        func integer(_ key: String) -> Int? {
            guard let n = obj[key] as? NSNumber, CFGetTypeID(n) == CFNumberGetTypeID(),
                  ["s","i","l","q"].contains(String(cString:n.objCType)),
                  let result = Int(exactly:n) else { return nil }
            return result
        }
        guard let id = integer("id"), (1...2147483647).contains(id) else { return nil }
        self.id = id
        // Only flat objects with ASCII keys/tags and signed decimal integers. Reject
        // duplicate keys rather than accepting JSONSerialization's last value.
        let flat = line.filter { ![9,13,32].contains($0) }
        guard flat.allSatisfy({ (33...126).contains($0) && $0 != 92 }),
              !flat.suffix(2).elementsEqual([44,125]), flat.filter({ $0 == 58 }).count == obj.count,
              let op = obj["op"] as? String else {
            action = .invalid
            return
        }
        switch op {
        case "stop" where obj.count == 2: action = .stop
        case "pause" where obj.count == 2: action = .pause
        case "resume" where obj.count == 2: action = .resume
        case "read" where obj.count == 2: action = .read
        case "set":
            guard let raw = obj["axis"] as? String, let axis = WebcamAxis(rawValue:raw) else {
                action = .invalid
                return
            }
            if axis == .panTilt, obj.count == 5, let pan = integer("pan"), let tilt = integer("tilt") {
                action = .set(axis, [pan, tilt])
            } else if axis != .panTilt, obj.count == 4, let value = integer("value") {
                action = .set(axis, [value])
            } else {
                action = .invalid
            }
        default: action = .invalid
        }
    }
}

// A Pocket 3 can emit a short burst and then stall while switching USB formats.
// Require about half a second at capture cadence on both clocks before ready.
// Keep only timestamps and retain the existing six-second startup deadline.
private struct WebcamStartup {
    private var previous: (pts: Double, arrival: Double)?
    private var intervals = 0

    mutating func accept(pts: Double, arrival: Double, fps: Int) -> Bool {
        defer { previous = (pts, arrival) }
        guard let previous,
              (0.5...1.5).contains((pts - previous.pts) * Double(fps)),
              (0.25...1.75).contains((arrival - previous.arrival) * Double(fps)) else {
            intervals = 0
            return false
        }
        let required = fps / 2
        intervals = min(required, intervals + 1)
        return intervals == required
    }
}

// AVFoundation timestamps on all outputs are in the session synchronization clock.
// A callback enqueued during a pause must not escape when that pause is lifted.
private struct WebcamFence {
    private(set) var generation = 0
    private(set) var paused = false
    private var after: CMTime
    private var lastVideo: CMTime = .zero

    init(after: CMTime) { self.after = after }

    mutating func toggle(pause: Bool, now: CMTime) -> Bool {
        guard pause != paused, generation < 2147483647 else { return false }
        if !pause {
            guard now.isNumeric, now.epoch == after.epoch, now >= after else { return false }
            after = now
        }
        paused = pause
        generation += 1
        return true
    }

    mutating func accept(_ pts: CMTime, video: Bool) -> Bool {
        guard !paused, after.isNumeric, pts.isNumeric, pts.epoch == after.epoch, pts > after else { return false }
        if video {
            guard pts > lastVideo, pts.seconds.isFinite, pts.seconds > 0 else { return false }
            lastVideo = pts
        }
        return true
    }
}

private enum WebcamSample {
    static func frame(_ image: CVPixelBuffer, context: @autoclosure () -> CIContext) -> (jpeg: Data, grid: Data)? {
        if CVPixelBufferIsPlanar(image) { return pocketThumbnail(image, context:context()) }
        // BGRA works on CPU-only hosts. The provider borrows the locked bytes only
        // for the synchronous draw and never passes them across queues.
        guard CVPixelBufferGetPixelFormatType(image) == kCVPixelFormatType_32BGRA,
              CVPixelBufferLockBaseAddress(image,.readOnly) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(image,.readOnly) }
        let width = CVPixelBufferGetWidth(image), height = CVPixelBufferGetHeight(image)
        let stride = CVPixelBufferGetBytesPerRow(image)
        var grid = Data()
        guard width > 0, height > 0, stride >= width * 4,
              let ptr = CVPixelBufferGetBaseAddress(image) else { return nil }
        let bytes = ptr.assumingMemoryBound(to:UInt8.self)
        for y in 0..<9 {
            for x in 0..<16 {
                let i = (y * height / 9) * stride + (x * width / 16) * 4
                let luma = 29 * Int(bytes[i]) + 150 * Int(bytes[i+1]) + 77 * Int(bytes[i+2])
                grid.append(UInt8(luma >> 8))
            }
        }
        let w = width * 960 / max(width,height), h = height * 960 / max(width,height)
        let color = CGColorSpaceCreateDeviceRGB()
        let bgra = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue
        guard let data = CGDataProvider(dataInfo:nil, data:ptr, size:height*stride, releaseData:{_,_,_ in}),
              let source = CGImage(width:width, height:height, bitsPerComponent:8, bitsPerPixel:32,
                  bytesPerRow:stride, space:color, bitmapInfo:CGBitmapInfo(rawValue:bgra), provider:data,
                  decode:nil, shouldInterpolate:true, intent:.defaultIntent),
              let preview = CGContext(data:nil, width:w, height:h, bitsPerComponent:8, bytesPerRow:w*4,
                  space:color, bitmapInfo:bgra) else { return nil }
        preview.interpolationQuality = .medium
        preview.draw(source, in:CGRect(x:0, y:0, width:w, height:h))
        guard let scaled = preview.makeImage(), let jpeg = pocketJPEG(scaled, quality:0.8) else { return nil }
        return (jpeg, grid)
    }

    static func audio(_ sample: CMSampleBuffer) -> (pcm: Data, channels: Int)? {
        guard CMSampleBufferDataIsReady(sample),
              let format = CMSampleBufferGetFormatDescription(sample),
              let stream = CMAudioFormatDescriptionGetStreamBasicDescription(format)?.pointee,
              stream.mFormatID == kAudioFormatLinearPCM, stream.mSampleRate == 48000,
              stream.mBitsPerChannel == 16, (1...2).contains(stream.mChannelsPerFrame),
              stream.mBytesPerFrame == stream.mChannelsPerFrame * 2,
              stream.mFormatFlags & kAudioFormatFlagIsSignedInteger != 0,
              stream.mFormatFlags & (kAudioFormatFlagIsBigEndian | kAudioFormatFlagIsFloat |
                                     kAudioFormatFlagIsNonInterleaved) == 0,
              let block = CMSampleBufferGetDataBuffer(sample) else { return nil }
        let count = CMBlockBufferGetDataLength(block)
        guard (1...192000).contains(count), count.isMultiple(of:Int(stream.mBytesPerFrame)),
              count / Int(stream.mBytesPerFrame) == CMSampleBufferGetNumSamples(sample) else { return nil }
        var pcm = Data(count:count)
        let copied = pcm.withUnsafeMutableBytes {
            CMBlockBufferCopyDataBytes(block, atOffset:0, dataLength:count, destination:$0.baseAddress!)
        }
        return copied == noErr ? (pcm, Int(stream.mChannelsPerFrame)) : nil
    }
}

// On pause, discard every queued media record except a partially written line.
// That line must complete before the acknowledgement to preserve JSONL framing.
private struct WebcamOutput {
    private struct Record {
        var bytes: Data
        var revocable: Bool
    }
    private var lines = [Record]()
    private(set) var pending = 0
    var head: Data? { lines.first?.bytes }

    mutating func append(_ bytes: Data, media: Bool) -> Bool {
        guard lines.count < 128, bytes.count <= 2 * 1024 * 1024 - pending else { return false }
        lines.append(Record(bytes:bytes, revocable:media))
        pending += bytes.count
        return true
    }

    mutating func sent(_ count: Int) {
        pending -= count
        if count == lines[0].bytes.count { lines.removeFirst() }
        else {
            lines[0].bytes.removeFirst(count)
            lines[0].revocable = false
        }
    }

    mutating func revoke() {
        lines.removeAll(where:\.revocable)
        pending = lines.reduce(0) { $0 + $1.bytes.count }
    }
}

// Serialize stdout and commands with the media fence and stop consuming input
// on any malformed command or a blocked parent exceeding its bounded queue.
private final class WebcamPipe {
    private let queue: DispatchQueue
    private let reader: DispatchSourceRead
    private var writer: DispatchSourceWrite?
    private var input = Data()
    private var output = WebcamOutput()
    var receive: ((WebcamCommand) -> Void)?
    var end: ((WebcamFault?) -> Void)?
    var drained: (() -> Void)?
    var pending: Int { output.pending }

    init(queue: DispatchQueue) {
        self.queue = queue
        reader = DispatchSource.makeReadSource(fileDescriptor:0, queue:queue)
    }

    func start() {
        reader.setEventHandler { [weak self] in self?.read() }
        reader.resume()
    }

    func revoke() { output.revoke() }
    func stop() { reader.cancel(); revoke() }

    private func read() {
        var buf = [UInt8](repeating:0, count:4096)
        let n = Darwin.read(0, &buf, buf.count)
        guard n > 0 else {
            if n == 0 || (errno != EINTR && errno != EAGAIN) { end?(nil) }
            return
        }
        for byte in buf.prefix(n) {
            if reader.isCancelled { return }
            if byte == 10 {
                guard let command = WebcamCommand(input) else { end?(.invalid); return }
                input.removeAll(keepingCapacity:true)
                receive?(command)
            } else if input.count < 512 {
                input.append(byte)
            } else {
                end?(.invalid)
                return
            }
        }
    }

    static func line(_ message: [String:Any]) throws -> Data {
        var bytes = try JSONSerialization.data(withJSONObject:message, options:[.withoutEscapingSlashes])
        bytes.append(10)
        return bytes
    }

    func send(_ message: [String:Any]) {
        let event = message["event"] as? String
        guard let line = try? Self.line(message),
              output.append(line, media:event == "frame" || event == "camera") else {
            end?(nil)
            return
        }
        if writer == nil { flush() }
    }

    private func flush() {
        while let head = output.head {
            let n = head.withUnsafeBytes { Darwin.write(1, $0.baseAddress, $0.count) }
            if n > 0 { output.sent(n); continue }
            if n < 0 && errno == EINTR { continue }
            guard n < 0 && errno == EAGAIN else {
                writer?.cancel()
                output = WebcamOutput()
                end?(nil)
                return
            }
            if writer == nil {
                let source = DispatchSource.makeWriteSource(fileDescriptor:1, queue:queue)
                source.setEventHandler { [weak self] in self?.flush() }
                writer = source
                source.resume()
            }
            return
        }
        writer?.cancel()
        writer = nil
        drained?()
    }
}

private struct WebcamStream {
    let settings: WebcamSettings
    let controls: [String]
    var fence: WebcamFence
    private(set) var ready = false
    private var width = 0, height = 0
    private var channels = 0
    var missingSample: WebcamFault { settings.audio && channels == 0 ? .audio : .format }

    init(_ settings: WebcamSettings, controls: [String], after: CMTime) {
        self.settings = settings
        self.controls = controls
        fence = WebcamFence(after:after)
    }

    mutating func camera(_ audio: (pcm: Data, channels: Int)) throws -> [String:Any]? {
        guard settings.audio, channels == 0 || channels == audio.channels else { throw WebcamFault.audio }
        channels = audio.channels
        guard ready, !fence.paused else { return nil }
        return ["event":"camera", "generation":fence.generation, "pcm":audio.pcm.base64EncodedString(),
                "sampleRateHz":48000, "channels":channels]
    }

    mutating func frame(_ sample: (jpeg: Data, grid: Data), width: Int, height: Int,
                        pts: CMTime) throws -> [[String:Any]] {
        guard settings.accepts(width:width, height:height), sample.grid.count == 144,
              !ready || (width == self.width && height == self.height) else { throw WebcamFault.format }
        guard !fence.paused, !settings.audio || channels > 0 else { return [] }
        var messages = [[String:Any]]()
        if !ready {
            self.width = width
            self.height = height
            ready = true
            var description: [String:Any] = ["event":"ready", "protocol":1, "width":width, "height":height,
                                             "fps":settings.fps, "audio":settings.audio, "controls":controls]
            // Legacy v1 readers reject even readback:false as an extra field.
            if settings.readback && !controls.isEmpty { description["readback"] = true }
            messages.append(description)
        }
        messages.append(["event":"frame", "generation":fence.generation, "ptsMs":pts.seconds * 1000,
                         "jpeg":sample.jpeg.base64EncodedString(), "lumaGrid":sample.grid.base64EncodedString()])
        return messages
    }
}

final class PocketWebcam: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate,
                          AVCaptureAudioDataOutputSampleBufferDelegate, @unchecked Sendable {
    private let settings: WebcamSettings
    private let worker = DispatchQueue(label:"org.pocket-use.webcam", qos:.userInitiated)
    private let sessionOps = DispatchQueue(label:"org.pocket-use.webcam.session")
    private let audioQueue = DispatchQueue(label:"org.pocket-use.webcam.audio")
    private let audioSlots = DispatchSemaphore(value:4)
    private lazy var pipe = WebcamPipe(queue:worker)
    private let session = AVCaptureSession()
    private let video = AVCaptureVideoDataOutput()
    private let audio = AVCaptureAudioDataOutput()
    private var observers = [NSObjectProtocol]()
    private var devices = [AVCaptureDevice]()
    private var usb: WebcamUSB?
    private var controls: WebcamControls?
    private var clock: CMClock?
    private var stream: WebcamStream?
    private var startup = WebcamStartup()
    private var closing = false, stopped = false
    private var lastID = 0
    private lazy var ci = CIContext(options:[.cacheIntermediates:false])

    private init(settings: WebcamSettings) { self.settings = settings }

    private static var readbackFlag: String? { ProcessInfo.processInfo.environment["POCKET_USE_WEBCAM_READBACK"] }

    static func run(_ args: [String]) -> Never {
        signal(SIGPIPE, SIG_IGN)
        guard let settings = WebcamSettings(args, readbackFlag:readbackFlag) else {
            try? FileHandle.standardOutput.write(contentsOf:Data("{\"event\":\"error\",\"code\":\"protocol\"}\n".utf8))
            exit(2)
        }
        for fd: Int32 in [0,1] {
            let flags = fcntl(fd, F_GETFL)
            guard flags >= 0, fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 else { exit(2) }
        }
        let capture = PocketWebcam(settings:settings)
        let parent = getppid()
        guard parent > 1 else { exit(2) }
        let watcher = DispatchSource.makeProcessSource(identifier:parent, eventMask:.exit, queue:capture.worker)
        watcher.setEventHandler { capture.finish(nil) }
        watcher.resume()
        capture.worker.async { capture.start() }
        withExtendedLifetime(watcher) {
            RunLoop.main.run()
        }
        exit(0)
    }

    private func start() {
        pipe.receive = { [weak self] in self?.command($0) }
        pipe.end = { [weak self] in self?.finish($0) }
        pipe.drained = { [weak self] in self?.exitIfDone() }
        pipe.start()
        do {
            usb = try WebcamUSB.select()
            authorize(.video)
        } catch { finish(error as? WebcamFault ?? .unavailable) }
    }

    private func authorize(_ kind: AVMediaType) {
        guard !closing else { return }
        switch AVCaptureDevice.authorizationStatus(for:kind) {
        case .authorized:
            if kind == .video && settings.audio { authorize(.audio) }
            else { configure() }
        case .notDetermined:
            AVCaptureDevice.requestAccess(for:kind) { granted in
                self.worker.async {
                    if granted { self.authorize(kind) }
                    else { self.finish(.permission) }
                }
            }
        default: finish(.permission)
        }
    }

    private func configure() {
        do {
            guard let usb else { throw WebcamFault.unavailable }
            try usb.revalidate()
            let camera = try usb.camera()
            let mic = settings.audio ? try usb.microphone(for:camera) : nil
            let selected = try configureSession(camera:camera, mic:mic)
            try verify(video, type:.video, device:camera, fault:.unavailable)
            if let mic { try verify(audio, type:.audio, device:mic, fault:.audio) }
            try usb.revalidate()
            observe(AVCaptureSession.runtimeErrorNotification, session)
            observe(AVCaptureSession.wasInterruptedNotification, session)
            for device in devices { observe(AVCaptureDevice.wasDisconnectedNotification, device) }
            sessionOps.async {
                self.session.startRunning()
                self.worker.async { self.activate(selected) }
            }
        } catch { finish(error as? WebcamFault ?? .unavailable) }
    }

    private func observe(_ event: Notification.Name, _ object: AnyObject) {
        observers.append(NotificationCenter.default.addObserver(forName:event, object:object, queue:nil) {
            [weak self] _ in
            guard let self else { return }
            self.worker.async { self.finish(.disconnected) }
        })
    }

    private func attach(_ device: AVCaptureDevice, _ output: AVCaptureOutput, fault: WebcamFault) throws {
        guard let input = try? AVCaptureDeviceInput(device:device),
              session.canAddInput(input) else { throw fault }
        session.addInput(input)
        guard session.canAddOutput(output) else { throw fault }
        session.addOutput(output)
        devices.append(device)
    }

    private func verify(_ output: AVCaptureOutput, type: AVMediaType, device: AVCaptureDevice,
                        fault: WebcamFault) throws {
        guard let connection = output.connection(with:type), connection.inputPorts.count == 1,
              let input = connection.inputPorts.first?.input as? AVCaptureDeviceInput,
              input.device === device else { throw fault }
    }

    private func configureSession(camera: AVCaptureDevice, mic: AVCaptureDevice?) throws -> (AVCaptureDevice.Format, CMTime) {
        let allCandidates = camera.formats.compactMap { format -> (AVCaptureDevice.Format, CMTime)? in
            let dims = CMVideoFormatDescriptionGetDimensions(format.formatDescription)
            guard settings.accepts(width:Int(dims.width), height:Int(dims.height)) else { return nil }
            for range in format.videoSupportedFrameRateRanges {
                if let interval = settings.interval(shortest:range.minFrameDuration, longest:range.maxFrameDuration) {
                    return (format, interval)
                }
            }
            return nil
        }
        // Pocket 3 advertises both 420v (MJPEG-decoded) and 2vuy (non-streaming on macOS UVC).
        // Prefer 420v/non-2vuy formats so 1080p and 4K never stall on a zero-frame 2vuy stream.
        let non2vuy = allCandidates.filter {
            CMFormatDescriptionGetMediaSubType($0.0.formatDescription) != kCVPixelFormatType_422YpCbCr8
        }
        let candidates = non2vuy.isEmpty ? allCandidates : non2vuy
        let active = camera.activeFormat
        let dimensions = CMVideoFormatDescriptionGetDimensions(active.formatDescription)
        let current = candidates.first { $0.0 == active }
        let matchingOrientation = candidates.first {
            let candidate = CMVideoFormatDescriptionGetDimensions($0.0.formatDescription)
            return (dimensions.width < dimensions.height) == (candidate.width < candidate.height)
        }
        guard let (format, interval) = current ?? matchingOrientation ?? candidates.first else {
            throw WebcamFault.format
        }
        session.beginConfiguration()
        defer { session.commitConfiguration() }
        try attach(camera, video, fault:.unavailable)
        if let mic {
            try attach(mic, audio, fault:.audio)
            audio.audioSettings = [AVFormatIDKey:kAudioFormatLinearPCM, AVSampleRateKey:48000,
                AVNumberOfChannelsKey:1, AVLinearPCMBitDepthKey:16, AVLinearPCMIsFloatKey:false,
                AVLinearPCMIsBigEndianKey:false, AVLinearPCMIsNonInterleaved:false]
            audio.setSampleBufferDelegate(self, queue:audioQueue)
        }
        let types = [kCVPixelFormatType_32BGRA, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                     kCVPixelFormatType_420YpCbCr8BiPlanarFullRange]
        guard let type = types.first(where:video.availableVideoPixelFormatTypes.contains) else {
            throw WebcamFault.format
        }
        video.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String:type]
        video.alwaysDiscardsLateVideoFrames = true
        video.setSampleBufferDelegate(self, queue:worker)
        return (format, interval)
    }

    private func configureInput(_ camera: AVCaptureDevice, _ selected: (AVCaptureDevice.Format, CMTime)) throws {
        let (format, interval) = selected
        try camera.lockForConfiguration()
        defer { camera.unlockForConfiguration() }
        camera.activeFormat = format
        camera.activeVideoMinFrameDuration = interval
        camera.activeVideoMaxFrameDuration = interval
    }

    private func activate(_ selected: (AVCaptureDevice.Format, CMTime)) {
        guard !closing else { return }
        do {
            guard session.isRunning, let usb,
                  devices.allSatisfy(\.isConnected) else { throw WebcamFault.disconnected }
            try usb.revalidate()
            guard let camera = devices.first else { throw WebcamFault.disconnected }
            // startRunning can override a format committed before startup with
            // the desktop session preset. Apply the UVC profile before admitting samples.
            do { try configureInput(camera, selected) } catch { throw WebcamFault.format }
            let active = CMVideoFormatDescriptionGetDimensions(camera.activeFormat.formatDescription)
            guard settings.accepts(width:Int(active.width), height:Int(active.height)),
                  settings.interval(shortest:camera.activeVideoMinFrameDuration,
                                    longest:camera.activeVideoMinFrameDuration) != nil,
                  settings.interval(shortest:camera.activeVideoMaxFrameDuration,
                                    longest:camera.activeVideoMaxFrameDuration) != nil else {
                throw WebcamFault.format
            }
            try usb.revalidate()
            guard let clock = session.synchronizationClock else { throw WebcamFault.disconnected }
            controls = WebcamEndpoint(usb).map { WebcamControls($0.transfer) }
            self.clock = clock
            stream = WebcamStream(settings, controls:controls?.supported ?? [], after:CMClockGetTime(clock))
            worker.asyncAfter(deadline:.now() + 6) {
                if let stream = self.stream, !stream.ready { self.finish(stream.missingSample) }
            }
        } catch { finish(error as? WebcamFault ?? .disconnected) }
    }

    // AVFoundation discards late video frames. Bound audio separately so a slow
    // JPEG or device request cannot grow a queue of retained sample buffers.
    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer,
                       from connection: AVCaptureConnection) {
        let pts = sampleBuffer.presentationTimeStamp
        if output === audio {
            guard audioSlots.wait(timeout:.now()) == .success else { return }
            let sample = WebcamSample.audio(sampleBuffer)
            worker.async {
                defer { self.audioSlots.signal() }
                guard self.accept(pts, video:false) else { return }
                do {
                    guard let sample else { throw WebcamFault.audio }
                    if let message = try self.stream?.camera(sample), self.pipe.pending < 1536 * 1024 {
                        self.pipe.send(message)
                    }
                } catch { self.finish(.audio) }
            }
        } else if output === video {
            guard accept(pts, video:true), pipe.pending < 32768 else { return }
            do {
                guard let image = sampleBuffer.imageBuffer else { throw WebcamFault.format }
                let w = CVPixelBufferGetWidth(image), h = CVPixelBufferGetHeight(image)
                if !settings.accepts(width:w, height:h) {
                    // During initial UVC format switch (e.g. 1080p -> 4K), macOS may deliver
                    // a few transitional frames from the previous format before the new stream locks.
                    if stream?.ready == true { throw WebcamFault.format }
                    return
                }
                if stream?.ready != true && !startup.accept(pts:pts.seconds,
                    arrival:CMClockGetTime(CMClockGetHostTimeClock()).seconds, fps:settings.fps) { return }
                guard let frame = WebcamSample.frame(image, context:ci) else { throw WebcamFault.format }
                let events = try stream?.frame(frame, width:w, height:h, pts:pts)
                for event in events ?? [] { pipe.send(event) }
            } catch { finish(.format) }
        }
    }

    private func accept(_ pts: CMTime, video: Bool) -> Bool {
        guard !closing, stream?.fence.accept(pts, video:video) == true else { return false }
        guard session.synchronizationClock === clock, devices.allSatisfy(\.isConnected) else {
            finish(.disconnected)
            return false
        }
        return true
    }

    private func toggle(pause: Bool) -> Bool {
        guard let clock, session.synchronizationClock === clock, session.isRunning,
              stream?.fence.paused == !pause else { return false }
        if !pause {
            // Enable before sampling the resume clock. The worker stays serialized
            // until the reply is queued, even if callbacks arrive immediately.
            for output in session.outputs { for link in output.connections { link.isEnabled = true } }
        }
        guard stream?.fence.toggle(pause:pause, now:CMClockGetTime(clock)) == true else {
            finish(.disconnected)
            return false
        }
        if pause {
            pipe.revoke()
            for output in session.outputs { for link in output.connections { link.isEnabled = false } }
        }
        return true
    }

    private func command(_ command: WebcamCommand) {
        guard !closing else { return }
        var ok = false, stop = false
        var current: [String:Int]?
        if command.id > lastID {
            lastID = command.id
            switch command.action {
            case .stop: ok = true; stop = true
            case .pause where stream?.ready == true: ok = toggle(pause:true)
            case .resume where stream?.ready == true: ok = toggle(pause:false)
            case .read where !settings.readback: break
            case .read, .set:
                guard stream?.ready == true, stream?.fence.paused == false, let controls else { break }
                do {
                    guard let usb, devices.allSatisfy(\.isConnected) else { throw WebcamFault.disconnected }
                    try usb.revalidate()
                    if case .set(let axis, let values) = command.action {
                        ok = controls.set(axis, values)
                    } else {
                        current = controls.read()
                        try usb.revalidate()
                        ok = current != nil
                    }
                } catch {
                    finish(error as? WebcamFault ?? .disconnected)
                    return
                }
            default: break
            }
        }
        guard !closing else { return }
        var reply: [String:Any] = ["id":command.id, "ok":ok, "generation":stream?.fence.generation ?? 0]
        if let current {
            for (key, value) in current { reply[key] = value }
        }
        pipe.send(reply)
        if stop { finish(nil) }
    }

    private func finish(_ fault: WebcamFault?) {
        guard !closing else { return }
        closing = true
        pipe.stop()
        if let fault { pipe.send(["event":"error", "code":fault.rawValue]) }
        observers.forEach(NotificationCenter.default.removeObserver)
        observers.removeAll()
        stream = nil
        controls = nil
        usb = nil
        sessionOps.async {
            if self.session.isRunning { self.session.stopRunning() }
            self.worker.async {
                self.stopped = true
                self.exitIfDone()
            }
        }
        // Broken drivers and a parent that stopped draining its pipe are terminal.
        worker.asyncAfter(deadline:.now() + 1) { exit(1) }
    }

    private func exitIfDone() {
        if stopped && pipe.pending == 0 { exit(0) }
    }
}

#if POCKET_USE_SELF_TEST
// The test entry point constructs buffers in memory. It never creates a capture
// session, scans the USB bus, requests permission or loads an IOKit user client.
extension PocketWebcam {
    private static func syntheticPCM(rate: Double = 48000, channels: UInt32 = 1,
                                     samples: Int = 960) -> CMSampleBuffer {
        let format = AVAudioFormat(commonFormat:.pcmFormatInt16, sampleRate:rate,
                                   channels:channels, interleaved:true)!
        let count = samples * Int(channels) * 2
        var block: CMBlockBuffer?
        precondition(CMBlockBufferCreateWithMemoryBlock(allocator:nil, memoryBlock:nil, blockLength:count,
            blockAllocator:kCFAllocatorDefault, customBlockSource:nil, offsetToData:0, dataLength:count,
            flags:0, blockBufferOut:&block) == noErr)
        precondition(CMBlockBufferFillDataBytes(with:0, blockBuffer:block!, offsetIntoDestination:0,
                                               dataLength:count) == noErr)
        var sample: CMSampleBuffer?
        precondition(CMAudioSampleBufferCreateReadyWithPacketDescriptions(allocator:nil,
            dataBuffer:block!, formatDescription:format.formatDescription, sampleCount:samples,
            presentationTimeStamp:CMTime(value:900, timescale:1000), packetDescriptions:nil,
            sampleBufferOut:&sample) == noErr)
        return sample!
    }

    private static func syntheticFrame(_ pixelFormat: OSType, width: Int, height: Int)
        -> (jpeg: Data, grid: Data) {
        var image: CVPixelBuffer?
        precondition(CVPixelBufferCreate(nil,width,height,pixelFormat,nil,&image) == kCVReturnSuccess)
        let pixel = image!
        precondition(CVPixelBufferLockBaseAddress(pixel,[]) == kCVReturnSuccess)
        if CVPixelBufferIsPlanar(pixel) {
            for plane in 0..<CVPixelBufferGetPlaneCount(pixel) {
                let bytes = CVPixelBufferGetBytesPerRowOfPlane(pixel,plane) * CVPixelBufferGetHeightOfPlane(pixel,plane)
                memset(CVPixelBufferGetBaseAddressOfPlane(pixel,plane), 128, bytes)
            }
        } else {
            memset(CVPixelBufferGetBaseAddress(pixel), 255, CVPixelBufferGetBytesPerRow(pixel) * height)
        }
        CVPixelBufferUnlockBaseAddress(pixel,[])
        return WebcamSample.frame(pixel, context:CIContext())!
    }

    private static func webcamFixture(controls: [String], readbackFlag: String?) throws -> [[String:Any]] {
        let settings = WebcamSettings(["--pocket-use-webcam-v1","720p","30","audio"], readbackFlag:readbackFlag)!
        var stream = WebcamStream(settings, controls:controls, after:.zero)
        let frame = syntheticFrame(kCVPixelFormatType_32BGRA, width:1280, height:720)
        let pcm = WebcamSample.audio(syntheticPCM())!
        let early = try stream.frame(frame, width:1280, height:720, pts:.zero)
        precondition(early.isEmpty && !stream.ready && stream.missingSample == .audio)
        let firstAudio = try stream.camera(pcm)
        precondition(firstAudio == nil && !stream.ready && stream.missingSample == .format)
        let pts = CMTime(value:1001, timescale:1000)
        precondition(stream.fence.accept(pts, video:true))
        let events = try stream.frame(frame, width:1280, height:720, pts:pts)
        let audio = try stream.camera(pcm)!
        return events + [audio]
    }

    static func emitWebcamFixture() throws {
        for event in try webcamFixture(controls:WebcamAxis.allCases.map(\.rawValue), readbackFlag:readbackFlag) {
            try FileHandle.standardOutput.write(contentsOf:WebcamPipe.line(event))
        }
    }

    // The full media self-test runs with system video services available.
    static func webcamPlanarSelfTest() {
        for format in [kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                       kCVPixelFormatType_420YpCbCr8BiPlanarFullRange] {
            let sample = syntheticFrame(format, width:1920, height:1080)
            precondition(sample.grid == Data(repeating:128, count:144))
            precondition(sample.jpeg.starts(with:[255,216]) && sample.jpeg.count <= 1048576)
        }
    }

    static func webcamSelfTest() throws {
        let args = ["--pocket-use-webcam-v1","1080p","25","silent"]
        let profile = WebcamSettings(args)!
        precondition(!profile.readback && WebcamSettings(args, readbackFlag:"true")?.readback == false)
        precondition(!profile.audio && profile.fps == 25 && profile.accepts(width:1080,height:1920))
        precondition(profile.accepts(width:1920,height:1080) && !profile.accepts(width:1280,height:720))
        guard let profile4k = WebcamSettings(["--pocket-use-webcam-v1","4k","30","audio"]) else { fatalError() }
        precondition(profile4k.audio && profile4k.fps == 30 && profile4k.accepts(width:3840,height:2160))
        guard let profile24 = WebcamSettings(["--pocket-use-webcam-v1","1080p","24","silent"]) else { fatalError() }
        precondition(!profile24.audio && profile24.fps == 24 && profile24.accepts(width:1920,height:1080))
        precondition(WebcamSettings(["--pocket-use-webcam-v1","720p","24","silent"]) == nil)
        precondition(WebcamSettings(["--pocket-use-webcam-v1","4k","60","audio"]) == nil)
        precondition(WebcamSettings(["--pocket-use-webcam-v1","720p","60","silent"]) == nil)
        precondition(WebcamSettings(["--pocket-use-webcam-v1","720p","25","default"]) == nil)
        let profile30 = WebcamSettings(["--pocket-use-webcam-v1","720p","30","audio"])!
        let uvc = CMTime(value:333333,timescale:10000000)
        let ntsc = CMTime(value:1001,timescale:30000)
        precondition(profile30.interval(shortest:uvc,longest:uvc) == uvc)
        precondition(profile30.interval(shortest:ntsc,longest:ntsc) == nil)
        precondition(profile.interval(shortest:uvc,longest:uvc) == nil)
        for fps in [24,25,30] {
            var gate = WebcamStartup()
            let dt = 1.0 / Double(fps)
            for i in 0...7 {
                let t = Double(i) * dt
                precondition(!gate.accept(pts:t, arrival:t, fps:fps))
            }
            precondition(!gate.accept(pts:1, arrival:1, fps:fps))
            precondition(!gate.accept(pts:1+dt, arrival:1.001, fps:fps))
            let required = fps / 2
            for i in 1...required {
                let pts = 1 + Double(i + 1) * dt
                let arrival = 1.001 + Double(i) * dt
                precondition(gate.accept(pts:pts, arrival:arrival, fps:fps) == (i == required))
            }
        }
        func match(_ uid: String, usb: Bool = true, model: String = "") -> Bool {
            WebcamUSB.matchesVideo(location:0x11300000, uid:uid, model:model, usb:usb)
        }
        let model = "UVC Camera VendorID_\(0x2ca3) ProductID_35"
        precondition(match("0x113000002CA30023") && match("opaque", model:model))
        precondition(!match("0x113000002CA30020", model:model) && !match("0x113000002CA30023", usb:false))
        precondition(!match("0x114000002CA30023", model:model) && !match("DJIPocket3"))
        func audioMatch(_ uid: String, model: String = "USB:2CA3:0023", serial: String = "test") -> Bool {
            WebcamUSB.matchesAudio(uid:uid, model:model, vendor:"DJI", product:"DJIPocket3",
                                   serial:serial, interfaces:[3,4])
        }
        let inputID = "AppleUSBAudioEngine:DJI:DJIPocket3:test:4"
        precondition(audioMatch(inputID) && !audioMatch(inputID, model:"USB:2CA3:0020"))
        precondition(!audioMatch(inputID, serial:"other") && !audioMatch(inputID, serial:""))
        precondition(!audioMatch("AppleUSBAudioEngine:DJI:DJIPocket3:test:2"))
        precondition(!audioMatch("AppleUSBAudioEngine:DJI:DJIPocket3:test:4:4"))
        precondition(!audioMatch("DJIPocket3") && !audioMatch("BuiltInMicrophoneDevice"))
        func command(_ line: String) -> WebcamCommand? { WebcamCommand(Data(line.utf8)) }
        precondition(command(#"{"id":true,"op":"pause"}"#) == nil)
        precondition(command(#"{"id":0,"op":"stop"}"#) == nil)
        precondition(command(#"{"id":2147483648,"op":"resume"}"#) == nil)
        guard case .read = command(#"{"id":3,"op":"read"}"#)?.action else { preconditionFailure() }
        for line in [#"{"id":4,"op":"set","axis":"panTilt","pan":1}"#,
                     #"{"id":4,"op":"set","axis":"roll","value":true}"#,
                     #"{"id":4,"op":"set","axis":"zoom","value":120.0}"#,
                     #"{"id":4,"op":"set","axis":"zoom","value":100,"value":200}"#,
                     #"{"id":4,"op":"set","axis":"exposure","value":1}"#,
                     #"{"id":4,"op":"read","axis":"roll"}"#,
                     #"{"id":4,"op":"read","op":"read"}"#,
                     #"{"id":4,"op":"pause", }"#,
                     #"{"id":4,"op":"pause","extra":0}"#] {
            guard case .invalid = command(line)?.action else { preconditionFailure() }
        }
        let pan = command(#"{"id":1,"op":"set","axis":"panTilt","pan":-35,"tilt":90}"#)!
        guard case .set(.panTilt, [-35,90]) = pan.action else { preconditionFailure() }
        var writes = [[UInt8]]()
        var reads = [WebcamAxis]()
        func arcseconds(_ pan: Int32, _ tilt: Int32) -> [UInt8] {
            [pan,tilt].flatMap { withUnsafeBytes(of:$0.littleEndian) { Array($0) } }
        }
        var values: [WebcamAxis:[UInt8]] = [.panTilt:arcseconds(-360,-31680), .roll:[241,255], .zoom:[104,0]]
        func fakeTransfer(_ axis: WebcamAxis, _ op: UInt8, _ bytes: [UInt8]) -> [UInt8]? {
            switch op {
            case 0x86: return [3]
            case 0x81:
                precondition(bytes == [UInt8](repeating:0, count:axis.size))
                reads.append(axis)
                return values[axis]
            case 0x82: return axis.encode(axis == .panTilt ? [-35,-90] : [axis == .roll ? -15 : 100])
            case 0x83: return axis.encode(axis == .panTilt ? [215,90] : [axis == .roll ? 15 : 400])
            case 0x84: return axis == .panTilt ? axis.encode([1,1]) : [2,0]
            case 0x01: writes.append(bytes); return bytes
            default: preconditionFailure()
            }
        }
        let controls = WebcamControls(fakeTransfer)
        precondition(writes.isEmpty && controls.supported == ["panTilt","roll","zoom"])
        precondition(controls.read() == ["panArcsec":-360,"tiltArcsec":-31680,"roll":-15,"zoom":104])
        precondition(reads == [.panTilt,.roll,.zoom])
        values[.zoom] = nil
        precondition(controls.read() == nil)
        values[.zoom] = [100]
        precondition(controls.read() == nil)
        values[.zoom] = [100,0]
        values[.roll] = [16,0]
        precondition(controls.read() == nil)
        values[.roll] = [0,0]
        values[.panTilt] = arcseconds(774000,-324000)
        precondition(controls.read()?["panArcsec"] == 774000)
        values[.panTilt] = arcseconds(774001,-324000)
        precondition(controls.read() == nil)
        let zoomOnly = WebcamControls { axis, op, bytes in
            guard axis == .zoom else { return nil }
            if op == 0x83 { return [244,1] } // Driver advertises 500%, project limit is 400%.
            return fakeTransfer(axis, op, bytes)
        }
        reads.removeAll()
        precondition(zoomOnly.read() == ["zoom":100] && reads == [.zoom])
        values[.zoom] = [145,1]
        precondition(zoomOnly.read() == nil && writes.isEmpty)
        precondition(!controls.set(.panTilt,[-36,0]) && !controls.set(.panTilt,[0,91]))
        precondition(!controls.set(.panTilt,[216,-90]) && !controls.set(.roll,[17]))
        precondition(!controls.set(.zoom,[101]) && !controls.set(.zoom,[401]) && !controls.set(.zoom,[99]))
        precondition(controls.set(.panTilt,[215,-90]) && controls.set(.roll,[-15]) && controls.set(.zoom,[400]))
        precondition(writes.count == 3 && WebcamAxis.panTilt.decode(writes[0]) == [774000,-324000])
        precondition(writes[1] == [241,255] && writes[2] == [144,1])
        let readOnly = WebcamControls { _, _, _ in [1] }
        precondition(readOnly.supported.isEmpty && readOnly.read() == nil && !readOnly.set(.zoom,[300]))
        var queue = WebcamOutput()
        precondition(!queue.append(Data(count:2097153), media:true))
        precondition(queue.append(Data([1,2,3]), media:true))
        precondition(queue.append(Data([4,5]), media:true))
        precondition(queue.append(Data([6]), media:false))
        queue.sent(1)
        queue.revoke()
        precondition(queue.pending == 3 && queue.head == Data([2,3]))
        queue.sent(2)
        precondition(queue.head == Data([6]))
        queue.sent(1)
        precondition(queue.pending == 0 && queue.head == nil)
        var fence = WebcamFence(after:.zero)
        let before = CMTime(value:10,timescale:1), pause = CMTime(value:11,timescale:1)
        let resume = CMTime(value:13,timescale:1), after = CMTime(value:14,timescale:1)
        precondition(fence.accept(before, video:true))
        precondition(!fence.accept(before, video:true))
        precondition(fence.toggle(pause:true, now:pause))
        precondition(!fence.toggle(pause:true, now:pause) && fence.generation == 1)
        precondition(!fence.accept(after, video:false))
        precondition(!fence.toggle(pause:false, now:.invalid))
        precondition(fence.toggle(pause:false, now:resume))
        precondition(!fence.accept(pause, video:true))
        precondition(!fence.accept(resume, video:false))
        precondition(!fence.accept(.invalid, video:true))
        precondition(fence.accept(after, video:true))
        precondition(fence.accept(after, video:false) && fence.generation == 2)
        precondition(WebcamSample.audio(syntheticPCM(rate:44100)) == nil)
        precondition(WebcamSample.audio(syntheticPCM(channels:2))?.pcm.count == 3840)
        precondition(WebcamSample.audio(syntheticPCM(samples:96001)) == nil)
        let fixture = try webcamFixture(controls:[], readbackFlag:"1")
        precondition(fixture[0]["readback"] == nil)
        precondition(fixture.compactMap { $0["event"] as? String } == ["ready","frame","camera"])
        precondition(Data(base64Encoded:fixture[1]["lumaGrid"] as! String)?.count == 144)
        precondition(Data(base64Encoded:fixture[2]["pcm"] as! String)?.count == 1920)
        let portrait = syntheticFrame(kCVPixelFormatType_32BGRA, width:1080,height:1920)
        precondition(portrait.grid == Data(repeating:255,count:144))
        precondition(portrait.jpeg.starts(with:[255,216]) && portrait.jpeg.count <= 1048576)
        var legacy = WebcamStream(profile, controls:controls.supported, after:.zero)
        let base = try legacy.frame(portrait, width:1080, height:1920, pts:after)
        precondition(base[0].count == 7 && base[0]["readback"] == nil)
        precondition(base[0]["controls"] as? [String] == controls.supported && base[1]["event"] as? String == "frame")
        let extended = WebcamSettings(args, readbackFlag:"1")!
        var silent = WebcamStream(extended, controls:controls.supported, after:.zero)
        let events = try silent.frame(portrait, width:1080, height:1920, pts:after)
        precondition(events.count == 2 && events[0]["audio"] as? Bool == false)
        precondition(events[0].count == 8 && events[0]["readback"] as? Bool == true && events[0]["protocol"] as? Int == 1)
        do {
            _ = try silent.frame(portrait, width:1920, height:1080, pts:after)
            preconditionFailure()
        } catch WebcamFault.format {}
    }
}
#endif
#endif
