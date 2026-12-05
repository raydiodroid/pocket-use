import Foundation
#if os(iOS)
import UIKit
import AVFoundation
#endif

final class PocketLifecycle: @unchecked Sendable {
    private var observers = [NSObjectProtocol]()
    #if os(iOS)
    private let owner = UUID()
    @MainActor private static var holders = Set<UUID>()
    @MainActor private static var previous = false
    @MainActor private static func awake(_ value: Bool, owner: UUID) {
        if value {
            if holders.isEmpty { previous = UIApplication.shared.isIdleTimerDisabled }
            holders.insert(owner)
            UIApplication.shared.isIdleTimerDisabled = true
        } else if holders.remove(owner) != nil && holders.isEmpty {
            UIApplication.shared.isIdleTimerDisabled = previous
        }
    }
    static func audioRoute() -> (String,String) {
        let current = AVAudioSession.sharedInstance().currentRoute
        let headphones = current.outputs.contains { [.headphones,.bluetoothHFP].contains($0.portType) }
        let headset = current.inputs.contains { [.headsetMic,.bluetoothHFP].contains($0.portType) }
        let handset = current.inputs.contains { $0.portType == .builtInMic }
        return (headphones ? "headphones" : "speaker", headset ? "headset" : handset ? "handset" : "unavailable")
    }
    #endif
    init(emit: @escaping ([String:Any])->Void) {
        let center = NotificationCenter.default
        #if os(iOS)
        DispatchQueue.main.async { [owner] in Self.awake(true, owner:owner) }
        for (name, data): (Notification.Name,[String:Any]) in [
            (UIApplication.didEnterBackgroundNotification,["type":"foreground","active":false]),
            (UIApplication.didBecomeActiveNotification,["type":"foreground","active":true]),
            (UIApplication.didReceiveMemoryWarningNotification,["type":"memoryPressure"])] {
            observers.append(center.addObserver(forName:name,object:nil,queue:nil){ _ in emit(data) })
        }
        #endif
        observers.append(center.addObserver(forName:ProcessInfo.thermalStateDidChangeNotification,object:nil,queue:nil){ _ in
            let level: String
            switch ProcessInfo.processInfo.thermalState {
            case .critical: level = "critical"
            case .serious: level = "serious"
            case .fair, .nominal: level = "normal"
            @unknown default: level = "unknown"
            }
            emit(["type":"thermal","level":level])
        })
    }
    func close() {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        #if os(iOS)
        DispatchQueue.main.async { [owner] in Self.awake(false, owner:owner) }
        #endif
    }
}
