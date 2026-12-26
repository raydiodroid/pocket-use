import Foundation

enum RTMPFault: Error { case incomplete, malformed, limit, timeout }
enum PocketRtmpFailure: String, PocketCodedFailure {
    case handshake = "RTMP_HANDSHAKE", command = "RTMP_COMMAND", media = "RTMP_MEDIA"
    case timeout = "RTMP_TIMEOUT", disconnected = "RTMP_DISCONNECTED", pipe = "RTMP_PIPE", bind = "RTMP_BIND"
    var wireCode: String { rawValue }
}

// A shared, bounded demux for both the publisher and the decoder. Enhanced
// CodedFrames carries signed CTS after FourCC, CodedFramesX carries none.
struct PocketVideoTag {
    let hevc: Bool
    let packet: UInt8
    let payloadOffset: Int
    let compositionMs: Int
    let keyframe: Bool

    init(_ body: [UInt8]) throws {
        guard body.count >= 5 else { throw RTMPFault.malformed }
        let enhanced = body[0] & 0x80 != 0
        keyframe = (body[0] >> 4) & 7 == 1
        let type: UInt8
        let cts: Int?
        if enhanced {
            guard body[1...4].elementsEqual("hvc1".utf8) else { throw RTMPFault.malformed }
            hevc = true
            type = body[0] & 15
            guard type <= 3 else { throw RTMPFault.malformed }
            packet = type == 3 ? 1 : type
            cts = type == 1 ? 5 : nil
            payloadOffset = type == 1 ? 8 : 5
        } else {
            let codec = body[0] & 15
            guard codec == 7 || codec == 12, body[1] <= 2 else { throw RTMPFault.malformed }
            hevc = codec == 12
            type = body[1]
            packet = type
            cts = type == 1 ? 2 : nil
            payloadOffset = 5
        }
        guard packet == 2 ? body.count == payloadOffset : body.count > payloadOffset else { throw RTMPFault.malformed }
        if let cts {
            let raw = word(body, cts, 3)
            compositionMs = raw >= 0x800000 ? raw - 0x1000000 : raw
        } else { compositionMs = 0 }
    }
}

struct PocketHEVCConfig {
    let nalLength: Int
    let parameterSets: [NSData]

    static func nalType(_ bytes: [UInt8], _ offset: Int, _ size: Int) throws -> Int {
        guard size >= 2, offset >= 0, offset <= bytes.count - size, bytes[offset] & 0x80 == 0,
              bytes[offset+1] & 7 != 0 else { throw RTMPFault.malformed }
        return Int((bytes[offset] >> 1) & 63)
    }

    static func isKeyframe(_ type: Int) -> Bool { type == 19 || type == 20 || type == 21 }

    init(_ bytes: [UInt8]) throws {
        guard bytes.count >= 23, bytes.count <= 262144, bytes[0] == 1 else { throw RTMPFault.malformed }
        nalLength = Int(bytes[21] & 3) + 1
        guard nalLength != 3, bytes[22] <= 64 else { throw RTMPFault.malformed }
        var offset = 23, total = 0
        var groups = [[NSData]](repeating:[], count:3)
        for _ in 0..<Int(bytes[22]) {
            guard offset + 3 <= bytes.count, bytes[offset] & 0x40 == 0 else { throw RTMPFault.malformed }
            let type = Int(bytes[offset] & 63)
            let count = word(bytes,offset + 1,2)
            offset += 3
            total += count
            guard total <= 128 else { throw RTMPFault.limit }
            for _ in 0..<count {
                guard offset + 2 <= bytes.count else { throw RTMPFault.malformed }
                let size = word(bytes,offset,2)
                offset += 2
                guard size > 2, try Self.nalType(bytes,offset,size) == type else { throw RTMPFault.malformed }
                if (32...34).contains(type) {
                    groups[type-32].append(Data(bytes[offset..<(offset+size)]) as NSData)
                }
                offset += size
            }
        }
        guard offset == bytes.count, groups.allSatisfy({ !$0.isEmpty }) else { throw RTMPFault.malformed }
        parameterSets = groups.flatMap { $0 }
    }
}

