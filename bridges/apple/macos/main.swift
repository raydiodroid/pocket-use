// Optional narrow broker inside the official desktop DSH deployment. No radio at launch.
import Foundation
import Darwin
import CoreWLAN

let args = Array(CommandLine.arguments.dropFirst())
func privateFD(_ fd: Int32) -> Bool {
    var s = stat()
    return fstat(fd, &s) == 0 && [S_IFIFO, S_IFSOCK].contains(s.st_mode & S_IFMT)
}

func emitJSON(_ payload: [String: Any]) -> Never {
    if let data = try? JSONSerialization.data(withJSONObject: payload),
       var text = String(data: data, encoding: .utf8) {
        text.append("\n")
        FileHandle.standardOutput.write(Data(text.utf8))
    }
    exit(payload["ok"] as? Bool == true ? 0 : 1)
}

func readStdinJSON(limit: Int = 2048) -> [String: Any]? {
    var data = Data()
    while data.count <= limit {
        guard let chunk = try? FileHandle.standardInput.read(upToCount: min(512, limit + 1 - data.count)),
              !chunk.isEmpty else { break }
        data.append(chunk)
    }
    defer {
        if !data.isEmpty {
            data.withUnsafeMutableBytes { buf in _ = buf.initializeMemory(as: UInt8.self, repeating: 0) }
        }
    }
    guard !data.isEmpty, data.count <= limit,
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    return obj
}

func interfaceIPv4(_ name: String) -> [String] {
    var addrs: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&addrs) == 0, let first = addrs else { return [] }
    defer { freeifaddrs(first) }
    var out = [String]()
    var cur: UnsafeMutablePointer<ifaddrs>? = first
    while let node = cur {
        let iface = node.pointee
        if let cName = iface.ifa_name, String(cString: cName) == name,
           let sa = iface.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET) {
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            if getnameinfo(sa, socklen_t(sa.pointee.sa_len), &host, socklen_t(host.count),
                           nil, 0, NI_NUMERICHOST) == 0 {
                out.append(String(cString: host))
            }
        }
        cur = iface.ifa_next
    }
    return out
}

// Never mutate power or preferred networks. The parent records the rollback plan
// before allowing any association, including the wait for DHCP.
func wifiContext() -> (CWInterface, String, [String:Any]) {
    guard privateFD(0), privateFD(1), let req = readStdinJSON(),
          let iface = CWWiFiClient.shared().interface(), iface.powerOn(),
          let name = iface.interfaceName else {
        emitJSON(["ok":false,"code":"MAC_WIFI_SWITCH_FAILED"])
    }
    return (iface, name, req)
}

func validNetworkName(_ value: String?) -> String? {
    guard let value, (1...32).contains(value.utf8.count),
          !value.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) else { return nil }
    return value
}

// SSIDs are octets, so Swift's Unicode-equivalent String comparison is too broad.
func sameSSID(_ observed: String?, _ requested: String) -> Bool {
    observed?.utf8.elementsEqual(requested.utf8) == true
}

func handleWifiState() -> Never {
    let (iface, name, _) = wifiContext()
    guard let ssid = validNetworkName(iface.ssid()) else {
        emitJSON(["ok":false,"code":"MAC_WIFI_SWITCH_FAILED"])
    }
    emitJSON(["ok":true,"interface":name,"ssid":ssid])
}

func handleWifiJoin() -> Never {
    let (iface, name, req) = wifiContext()
    guard let ssid = validNetworkName(req["ssid"] as? String),
          let previous = validNetworkName(req["previousSsid"] as? String),
          req["interface"] as? String == name, sameSSID(iface.ssid(), previous),
          let password = req["password"] as? String, password.utf8.count <= 255 else {
        emitJSON(["ok":false,"code":"MAC_WIFI_SWITCH_FAILED"])
    }
    let started = Date()
    if !sameSSID(ssid, previous) {
        guard let nets = try? iface.scanForNetworks(withName:ssid),
              let target = nets.first(where:{ sameSSID($0.ssid, ssid) }), sameSSID(iface.ssid(), previous),
              (try? iface.associate(to:target,password:password.isEmpty ? nil : password)) != nil else {
            emitJSON(["ok":false,"code":"MAC_WIFI_SWITCH_FAILED"])
        }
    }
    let joined = Date()
    while Date().timeIntervalSince(joined) < 15 {
        if sameSSID(iface.ssid(), ssid), let address = interfaceIPv4(name).first(where: {
            $0.hasPrefix("192.168.2.") && $0 != "192.168.2.1"
        }) {
            emitJSON(["ok":true,"interface":name,"method":"corewlan","localAddress":address,
                      "joinMs":Int(joined.timeIntervalSince(started)*1000),
                      "dhcpMs":Int(Date().timeIntervalSince(joined)*1000)])
        }
        Thread.sleep(forTimeInterval:0.25)
    }
    emitJSON(["ok":false,"code":"MAC_WIFI_DHCP_TIMEOUT"])
}

