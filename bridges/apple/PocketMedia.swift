import Foundation
import Network
import CoreImage
import CoreVideo

func privateV4(_ host:String) -> IPv4Address? {
    guard let ip = IPv4Address(host), ip.rawValue.count == 4 else { return nil }
    let b = Array(ip.rawValue)
    guard host == b.map(String.init).joined(separator:"."), b[0] == 10 || b[0] == 192 && b[1] == 168 || b[0] == 172 && (16...31).contains(b[1]) else { return nil }
    return ip
}

/// Restricts wildcard hotspot listeners (e.g. iOS lazy bridge100 172.20.10.1) to peers on the same /24 subnet.
func samePrivateSubnet(_ local:String, _ candidate:String) -> Bool {
    guard let lip = privateV4(local), let cip = privateV4(candidate), local != candidate else { return false }
    let lb = Array(lip.rawValue), cb = Array(cip.rawValue)
    return lb[0] == cb[0] && lb[1] == cb[1] && lb[2] == cb[2]
}

func matchesPublisher(_ candidate:String, selected:String?) -> Bool {
    guard let selected, privateV4(candidate) != nil else { return false }
    return candidate == selected
}

/// A GUI confirmation (either desktop pipe or native NWListener on iOS with no pre-configured peer)
/// can only name the active publisher previously admitted on the live RTMP listener.
func permitsStaPeer(_ actual: String, configured: String?, confirmed: String?, piped: Bool, publishing: Bool) -> Bool {
    guard publishing else { return false }
    if let confirmed {
        let _ = piped
        return configured == nil && matchesPublisher(actual,selected:confirmed)
    }
    return matchesPublisher(actual,selected:configured)
}

/// One clock per receiver. All inputs and deadlines are local monotonic milliseconds.
struct PocketJPEGSampler {
    static let desktopInterval = 1000.0 / 30.0
    private var last = -Double.infinity
    private var deadline = -Double.infinity
    private var previewEnabled = false

    func ready(at now:Double, interval:Double) -> Bool {
        // Retain strict minimum intervals for iOS, background and thermal modes.
        guard interval == Self.desktopInterval else { return now - last >= interval }
        // Tolerate a slightly early decode without moving the clock forward.
        // Never encode a burst of nearly simultaneous frames from one feed.
        return now + 5 >= deadline && now - last >= interval / 2
    }

    mutating func sampled(at now:Double, interval:Double) {
        last = now
        let step = Self.desktopInterval
        // Drop missed slots after a stall. Never accumulate a backlog to catch up.
        if interval != step || now - deadline >= step {
            deadline = now + step
        } else {
            deadline += step
        }
    }

    mutating func setPreviewEnabled(_ enabled:Bool) {
        guard enabled != previewEnabled else { return }
        previewEnabled = enabled
        // The router owns privacy filtering. Listening still needs the first JPEG
        // to establish the stream, even before the host enables its preview.
        deadline = last + Self.desktopInterval
    }
}

