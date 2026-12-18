import Foundation
import Darwin
#if os(iOS) || OPENPOCKET_SELF_TEST
import CoreVideo

/// Zero-copy in-process CVPixelBuffer bus so iOS host UI (e.g. AVSampleBufferDisplayLayer)
/// displays 30 fps hardware-decoded Pocket 3 video directly without JPEG / Base64 / Node IPC.
final class PocketNativePreviewBus: @unchecked Sendable {
    static let shared = PocketNativePreviewBus()
    static let didClearNotification = Notification.Name("OpenPocketNativePreviewDidClear")
    // Enqueue frames and clears in order. The sink must enqueue UI work asynchronously.
    private let lock = NSRecursiveLock()
    private var sink: ((CVPixelBuffer, Int) -> Void)?
    private var clearSink: (() -> Void)?
    private var session: UUID?
    private var publisher: UUID?
    private var resumeAfter = -Double.infinity
    private var hostVisible = true
    private var visibilityObservers = [UUID: (Bool) -> Void]()

    var hasNativePreview: Bool {
        lock.lock(); defer { lock.unlock() }
        return sink != nil && hostVisible && publisher != nil
    }

    var isHostVisible: Bool {
        lock.lock(); defer { lock.unlock() }
        return hostVisible
    }

    func setHostVisible(_ visible: Bool) {
        lock.lock()
        let changed = (hostVisible != visible)
        hostVisible = visible
        if changed && !visible { clear() }
        let observers = changed ? Array(visibilityObservers.values) : []
        lock.unlock()
        for fn in observers { fn(visible) }
    }

    @discardableResult
    func observeHostVisibility(_ handler: @escaping (Bool) -> Void) -> UUID {
        let id = UUID()
        lock.lock()
        visibilityObservers[id] = handler
        let current = hostVisible
        lock.unlock()
        handler(current)
        return id
    }

    func removeHostVisibilityObserver(_ id: UUID) {
        lock.lock()
        visibilityObservers.removeValue(forKey: id)
        lock.unlock()
    }

    func attach(_ handler: ((CVPixelBuffer, Int) -> Void)?) {
        attach(handler, onClear:nil)
    }

    /// Flush any queued samples and remove the current image on the same queue as the frame sink.
    func attach(_ handler: ((CVPixelBuffer, Int) -> Void)?, onClear: (() -> Void)?) {
        lock.lock(); defer { lock.unlock() }
        if sink != nil { clear() }
        sink = handler
        clearSink = onClear
    }

    private func clear() {
        if let clearSink { clearSink() }
        else if sink != nil {
            DispatchQueue.main.async { NotificationCenter.default.post(name: Self.didClearNotification, object: nil) }
        }
    }

    func beginSession(_ id:UUID) {
        lock.lock(); defer { lock.unlock() }
        if publisher != nil { clear() }
        session = id
        publisher = nil
    }

    func endSession(_ id:UUID) {
        lock.lock(); defer { lock.unlock() }
        guard session == id else { return }
        session = nil
        if publisher != nil { clear() }
        publisher = nil
    }

    func setPublishing(_ allowed: Bool, owner:UUID, now:Double) {
        lock.lock(); defer { lock.unlock() }
        guard owner == session else { return }
        if allowed {
            guard publisher != owner else { return }
            publisher = owner
            resumeAfter = now
        } else if publisher == owner {
            publisher = nil
            clear()
        }
    }

    func publish(_ pixelBuffer: CVPixelBuffer, ptsMs: Int, owner:UUID, earliestMs:Double) {
        lock.lock(); defer { lock.unlock() }
        guard hostVisible, publisher == owner, earliestMs > resumeAfter else { return }
        sink?(pixelBuffer, ptsMs)
    }
}
#endif

