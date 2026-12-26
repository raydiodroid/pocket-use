import Foundation
import Darwin

// IPC failures carry only enumerated codes. In particular, NSError descriptions can contain user input.
protocol PocketCodedFailure: Error { var wireCode: String { get } }
enum BridgeFault: Error, PocketCodedFailure {
    case rejected, unavailable, closed
    var wireCode: String { self == .rejected ? "NATIVE_REJECTED" : "NATIVE_UNAVAILABLE" }
}
enum PocketBLEFault: String, PocketCodedFailure {
    case unauthorized = "BLE_UNAUTHORIZED", unavailable = "BLE_UNAVAILABLE"
    case scanTimeout = "BLE_SCAN_TIMEOUT", connectTimeout = "BLE_CONNECT_TIMEOUT", connect = "BLE_CONNECT_FAILED"
    case service = "BLE_SERVICE_MISSING", characteristics = "BLE_CHARACTERISTICS_MISSING", notify = "BLE_NOTIFY_FAILED"
    case armUnsupported = "BLE_ARM_UNSUPPORTED", arm = "BLE_ARM_FAILED"
    case writeUnsupported = "BLE_WRITE_UNSUPPORTED", write = "BLE_WRITE_FAILED", disconnected = "BLE_DISCONNECTED"
    var wireCode: String { rawValue }
}

// A direct session has a fixed device, subnet and port. The empty legacy form is AP-only.
func checkedDirectPeer(_ args:[String:Any], local:String, usb:Bool) -> String? {
    let peer = usb ? "192.168.42.2" : "192.168.2.1"
    let prefix = usb ? "192.168.42." : "192.168.2."
    guard (!usb && args.isEmpty) || (args.count == 1 && args["peer"] as? String == peer),
          local.hasPrefix(prefix), local != peer,
          let host = UInt8(local.dropFirst(prefix.count)), host > 0, host < 255,
          local == prefix + String(host) else { return nil }
    return peer
}

func checkedBLEWrite(_ encoded: Any?, receiverAddress: String?) -> Data? {
    guard let address = receiverAddress, let text = encoded as? String, text.utf8.count <= 1364,
          let data = Data(base64Encoded:text), let frame = Frame(Array(data)),
          allowed(frame,receiverAddress:address) else { return nil }
    return data
}

/// A single validated FFF5 frame. A callback can resume at the next byte only.
struct PocketATTWrite {
    let withResponse: Bool
    let mtu: Int
    let bytes: Int
    private(set) var chunks = 0
    private let frame: Data
    private var offset = 0, outstanding = 0
    var complete: Bool { offset == frame.count && outstanding == 0 }

    init?(frame: Data, mtu: Int, withResponse: Bool) {
        guard (1...1023).contains(frame.count), mtu > 0 else { return nil }
        self.frame = frame; self.bytes = frame.count; self.mtu = min(mtu,frame.count); self.withResponse = withResponse
    }
    mutating func next(hasCredit: Bool) -> Data? {
        guard offset < frame.count, outstanding == 0, withResponse || hasCredit else { return nil }
        let count = min(mtu,frame.count-offset), start = frame.startIndex+offset
        chunks += 1
        if withResponse { outstanding = count } else { offset += count }
        return frame.subdata(in:start..<start+count)
    }
    mutating func acknowledge() -> Bool {
        guard withResponse, outstanding > 0 else { return false }
        offset += outstanding; outstanding = 0; return true
    }
}

enum PocketNotifyDecision {
    case ready, ignore, fail
    static func result(required:Bool, notifying:Bool, succeeded:Bool) -> Self {
        guard required else { return .ignore }
        return notifying && succeeded ? .ready : .fail
    }
}
func checksum(_ bytes: ArraySlice<UInt8>, initial: UInt16, polynomial: UInt16) -> UInt16 {
    var value = initial
    for byte in bytes {
        value ^= UInt16(byte)
        for _ in 0..<8 {
            value = value & 1 == 0 ? value >> 1 : (value >> 1) ^ polynomial
        }
    }
    return value
}

func u16(_ bytes: [UInt8], at i: Int) -> Int {
    Int(bytes[i]) | Int(bytes[i + 1]) << 8
}

struct Frame {
    let bytes: [UInt8]
    init?(_ raw: [UInt8]) {
        guard (13...1023).contains(raw.count), raw[0] == 0x55,
              u16(raw, at: 1) == raw.count | 0x400,
              checksum(raw[0..<3], initial: 0x77, polynomial: 0x8c) == UInt16(raw[3]),
              checksum(raw[0..<raw.count-2], initial: 0x3692, polynomial: 0x8408)
                == UInt16(u16(raw, at: raw.count - 2)) else { return nil }
        bytes = raw
    }
    var sender: UInt8 { bytes[4] }
    var receiver: UInt8 { bytes[5] }
    var seq: Int { u16(bytes, at: 6) }
    var flags: UInt8 { bytes[8] }
    var coordinate: Int { Int(bytes[9]) << 8 | Int(bytes[10]) }
    var body: [UInt8] { Array(bytes[11..<bytes.count-2]) }
}


