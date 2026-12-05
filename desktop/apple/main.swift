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

func runTool(_ executable: String, _ toolArgs: [String], timeoutSec: Double = 15) -> Int32 {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: executable)
    proc.arguments = toolArgs
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = FileHandle.nullDevice
    do { try proc.run() } catch { return -1 }
    let deadline = Date().addingTimeInterval(timeoutSec)
    while proc.isRunning && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.05)
    }
    if proc.isRunning {
        proc.terminate()
        return -2
    }
    return proc.terminationStatus
}

func handleWifiJoin() -> Never {
    guard privateFD(0), privateFD(1),
          let req = readStdinJSON(),
          let ssid = req["ssid"] as? String, !ssid.isEmpty, ssid.utf8.count <= 32,
          let password = req["password"] as? String, password.utf8.count <= 255 else {
        emitJSON(["ok": false, "code": "MAC_WIFI_SWITCH_FAILED", "detail": "invalid-input"])
    }
    guard let iface = CWWiFiClient.shared().interface(), let ifaceName = iface.interfaceName else {
        emitJSON(["ok": false, "code": "MAC_WIFI_SWITCH_FAILED", "detail": "no-wifi-interface"])
    }
    let joinStart = Date()
    var method = "corewlan"
    var joined = false
    var addedPreferred = false
    if !iface.powerOn() { try? iface.setPower(true); Thread.sleep(forTimeInterval: 0.4) }
    for attempt in 0..<2 {
        if let nets = try? iface.scanForNetworks(withName: ssid), let target = nets.first {
            if (try? iface.associate(to: target, password: password.isEmpty ? nil : password)) != nil {
                joined = true
                break
            }
        }
        if attempt == 0 { Thread.sleep(forTimeInterval: 1.5) }
    }
    if !joined {
        method = "networksetup"
        var nsArgs = ["-setairportnetwork", ifaceName, ssid]
        if !password.isEmpty { nsArgs.append(password) }
        for attempt in 0..<2 {
            if runTool("/usr/sbin/networksetup", nsArgs, timeoutSec: 15) == 0 {
                joined = true
                addedPreferred = true
                break
            }
            if attempt == 0 { Thread.sleep(forTimeInterval: 1.5) }
        }
    }
    let joinMs = Int(Date().timeIntervalSince(joinStart) * 1000)
    guard joined else {
        emitJSON(["ok": false, "code": "MAC_WIFI_SWITCH_FAILED", "interface": ifaceName, "method": method, "joinMs": joinMs])
    }
    // Wait up to 15 s for Pocket 3 AP DHCP to assign a 192.168.2.x IPv4 on this Wi-Fi interface.
    let dhcpStart = Date()
    let dhcpDeadline = dhcpStart.addingTimeInterval(15)
    var assigned: String?
    while Date() < dhcpDeadline {
        if let ip = interfaceIPv4(ifaceName).first(where: { $0.hasPrefix("192.168.2.") && $0 != "192.168.2.1" }) {
            assigned = ip
            break
        }
        Thread.sleep(forTimeInterval: 0.25)
    }
    let dhcpMs = Int(Date().timeIntervalSince(dhcpStart) * 1000)
    guard let localAddress = assigned else {
        emitJSON(["ok": false, "code": "MAC_WIFI_DHCP_TIMEOUT", "interface": ifaceName,
                  "method": method, "joinMs": joinMs, "dhcpMs": dhcpMs, "addedPreferred": addedPreferred])
    }
    emitJSON(["ok": true, "interface": ifaceName, "localAddress": localAddress,
              "method": method, "joinMs": joinMs, "dhcpMs": dhcpMs, "addedPreferred": addedPreferred])
}

func handleWifiRestore() -> Never {
    guard privateFD(0), privateFD(1) else {
        emitJSON(["ok": false, "detail": "invalid-stdio"])
    }
    let req = readStdinJSON() ?? [:]
    let removeSsid = req["removeSsid"] as? String ?? ""
    let restoreSsid = req["restoreSsid"] as? String ?? ""
    guard let iface = CWWiFiClient.shared().interface(), let ifaceName = iface.interfaceName else {
        emitJSON(["ok": false, "detail": "no-wifi-interface"])
    }
    let started = Date()
    iface.disassociate()
    if !removeSsid.isEmpty && removeSsid.utf8.count <= 32 {
        _ = runTool("/usr/sbin/networksetup", ["-removepreferredwirelessnetwork", ifaceName, removeSsid], timeoutSec: 8)
    }
    var method = "auto-rejoin"
    if !restoreSsid.isEmpty && restoreSsid.utf8.count <= 32 {
        if let nets = try? iface.scanForNetworks(withName: restoreSsid), let target = nets.first,
           (try? iface.associate(to: target, password: nil)) != nil {
            method = "corewlan-restore"
        } else if runTool("/usr/sbin/networksetup", ["-setairportnetwork", ifaceName, restoreSsid], timeoutSec: 12) == 0 {
            method = "networksetup-restore"
        } else {
            try? iface.setPower(false)
            Thread.sleep(forTimeInterval: 0.4)
            try? iface.setPower(true)
        }
    } else {
        // Power-cycle Wi-Fi briefly so macOS airportd immediately auto-joins the preferred network.
        try? iface.setPower(false)
        Thread.sleep(forTimeInterval: 0.4)
        try? iface.setPower(true)
    }
    let ms = Int(Date().timeIntervalSince(started) * 1000)
    emitJSON(["ok": true, "interface": ifaceName, "method": method, "ms": ms])
}

if args == ["--openpocket-wifi-join"] { handleWifiJoin() }
if args == ["--openpocket-wifi-restore"] { handleWifiRestore() }

let discovery = args == ["--openpocket-discover"]
guard discovery || ((3...5).contains(args.count) && args[0] == "--openpocket-private-ipc") else {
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
let broker = try FishPocketBridge(input: 0, output: 1, token: token, deviceID: discovery ? nil : args[1],
                                  address: discovery ? nil : args[2], expectedPeer: picked, maximumDelayMs: bound)
// Parent owns this process; exit on orphaning even if the OS has buffered the last reply.
let parentPID = getppid()
let watchParent = DispatchSource.makeProcessSource(identifier: parentPID, eventMask: .exit, queue: .main)
watchParent.setEventHandler { broker.close(); exit(0) }; watchParent.resume()
RunLoop.main.run()