/// Owned by the Fish Pocket UI and embedded Node runtime. Supports both native pre-selection and
/// direct DSH OpenPocket console discovery/connect inside embedded iOS Node Workers.
final class FishPocketSelection: @unchecked Sendable {
    static let shared = FishPocketSelection()
    static let didChangeNotification = Notification.Name("OpenPocketEmbeddedSessionDidChange")
    private let lock = NSLock()
    private struct Choice {
        let deviceID:String, address:String, expectedPeer:String?, delay:Double?, display:([String:Any])->Void
    }
    private var session: FishPocketBridge?, discoverySession: FishPocketBridge?, pending: Choice?
    private var displayID: UUID?
    private var latestView = [String:Any]()
    private var activeDeviceID: String?, activeAddress: String?

    var currentStatus: (active: Bool, deviceID: String?, address: String?, view: [String:Any]) {
        lock.lock(); defer { lock.unlock() }
        return (session != nil, activeDeviceID, activeAddress, latestView)
    }

    /// Call only from the native device-picker button. No GATT connection is made by scanning.
    func candidates(_ reply:@escaping (Result<[[String:String]],Error>)->Void) {
        let scanner=PocketBLE { _,_ in }
        scanner.handle("ble.scan",[:]) { result in
            scanner.close()
            let rows=result.flatMap { value -> Result<[[String:String]],Error> in
                guard let devices=value as? [[String:String]] else {return .failure(BridgeFault.unavailable)}
                return .success(devices)
            }
            DispatchQueue.main.async {reply(rows)}
        }
    }
    func select(deviceID:String,address:String,expectedPeer:String?=nil,maximumDelayMs:Double?=nil,
                display:@escaping ([String:Any])->Void = {_ in}) throws {
        lock.lock();defer{lock.unlock()}
        guard session == nil, UUID(uuidString:deviceID) != nil, privateV4(address) != nil,
              expectedPeer.map({privateV4($0) != nil}) ?? true,
              maximumDelayMs.map({$0.isFinite && $0 > 0 && $0 <= 60000}) ?? true else { throw BridgeFault.rejected }
        pending=Choice(deviceID:deviceID,address:address,expectedPeer:expectedPeer,delay:maximumDelayMs,display:display)
    }
    func action(_ action:String){lock.lock();let s=session;lock.unlock();s?.action(action)}
    func release(){
        lock.lock()
        let s=session; let d=discoverySession
        session=nil; displayID=nil; discoverySession=nil; pending=nil; activeDeviceID=nil; activeAddress=nil; latestView=[:]
        lock.unlock()
        d?.close(); s?.close()
        DispatchQueue.main.async { NotificationCenter.default.post(name: Self.didChangeNotification, object: nil) }
    }
    // The Node peer may exit without releasing its binding. Never clear a newer session.
    private func sessionClosed(_ id:UUID) {
        lock.lock()
        guard displayID == id else { lock.unlock(); return }
        session=nil; displayID=nil; activeDeviceID=nil; activeAddress=nil; latestView=[:]
        lock.unlock()
        DispatchQueue.main.async { NotificationCenter.default.post(name: Self.didChangeNotification, object: nil) }
    }
    private func recordDisplay(_ view:[String:Any], id:UUID, forward:(([String:Any])->Void)? = nil) {
        lock.lock()
        guard id == displayID, session != nil else { lock.unlock(); return }
        latestView = view; lock.unlock()
        forward?(view)
        DispatchQueue.main.async { NotificationCenter.default.post(name: Self.didChangeNotification, object: nil) }
    }
    fileprivate func take()->UnsafeMutablePointer<CChar>? {
        lock.lock();defer{lock.unlock()}
        let id = UUID()
        guard let choice=pending,let next=try? FishPocketBridge.embedded(deviceID:choice.deviceID,
            address:choice.address,expectedPeer:choice.expectedPeer,maximumDelayMs:choice.delay,
            onClosed:{ [weak self] in self?.sessionClosed(id) },
            display:{ [weak self] view in self?.recordDisplay(view, id:id, forward: choice.display) }) else {return nil}
        let fields:[String:Any]=["fd":Int(next.nodeFD),"token":next.token,"deviceId":choice.deviceID,"localAddress":choice.address]
        guard let bytes=try? JSONSerialization.data(withJSONObject:fields),
              let text=String(data:bytes,encoding:.utf8),let result=strdup(text) else {
            next.bridge.close();Darwin.close(next.nodeFD);return nil
        }
        pending=nil;session=next.bridge;displayID=id;activeDeviceID=choice.deviceID;activeAddress=choice.address
        DispatchQueue.main.async { NotificationCenter.default.post(name: Self.didChangeNotification, object: nil) }
        return result
    }
    fileprivate func openDiscovery()->UnsafeMutablePointer<CChar>? {
        lock.lock()
        let oldDiscovery = discoverySession
        discoverySession = nil
        lock.unlock()
        oldDiscovery?.close()
        guard let next = try? FishPocketBridge.embedded(deviceID:nil, address:nil) else { return nil }
        let fields:[String:Any] = ["fd":Int(next.nodeFD), "token":next.token]
        guard let bytes = try? JSONSerialization.data(withJSONObject:fields),
              let text = String(data:bytes, encoding:.utf8),
              let result = strdup(text) else {
            next.bridge.close(); Darwin.close(next.nodeFD); return nil
        }
        lock.lock(); discoverySession = next.bridge; lock.unlock()
        return result
    }
    fileprivate func openDevice(_ specJSON:String)->UnsafeMutablePointer<CChar>? {
        guard specJSON.utf8.count <= 4096,
              let raw = specJSON.data(using:.utf8),
              let spec = try? JSONSerialization.jsonObject(with:raw) as? [String:Any],
              let deviceID = spec["deviceId"] as? String,
              let address = spec["localAddress"] as? String,
              UUID(uuidString:deviceID) != nil,
              privateV4(address) != nil else { return nil }
        let expectedPeer: String?
        if let pub = spec["publisher"], !(pub is NSNull) {
            guard let pubStr = pub as? String, privateV4(pubStr) != nil else { return nil }
            expectedPeer = pubStr
        } else {
            expectedPeer = nil
        }
        return openValidatedDevice(deviceID:deviceID, address:address, expectedPeer:expectedPeer, spec:spec)
    }
    private func openValidatedDevice(deviceID:String, address:String, expectedPeer:String?, spec:[String:Any])->UnsafeMutablePointer<CChar>? {
        var delay: Double? = nil
        if let d = spec["maximumDelayMs"], !(d is NSNull) {
            guard let n = d as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
                  n.doubleValue.isFinite, n.doubleValue > 0, n.doubleValue <= 60000 else { return nil }
            delay = n.doubleValue
        }
        let id = UUID()
        lock.lock()
        let oldDiscovery = discoverySession; let oldSession = session
        displayID = id; discoverySession = nil; session = nil; pending = nil; activeDeviceID = nil; activeAddress = nil; latestView = [:]
        lock.unlock()
        oldDiscovery?.close(); oldSession?.close()
        guard let next = try? FishPocketBridge.embedded(deviceID:deviceID, address:address, expectedPeer:expectedPeer,
            maximumDelayMs:delay, onClosed:{ [weak self] in self?.sessionClosed(id) },
            display:{ [weak self] view in self?.recordDisplay(view, id:id) }) else { return nil }
        let fields:[String:Any] = ["fd":Int(next.nodeFD), "token":next.token, "deviceId":deviceID, "localAddress":address]
        guard let bytes = try? JSONSerialization.data(withJSONObject:fields),
              let text = String(data:bytes, encoding:.utf8),
              let result = strdup(text) else {
            next.bridge.close(); Darwin.close(next.nodeFD); return nil
        }
        lock.lock()
        guard displayID == id else {
            lock.unlock(); free(result); next.bridge.close(); Darwin.close(next.nodeFD); return nil
        }
        session = next.bridge; activeDeviceID = deviceID; activeAddress = address; lock.unlock()
        DispatchQueue.main.async { NotificationCenter.default.post(name: Self.didChangeNotification, object: nil) }
        return result
    }
}
@_cdecl("openpocket_take_binding")
func openpocketTakeBinding()->UnsafeMutablePointer<CChar>? { FishPocketSelection.shared.take() }