let wake: [UInt8] = [4, 0]
let register: [UInt8] = Array("APP".utf8) + [UInt8](repeating: 0, count: 5) + [2]
    + [UInt8](repeating: 0, count: 8) + [2, 8] + [UInt8](repeating: 0, count: 11)
let pairPayload = [UInt8(14)] + Array("dsh-openpocket".utf8) + [4] + Array("osmo".utf8)
let appPresencePayload: [UInt8] = [0x17, 0x00, 0x46, 0x23, 0x7c, 0x41, 0x50, 0x50, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02]
let appIdentityReply: [UInt8] = [0] + Array("APP".utf8) + [UInt8](repeating: 0, count: 37) + [2]
    + [UInt8](repeating: 0, count: 8) + [2, 8] + [UInt8](repeating: 0, count: 10)

func validProfile(_ p: [UInt8]) -> Bool {
    guard p.count >= 15, p[0] == 0, u16(p, at: 1) == p.count - 3,
          [0x47, 0x04, 0x0a].contains(p[3]), (1000...20000).contains(u16(p, at: 4)),
          (2...3).contains(p[6]), (0...1).contains(p[7]), (2...3).contains(p[8]), p[9] == 0, p[10] == 0, p[11] == 0,
          u16(p, at: 12) == p.count - 14,
          let url = String(bytes: p[14...], encoding: .ascii),
          url.hasPrefix("rtmp://"), url.hasSuffix(":1935/live/pocket") else { return false }
    let address = url.dropFirst(7).dropLast(":1935/live/pocket".count)
    let parts = address.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 4 else { return false }
    let ip = parts.compactMap { UInt8($0) }
    guard ip.count == 4, parts.map(String.init) == ip.map(String.init) else { return false }
    return ip[0] == 10 || (ip[0] == 192 && ip[1] == 168) || (ip[0] == 172 && (16...31).contains(ip[1]))
}