final class PocketMedia: @unchecked Sendable {
    private let q = DispatchQueue(label:"openpocket.media"), emit: NativeEmit
    private let usb: Bool
    private let address: String, maximumDelayMs: Double?, expectedPeer: String?
    private var server: NWListener?, tcp: NWConnection?, udp: NWConnection?, peer: NWEndpoint.Host?
    private var publisher: RTMPPublisher?, timer: DispatchSourceTimer?, starting: NativeReply?, openingUDP: NativeReply?
    private var used = false, outstanding = 0
    private var jpegSampler = PocketJPEGSampler()
    private var pipeOutput = Data(), piped = false
    private var apMode = false, apStartedAt = 0.0, lastMediaAckEmit = -Double.infinity
    private var backgrounded = false, thermalThrottled = false, wildcardHotspotBind = false
    private var hostPreviewVisible = true
    private var udpReceiveErrors = 0
    #if os(iOS)
    private let previewOwner: UUID
    private var hostVisibilityToken: UUID?
    #endif
    private var apReassembler = PocketUDPMediaReassembler()
    private lazy var ci = CIContext(options:[.cacheIntermediates:false])
    private lazy var softwareCI = CIContext(options:[.cacheIntermediates:false, .useSoftwareRenderer:true])
    private lazy var video = VideoDecoder { [weak self] image,pts in self?.picture(image,pts:pts) }
    private lazy var audio = AudioDecoder { [weak self] data,rate,channels in
        self?.emit("camera",["pcm":data.base64EncodedString(),"sampleRateHz":rate,"channels":channels])
    }
    init(address:String, expectedPeer:String?, maximumDelayMs:Double?, previewOwner:UUID, usb:Bool = false, emit:@escaping NativeEmit) {
        self.usb = usb
        self.address = address; self.expectedPeer = expectedPeer; self.maximumDelayMs = maximumDelayMs; self.emit = emit
        #if os(iOS)
        self.previewOwner = previewOwner
        self.hostVisibilityToken = PocketNativePreviewBus.shared.observeHostVisibility { [weak self] visible in
            self?.setHostPreviewVisible(visible)
        }
        #endif
    }
    deinit {
        #if os(iOS)
        if let token = hostVisibilityToken {
            PocketNativePreviewBus.shared.removeHostVisibilityObserver(token)
        }
        #endif
    }
    func handle(_ op:String,_ args:[String:Any],reply:@escaping NativeReply) {
        q.async { [self] in
            do {
                switch op {
                #if os(macOS)
                case "rtmp.pipeStart":
                    guard !used, let remote=args["peer"] as? String, expectedPeer == nil || matchesPublisher(remote,selected:expectedPeer),
                          let ip=privateV4(remote) else { throw BridgeFault.rejected }
                    used=true; piped=true; peer = .ipv4(ip)
                    startPublisher { [weak self] bytes in
                        guard let s=self else { return }
                        guard s.pipeOutput.count+bytes.count <= 262144 else { s.end(.pipe); return }
                        s.pipeOutput.append(bytes)
                    }
                    reply(.success(true))
                case "rtmp.pipeFeed":
                    guard piped, let stream=publisher, let str=args["bytes"] as? String, str.utf8.count <= 87384,
                          let chunk=Data(base64Encoded:str), (1...65536).contains(chunk.count) else { throw BridgeFault.rejected }
                    do { try stream.feed(chunk) }
                    catch {
                        let failure = stream.diagnostic(error)
                        end(failure)
                        throw failure
                    }
                    guard piped else { throw BridgeFault.closed }
                    let result:[String:Any]=["bytes":pipeOutput.base64EncodedString(),"done":stream.done,"published":stream.published]
                    pipeOutput.removeAll(keepingCapacity:true); reply(.success(result))
                #endif
                case "rtmp.listen":
                    guard !self.used,let ip = privateV4(self.address),args["localAddress"] as? String == self.address,
                          args["port"] as? Int == 1935,args["app"] as? String == "live",args["streamKey"] as? String == "pocket" else { throw BridgeFault.rejected }
                    self.used = true
                    let params = NWParameters.tcp
                    #if os(iOS)
                    // iOS creates bridge100 (172.20.10.1) lazily only after the first Wi-Fi hotspot client joins.
                    if self.address == "172.20.10.1" {
                        params.allowLocalEndpointReuse = true
                        self.wildcardHotspotBind = true
                        let listener = try NWListener(using:params, on:1935)
                        self.server = listener; self.starting = reply
                        listener.stateUpdateHandler = { [weak self,weak listener] state in
                            guard let s = self,let listener,s.server === listener else { return }
                            switch state {
                            case .ready: let cb = s.starting; s.starting = nil; cb?(.success(true))
                            case .failed: s.end(.bind)
                            default: break
                            }
                        }
                        listener.newConnectionHandler = { [weak self] c in self?.accept(c) }
                        listener.start(queue:self.q)
                        return
                    }
                    #endif
                    params.requiredLocalEndpoint = .hostPort(host:.ipv4(ip),port:1935)
                    let listener = try NWListener(using:params)
                    self.server = listener; self.starting = reply
                    listener.stateUpdateHandler = { [weak self,weak listener] state in
                        guard let s = self,let listener,s.server === listener else { return }
                        switch state {
                        case .ready: let cb = s.starting; s.starting = nil; cb?(.success(true))
                        case .failed: s.end(.bind)
                        default: break
                        }
                    }
                    listener.newConnectionHandler = { [weak self] c in self?.accept(c) }
                    listener.start(queue:self.q)
                case "rtmp.stop": self.end(); reply(.success(true))
                case "sta.open", "rtmp.pipeOpenSta":
                    let confirmed = args["peer"] as? String
                    guard (op == "sta.open" ? (args.isEmpty || (args.count == 1 && confirmed != nil)) : (args.count == 1 && confirmed != nil)),
                          case let .ipv4(ip)? = self.peer, self.udp == nil,
                          permitsStaPeer(ip.rawValue.map(String.init).joined(separator:"."),
                                        configured:self.expectedPeer,confirmed:confirmed,piped:self.piped,
                                        publishing:self.publisher?.published == true && self.publisher?.done == false)
                    else { throw BridgeFault.rejected }
                    let params = NWParameters.udp
                    guard let local = privateV4(self.address) else { throw BridgeFault.rejected }
                    params.requiredLocalEndpoint = .hostPort(host:.ipv4(local),port:.any)
                    let socket = NWConnection(host:.ipv4(ip),port:9004,using:params)
                    self.udp = socket; self.openingUDP = reply
                    socket.stateUpdateHandler = { [weak self, weak socket] state in
                        guard let s = self,let socket,s.udp === socket else { return }
                        switch state {
                        case .ready: let cb = s.openingUDP; s.openingUDP = nil; cb?(.success(true)); s.readDatagram(socket)
                        case .failed: s.endUDP(reason: "udp_failed")
                        default: break
                        }
                    }
                    socket.start(queue:self.q)
                case "sta.send":
                    guard let socket = self.udp,let b = args["bytes"] as? String,b.utf8.count <= 21844,
                          let d = Data(base64Encoded:b),d.count >= 8,d.count <= 16383 else { throw BridgeFault.rejected }
                    socket.send(content:d,completion:.contentProcessed { err in reply(err == nil ? .success(true) : .failure(BridgeFault.unavailable)) })
                case "sta.close": self.endUDP(); reply(.success(true))
                case "ap.open":
                    guard !self.used, self.udp == nil,
                          let peer = checkedDirectPeer(args,local:self.address,usb:self.usb),
                          let local = privateV4(self.address),
                          let camera = IPv4Address(peer) else { throw BridgeFault.rejected }
                    self.used = true; self.apMode = !self.usb; self.apStartedAt = PocketClock.now()
                    self.jpegSampler = PocketJPEGSampler()
                    self.lastMediaAckEmit = -Double.infinity; self.apReassembler.reset()
                    let params = NWParameters.udp
                    params.requiredLocalEndpoint = .hostPort(host:.ipv4(local),port:.any)
                    let socket = NWConnection(host:.ipv4(camera),port:9004,using:params)
                    self.udp = socket; self.openingUDP = reply
                    socket.stateUpdateHandler = { [weak self, weak socket] state in
                        guard let s = self, let socket, s.udp === socket else { return }
                        switch state {
                        case .ready: let cb = s.openingUDP; s.openingUDP = nil; cb?(.success(true)); s.readDatagram(socket)
                        case .failed: s.endUDP(reason: "ap_udp_failed")
                        default: break
                        }
                    }
                    socket.start(queue:self.q)
                case "ap.close": self.end(); reply(.success(true))
                default: throw BridgeFault.rejected
                }
            } catch let failure as PocketRtmpFailure { reply(.failure(failure)) }
            catch { reply(.failure(op == "rtmp.listen" ? PocketRtmpFailure.bind as Error : BridgeFault.unavailable)) }
        }
    }
    private var peerIPv4: String? {
        guard case let .ipv4(ip)? = peer else { return nil }
        return ip.rawValue.map(String.init).joined(separator: ".")
    }
    private func accept(_ c:NWConnection) {
        guard server != nil, tcp == nil, case let .hostPort(.ipv4(ip),_) = c.endpoint else { c.cancel(); return }
        let actual = ip.rawValue.map(String.init).joined(separator:".")
        if let expected = expectedPeer {
            guard matchesPublisher(actual,selected:expected) else { c.cancel(); return }
        } else if wildcardHotspotBind {
            guard samePrivateSubnet(address, actual) else { c.cancel(); return }
        } else {
            guard privateV4(actual) != nil else { c.cancel(); return }
        }
        tcp = c; peer = .ipv4(ip); server?.cancel(); server = nil
        emit("lifecycle",["type":"rtmpPhase","phase":"tcp","peer":actual])
        startPublisher { [weak self,weak c] d in
            guard let s = self,let c,s.tcp === c else { return }
            guard s.outstanding+d.count <= 262144 else { s.end(.media); return }
            s.outstanding += d.count
            c.send(content:d,completion:.contentProcessed { [weak s,weak c] err in
                guard let s,let c,s.tcp === c else { return }; s.outstanding -= d.count; if err != nil { s.end(.disconnected) }
            })
        }
        c.stateUpdateHandler = { [weak self,weak c] state in
            guard let s = self,let c,s.tcp === c else { return }
            if case .failed = state { s.end(.disconnected) }
        }
        c.start(queue:q); read(c)
    }
    private func startPublisher(send:@escaping (Data)->Void) {
        jpegSampler = PocketJPEGSampler()
        publisher = RTMPPublisher(send:send, didPublish:{ [weak self] in
            guard let s = self else { return }
            var info: [String: Any] = ["type": "rtmpPhase", "phase": "published"]
            if let addr = s.peerIPv4 { info["peer"] = addr }
            s.emit("lifecycle", info)
        }, media:{ [weak self] kind,stamp,bytes in
            guard let s=self else { return }
            if kind == 8 { try s.audio.process(bytes,stamp) } else { try s.video.process(bytes,stamp) }
        })
        let clock = DispatchSource.makeTimerSource(queue:q)
        clock.schedule(deadline:.now()+1,repeating:1)
        clock.setEventHandler { [weak self] in do { try self?.publisher?.checkTimeout() } catch { self?.end(.timeout) } }
        timer = clock; clock.resume()
    }
    private func read(_ c:NWConnection) {
        c.receive(minimumIncompleteLength:1,maximumLength:65536) { [weak self,weak c] data,_,done,error in
            guard let s = self,let c,s.tcp === c else { return }
            guard let stream = s.publisher else { return }
            do { if let data { try stream.feed(data) } } catch { s.end(stream.diagnostic(error));return }
            if done || error != nil || stream.done { s.end(.disconnected);return }
            s.read(c)
        }
    }
    private func readDatagram(_ c:NWConnection) {
        c.receiveMessage { [weak self,weak c] data,_,_,error in
            guard let s = self,let c,s.udp === c else { return }
            if error != nil {
                s.udpReceiveErrors += 1
                if s.udpReceiveErrors >= 5 {
                    s.endUDP(reason: "udp_rx_error")
                    return
                }
                s.q.asyncAfter(deadline: .now() + .milliseconds(25)) { [weak s, weak c] in
                    guard let s, let c, s.udp === c else { return }
                    s.readDatagram(c)
                }
                return
            }
            s.udpReceiveErrors = 0
            if let d = data, (8...16383).contains(d.count) {
                if s.apMode, d.count >= 20 {
                    let bytes = [UInt8](d)
                    if u16(bytes, at: 0) == (bytes.count | 0x8000), bytes.prefix(8).reduce(0, ^) == 0, (bytes[6] & 0x7f) == 2 {
                        if let frame = s.apReassembler.push(Array(bytes[20...])) {
                            let pts = Int(max(0, PocketClock.now() - s.apStartedAt))
                            s.video.decodeAnnexB(frame, ptsMs: pts)
                        }
                        let now = PocketClock.now()
                        if now - s.lastMediaAckEmit >= 40 || (d.count < 1200 && now - s.lastMediaAckEmit >= 15) {
                            s.lastMediaAckEmit = now
                            var head = Array(bytes[0..<20])
                            head[0] = 20; head[1] = 0x80; head[7] = 0
                            head[7] = head.prefix(7).reduce(0, ^)
                            s.emit("datagram", ["bytes": Data(head).base64EncodedString()])
                        }
                        s.readDatagram(c)
                        return
                    }
                }
                s.emit("datagram",["bytes":d.base64EncodedString()])
            }
            s.readDatagram(c)
        }
    }
    private func picture(_ image:CVPixelBuffer,pts:Int) {
        let now = PocketClock.now()
        // iOS terminates backgrounded apps that submit Metal GPU work; fall back to throttled CPU rendering off-screen.
        // When the iOS host renders live 30 fps CVPixelBuffers directly via AVSampleBufferDisplayLayer,
        // keep JPEG/Node IPC at 1 fps solely for VLM tools (pocket_look / pocket_compare_frames).
        #if os(iOS)
        if !backgrounded && hostPreviewVisible {
            PocketNativePreviewBus.shared.publish(image, ptsMs:pts, owner:previewOwner,
                                                  earliestMs:now - (maximumDelayMs ?? 0))
        }
        let nativePreview = PocketNativePreviewBus.shared.hasNativePreview
        let minInterval = backgrounded ? 1500.0 : (!hostPreviewVisible ? 1500.0 : (thermalThrottled ? 1200.0 : (nativePreview ? 1000.0 : 250.0)))
        let maxEdge: CGFloat = thermalThrottled ? 640 : 720
        let jpegQuality: CGFloat = thermalThrottled ? 0.65 : 0.72
        #else
        let minInterval = backgrounded ? 1500.0 : (thermalThrottled ? 500.0 : PocketJPEGSampler.desktopInterval)
        let maxEdge: CGFloat = 960
        let jpegQuality: CGFloat = 0.8
        #endif
        let renderContext = backgrounded ? softwareCI : ci
        guard jpegSampler.ready(at:now, interval:minInterval),
              let sample=pocketThumbnail(image,context:renderContext,maxEdge:maxEdge,quality:jpegQuality) else { return }
        jpegSampler.sampled(at:now, interval:minInterval)
        let earliest:Any = maximumDelayMs.map { (now-$0) as Any } ?? NSNull()
        emit("frame",["sourceAtMs":now,"ptsMs":pts,"captureEarliestMs":earliest,"jpeg":sample.jpeg.base64EncodedString(),"lumaGrid":sample.grid.base64EncodedString()])
    }
    func setPreviewEnabled(_ enabled:Bool, now:Double) {
        #if os(iOS)
        PocketNativePreviewBus.shared.setPublishing(enabled, owner:previewOwner, now:now)
        #else
        q.async { self.jpegSampler.setPreviewEnabled(enabled) }
        #endif
    }
    func setBackgrounded(_ value:Bool) {
        q.async {
            self.backgrounded = value
            #if os(iOS)
            self.video.keyframesOnly = self.backgrounded || !self.hostPreviewVisible
            #endif
        }
    }
    func setHostPreviewVisible(_ value:Bool) {
        q.async {
            self.hostPreviewVisible = value
            #if os(iOS)
            self.video.keyframesOnly = self.backgrounded || !self.hostPreviewVisible
            #endif
        }
    }
    func setThermalThrottled(_ value:Bool) {
        q.async { self.thermalThrottled = value }
    }
    private func endUDP(reason: String? = nil) {
        let was = udp != nil; let wasAp = apMode
        udp?.cancel(); udp = nil; apMode = false; udpReceiveErrors = 0; apReassembler.reset()
        let cb = openingUDP; openingUDP = nil; cb?(.failure(BridgeFault.closed))
        if was {
            var ev: [String: Any] = ["type":"link","link":"sta","connected":false]
            if let reason { ev["error"] = ["code": reason] }
            emit("lifecycle", ev)
            if wasAp { emit("lifecycle",["type":"link","link":"rtmp","connected":false]) }
        }
    }
    private func end(_ reason:PocketRtmpFailure? = nil) {
        setPreviewEnabled(false, now:PocketClock.now())
        let was = tcp != nil || piped
        if let reason { emit("lifecycle",["type":"rtmpPhase","phase":"failed","code":reason.wireCode]) }
        piped=false;pipeOutput=Data()
        timer?.cancel(); timer = nil; server?.cancel(); server = nil
        tcp?.cancel(); tcp = nil; publisher = nil; peer = nil; outstanding = 0
        let cb = starting; starting = nil; cb?(.failure(reason as Error? ?? BridgeFault.closed))
        // Emit RTMP disconnect BEFORE tearing down STA UDP so RTMP failures are never misattributed to STA.
        if was {
            var ev: [String: Any] = ["type":"link","link":"rtmp","connected":false]
            if let reason { ev["error"] = ["code": reason.wireCode] }
            emit("lifecycle", ev)
        }
        endUDP()
    }
    func close() { q.async { self.end() } }
}