#if OPENPOCKET_SELF_TEST && os(macOS)
func testRound6Rtmp() throws {
    func packet(_ type: Int, _ stream: Int, _ payload: [UInt8]) -> Data {
        var bytes = [UInt8(3),0,0,0] + be(payload.count,3) + [UInt8(type)] + be(stream,4).reversed()
        for start in stride(from:0,to:payload.count,by:128) {
            if start != 0 { bytes.append(0xc3) }
            bytes += payload[start..<min(start+128,payload.count)]
        }
        return Data(bytes)
    }
    func client(_ challenge: (inout Data)->Void = { _ in }) throws -> RTMPPublisher {
        var s1 = Data()
        let transport = RTMPPublisher(send:{ if $0.count == 3073 { s1 = $0.subdata(in:1..<1537) } },
                                      media:{ _,_,_ in })
        try transport.feed(Data([3])+Data(repeating:0,count:1536))
        s1.replaceSubrange(4..<8,with:[1,2,3,4])
        challenge(&s1)
        do { try transport.feed(s1) } catch { throw transport.diagnostic(error) }
        return transport
    }
    for offset in [0,8,1535] {
        do { _ = try client { $0[offset] ^= 1 }; preconditionFailure() }
        catch PocketRtmpFailure.handshake {}
    }
    func command(_ name: String, _ object: [UInt8], _ extra: [AMF] = [], stream: Int = 0) -> Data {
        packet(20,stream, AMF.string(name).bytes + AMF.number(1).bytes + object + extra.flatMap { $0.bytes })
    }
    func property(_ key: String, _ bytes: [UInt8]) -> [UInt8] { be(key.utf8.count,2) + key.utf8 + bytes }
    let app = property("app",AMF.string("live/").bytes), tcURL = property("tcUrl",AMF.string("rtmp://fixture.invalid/live/").bytes)
    let hints = property("hints",AMF.array([.string("note"),.null]).bytes)
    let fields = [UInt8(8),0,0,0,99] + app + tcURL + tcURL + hints + property("extra",[6]) + [0,0,9]
    var config = [UInt8](repeating:0, count:23)
    config[0] = 1; config[21] = 3; config[22] = 3
    for type: UInt8 in [34, 32, 33] {
        config += [0x80 | type, 0, 1, 0, 3, type << 1, 1, 0x80]
    }
    let fourCC = Array("hvc1".utf8)
    let sequence = [UInt8(0x90)] + fourCC + config
    let frame: [UInt8] = [0,0,0,3,0x26,1,0x80]
    let coded = [UInt8(0x91)] + fourCC + [0xff,0xff,0xfe] + frame
    let codedX = [UInt8(0x93)] + fourCC + frame
    let legacy = [UInt8(0x1c),1,0,0,2] + frame
    let parsed = try PocketHEVCConfig(config)
    precondition(parsed.nalLength == 4 && parsed.parameterSets.map { ($0 as Data).first! >> 1 } == [32,33,34])
    for n: UInt8 in [1,2,4] {
        var variant = config; variant[21] = n-1
        let sizes = try PocketHEVCConfig(variant)
        precondition(sizes.nalLength == Int(n))
    }
    for (body, packet, skip, delta) in [(sequence,0,5,0),(coded,1,8,-2),(codedX,1,5,0),(legacy,1,5,2)] {
        let tag = try PocketVideoTag(body)
        precondition(tag.hevc && Int(tag.packet) == packet && tag.payloadOffset == skip && tag.compositionMs == delta)
    }
    for type in 0...63 {
        let nal = try PocketHEVCConfig.nalType([UInt8(type << 1),1],0,2)
        precondition(PocketHEVCConfig.isKeyframe(nal) == (19...21).contains(type))
    }
    for length in 0..<config.count {
        precondition((try? PocketHEVCConfig(Array(config.prefix(length)))) == nil)
    }
    for (index, value) in [(0,0),(21,2),(22,2),(23,0xe2),(24,255),(27,254),(28,64),(29,0)] {
        var bad = config; bad[index] = UInt8(value)
        precondition((try? PocketHEVCConfig(bad)) == nil)
    }
    for body in [Array(coded.prefix(7)),[0x90,0,0,0,0,0],[0x94]+fourCC+[0],[0x1c,3,0,0,0]] {
        precondition((try? PocketVideoTag(body)) == nil)
    }
    for options: [AMF] in [[.string("pocket")],[.string("pocket"),.null],[.string("pocket?mode=test"),.string("live")]] {
        let transport = try client()
        try transport.feed(command("connect",fields))
        try transport.feed(command("createStream",[5]))
        try transport.feed(command("publish",[5],options,stream:1))
        precondition(transport.published)
        for body in [sequence, coded, codedX, legacy, [0x17,1,0,0,0,1]] {
            try transport.feed(packet(9,1,body))
        }
        try transport.feed(packet(4,0,[0,3,0,0,0,1,0,0,0,10]))  // SetBufferLength
        try transport.feed(packet(4,0,[0,6,0,0,0,32]))            // PingRequest
        try transport.feed(packet(18,1,[AMF.string("@setDataFrame"),.string("onMetaData"),.object([:])].flatMap { $0.bytes }))
    }
    let wrongApp = [UInt8(3)] + app + property("app",AMF.string("other").bytes) + [0,0,9]
    let bad = try client()
    do { try bad.feed(command("connect",wrongApp)); preconditionFailure() }
    catch { precondition(bad.diagnostic(error) == .command) }
    for options: [AMF] in [[.string("pocket/other?mode=test")],[.string("pocket#x")],[.string("pocket"),.string("record")]] {
        let transport = try client()
        try transport.feed(command("connect",fields))
        try transport.feed(command("createStream",[5]))
        do { try transport.feed(command("publish",[5],options,stream:1)); preconditionFailure() }
        catch { precondition(transport.diagnostic(error) == .command && !transport.published) }
    }
}
#endif
private struct Cursor {
    let data: [UInt8]
    var offset = 0
    mutating func take(_ n: Int) throws -> ArraySlice<UInt8> {
        guard n >= 0, n <= data.count-offset else { throw RTMPFault.incomplete }
        let start = offset
        offset += n
        return data[start..<offset]
    }
    mutating func number(_ n: Int, little: Bool = false) throws -> Int {
        let b = try take(n)
        if little { return b.reversed().reduce(0) { ($0 << 8) | Int($1) } }
        return b.reduce(0) { ($0 << 8) | Int($1) }
    }
    mutating func string(_ n: Int) throws -> String {
        guard let s = String(bytes: try take(n), encoding: .utf8) else { throw RTMPFault.malformed }
        return s
    }
}
private func be(_ value: Int, _ width: Int) -> [UInt8] {
    (0..<width).reversed().map { UInt8(truncatingIfNeeded: value >> ($0 * 8)) }
}
private indirect enum AMF {
    case null, number(Double), string(String), object([String: AMF]), array([AMF]), bool(Bool)
    static func read(_ c: inout Cursor, _ depth: Int, _ count: inout Int) throws -> AMF {
        count += 1
        guard count <= 512, depth <= 8 else { throw RTMPFault.limit }
        let tag = try c.number(1)
        switch tag {
        case 0: return .number(Double(bitPattern:try c.take(8).reduce(UInt64(0)) { ($0 << 8) | UInt64($1) }))
        case 1: return .bool(try c.number(1) != 0)
        case 5,6: return .null
        case 2,12:
            let n = try c.number(tag == 2 ? 2 : 4)
            return .string(try c.string(n))
        case 3,8:
            if tag == 8 { _ = try c.take(4) }
            var fields = [String: AMF]()
            while true {
                let n = try c.number(2)
                if n == 0 {
                    guard try c.number(1) == 9 else { throw RTMPFault.malformed }
                    return .object(fields)
                }
                let key = try c.string(n)
                let value = try read(&c, depth+1, &count)
                // Only "app" affects routing. Reject ambiguous routing fields, ignore repeated advisory metadata.
                if fields[key] != nil && key == "app" { throw RTMPFault.malformed }
                fields[key] = value
            }
        case 10:
            let n = try c.number(4)
            guard n <= 512 else { throw RTMPFault.limit }
            var a = [AMF]()
            for _ in 0..<n { a.append(try read(&c,depth+1,&count)) }
            return .array(a)
        default: throw RTMPFault.malformed
        }
    }
    var bytes: [UInt8] {
        switch self {
        case .null: return [5]
        case let .bool(b): return [1,b ? 1 : 0]
        case let .number(d): return [0] + be(Int(bitPattern:UInt(d.bitPattern)),8)
        case let .string(s): return [2] + be(s.utf8.count,2) + s.utf8
        case let .object(o):
            var b = [UInt8(3)]
            for key in o.keys.sorted() { b += be(key.utf8.count,2); b += key.utf8; b += o[key]!.bytes }
            return b + [0,0,9]
        case let .array(a): return [10] + be(a.count,4) + a.flatMap { $0.bytes }
        }
    }
    var text: String? { if case let .string(s) = self { return s }; return nil }
    var livePublishMode: Bool {
        if case .null = self { return true }
        return text == "live"
    }
}
private struct Header {
    let time: Int, delta: Int, length: Int, kind: Int, stream: Int, extended: Bool
}
private final class Channel {
    var header: Header, payload = [UInt8](), began: TimeInterval = 0
    init(_ h: Header) { header = h }
}