func handleWifiRestore() -> Never {
    let (iface, name, req) = wifiContext()
    guard let camera = validNetworkName(req["cameraSsid"] as? String),
          let target = validNetworkName(req["restoreSsid"] as? String),
          req["interface"] as? String == name else { emitJSON(["ok":false]) }
    let started = Date()
    // A cancelled association may still be settling. Never displace an unrelated
    // network the operator has selected since this session started.
    while iface.ssid() == nil && Date().timeIntervalSince(started) < 2 {
        Thread.sleep(forTimeInterval:0.1)
    }
    if !sameSSID(iface.ssid(), target) {
        guard sameSSID(iface.ssid(), camera),
              let nets = try? iface.scanForNetworks(withName:target),
              let network = nets.first(where:{ sameSSID($0.ssid, target) }), sameSSID(iface.ssid(), camera),
              (try? iface.associate(to:network,password:nil)) != nil else { emitJSON(["ok":false]) }
    }
    while Date().timeIntervalSince(started) < 15 {
        if sameSSID(iface.ssid(), target), interfaceIPv4(name).contains(where:{ !$0.hasPrefix("169.254.") && $0 != "0.0.0.0" }) {
            emitJSON(["ok":true,"method":"corewlan-restore","ms":Int(Date().timeIntervalSince(started)*1000)])
        }
        Thread.sleep(forTimeInterval:0.25)
    }
    emitJSON(["ok":false])
}

if args.first == "--openpocket-webcam-v1" {
    guard privateFD(0), privateFD(1) else { exit(2) }
    PocketWebcam.run(args)
}
if args == ["--openpocket-photo"] || args.first == "--crop" {
    guard privateFD(0), privateFD(1) else { exit(2) }
    let crop = args.first == "--crop"
    let numbers = args.dropFirst().compactMap { Double($0) }
    if crop && (numbers.count != 4 || args.count != 5) { exit(2) }
    let limit = (crop ? 1 : 25) * 1024 * 1024
    var bytes = Data()
    do {
        while bytes.count <= limit {
            guard let chunk = try FileHandle.standardInput.read(upToCount:min(65536,limit + 1 - bytes.count)),
                  !chunk.isEmpty else { break }
            bytes.append(chunk)
        }
        guard bytes.count <= limit else { exit(1) }
        let image = crop ? pocketCrop(["jpeg":bytes.base64EncodedString(), "x":numbers[0],
                                      "y":numbers[1], "width":numbers[2], "height":numbers[3]])
                         : pocketPhoto(bytes)
        guard let jpeg = image, !crop || jpeg.count <= limit else { exit(1) }
        try FileHandle.standardOutput.write(contentsOf:jpeg)
        exit(0)
    } catch { exit(1) }
}
if args == ["--openpocket-saved-wifi"] {
    guard privateFD(0), privateFD(1), let req = readStdinJSON(limit:4096) else { emitJSON(["ok":false]) }
    emitJSON(PocketSavedWifi.perform(req))
}
if args == ["--openpocket-wifi-state"] { handleWifiState() }
if args == ["--openpocket-wifi-join"] { handleWifiJoin() }
if args == ["--openpocket-wifi-restore"] { handleWifiRestore() }

// The no-argument capability check never instantiates a radio or a media session.
let webcamBleMode = "--openpocket-webcam-ble-v1"
if args == [webcamBleMode] {
    guard privateFD(1) else { exit(2) }
    print("openpocket-webcam-ble-v1")
    exit(0)
}
let passiveBLE = args.count == 2 && args[0] == webcamBleMode
let discovery = args == ["--openpocket-discover"]
guard discovery || passiveBLE || ((3...5).contains(args.count) && args[0] == "--openpocket-private-ipc") else {
    print("Offline. Use the DSH panel to scan and select a Pocket 3.")
    exit(0)
}
guard [Int32(0), 1, 3].allSatisfy(privateFD) else { exit(2) }
let secret = FileHandle(fileDescriptor: 3, closeOnDealloc: true)
var value = Data()
while value.count < 66 {
    guard let part = try? secret.read(upToCount: 66 - value.count), !part.isEmpty else { break }
    value.append(part)
}
try? secret.close()
guard value.count == 65, value.last == 10, let token = String(data: value.dropLast(), encoding: .ascii) else { exit(2) }
let bound = args.count == 5 ? Double(args[4]) : nil
guard args.count != 5 || bound != nil else { exit(2) }
let picked = args.count >= 4 && args[3] != "-" ? args[3] : nil
if passiveBLE && UUID(uuidString:args[1]) == nil { exit(2) }
let broker = try FishPocketBridge(input: 0, output: 1, token: token, deviceID: discovery ? nil : args[1],
                                  address: discovery || passiveBLE ? nil : args[2], expectedPeer: picked,
                                  maximumDelayMs: bound, passiveBLE: passiveBLE)
// Parent owns this process; exit on orphaning even if the OS has buffered the last reply.
let parentPID = getppid()
let watchParent = DispatchSource.makeProcessSource(identifier: parentPID, eventMask: .exit, queue: .main)
watchParent.setEventHandler { broker.close(); exit(0) }; watchParent.resume()
RunLoop.main.run()