func pocketLuma(_ pixels: UnsafePointer<UInt8>, width: Int, height: Int, stride: Int) -> [UInt8] {
    guard width > 0, height > 0, stride >= width else { return [] }
    var grid = [UInt8]()
    for y in 0..<9 { for x in 0..<16 { grid.append(pixels[(y*height/9)*stride+x*width/16]) } }
    return grid
}

/// JPEG and brightness grid share the same decoded picture. No media is written to storage.
func pocketThumbnail(_ image:CVPixelBuffer,context ci:CIContext,maxEdge:CGFloat = 960,quality:CGFloat = 0.8)->(jpeg:Data,grid:Data)? {
    guard CVPixelBufferGetPlaneCount(image)>0, CVPixelBufferLockBaseAddress(image,.readOnly) == kCVReturnSuccess else {return nil}
    var grid = [UInt8]()
    if let ptr = CVPixelBufferGetBaseAddressOfPlane(image,0) {
        let w = CVPixelBufferGetWidthOfPlane(image,0),h = CVPixelBufferGetHeightOfPlane(image,0),stride = CVPixelBufferGetBytesPerRowOfPlane(image,0)
        if w>0,h>0,stride>=w {
            let pixels = ptr.assumingMemoryBound(to:UInt8.self)
            grid = pocketLuma(pixels,width:w,height:h,stride:stride)
        }
    }
    CVPixelBufferUnlockBaseAddress(image,.readOnly)
    guard !grid.isEmpty else { return nil }
    let ciImage = CIImage(cvPixelBuffer:image), scale = min(1,maxEdge/max(ciImage.extent.width,ciImage.extent.height))
    let scaled = ciImage.transformed(by:.init(scaleX:scale,y:scale))
    let opts: [CIImageRepresentationOption: Any] = [CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): quality]
    guard let jpeg = ci.jpegRepresentation(of:scaled,colorSpace:CGColorSpaceCreateDeviceRGB(),options:opts),jpeg.count <= 1048576 else { return nil }
    return (jpeg,Data(grid))
}