/// Single-publisher simple RTMP v3. Protocol limits mirror bridges/windows/rtmp_receiver.py.
final class RTMPPublisher {
    private let send: (Data) -> Void, media: (Int,Int,[UInt8]) throws -> Void
    private let didPublish: () -> Void
    private let began = (PocketClock.now() / 1000)
    private var activity = (PocketClock.now() / 1000)
    private var buffer = [UInt8](), challenge = [UInt8](), channels = [Int:Channel]()
    private var phase = 0, inputSize = 128, outputSize = 128, total = 0, acked = 0, window = 262144, held = 0
    private var connected = false, created = false
    private(set) var published = false, done = false
    init(send: @escaping (Data)->Void, didPublish: @escaping () -> Void = {},
         media: @escaping (Int,Int,[UInt8]) throws ->Void) {
        self.send = send; self.media = media; self.didPublish = didPublish
    }
    func diagnostic(_ error: Error) -> PocketRtmpFailure {
        if let failure = error as? PocketRtmpFailure { return failure }
        if case RTMPFault.timeout = error { return .timeout }
        if phase < 2 { return .handshake }
        return published ? .media : .command
    }
    func checkTimeout() throws {
        let now = (PocketClock.now() / 1000)
        if !done && ((!published && now-began > 15) || now-activity > 12 ||
            channels.values.contains { !$0.payload.isEmpty && now-$0.began > 12 }) { throw RTMPFault.timeout }
    }
    func feed(_ data: Data) throws {
        guard !done else { return }
        try checkTimeout()
        guard data.count <= 8*1024*1024-buffer.count-held else { throw RTMPFault.limit }
        if !data.isEmpty { activity = (PocketClock.now() / 1000) }
        buffer.append(contentsOf:data); total += data.count
        var c = Cursor(data:buffer), consumed = 0
        while c.offset < buffer.count && !done {
            do {
                if phase < 2 { try handshake(&c) } else { try chunk(&c) }
                consumed = c.offset
            } catch RTMPFault.incomplete { break }
        }
        if consumed > 0 { buffer.removeFirst(consumed) }
        if phase == 2 && total-acked >= window { message(3,be(total,4)); acked = total }
    }
    private func handshake(_ c: inout Cursor) throws {
        if phase == 0 {
            guard try c.number(1) == 3 else { throw RTMPFault.malformed }
            let c1 = try c.take(1536), clock = be(Int(activity*1000),4)
            var rng = SystemRandomNumberGenerator()
            challenge = clock + [0,0,0,0] + (0..<1528).map { _ in UInt8.random(in:0...255,using:&rng) }
            var out = [UInt8(3)] + challenge
            out += c1.prefix(4); out += clock; out += c1.dropFirst(8)
            phase = 1; send(Data(out)); return
        }
        // Simple v3 mirrors Gate 0: time2 is client-written, only time and the random block echo S1.
        let c2 = try c.take(1536)
        guard c2.prefix(4).elementsEqual(challenge.prefix(4)), c2.dropFirst(8).elementsEqual(challenge.dropFirst(8)) else { throw RTMPFault.malformed }
        phase = 2; challenge = []
    }
    private func chunk(_ c: inout Cursor) throws {
        let first = try c.number(1), fmt = first >> 6
        var id = first & 63
        if id < 2 { id = 64 + (try c.number(id == 0 ? 1 : 2,little:true)) }
        let prior = channels[id], prev = prior?.header, partial = !(prior?.payload.isEmpty ?? true)
        guard (fmt == 0 || prev != nil), (!partial || fmt == 3) else { throw RTMPFault.malformed }
        let h: Header
        if fmt == 3, let p = prev {
            if p.extended { _ = try c.take(4) }
            h = Header(time:partial ? p.time : ((p.time+p.delta)&0xffffffff),delta:p.delta,length:p.length,kind:p.kind,stream:p.stream,extended:p.extended)
        } else {
            var stamp = try c.number(3)
            let size = fmt <= 1 ? try c.number(3) : prev!.length
            let kind = fmt <= 1 ? try c.number(1) : prev!.kind
            let stream = fmt == 0 ? try c.number(4,little:true) : prev!.stream
            let ext = stamp == 0xffffff
            if ext { stamp = try c.number(4) }
            h = Header(time:fmt == 0 ? stamp : ((prev!.time+stamp)&0xffffffff),delta:stamp,length:size,kind:kind,stream:stream,extended:ext)
        }
        guard h.length <= 4*1024*1024, prior != nil || channels.count < 32 else { throw RTMPFault.limit }
        let piece = try c.take(min(inputSize,h.length-(prior?.payload.count ?? 0)))
        let ch = prior ?? Channel(h)
        if prior == nil { channels[id] = ch }
        if !partial { ch.began = activity }
        ch.header = h; ch.payload.append(contentsOf:piece); held += piece.count
        if ch.payload.count == h.length {
            let body = ch.payload; ch.payload = []; held -= body.count
            do { try handle(h,body) } catch RTMPFault.incomplete { throw RTMPFault.malformed }
        }
    }
    private func message(_ kind:Int,_ body:[UInt8],stream:Int=0,channel:Int=2) {
        var b = [UInt8(channel),0,0,0] + be(body.count,3) + [UInt8(kind)]
        b += be(stream,4).reversed()
        for start in stride(from:0,to:body.count,by:outputSize) {
            if start > 0 { b.append(UInt8(0xc0|channel)) }
            b += body[start..<min(body.count,start+outputSize)]
        }
        send(Data(b))
    }
    private func reply(_ args:[AMF],stream:Int=0) { message(20,args.flatMap { $0.bytes },stream:stream,channel:3) }
    private func command(_ h: Header,_ body:[UInt8]) throws {
        guard body.count <= 32768 else { throw RTMPFault.limit }
        var c = Cursor(data:body), count = 0, a = [AMF]()
        while c.offset < body.count { a.append(try .read(&c,0,&count)) }
        guard a.count >= 3, let name = a[0].text, case let .number(tid) = a[1], tid.isFinite else { throw RTMPFault.malformed }
        if name == "connect" {
            guard !connected,h.stream == 0,case let .object(o) = a[2],let app = o["app"]?.text,
                  app == "live" || app == "live/" else { throw RTMPFault.malformed }
            message(5,be(262144,4)); message(6,be(262144,4)+[2]); message(1,be(4096,4)); outputSize = 4096
            reply([.string("_result"),.number(tid),.object(["fmsVer":.string("FMS/3,5,7,7009"),"capabilities":.number(31)]),
                   .object(["level":.string("status"),"code":.string("NetConnection.Connect.Success"),"objectEncoding":.number(0)])])
            connected = true; return
        }
        guard connected else { throw RTMPFault.malformed }
        switch name {
        case "releaseStream","FCPublish","getStreamLength":
            guard h.stream == 0 else { throw RTMPFault.malformed }
            reply([.string("_result"),.number(tid),.null,name == "getStreamLength" ? .number(0) : .null])
        case "createStream":
            guard !created,h.stream == 0 else { throw RTMPFault.malformed }
            created = true; reply([.string("_result"),.number(tid),.null,.number(1)])
        case "publish":
            guard created,!published,h.stream == 1,(4...5).contains(a.count),let name = a[3].text,
                  name.utf8.count <= 1024, !name.unicodeScalars.contains(where:{ CharacterSet.controlCharacters.contains($0) || $0 == "#" }),
                  name.split(separator:"?", maxSplits:1, omittingEmptySubsequences:false).first == "pocket",
                  a.count == 4 || a[4].livePublishMode else { throw RTMPFault.malformed }
            published = true; didPublish(); message(4,[0,0,0,0,0,1]); reply([.string("onStatus"),.number(0),.null,
                .object(["level":.string("status"),"code":.string("NetStream.Publish.Start")])],stream:1)
        case "closeStream","FCUnpublish","deleteStream": if published { done = true }
        default: break
        }
    }
    private func handle(_ h:Header,_ body:[UInt8]) throws {
        var c = Cursor(data:body)
        if (1...6).contains(h.kind) && h.stream != 0 { throw RTMPFault.malformed }
        switch h.kind {
        case 1,5:
            guard body.count == 4 else { throw RTMPFault.malformed }
            let n = try c.number(4)
            if h.kind == 1 { guard (1...65536).contains(n) else { throw RTMPFault.limit }; inputSize = n }
            else { guard n > 0 else { throw RTMPFault.malformed }; window = min(262144,n) }
        case 2:
            guard body.count == 4 else { throw RTMPFault.malformed }
            held -= channels.removeValue(forKey:try c.number(4))?.payload.count ?? 0
        case 3: guard body.count == 4 else { throw RTMPFault.malformed }
        case 4:
            if try c.number(2) == 6 { guard body.count == 6 else { throw RTMPFault.malformed }; message(4,[0,7]+body.dropFirst(2)) }
        case 6: guard body.count == 5 else { throw RTMPFault.malformed }
        case 17: guard body.first == 0 else { throw RTMPFault.malformed }; try command(h,Array(body.dropFirst()))
        case 20: try command(h,body)
        case 8,9:
            guard published, h.stream == 1 else { throw RTMPFault.malformed }
            if h.kind == 8 {
                guard body.count >= 2, body[0] >> 4 == 10 else { throw RTMPFault.malformed }
            } else { _ = try PocketVideoTag(body) }
            try media(h.kind,h.time,body)
        default: break
        }
    }
}

