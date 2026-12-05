import Foundation
import Darwin

/// Owned by the Fish Pocket UI. Node consumes a pending descriptor once, through the static N-API binding.
final class FishPocketSelection {
    static let shared = FishPocketSelection()
    private let lock = NSLock()
    private struct Choice {
        let deviceID:String, address:String, expectedPeer:String?, delay:Double?, display:([String:Any])->Void
    }
    private var session: FishPocketBridge?, pending: Choice?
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
    func select(deviceID:String,address:String,expectedPeer:String,maximumDelayMs:Double?=nil,
                display:@escaping ([String:Any])->Void = {_ in}) throws {
        lock.lock();defer{lock.unlock()}
        guard session == nil, UUID(uuidString:deviceID) != nil, privateV4(address) != nil,
              privateV4(expectedPeer) != nil,
              maximumDelayMs.map({$0.isFinite && $0 > 0 && $0 <= 60000}) ?? true else { throw BridgeFault.rejected }
        pending=Choice(deviceID:deviceID,address:address,expectedPeer:expectedPeer,delay:maximumDelayMs,display:display)
    }
    func action(_ action:String){lock.lock();let s=session;lock.unlock();s?.action(action)}
    func release(){
        lock.lock();let s=session;session=nil;pending=nil;lock.unlock()
        s?.close()
    }
    fileprivate func take()->UnsafeMutablePointer<CChar>? {
        lock.lock();defer{lock.unlock()}
        guard let choice=pending,let next=try? FishPocketBridge.embedded(deviceID:choice.deviceID,
            address:choice.address,expectedPeer:choice.expectedPeer,maximumDelayMs:choice.delay,display:choice.display) else {return nil}
        let fields:[String:Any]=["fd":Int(next.nodeFD),"token":next.token,"deviceId":choice.deviceID,"localAddress":choice.address]
        guard let bytes=try? JSONSerialization.data(withJSONObject:fields),
              let text=String(data:bytes,encoding:.utf8),let result=strdup(text) else {
            next.bridge.close();Darwin.close(next.nodeFD);return nil
        }
        pending=nil;session=next.bridge;return result
    }
}
@_cdecl("openpocket_take_binding")
func openpocketTakeBinding()->UnsafeMutablePointer<CChar>? { FishPocketSelection.shared.take() }