import ImageIO
import CoreText

/// A timestamped contact sheet from the actual JPEG attachments, rendered off the IPC queue.
func pocketMontage(_ frames:[[String:Any]]) -> Data? {
    guard (2...8).contains(frames.count) else { return nil }
    let width=640, cellWidth=320, cellHeight=208, height=((frames.count+1)/2)*208
    let color=CGColorSpaceCreateDeviceRGB()
    guard let ctx=CGContext(data:nil,width:width,height:height,bitsPerComponent:8,bytesPerRow:width*4,
                            space:color,bitmapInfo:CGImageAlphaInfo.noneSkipLast.rawValue) else {return nil}
    ctx.setFillColor(gray:0,alpha:1)
    ctx.fill(CGRect(x:0,y:0,width:width,height:height))
    var total=0
    for (i,frame) in frames.enumerated() {
        guard let text=frame["jpeg"] as? String,let pts=frame["ptsMs"] as? Double,pts.isFinite else {return nil}
        total+=text.utf8.count
        guard total<=1500000,let data=Data(base64Encoded:text),data.starts(with:[0xff,0xd8]),
              let source=CGImageSourceCreateWithData(data as CFData,nil),
              let pic=CGImageSourceCreateThumbnailAtIndex(source,0,[
                kCGImageSourceCreateThumbnailFromImageAlways:true,kCGImageSourceThumbnailMaxPixelSize:320
              ] as CFDictionary) else {return nil}
        let x=(i%2)*cellWidth, y=height-(i/2+1)*cellHeight
        let ratio=min(Double(cellWidth)/Double(pic.width),180.0/Double(pic.height))
        ctx.draw(pic,in:CGRect(x:Double(x)+(Double(cellWidth)-Double(pic.width)*ratio)/2,y:Double(y+28),
                               width:Double(pic.width)*ratio,height:Double(pic.height)*ratio))
        let label=NSAttributedString(string:String(format:"PTS %.0f ms",pts),attributes:[
            NSAttributedString.Key(kCTFontAttributeName as String):CTFontCreateWithName("Helvetica" as CFString,15,nil),
            NSAttributedString.Key(kCTForegroundColorAttributeName as String):CGColor(gray:1,alpha:1)])
        ctx.textPosition=CGPoint(x:x+8,y:y+8)
        CTLineDraw(CTLineCreateWithAttributedString(label),ctx)
    }
    guard let image=ctx.makeImage() else{return nil}
    let result=NSMutableData()
    guard let dst=CGImageDestinationCreateWithData(result,"public.jpeg" as CFString,1,nil) else {return nil}
    CGImageDestinationAddImage(dst,image,[kCGImageDestinationLossyCompressionQuality:0.8] as CFDictionary)
    guard CGImageDestinationFinalize(dst),result.length<=1048576 else {return nil}
    return result as Data
}