@_cdecl("openpocket_open_discovery")
func openpocketOpenDiscovery()->UnsafeMutablePointer<CChar>? { FishPocketSelection.shared.openDiscovery() }

@_cdecl("openpocket_open_device")
func openpocketOpenDevice(_ spec:UnsafePointer<CChar>?)->UnsafeMutablePointer<CChar>? {
    guard let spec else { return nil }
    return FishPocketSelection.shared.openDevice(String(cString:spec))
}

@_cdecl("openpocket_release_binding")
func openpocketReleaseBinding() { FishPocketSelection.shared.release() }


// Private local integration only. This is deliberately not a bridge RPC or
// a generic keychain API. It owns one non-synchronizing OpenPocket item.
import Security

enum PocketSavedWifi {
    private static var query: [String:Any] {
        [kSecClass as String:kSecClassGenericPassword,
         kSecAttrService as String:"org.openpocket.dsh.saved-wifi",
         kSecAttrAccount as String:"camera-network"]
    }
    private static func valid(_ ssid:String) -> Bool {
        (1...32).contains(ssid.utf8.count) && !ssid.unicodeScalars.contains(where:CharacterSet.controlCharacters.contains)
    }
    static func perform(_ req:[String:Any]) -> [String:Any] {
        let failure = ["ok":false]
        guard let op = req["action"] as? String else { return failure }
        var item = query
        switch op {
        case "clear":
            let result = SecItemDelete(item as CFDictionary)
            return ["ok":result == errSecSuccess || result == errSecItemNotFound]
        case "save":
            guard let ssid = req["ssid"] as? String, valid(ssid),
                  let password = req["password"] as? String, password.utf8.count <= 255 else { return failure }
            let savedAt = ISO8601DateFormatter().string(from:Date())
            guard var bytes = try? JSONSerialization.data(withJSONObject:[
                "ssid":ssid,"password":password,"savedAt":savedAt
            ]) else { return failure }
            defer { bytes.resetBytes(in:0..<bytes.count) }
            var values: [String:Any] = [kSecValueData as String:bytes]
            #if os(iOS)
            values[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            #endif
            var status = SecItemUpdate(item as CFDictionary,values as CFDictionary)
            if status == errSecItemNotFound {
                item.merge(values) { _, new in new }
                status = SecItemAdd(item as CFDictionary,nil)
            }
            guard status == errSecSuccess else { return failure }
            return ["ok":true,"savedAt":savedAt,"ssid":ssid,"hasPassword":!password.isEmpty]
        case "metadata","password":
            item[kSecReturnData as String] = true
            item[kSecMatchLimit as String] = kSecMatchLimitOne
            var result:CFTypeRef?
            let status = SecItemCopyMatching(item as CFDictionary,&result)
            if status == errSecItemNotFound && op == "metadata" { return ["ok":true,"empty":true] }
            guard status == errSecSuccess, var bytes = result as? Data else { return failure }
            defer { bytes.resetBytes(in:0..<bytes.count) }
            guard bytes.count <= 4096, let value = try? JSONSerialization.jsonObject(with:bytes) as? [String:String],
                  let ssid = value["ssid"], valid(ssid), let password = value["password"],
                  password.utf8.count <= 255, let savedAt = value["savedAt"] else { return failure }
            if op == "metadata" { return ["ok":true,"ssid":ssid,"hasPassword":!password.isEmpty,"savedAt":savedAt] }
            guard let requested = req["ssid"] as? String, requested.utf8.elementsEqual(ssid.utf8) else { return failure }
            return ["ok":true,"password":password]
        default: return failure
        }
    }
}

@_cdecl("openpocket_saved_wifi")
func openpocketSavedWifi(_ text:UnsafePointer<CChar>?) -> UnsafeMutablePointer<CChar>? {
    guard let text, let raw = String(cString:text).data(using:.utf8), raw.count <= 4096,
          let req = try? JSONSerialization.jsonObject(with:raw) as? [String:Any],
          let bytes = try? JSONSerialization.data(withJSONObject:PocketSavedWifi.perform(req)),
          let json = String(data:bytes,encoding:.utf8) else { return nil }
    return strdup(json)
}