func allowed(_ f: Frame, receiverAddress: String) -> Bool {
    guard f.sender == 2 else { return false }
    let p = f.body
    do {
        if f.coordinate == 0x0746 { return f.receiver == 7 && f.flags == 0xc0 && p == [0] }
        if f.coordinate == 0x0081 && f.flags == 0xc0 { return f.receiver == 0x48 && p == appIdentityReply }
        guard f.flags == 0x40 else { return false }
        switch (f.receiver, f.coordinate) {
        case (0xf0, 0x002b): return p == wake
        case (0x48, 0x0081): return p == register
        case (7, 0x0745): return p == pairPayload
        case (8, 0x02e1): return p == [0x1a] || p == [1]
        case (8, 0x028e): return p == [1,1,0x1a,0,1,0] || p == [1,1,0x1a,0,1,1]
        case (8, 0x0878): return validProfile(p) && String(bytes:p.dropFirst(14),encoding:.ascii) == "rtmp://"+receiverAddress+":1935/live/pocket"
        case (7, 0x0747):
            guard let ssidLength = p.first, (1...32).contains(ssidLength) else { return false }
            let index = Int(ssidLength) + 1
            return p.count > index && p.count == index + 1 + Int(p[index])
        case (1, 0x0001), (4, 0x0001), (7, 0x0719), (7, 0x0707), (7, 0x070e): return p.isEmpty
        case (7, 0x0748): return p == [0]
        case (0x28, 0x0088): return p == appPresencePayload
        case (8, 0x0879): return p == [0]
        case (1, 0x0201): return p == [1]
        case (1, 0x0202): return p == [0] || p == [1]
        case (1, 0x0212): return p == [0, 1] || p == [0, 3]
        case (1, 0x021e): return p == [1,0] || p == [4,0]
        case (1, 0x0224): return p.count == 1 && (p[0] == 1 || p[0] == 2)
        case (1, 0x0228):
            guard p.count == 7, p[0] == 1, p[3] == 0, p[4] == 0, p[5] == 0, p[6] == 0x40 else { return false }
            let code = u16(p, at: 1)
            let denom = code & 0x7fff
            return (code & 0x8000) != 0 ? (30...8000).contains(denom) : [1, 2, 4, 8].contains(code)
        case (1, 0x0229), (1, 0x022b), (1, 0x0269), (1, 0x02a0): return p.isEmpty
        case (1, 0x022a): return p.count == 1 && (p[0] == 0 || (2...9).contains(p[0]))
        case (1, 0x022c):
            if p == [0,0,0,0,0] { return true }
            guard p.count == 5, p[0] == 6, p[3] == 0, p[4] == 0 else { return false }
            return (20...100).contains(u16(p, at: 1))
        case (1, 0x022e): return p.count == 1 && (7...25).contains(p[0])
        case (1, 0x0242): return p.count == 1 && [0x00, 0x3c, 0x3d].contains(p[0])
        case (1, 0x0246): return p.count == 1 && (0...2).contains(p[0])
        case (1, 0x024a): return p.count == 6 && p[0] == 0 && p[1] == 1 && [0, 3, 5, 7].contains(p[2]) && p[3] == 0 && p[4] == 0 && p[5] == 0
        case (1, 0x0268): return p.count == 1 && (p[0] == 0 || p[0] == 1)
        case (1, 0x028e):
            if p == [0, 1, 0x0f, 0] || p == [0, 1, 0x3b, 0] { return true }
            if p.count == 6 && p[0] == 1 && p[1] == 1 && p[2] == 0x0f && p[3] == 0 && p[4] == 1 && (1...7).contains(p[5]) { return true }
            if p.count == 7 && p[0] == 1 && p[1] == 1 && p[2] == 0x3b && p[3] == 0 && p[4] == 2 && p[5] == 1 && (p[6] == 0 || p[6] == 1) { return true }
            return false
        case (1, 0x02a5): return p == [0]
        case (1, 0x02a6):
            guard p.count == 21, p[1] == 0, p[2] == 0 else { return false }
            func f32(_ o: Int) -> Float {
                let bits = UInt32(p[o]) | (UInt32(p[o+1]) << 8) | (UInt32(p[o+2]) << 16) | (UInt32(p[o+3]) << 24)
                return Float(bitPattern: bits)
            }
            let cx = f32(5), cy = f32(9), w = f32(13), h = f32(17)
            guard cx.isFinite, cy.isFinite, w.isFinite, h.isFinite else { return false }
            if p[0] == 0 && cx == 0 && cy == 0 && w == 0 && h == 0 { return true }
            guard p[0] == 1 else { return false }
            return (0...1).contains(cx) && (0...1).contains(cy) && (0.02...1).contains(w) && (0.02...1).contains(h)
        case (1, 0x02b8):
            if p == [0xff,0,0,0] { return true }
            guard p.count == 4, p[0] == 0x0a, p[1] == 0x4e else { return false }
            return (200...800).contains(u16(p, at: 2))
        case (1, 0x02e1): return p.count == 1 && [0x00, 0x01, 0x02, 0x05, 0x0a, 0x0c, 0x18, 0x1a, 0x28].contains(p[0])
        case (1, 0x02ff): return p == [0,0x15,0,0x0d,0,0,0] || p == [0,0x15,0,0x01,0,0,0]
        case (4, 0x044c): return (p.count == 2 && p[0] == 0xfe && [1,2,3,4,5,6,8,9].contains(p[1]))
            || (p.count == 2 && [0,1,2].contains(p[0]) && p[1] == 8)
        case (4, 0x0450): return (p.count == 4 && p[0] == 0 && p[1] == 4 && p[2] == 1 && [0,1].contains(p[3]))
            || (p.count == 4 && p[0] == 0 && p[1] == 5 && p[2] == 1 && [0,1,2].contains(p[3]))
        case (4, 0x040c):
            guard p.count == 8, p[7] == 0 else { return false }
            let yaw = Int(Int16(bitPattern: UInt16(u16(p, at: 0))))
            let roll = Int(Int16(bitPattern: UInt16(u16(p, at: 2))))
            let pitch = Int(Int16(bitPattern: UInt16(u16(p, at: 4))))
            if p[6] == 0 { return roll == 0 && yaw == 0 && pitch == 0 }
            guard p[6] == 0xc1 else { return false }
            // Same calibrated vector limit as edge-policy.ts, 21.6 units per degree/s.
            let limit = 120 * 216 / 10
            let squaredSpeed = roll * roll + yaw * yaw + pitch * pitch
            return squaredSpeed > 0 && squaredSpeed <= limit * limit
        case (4, 0x0414):
            guard p.count == 8 else { return false }
            let rollIgnored = p[6] == 4 && p[2] == 0 && p[3] == 0
            let threeAxis = p[6] == 0
            guard rollIgnored || threeAxis else { return false }
            let yaw = Int(Int16(bitPattern: UInt16(u16(p,at:0))))
            let roll = Int(Int16(bitPattern: UInt16(u16(p,at:2))))
            let pitch = Int(Int16(bitPattern: UInt16(u16(p,at:4))))
            let dist = sqrt(Double(yaw * yaw + pitch * pitch + roll * roll))
            // Tenths of a degree per 100 ms tick, with a two-tick minimum.
            let minTicks = max(2, Int(ceil(dist / 120)))
            let maxTicks = min(255, max(5, Int(ceil(dist / 5))))
            return abs(yaw) <= 450 && abs(pitch) <= 300 && abs(roll) <= 300 && (yaw != 0 || pitch != 0 || roll != 0)
                && (minTicks...maxTicks).contains(Int(p[7]))
        default: return false
        }
    }
}