/// Decode only a bounded thumbnail, apply EXIF orientation and create a fresh JPEG
/// without copying the camera's EXIF, location or original filename.
func pocketPhoto(_ data:Data) -> Data? {
    guard data.count >= 4, data.count <= 25 * 1024 * 1024,
          data.starts(with:[0xff,0xd8]) || data.starts(with:[73,73,42,0]) || data.starts(with:[77,77,0,42]),
          let source = CGImageSourceCreateWithData(data as CFData,[kCGImageSourceShouldCache:false] as CFDictionary),
          let info = CGImageSourceCopyPropertiesAtIndex(source,0,nil) as? [CFString:Any],
          let width = info[kCGImagePropertyPixelWidth] as? Int,
          let height = info[kCGImagePropertyPixelHeight] as? Int,
          (16...16384).contains(width), (16...16384).contains(height), width * height <= 100_000_000 else { return nil }
    for edge in [2048,1536,1024] {
        let options: [CFString:Any] = [kCGImageSourceCreateThumbnailFromImageAlways:true,
            kCGImageSourceCreateThumbnailWithTransform:true, kCGImageSourceThumbnailMaxPixelSize:edge,
            kCGImageSourceShouldCacheImmediately:true]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source,0,options as CFDictionary),
              max(image.width,image.height) <= edge else { return nil }
        if let result = pocketJPEG(image, quality:edge == 2048 ? 0.9 : 0.8) { return result }
    }
    return nil
}

