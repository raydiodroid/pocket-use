import Foundation
import Darwin
#if os(iOS)
import UIKit
#endif

/// Private same-process socketpair or inherited desktop pipes. The TS session owns the other end.
final class FishPocketBridge: @unchecked Sendable {
    private let montageSlot = DispatchSemaphore(value:1)
    private let montageQueue = DispatchQueue(label:"pocket-use.montage")
    private let q = DispatchQueue(label:"pocket-use.ipc"), epoch = UUID().uuidString
    private let deviceID:String?, address:String?, expectedPeer:String?, delay:Double?
    private let passiveBLE: Bool
    private let previewOwner = UUID()
    private var token:String, input:Int32, output:Int32
    private let display: ([String:Any])->Void
    private let onClosed: (() -> Void)?
    private var reader: DispatchSourceRead?, writer: DispatchSourceWrite?, deadline: DispatchSourceTimer?
    private var received = Data(), outgoing = Data(), active = false, closed = false, finishing = false, lastID = 0, sequence = 0
    private var pending = [Int:(method:String, expires:Int64)]()
    private var lifecycle: PocketLifecycle?
    private lazy var ble = PocketBLE(receiverAddress:address,detailedScan:deviceID == nil) { [weak self] name,data in self?.event(name,data) }
    private lazy var audio = PocketAudio { [weak self] name,data in self?.event(name,data) }
    private lazy var media: PocketMedia? = {
        guard let address else { return nil }
        return PocketMedia(address:address,expectedPeer:expectedPeer,maximumDelayMs:delay,previewOwner:previewOwner,usb:deviceID == "usb_rndis") { [weak self] name,data in self?.event(name,data) }
    }()

