import Foundation
import AudioToolbox
@preconcurrency import AVFoundation
#if os(macOS)
import CoreAudio
#endif

/// All graph mutations are serialized. The tap copies at most four buffers across to this queue.
final class PocketAudio: @unchecked Sendable {
    private let q = DispatchQueue(label:"pocket-use.audio"), slots = DispatchSemaphore(value:4)
    private let emit: NativeEmit
    private lazy var engine = AVAudioEngine()
    private lazy var player = AVAudioPlayerNode()
    private var attached = false, closed = false, audible = false, first = true
    private var utterance: String?, format: AVAudioFormat?, route = "speaker"
    private var generation = 0, scheduled = 0, credit: NativeReply?, drain: NativeReply?
    private var mic = false, micGeneration = 0, tap = false, watching = false
    private var observers = [NSObjectProtocol]()
    init(emit:@escaping NativeEmit) { self.emit = emit }
    func handle(_ op:String,_ args:[String:Any],reply:@escaping NativeReply) {
        q.async { [self] in
            do {
                guard !self.closed else { throw BridgeFault.closed }
                switch op {
                case "audio.begin":
                    guard self.utterance == nil, let id = args["id"] as? String, !id.isEmpty, id.utf8.count <= 256,
                          let rate = args["rate"] as? Int, (8000...192000).contains(rate),
                          let f = AVAudioFormat(standardFormatWithSampleRate:Double(rate),channels:1) else { throw BridgeFault.rejected }
                    self.observe(); try self.activate(microphone:self.mic)
                    if !self.attached { self.engine.attach(self.player); self.attached = true }
                    if self.format?.sampleRate != f.sampleRate {
                        self.engine.disconnectNodeOutput(self.player)
                        self.engine.connect(self.player,to:self.engine.mainMixerNode,format:f); self.format = f
                    }
                    try self.run(); self.generation += 1; self.first = true; self.utterance = id
                    self.publishRoute(); reply(.success(true))
                case "audio.chunk":
                    guard let id = args["id"] as? String, id == self.utterance, self.drain == nil, self.credit == nil,
                          let b = args["bytes"] as? String,b.utf8.count <= 87384,let raw = Data(base64Encoded:b),
                          !raw.isEmpty,raw.count <= 65536,raw.count % 2 == 0,let f = self.format else { throw BridgeFault.rejected }
                    let initial = self.first, gen = self.generation
                    let prefix = initial ? try self.buffer(Data(raw.prefix(2)),f) : nil
                    let rest = initial ? Data(raw.dropFirst(2)) : raw
                    let body = rest.isEmpty ? nil : try self.buffer(rest,f)
                    self.scheduled += 1; self.first = false
                    if let prefix {
                        let only = body == nil
                        self.player.scheduleBuffer(prefix,completionCallbackType:.dataPlayedBack) { [weak self] _ in
                            guard let s = self else { return }; s.q.async {
                                guard s.generation == gen, s.utterance == id else { return }
                                s.audible = true; s.playEvent(id,"start"); if only { s.played(gen) }
                            }
                        }
                    }
                    if let body {
                        self.player.scheduleBuffer(body,completionCallbackType:.dataPlayedBack) { [weak self] _ in
                            guard let s = self else { return }; s.q.async { s.played(gen) }
                        }
                    }
                    if initial { self.player.play() }
                    if self.scheduled == 3 { self.credit = reply } else { reply(.success(true)) }
                case "audio.end":
                    guard let id = args["id"] as? String,self.utterance == id,self.drain == nil else { throw BridgeFault.rejected }
                    self.drain = reply; self.finish()
                case "audio.stop": self.cancel(); reply(.success(true))
                case "mic.open":
                    guard !self.mic else { throw BridgeFault.rejected }
                    if AVCaptureDevice.authorizationStatus(for:.audio) == .notDetermined {
                        self.micGeneration += 1
                        let gen = self.micGeneration
                        AVCaptureDevice.requestAccess(for:.audio) { granted in
                            self.q.async {
                                guard granted,!self.closed,self.micGeneration == gen else { reply(.failure(BridgeFault.unavailable));return }
                                self.handle("mic.open",[:],reply:reply)
                            }
                        }
                        return
                    }
                    guard AVCaptureDevice.authorizationStatus(for:.audio) == .authorized else { throw BridgeFault.unavailable }
                    self.observe(); try self.activate(microphone:true)
                    do { try self.openMic(); self.mic = true; self.publishRoute(); reply(.success(true)) }
                    catch { self.removeMic(); throw error }
                case "mic.close": self.removeMic(); self.idle(); reply(.success(true))
                default: throw BridgeFault.rejected
                }
            } catch { self.idle(); reply(.failure(error)) }
        }
    }
    private func buffer(_ data:Data,_ f:AVAudioFormat) throws -> AVAudioPCMBuffer {
        guard let b = AVAudioPCMBuffer(pcmFormat:f,frameCapacity:AVAudioFrameCount(data.count/2)),
              let dst = b.floatChannelData?[0] else { throw BridgeFault.unavailable }
        b.frameLength = b.frameCapacity
        data.withUnsafeBytes { (p:UnsafeRawBufferPointer) in
            for i in 0..<Int(b.frameLength) { dst[i] = Float(Int16(littleEndian:p.loadUnaligned(fromByteOffset:i*2,as:Int16.self)))/32768 }
        }
        return b
    }
    private func played(_ gen:Int) {
        guard generation == gen,scheduled > 0 else { return }
        scheduled -= 1; let cb = credit; credit = nil; cb?(.success(true)); finish()
    }
    private func finish() {
        guard scheduled == 0,let cb = drain,let id = utterance else { return }
        generation += 1; if audible { playEvent(id,"end") }
        utterance = nil; audible = false; drain = nil; player.stop(); idle(); cb(.success(true))
    }
    private func cancel() {
        generation += 1; if attached { player.stop() }; if audible,let id = utterance { playEvent(id,"end") }
        utterance = nil; audible = false; scheduled = 0
        credit?(.failure(BridgeFault.closed)); drain?(.failure(BridgeFault.closed)); credit = nil; drain = nil; idle()
    }
    private func playEvent(_ id:String,_ phase:String) { emit("playback",["utteranceId":id,"phase":phase,"route":route]) }
    private func run() throws { if !engine.isRunning { engine.prepare(); try engine.start() } }
    private final class Drops: @unchecked Sendable {
        let lock = NSLock(); var count = 0
        func add(){lock.lock();count += 1;lock.unlock()}
        func take()->Int{lock.lock();defer{lock.unlock()};let n = count;count = 0;return n}
    }
    private func openMic() throws {
        let input = engine.inputNode, src = input.outputFormat(forBus:0)
        guard src.commonFormat == .pcmFormatFloat32, !src.isInterleaved, (1...8).contains(src.channelCount),(8000...192000).contains(src.sampleRate),
              let dst = AVAudioFormat(commonFormat:.pcmFormatInt16,sampleRate:16000,channels:1,interleaved:true),
              let cv = AVAudioConverter(from:src,to:dst) else { throw BridgeFault.unavailable }
        cv.primeMethod = .none; micGeneration += 1; let gen = micGeneration, drops = Drops()
        input.installTap(onBus:0,bufferSize:1024,format:src) { [weak self] b,_ in
            guard let s = self, b.frameLength > 0, b.frameLength <= 16384 else { return }
            // A conversion queued before a pause may finish after resuming.
            // Runtime accounts for PCM duration using this end timestamp.
            let capturedAt = PocketClock.now()
            guard s.slots.wait(timeout:.now()) == .success else { drops.add(); return }
            guard let copy = AVAudioPCMBuffer(pcmFormat:src,frameCapacity:b.frameLength) else { s.slots.signal();drops.add();return }
            copy.frameLength = b.frameLength
            guard let source=b.floatChannelData,let dest=copy.floatChannelData else { s.slots.signal();drops.add();return }
            for channel in 0..<Int(src.channelCount) {
                dest[channel].update(from:source[channel],count:Int(b.frameLength))
            }
            s.q.async {
                defer { s.slots.signal() }; guard gen == s.micGeneration,s.mic else { return }
                let n = drops.take()
                if n > 0 { cv.reset(); s.emit("lifecycle",["type":"mediaGap","stream":"user_mic","dropped":n]) }
                let cap = AVAudioFrameCount(ceil(Double(copy.frameLength)*16000/src.sampleRate))+64
                guard let out = AVAudioPCMBuffer(pcmFormat:dst,frameCapacity:cap) else { return }
                var fed = false,err:NSError?
                let st = cv.convert(to:out,error:&err) { _,status in
                    if fed { status.pointee = .noDataNow; return nil }; fed = true; status.pointee = .haveData; return copy
                }
                guard st != .error,err == nil else { cv.reset();drops.add();return }
                if out.frameLength > 0,let p = out.audioBufferList.pointee.mBuffers.mData {
                    s.emit("mic",["sourceAtMs":capturedAt,"sampleRateHz":16000,"channels":1,"pcm":Data(bytes:p,count:Int(out.frameLength)*2).base64EncodedString()])
                }
            }
        }; tap = true; try run()
    }
    private func removeMic() { micGeneration += 1; mic = false; if tap { engine.inputNode.removeTap(onBus:0); tap = false } }
    private func activate(microphone:Bool) throws {
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        if microphone {
            try session.setCategory(.playAndRecord,mode:.voiceChat,options:[.defaultToSpeaker,.allowBluetoothHFP])
            #if !targetEnvironment(simulator)
            try? engine.inputNode.setVoiceProcessingEnabled(true)
            #endif
        } else {
            try session.setCategory(.playback,mode:.default,options:[.mixWithOthers])
        }
        try session.setActive(true)
        #endif
    }
    private func idle() {
        guard watching, utterance == nil, !mic else { return }
        if engine.isRunning { engine.stop() }
    }
    private func observe() {
        guard !watching else { return }; watching = true
        let center = NotificationCenter.default
        func listen(_ name:Notification.Name,_ change:@escaping ()->Void) {
            observers.append(center.addObserver(forName:name,object:nil,queue:nil) { [weak self] _ in
                guard let s = self else { return }; s.q.async { if !s.closed {change()} }
            })
        }
        #if os(iOS)
        listen(AVAudioSession.routeChangeNotification) { [weak self] in self?.publishRoute() }
        listen(AVAudioSession.interruptionNotification) { [weak self] in self?.resetGraph() }
        #endif
        listen(.AVAudioEngineConfigurationChange) { [weak self] in if let s = self { s.publishRoute(); if !s.engine.isRunning { s.resetGraph() } } }
    }
    private func resetGraph() {
        let hadMic = mic
        removeMic(); cancel()
        if hadMic {
            emit("lifecycle",["type":"mediaGap","stream":"user_mic","dropped":1])
            emit("lifecycle",["type":"micInvalidated"])
        }
        emit("lifecycle",["type":"audioRoute","output":"speaker","userMic":"unavailable"])
    }
    private func publishRoute() {
        route = "speaker"; var input = "unavailable"
        #if os(iOS)
        (route,input) = PocketLifecycle.audioRoute()
        #elseif os(macOS)
        var prop = AudioObjectPropertyAddress(mSelector:kAudioHardwarePropertyDefaultOutputDevice,mScope:kAudioObjectPropertyScopeGlobal,mElement:kAudioObjectPropertyElementMain)
        var device = AudioDeviceID(0), size: UInt32 = 4
        if AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject),&prop,0,nil,&size,&device) == noErr {
            prop = AudioObjectPropertyAddress(mSelector:kAudioDevicePropertyDataSource,mScope:kAudioDevicePropertyScopeOutput,mElement:kAudioObjectPropertyElementMain)
            var source:UInt32 = 0
            if AudioObjectGetPropertyData(device,&prop,0,nil,&size,&source) == noErr && source == 0x6864706e { route = "headphones" }
        }
        #endif
        emit("lifecycle",["type":"audioRoute","output":route,"userMic":input])
    }
    func close() { q.async { if !self.closed { self.closed = true;self.observers.forEach(NotificationCenter.default.removeObserver);self.observers = [];self.removeMic();self.cancel() } } }
}