func pocketJPEG(_ image: CGImage, quality:Double) -> Data? {
    let result = NSMutableData()
    guard let dst = CGImageDestinationCreateWithData(result, "public.jpeg" as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(dst, image, [kCGImageDestinationLossyCompressionQuality:quality] as CFDictionary)
    guard CGImageDestinationFinalize(dst), result.length <= 1048576 else { return nil }
    return result as Data
}

/// Crop a normalized [0..1] ROI from a live JPEG frame off the IPC queue for fine detail inspection.
func pocketCrop(_ args:[String:Any]) -> Data? {
    guard let text=args["jpeg"] as? String, text.utf8.count<=1500000,
          let x=(args["x"] as? NSNumber)?.doubleValue, let y=(args["y"] as? NSNumber)?.doubleValue,
          let w=(args["width"] as? NSNumber)?.doubleValue, let h=(args["height"] as? NSNumber)?.doubleValue,
          x.isFinite, y.isFinite, w.isFinite, h.isFinite,
          x >= 0, y >= 0, w >= 0.05, h >= 0.05, w <= 1, h <= 1, x + w <= 1.001, y + h <= 1.001,
          let data=Data(base64Encoded:text), data.starts(with:[0xff,0xd8]),
          let source=CGImageSourceCreateWithData(data as CFData,nil),
          let full=CGImageSourceCreateImageAtIndex(source,0,nil),
          full.width >= 16, full.height >= 16 else { return nil }
    let imgW = Double(full.width), imgH = Double(full.height)
    let px = max(0, min(full.width - 16, Int(floor(x * imgW))))
    let py = max(0, min(full.height - 16, Int(floor(y * imgH))))
    let pw = max(16, min(full.width - px, Int(ceil(w * imgW))))
    let ph = max(16, min(full.height - py, Int(ceil(h * imgH))))
    guard let cropped = full.cropping(to: CGRect(x: px, y: py, width: pw, height: ph)) else { return nil }
    let maxSide = max(cropped.width, cropped.height)
    let outImage: CGImage
    if maxSide > 960 {
        let scale = 960.0 / Double(maxSide)
        let nw = max(16, Int(round(Double(cropped.width) * scale)))
        let nh = max(16, Int(round(Double(cropped.height) * scale)))
        let color = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(data:nil,width:nw,height:nh,bitsPerComponent:8,bytesPerRow:nw*4,
                                  space:color,bitmapInfo:CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        ctx.interpolationQuality = .high
        ctx.draw(cropped, in: CGRect(x:0,y:0,width:nw,height:nh))
        guard let scaled = ctx.makeImage() else { return nil }
        outImage = scaled
    } else {
        outImage = cropped
    }
    return pocketJPEG(outImage,quality:0.88)
}