    static func embedded(deviceID:String?, address:String?, expectedPeer:String? = nil, maximumDelayMs:Double? = nil,
                         onClosed:(() -> Void)? = nil, display:@escaping ([String:Any])->Void = {_ in}) throws -> (bridge:FishPocketBridge, nodeFD:Int32, token:String) {
        var fds:[Int32] = [-1,-1]
        guard socketpair(AF_UNIX,SOCK_STREAM,0,&fds) == 0 else { throw BridgeFault.unavailable }
        let secret = UUID().uuidString+UUID().uuidString
        do {
            let bridge = try FishPocketBridge(input:fds[0],output:fds[0],token:secret,deviceID:deviceID,address:address,
                expectedPeer:expectedPeer,maximumDelayMs:maximumDelayMs,onClosed:onClosed,display:display)
            return (bridge,fds[1],secret)
        } catch { Darwin.close(fds[0]);Darwin.close(fds[1]);throw error }
    }
    init(input:Int32,output:Int32,token:String,deviceID:String?,address:String?,expectedPeer:String?=nil,
         maximumDelayMs:Double?=nil,passiveBLE:Bool=false,onClosed:(() -> Void)? = nil,display:@escaping ([String:Any])->Void = {_ in}) throws {
        let discoveryOnly = deviceID == nil && address == nil && expectedPeer == nil && maximumDelayMs == nil
        let wired = deviceID == "usb_rndis" && expectedPeer == nil && maximumDelayMs == nil &&
            checkedDirectPeer(["peer":"192.168.42.2"],local:address ?? "",usb:true) != nil
        let selected = wired || (deviceID.flatMap(UUID.init(uuidString:)) != nil && address.flatMap(privateV4) != nil)
        #if os(macOS)
        let passiveSelection = deviceID.flatMap(UUID.init(uuidString:)) != nil && address == nil &&
            expectedPeer == nil && maximumDelayMs == nil
        #else
        let passiveSelection = false
        #endif
        guard (passiveBLE ? passiveSelection : discoveryOnly || selected), token.utf8.count >= 32,token.utf8.count <= 256,
              expectedPeer.map({privateV4($0) != nil}) ?? true,
              maximumDelayMs.map({$0.isFinite && $0 > 0 && $0 <= 60000}) ?? true else { throw BridgeFault.rejected }
        self.input=input;self.output=output;self.token=token;self.deviceID=deviceID;self.address=address
        self.expectedPeer=expectedPeer;self.delay=maximumDelayMs;self.display=display
        self.onClosed=onClosed;self.passiveBLE=passiveBLE
        for fd in Set([input,output]) {
            guard fcntl(fd,F_SETFL,fcntl(fd,F_GETFL)|O_NONBLOCK) == 0 else { throw BridgeFault.unavailable }
            _ = fcntl(fd,F_SETNOSIGPIPE,1)
        }
        let source=DispatchSource.makeReadSource(fileDescriptor:input,queue:q)
        source.setEventHandler { [weak self] in self?.readInput() }
        reader=source;source.resume()
        let timer=DispatchSource.makeTimerSource(queue:q)
        let start=Self.mono()
        timer.schedule(deadline:.now()+1,repeating:.milliseconds(250))
        timer.setEventHandler { [weak self] in
            guard let s=self else{return}
            if (!s.active && Self.mono()-start > 5000) || s.pending.values.contains(where:{$0.expires < Self.wall()}) { s.shutdown() }
        }
        deadline=timer;timer.resume()
        if selected {
            #if os(iOS)
            PocketNativePreviewBus.shared.beginSession(previewOwner)
            #endif
            lifecycle = PocketLifecycle(onBackgroundChange: { [weak self] bg in
                self?.media?.setBackgrounded(bg)
            }, onThermalChange: { [weak self] level in
                self?.media?.setThermalThrottled(level == "serious" || level == "critical")
            }) { [weak self] data in self?.event("lifecycle", data) }
        }
    }
    private static func wall()->Int64 { Int64(Date().timeIntervalSince1970*1000) }
    private static func mono()->Double { PocketClock.now() }
    private let mediaEvents = PocketMediaQueue(), controlSlots = DispatchSemaphore(value:32)
    private var mediaWaitingForPipe = false
    private func publish(_ event: PocketMediaEvent) {
        guard active, !closed else { return }
        sequence += 1
        packet(["kind":"event","epoch":epoch,"seq":sequence,"name":event.name,"data":event.data,
                "atMs":event.at,"expires":Self.wall()+5000])
    }
    private func drainMedia() {
        guard !closed else { return }
        guard outgoing.count < 262144 else { mediaWaitingForPipe = true; return }
        if let event = mediaEvents.next() {
            publish(event)
            q.async { self.drainMedia() }
        }
    }
    func event(_ name:String,_ data:[String:Any]) {
        var fields = data
        let at = fields.removeValue(forKey:"sourceAtMs") as? Double ?? Self.mono()
        let item = PocketMediaEvent(name:name,data:fields,at:at)
        if ["frame","camera","mic"].contains(name) {
            if mediaEvents.offer(item) { q.async { self.drainMedia() } }
        } else {
            guard controlSlots.wait(timeout:.now()) == .success else { close(); return }
            q.async { defer { self.controlSlots.signal() }; self.publish(item) }
        }
    }
    func action(_ action:String) { event("action",["action":action]) }
    private func readInput() {
        var buf=[UInt8](repeating:0,count:65536)
        let n=Darwin.read(input,&buf,buf.count)
        if n < 0 && (errno == EAGAIN || errno == EINTR) {return}
        guard n>0,received.count+n <= 2097152+65536 else {shutdown();return}
        received.append(contentsOf:buf.prefix(n))
        while let end=received.firstIndex(of:10),!closed {
            let line=received[..<end];received.removeSubrange(...end)
            guard line.count <= 2097152,let obj=try? JSONSerialization.jsonObject(with:line) as? [String:Any] else {shutdown();return}
            handle(obj)
        }
        if received.count>2097152 {shutdown()}
    }
    private func packet(_ fields:[String:Any]) {
        guard !closed else{return}
        var obj=fields;obj["v"]=1
        guard var bytes=try? JSONSerialization.data(withJSONObject:obj),bytes.count<=2097152,
              outgoing.count+bytes.count < 4194304 else {shutdown();return}
        bytes.append(10);outgoing.append(bytes);flush()
    }
    private func flush() {
        guard !closed else{return}
        while !outgoing.isEmpty {
            let n=outgoing.withUnsafeBytes{ Darwin.write(output,$0.baseAddress,$0.count) }
            if n<0 && errno == EINTR {continue}
            if n<0 && errno == EAGAIN {
                if writer == nil {
                    let s=DispatchSource.makeWriteSource(fileDescriptor:output,queue:q)
                    s.setEventHandler{[weak self] in self?.flush()};writer=s;s.resume()
                }
                return
            }
            guard n>0 else {shutdown();return};outgoing.removeFirst(n)
        }
        writer?.cancel();writer=nil
        if mediaWaitingForPipe {
            mediaWaitingForPipe = false
            q.async { self.drainMedia() }
        }
        if finishing { shutdown() }
    }
    private func handle(_ obj:[String:Any]) {
        guard !finishing else{return}
        guard obj["v"] as? Int == 1 else {shutdown();return}
        if !active {
            guard obj["kind"] as? String == "auth",obj["token"] as? String == token else {shutdown();return}
            token="";active=true
            packet(["kind":"ready","epoch":epoch,"atMs":Self.mono(),"clockProbe":true,
                    "motionPolicy":2,"expires":Self.wall()+10000]);return
        }
        let now=Self.wall()
        guard obj["epoch"] as? String == epoch,
              let expires=obj["expires"] as? Int64,expires>=now,expires<=now+30000 else {shutdown();return}
        if obj["kind"] as? String == "ping" {
            var reply:[String:Any] = ["kind":"pong","epoch":epoch,"atMs":Self.mono(),"expires":now+10000]
            if let probeValue = obj["probe"], !(probeValue is NSNull) {
                guard let probe = probeValue as? String, UUID(uuidString:probe) != nil else {shutdown();return}
                reply["probe"] = probe
            }
            packet(reply);return
        }
        guard let id=obj["id"] as? Int,id>0 else {shutdown();return}
        if obj["kind"] as? String == "cancel" {
            guard let request = pending.removeValue(forKey:id) else { return }
            switch request.method {
            case "audio.begin", "audio.chunk", "audio.end": audio.handle("audio.stop",[:]) { _ in }
            case "mic.open": audio.handle("mic.close",[:]) { _ in }
            case "rtmp.listen": media?.handle("rtmp.stop",[:]) { _ in }
            case "sta.open","rtmp.pipeOpenSta","ap.open": media?.handle(request.method == "ap.open" ? "ap.close" : "sta.close",[:]) { _ in }
            case "ble.scan", "ble.connect", "ble.arm", "ble.write": ble.handle("ble.disconnect",[:]) { _ in }
            default: break
            }
            return
        }
        guard obj["kind"] as? String == "call",id>lastID,let op=obj["method"] as? String,let args=obj["args"] as? [String:Any] else {shutdown();return}
        lastID=id
        if op == "stop" {
            // Revoke hardware immediately. Allow only the already-framed ACK to drain.
            finishing=true;active=false;pending=[:];releaseDevices()
            answer(id,true,true)
            if !closed {q.asyncAfter(deadline:.now()+0.3) { self.shutdown() }}
            return
        }
        guard pending.count<24 || op == "audio.stop" else {shutdown();return};pending[id]=(op,expires)
        let reply:NativeReply={ [weak self] result in
            guard let s=self else{return};s.q.async{
                guard s.pending.removeValue(forKey:id) != nil,!s.closed else{return}
                switch result {
                case .success(let value): s.answer(id,true,value)
                case .failure(let error): s.answer(id,false,NSNull(),error:error)
                }
            }
        }
        // A passive Webcam companion has no network address. Even authenticated
        // callers may only subscribe to the selected peripheral or release it.
        if passiveBLE {
            if (op == "ble.connect" && args.count == 1 && args["id"] as? String == deviceID) ||
                (op == "ble.disconnect" && args.isEmpty) {
                ble.handle(op,args,reply:reply)
            } else { reply(.failure(BridgeFault.rejected)) }
            return
        }
        guard let deviceID, let address else {
            if op == "ble.scan", args.isEmpty { ble.handle(op,args,reply:reply) }
            else { reply(.failure(BridgeFault.rejected)) }
            return
        }
        if deviceID == "usb_rndis" && (op.hasPrefix("ble.") || op.hasPrefix("rtmp.") || op == "sta.open" || op == "sta.close") {
            reply(.failure(BridgeFault.rejected));return
        }
        if op == "ap.close" && !args.isEmpty { reply(.failure(BridgeFault.rejected));return }
        switch op {
        case "ble.connect":guard args["id"] as? String == deviceID else{reply(.failure(BridgeFault.rejected));return};ble.handle(op,args,reply:reply)
        case "ble.write","ble.scan","ble.disconnect","ble.arm":ble.handle(op,args,reply:reply)
        case "rtmp.listen","rtmp.pipeStart","rtmp.pipeFeed","rtmp.pipeOpenSta","rtmp.stop","sta.open","sta.close","ap.open","ap.close":media?.handle(op,args,reply:reply)
        case "sta.send":
            guard args.count == 1, Self.validDatagram(args["bytes"],address) else{reply(.failure(BridgeFault.rejected));return}
            media?.handle(op,args,reply:reply)
        case "audio.begin","audio.chunk","audio.end","audio.stop","mic.open","mic.close":audio.handle(op,args,reply:reply)
        case "display.montage":
            guard let frames=args["frames"] as? [[String:Any]],(2...8).contains(frames.count),montageSlot.wait(timeout:.now()) == .success else {reply(.failure(BridgeFault.rejected));return}
            montageQueue.async { [montageSlot] in
                defer {montageSlot.signal()}
                if let jpeg=pocketMontage(frames) {reply(.success(jpeg.base64EncodedString()))}
                else {reply(.failure(BridgeFault.rejected))}
            }
        case "display.crop":
            guard args.count==5,montageSlot.wait(timeout:.now()) == .success else {reply(.failure(BridgeFault.rejected));return}
            montageQueue.async { [montageSlot] in
                defer {montageSlot.signal()}
                if let jpeg=pocketCrop(args) {reply(.success(jpeg.base64EncodedString()))}
                else {reply(.failure(BridgeFault.rejected))}
            }
        case "display.update":
            guard let v=args["view"] as? [String:Any] else{reply(.failure(BridgeFault.rejected));return}
            let state = v["rtmp"] as? String
            let paused = v["privacyPaused"] as? Bool != false || (state != "streaming" && state != "listening")
            let now = Self.mono()
            mediaEvents.setPaused(paused, now:now)
            media?.setPreviewEnabled(!paused && state == "streaming", now:now)
            DispatchQueue.main.async {self.display(v)};reply(.success(true))
        default:reply(.failure(BridgeFault.rejected))
        }
    }
    static func validDatagram(_ value:Any?,_ address:String)->Bool {
        guard let text=value as? String,text.utf8.count<22000,let data=Data(base64Encoded:text),data.count>=8 else{return false}
        let a=[UInt8](data)
        guard u16(a,at:0)==(a.count|0x8000),a.prefix(8).reduce(0,^)==0 else{return false}
        switch a[6] {
        case 0:
            let hello:[UInt8] = [8,0,100,0,100,0,192,5,20,0,0,100,0,0,1,144,1,192,5,20,0,0,100,0,20,0,100,0,192,5,20,0,0,100,0,1,1,4,1,2]
            return u16(a,at:4)==0 && a.dropFirst(8).elementsEqual(hello)
        case 4:return a.count==34 && a.suffix(2).elementsEqual([0,0])
        case 5:
            let staCoords: Set<Int> = [
                0x0001,0x0081,0x0088,0x040c,0x0414,0x044c,0x0450,
                0x0201,0x0202,0x0212,0x021e,0x0224,0x0228,0x0229,0x022a,0x022b,0x022c,0x022e,
                0x0242,0x0246,0x024a,0x0268,0x0269,0x028e,0x02a0,0x02a5,0x02a6,0x02b8,0x02e1,0x02ff,0x0879,
            ]
            guard a.count>=33,let f=Frame(Array(a.dropFirst(20))),staCoords.contains(f.coordinate) else{return false}
            return allowed(f,receiverAddress:address)
        default:return false
        }
    }
    private func answer(_ id:Int,_ ok:Bool,_ value:Any,error:Error?=nil) {
        var fields:[String:Any] = ["kind":"reply","epoch":epoch,"id":id,"ok":ok,"value":value,"expires":Self.wall()+10000]
        if let error { fields["error"] = nativeErrorFields(error) }
        packet(fields)
    }
    private func releaseDevices() {
        if deviceID != "usb_rndis" { ble.close() }
        if address != nil {
            let now = Self.mono()
            mediaEvents.setPaused(true, now:now)
            endPreview()
            media?.close()
            audio.close()
        }
    }
    private func endPreview() {
        #if os(iOS)
        PocketNativePreviewBus.shared.endSession(previewOwner)
        #endif
    }
    func close(){endPreview();q.async{self.shutdown()}}
    private func shutdown(){
        guard !closed else{return};closed=true;token="";pending=[:];received=Data();outgoing=Data()
        lifecycle?.close(); lifecycle = nil
        reader?.cancel();reader=nil;writer?.cancel();writer=nil;deadline?.cancel();deadline=nil
        for fd in Set([input,output]) {Darwin.close(fd)}
        input = -1;output = -1;releaseDevices()
        onClosed?()
    }
}