struct PocketFrameStream {
    private var buffer = [UInt8]()
    mutating func append(_ data: Data) -> [Frame] {
        buffer.append(contentsOf: data)
        var result = [Frame]()
        var i = 0
        while i < buffer.count {
            guard buffer[i] == 0x55 else { i += 1; continue }
            guard buffer.count - i >= 4 else { break }
            let header = u16(buffer, at: i + 1), size = header & 0x3ff
            guard header >> 10 == 1, size >= 13,
                  checksum(buffer[i..<i+3], initial: 0x77, polynomial: 0x8c) == UInt16(buffer[i+3])
                else { i += 1; continue }
            guard buffer.count - i >= size else { break }
            guard let f = Frame(Array(buffer[i..<i+size])) else { i += 1; continue }
            result.append(f)
            i += size
        }
        buffer.removeFirst(i)
        return result
    }
}


/// All producer stamps use the same monotonic domain, including across sleep.
enum PocketClock {
    private static let scale: Double = {
        var info = mach_timebase_info_data_t()
        mach_timebase_info(&info)
        return Double(info.numer) / Double(info.denom) / 1_000_000
    }()
    static func now() -> Double { Double(mach_continuous_time()) * scale }
}

struct PocketNotificationChannels {
    private var streams = [String:PocketFrameStream]()
    mutating func receive(_ channel: String, _ bytes: Data) -> [Frame] {
        guard ["FFF4", "FFF5"].contains(channel), bytes.count <= 4096 else { return [] }
        return streams[channel, default: PocketFrameStream()].append(bytes)
    }
}

struct PocketArmGate {
    private(set) var confirmed = false
    private var waiting = false
    mutating func begin(connected: Bool) -> Bool {
        guard connected, !waiting, !confirmed else { return false }
        waiting = true
        return true
    }
    mutating func acknowledge(channel: String, success: Bool) -> Bool {
        guard channel == "FFF4", waiting else { return false }
        waiting = false
        confirmed = success
        return confirmed
    }
}

struct PocketMediaEvent {
    let name: String
    let data: [String:Any]
    let at: Double
}

/// One pending thumbnail and a FIFO per audio source. A gap precedes that source's next PCM.
final class PocketMediaQueue: @unchecked Sendable {
    private let lock = NSLock(), capacity: Int
    private var video: PocketMediaEvent?, chunks = [PocketMediaEvent](), gaps = [String:Int]()
    private var scheduled = false, paused = false
    private var resumeAfter = -Double.infinity
    init(capacity: Int = 8) { self.capacity = capacity }
    func setPaused(_ value: Bool, now: Double) {
        lock.lock(); defer { lock.unlock() }
        guard value != paused else { return }
        paused = value
        if !paused { resumeAfter = now }
        video = nil; chunks.removeAll(); gaps.removeAll()
        // An already scheduled drain still owns the queue until next() returns nil.
    }
    func offer(_ event: PocketMediaEvent) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard !paused, event.at > resumeAfter else { return false }
        if let earliest = event.data["captureEarliestMs"] as? Double, earliest <= resumeAfter { return false }
        if event.name == "frame" {
            video = event
        } else {
            if chunks.filter({ $0.name == event.name }).count >= capacity,
               let index = chunks.firstIndex(where: { $0.name == event.name }) {
                chunks.remove(at:index)
                gaps[event.name, default:0] += 1
            }
            chunks.append(event)
        }
        let needsDrain = !scheduled
        scheduled = true
        return needsDrain
    }
    func next() -> PocketMediaEvent? {
        lock.lock(); defer { lock.unlock() }
        if let frame = video, chunks.first.map({ frame.at <= $0.at }) ?? true {
            video = nil
            return frame
        }
        if let first = chunks.first {
            if let dropped = gaps.removeValue(forKey:first.name) {
                let stream = first.name == "camera" ? "camera_mic" : "user_mic"
                return PocketMediaEvent(name:"lifecycle",data:["type":"mediaGap","stream":stream,"dropped":dropped],at:first.at)
            }
            return chunks.removeFirst()
        }
        scheduled = false
        return nil
    }
}
