#if OPENPOCKET_SELF_TEST && os(macOS)
import Foundation
import Darwin
import CoreBluetooth
import CoreGraphics
import CoreVideo
import ImageIO

@main enum OpenPocketBridgeSelfTest {
    static func testJPEGSampling() {
        let step = PocketJPEGSampler.desktopInterval
        func take(_ clock:inout PocketJPEGSampler, _ now:Double, interval:Double = PocketJPEGSampler.desktopInterval) -> Bool {
            guard clock.ready(at:now, interval:interval) else { return false }
            clock.sampled(at:now, interval:interval)
            return true
        }
        // Integer milliseconds, alternating decode jitter and a large uptime.
        // Normal 25/30 fps input should pass in full, faster input is capped.
        let jitter: [Double] = [0, 2, -2, 1, -1]
        for fps in [25, 30, 60, 120] {
            var clock = PocketJPEGSampler()
            var accepted = 0
            for i in 0..<(fps * 20) {
                let stamp = 123_456_789_123.0 + (Double(i) * 1000 / Double(fps)).rounded() + jitter[i % jitter.count]
                clock.setPreviewEnabled(true)
                if take(&clock, stamp) { accepted += 1 }
            }
            precondition(accepted == min(fps, 30) * 20)
        }

        var clock = PocketJPEGSampler()
        precondition(take(&clock, 0)) // Startup is waiting for its first JPEG.
        clock.setPreviewEnabled(true)
        precondition(take(&clock, 29))
        precondition(!take(&clock, 58)) // Early frames do not advance future deadlines.
        precondition(take(&clock, 66))
        precondition(take(&clock, 60_000))
        precondition(!take(&clock, 60_001))
        precondition(!take(&clock, 60_020))
        precondition(take(&clock, 60_000 + step))
        clock.setPreviewEnabled(false)
        clock.setPreviewEnabled(true)
        precondition(take(&clock, 90_000))
        precondition(!take(&clock, 90_001))
        clock = PocketJPEGSampler() // A new publisher gets a new clock.
        precondition(take(&clock, 90_001))

        // No early tolerance on the low-power paths. A failed JPEG conversion
        // must not consume a sampling opportunity.
        for interval in [250.0, 500.0, 1000.0, 1200.0, 1500.0] {
            var limited = PocketJPEGSampler()
            precondition(take(&limited, 0))
            precondition(!take(&limited, interval - 1, interval:interval))
            precondition(limited.ready(at:interval, interval:interval))
            precondition(take(&limited, interval, interval:interval))
            precondition(!take(&limited, interval + 1))
            precondition(take(&limited, interval + step))
        }
    }

    static func testMediaPrivacy() {
        let queue = PocketMediaQueue()
        precondition(queue.offer(PocketMediaEvent(name:"camera",data:[:],at:8)))
        _ = queue.offer(PocketMediaEvent(name:"frame",data:[:],at:9))
        queue.setPaused(true,now:10)
        precondition(!queue.offer(PocketMediaEvent(name:"mic",data:[:],at:11)))
        precondition(queue.next() == nil)
        queue.setPaused(false,now:20)
        precondition(!queue.offer(PocketMediaEvent(name:"camera",data:[:],at:20)))
        precondition(!queue.offer(PocketMediaEvent(name:"frame",data:["captureEarliestMs":19.0],at:21)))
        precondition(queue.offer(PocketMediaEvent(name:"frame",data:["captureEarliestMs":NSNull()],at:22)))
        precondition(queue.next()?.at == 22 && queue.next() == nil)

        let bus = PocketNativePreviewBus(), first = UUID(), second = UUID()
        var image:CVPixelBuffer?
        precondition(CVPixelBufferCreate(nil, 2, 2, kCVPixelFormatType_32BGRA, nil, &image) == kCVReturnSuccess)
        var output = [Int]()
        bus.attach({ _, pts in output.append(pts) }, onClear:{ output.append(-1) })
        bus.beginSession(first)
        bus.publish(image!,ptsMs:1,owner:first,earliestMs:1)
        bus.setPublishing(true,owner:first,now:2)
        bus.publish(image!,ptsMs:3,owner:first,earliestMs:3)
        bus.setPublishing(false,owner:first,now:4)
        bus.publish(image!,ptsMs:5,owner:first,earliestMs:5)
        bus.setPublishing(true,owner:first,now:6)
        bus.publish(image!,ptsMs:7,owner:first,earliestMs:6)
        bus.publish(image!,ptsMs:8,owner:first,earliestMs:8)
        bus.beginSession(second)
        bus.setPublishing(true,owner:second,now:9)
        bus.endSession(first)
        bus.setPublishing(true,owner:first,now:10)
        bus.publish(image!,ptsMs:11,owner:first,earliestMs:11)
        bus.publish(image!,ptsMs:12,owner:second,earliestMs:12)
        bus.setHostVisible(false)
        bus.publish(image!,ptsMs:13,owner:second,earliestMs:13)
        precondition(output == [3,-1,8,-1,12,-1])

        var recovery = PocketDecodeRecovery()
        for _ in 1...9 { precondition(recovery.canRetryAfterError()) }
        precondition(!recovery.canRetryAfterError())
        recovery.decodedPicture()
        precondition(recovery.canRetryAfterError())
    }
    static func testGattTransfers() {
        let bytes = Data((0..<93).map(UInt8.init))
        var unacknowledged = PocketATTWrite(frame:bytes,mtu:20,withResponse:false)!
        var collected = Data()
        for length in [20,20,20,20,13] {
            precondition(unacknowledged.next(hasCredit:false) == nil)
            let chunk = unacknowledged.next(hasCredit:true)!
            precondition(chunk.count == length)
            collected.append(chunk)
        }
        precondition(collected == bytes && unacknowledged.complete && unacknowledged.chunks == 5 && unacknowledged.mtu == 20 && unacknowledged.bytes == 93 && unacknowledged.next(hasCredit:true) == nil)
        precondition(!unacknowledged.acknowledge())
        for length in [1,20,40,93,1023] {
            let frame = Data(repeating:5,count:length)
            var acknowledged = PocketATTWrite(frame:frame,mtu:20,withResponse:true)!
            var received = Data()
            while let chunk = acknowledged.next(hasCredit:false) {
                received.append(chunk)
                precondition(chunk.count <= 20 && !acknowledged.complete)
                precondition(acknowledged.next(hasCredit:true) == nil && acknowledged.acknowledge())
                precondition(!acknowledged.acknowledge())
            }
            precondition(acknowledged.complete && received == frame)
        }
        precondition(PocketATTWrite(frame:bytes,mtu:0,withResponse:false) == nil)
        precondition(PocketATTWrite(frame:Data(count:1024),mtu:20,withResponse:false) == nil)
        precondition(PocketNotifyDecision.result(required:true,notifying:true,succeeded:true) == .ready)
        precondition(PocketNotifyDecision.result(required:true,notifying:true,succeeded:false) == .fail)
        precondition(PocketNotifyDecision.result(required:true,notifying:false,succeeded:true) == .fail)
        precondition(PocketNotifyDecision.result(required:false,notifying:false,succeeded:false) == .ignore)
        precondition(PocketNotifyDecision.result(required:false,notifying:true,succeeded:true) == .ignore)
        let underlying = NSError(domain:CBATTErrorDomain,code:5,userInfo:[NSLocalizedDescriptionKey:"private fixture"])
        let safe = nativeErrorFields(PocketBLEFailure(.write,cause:underlying))
        precondition(safe.count == 2 && safe["code"] as? String == "BLE_WRITE_FAILED" && safe["attStatus"] as? Int == 5)
        for error in [NSError(domain:"other",code:5),NSError(domain:CBATTErrorDomain,code:256)] {
            let fields = nativeErrorFields(PocketBLEFailure(.write,cause:error))
            precondition(fields.count == 1 && fields["code"] as? String == "BLE_WRITE_FAILED")
        }
        precondition(nativeErrorFields(underlying) as? [String:String] == ["code":"NATIVE_UNAVAILABLE"])

        func packet(_ cmd:UInt8) -> Data {
            var data:[UInt8] = [0x55, UInt8(13+register.count), 4]
            data.append(UInt8(checksum(data[...],initial:0x77,polynomial:0x8c)))
            data += [2,0x48,1,0,0x40,0,cmd] + register
            let crc = checksum(data[...],initial:0x3692,polynomial:0x8408)
            data += [UInt8(truncatingIfNeeded:crc),UInt8(crc>>8)]
            return Data(data)
        }
        let address = "192.168.9.1", valid = packet(0x81)
        precondition(checkedBLEWrite(valid.base64EncodedString(),receiverAddress:address) == valid)
        // Verify 02->48 00/81 (flags=0xC0) APP_IDENTITY_RECORD reply is allowed for UDP:9004 1 Hz poll.
        var idReply:[UInt8] = [0x55, UInt8(13+appIdentityReply.count), 4]
        idReply.append(UInt8(checksum(idReply[...],initial:0x77,polynomial:0x8c)))
        idReply += [2,0x48,0x34,0x12,0xc0,0,0x81] + appIdentityReply
        let idCrc = checksum(idReply[...],initial:0x3692,polynomial:0x8408)
        idReply += [UInt8(truncatingIfNeeded:idCrc),UInt8(idCrc>>8)]
        precondition(Frame(idReply).map { allowed($0, receiverAddress: address) } == true)
        // Verify 04/4C FE 09 bidirectional 180° flip and manual steer rate limits.
        func gimbalFrame(_ cmdId:UInt8,_ payload:[UInt8]) -> Frame {
            var d:[UInt8] = [0x55, UInt8(13+payload.count), 4]
            d.append(UInt8(checksum(d[...],initial:0x77,polynomial:0x8c)))
            d += [2,4,0x31,0,0x40,4,cmdId] + payload
            let c = checksum(d[...],initial:0x3692,polynomial:0x8408)
            d += [UInt8(truncatingIfNeeded:c),UInt8(c>>8)]
            return Frame(d)!
        }
        precondition(allowed(gimbalFrame(0x4c,[0xfe,0x09]), receiverAddress: address))
        precondition(allowed(gimbalFrame(0x4c,[0xfe,0x04]), receiverAddress: address))
        precondition(allowed(gimbalFrame(0x4c,[0xfe,0x05]), receiverAddress: address))
        precondition(allowed(gimbalFrame(0x4c,[0xfe,0x08]), receiverAddress: address))
        precondition(!allowed(gimbalFrame(0x4c,[0xfe,0x0a]), receiverAddress: address))
        // 04/0C active vector <= 2592 units (120 deg/s), or a disabled zero stop.
        precondition(allowed(gimbalFrame(0x0c,[0x32,0,0x2c,0x01,0,0,0xc1,0]), receiverAddress: address))
        precondition(allowed(gimbalFrame(0x0c,[0,0,0,0,0,0,0,0]), receiverAddress: address))
        precondition(allowed(gimbalFrame(0x0c,[0x20,0x0a,0,0,0,0,0xc1,0]), receiverAddress: address))
        precondition(!allowed(gimbalFrame(0x0c,[0x21,0x0a,0,0,0,0,0xc1,0]), receiverAddress: address))
        precondition(!allowed(gimbalFrame(0x0c,[0x20,0x0a,1,0,0,0,0xc1,0]), receiverAddress: address))
        // 04/14 single-step bounds (±45° yaw, ±30° pitch/roll), 3-axis flags=0, and 5..120 deg/s.
        precondition(allowed(gimbalFrame(0x14,[0xc2,0x01,0,0,0,0,4,4]), receiverAddress: address))
        precondition(!allowed(gimbalFrame(0x14,[0xc2,0x01,0,0,0,0,4,3]), receiverAddress: address))
        precondition(allowed(gimbalFrame(0x14,[0x96,0,0,0,0,0,4,2]), receiverAddress: address))
        precondition(allowed(gimbalFrame(0x14,[0xc2,0x01,0xc8,0,0x2c,0x01,0,10]), receiverAddress: address))
        precondition(allowed(gimbalFrame(0x14,[0x96,0,0,0,0,0,4,30]), receiverAddress: address))
        // 46° yaw, 45° in 0.1s (450°/s), 45°+30° in 0.2s (>120°/s), 5° in 0.1s (<0.2s floor),
        // non-zero roll with flags=4, and 10° in 2.1s (<5°/s) are all rejected.
        precondition(!allowed(gimbalFrame(0x14,[0xcc,0x01,0,0,0,0,4,10]), receiverAddress: address))
        precondition(!allowed(gimbalFrame(0x14,[0xc2,0x01,0,0,0,0,4,1]), receiverAddress: address))
        precondition(!allowed(gimbalFrame(0x14,[0xc2,0x01,0,0,0x2c,0x01,4,2]), receiverAddress: address))
        precondition(!allowed(gimbalFrame(0x14,[0x32,0,0,0,0,0,4,1]), receiverAddress: address))
        precondition(!allowed(gimbalFrame(0x14,[0x32,0,0x32,0,0,0,4,2]), receiverAddress: address))
        precondition(!allowed(gimbalFrame(0x14,[0x64,0,0,0,0,0,4,21]), receiverAddress: address))
        // Verify Round 20 gimbal mode/speed (04/4C, 04/50) and bounded camera controls (02/xx) allowlist.
        func ctrlFrame(_ rcv:UInt8,_ set:UInt8,_ id:UInt8,_ payload:[UInt8]) -> Frame {
            var d:[UInt8] = [0x55, UInt8(13+payload.count), 4]
            d.append(UInt8(checksum(d[...],initial:0x77,polynomial:0x8c)))
            d += [2,rcv,0x41,0,0x40,set,id] + payload
            let c = checksum(d[...],initial:0x3692,polynomial:0x8408)
            d += [UInt8(truncatingIfNeeded:c),UInt8(c>>8)]
            return Frame(d)!
        }
        precondition(allowed(ctrlFrame(4,4,0x4c,[2,8]), receiverAddress: address))
        precondition(allowed(ctrlFrame(4,4,0x50,[0,4,1,1]), receiverAddress: address))
        precondition(allowed(ctrlFrame(4,4,0x50,[0,5,1,0]), receiverAddress: address))
        precondition(!allowed(ctrlFrame(4,4,0x50,[0,5,1,9]), receiverAddress: address))
        precondition(allowed(ctrlFrame(1,2,0x01,[1]), receiverAddress: address))
        precondition(allowed(ctrlFrame(1,2,0x02,[1]), receiverAddress: address))
        precondition(allowed(ctrlFrame(1,2,0x1e,[4,0]), receiverAddress: address))
        precondition(allowed(ctrlFrame(1,2,0x2a,[5]), receiverAddress: address))
        precondition(allowed(ctrlFrame(1,2,0x2c,[6,56,0,0,0]), receiverAddress: address))
        precondition(!allowed(ctrlFrame(1,2,0x2c,[6,10,0,0,0]), receiverAddress: address))
        precondition(allowed(ctrlFrame(1,2,0x2e,[0x10]), receiverAddress: address))
        precondition(!allowed(ctrlFrame(1,2,0x2e,[0x20]), receiverAddress: address))
        precondition(allowed(ctrlFrame(1,2,0x42,[0x3d]), receiverAddress: address))
        precondition(allowed(ctrlFrame(1,2,0xb8,[0x0a,0x4e,0xc8,0x00]), receiverAddress: address))
        precondition(allowed(ctrlFrame(1,2,0xb8,[0x0a,0x4e,0x20,0x03]), receiverAddress: address)) // 800 = 4.0x
        precondition(!allowed(ctrlFrame(1,2,0xb8,[0x0a,0x4e,0x64,0x00]), receiverAddress: address)) // 100 < 200 rejected
        precondition(!allowed(ctrlFrame(1,2,0xb8,[0x0a,0x4e,0xe8,0x03]), receiverAddress: address)) // 1000 > 800 rejected
        precondition(allowed(ctrlFrame(1,2,0xff,[0,0x15,0,0x0d,0,0,0]), receiverAddress: address))
        // Verify Pocket 3 ActiveTrack 02/A5 poll and 02/A6 start/stop tracking box bounds.
        precondition(allowed(ctrlFrame(1,2,0xa5,[0]), receiverAddress: address))
        precondition(!allowed(ctrlFrame(1,2,0xa5,[1]), receiverAddress: address))
        let stopTrack = [UInt8](repeating: 0, count: 21)
        precondition(allowed(ctrlFrame(1,2,0xa6,stopTrack), receiverAddress: address))
        var badZeroEnable = [UInt8](repeating: 0, count: 21); badZeroEnable[0] = 1
        precondition(!allowed(ctrlFrame(1,2,0xa6,badZeroEnable), receiverAddress: address))
        func f32Bytes(_ v: Float) -> [UInt8] {
            let b = v.bitPattern
            return [UInt8(b & 0xff), UInt8((b >> 8) & 0xff), UInt8((b >> 16) & 0xff), UInt8((b >> 24) & 0xff)]
        }
        let startTrack = [UInt8(1), 0, 0, 1, 0] + f32Bytes(0.5) + f32Bytes(0.5) + f32Bytes(0.25) + f32Bytes(0.3)
        let minTrack = [UInt8(1), 0, 0, 2, 0] + f32Bytes(0.5) + f32Bytes(0.5) + f32Bytes(0.02) + f32Bytes(0.02)
        precondition(allowed(ctrlFrame(1,2,0xa6,startTrack), receiverAddress: address))
        precondition(allowed(ctrlFrame(1,2,0xa6,minTrack), receiverAddress: address))
        let badTrack = [UInt8(1), 0, 0, 1, 0] + f32Bytes(1.5) + f32Bytes(0.5) + f32Bytes(0.25) + f32Bytes(0.3)
        precondition(!allowed(ctrlFrame(1,2,0xa6,badTrack), receiverAddress: address))
        precondition(!allowed(ctrlFrame(1,2,0x72,[0]), receiverAddress: address)) // format SD strictly blocked
        precondition(allowed(ctrlFrame(8,8,0x79,[0]), receiverAddress: address))
        // Verify FishPocketBridge.validDatagram accepts UDP pktType=5 STA datagrams for all approved STA
        // coordinates (including 02/A5 and 02/A6 ActiveTrack) and rejects unapproved/BLE-only frames.
        func staWrap(_ frame: Frame) -> String {
            let bodyCount = 12 + frame.bytes.count
            let total = 8 + bodyCount
            var pkt = [UInt8](repeating: 0, count: total)
            let sizeField = total | 0x8000
            pkt[0] = UInt8(sizeField & 0xff); pkt[1] = UInt8((sizeField >> 8) & 0xff)
            pkt[2] = 0x34; pkt[3] = 0x12 // session
            pkt[4] = 0x10; pkt[5] = 0x00 // seq
            pkt[6] = 5 // pktType=5 (command)
            for i in 0..<7 { pkt[7] ^= pkt[i] }
            pkt[8] = 0x08; pkt[9] = 0x00 // peerAck
            pkt[10] = 0x10; pkt[11] = 0x00 // routing seq
            pkt[16] = 1; pkt[17] = 1
            for (i, b) in frame.bytes.enumerated() { pkt[20 + i] = b }
            return Data(pkt).base64EncodedString()
        }
        for staFrame in [
            ctrlFrame(1,2,0xa5,[0]),
            ctrlFrame(1,2,0xa6,startTrack),
            ctrlFrame(1,2,0xa6,minTrack),
            ctrlFrame(1,2,0xa6,stopTrack),
            gimbalFrame(0x0c,[0,0,0,0,0,0,0,0]),
            gimbalFrame(0x14,[0x96,0,0,0,0,0,4,2]),
            gimbalFrame(0x4c,[0xfe,0x09]),
            ctrlFrame(4,4,0x50,[0,5,1,0]),
            ctrlFrame(1,2,0xb8,[0x0a,0x4e,0xc8,0x00]),
            ctrlFrame(1,2,0xff,[0,0x15,0,0x0d,0,0,0]),
            ctrlFrame(1,2,0x24,[0x02]),
            ctrlFrame(1,2,0x28,[0x01,0x32,0x80,0,0,0,0x40]),
            ctrlFrame(1,2,0x29,[]),
            ctrlFrame(1,2,0x2b,[]),
            ctrlFrame(1,2,0x46,[0x02]),
            ctrlFrame(1,2,0x4a,[0,1,3,0,0,0]),
            ctrlFrame(1,2,0x68,[0x01]),
            ctrlFrame(1,2,0x69,[]),
            ctrlFrame(1,2,0x8e,[1,1,0x0f,0,1,4]),
            ctrlFrame(1,2,0x8e,[1,1,0x3b,0,2,1,1]),
            ctrlFrame(1,2,0x8e,[0,1,0x0f,0]),
            ctrlFrame(1,2,0xa0,[]),
            ctrlFrame(1,2,0x12,[0x00,0x01]),
            ctrlFrame(1,2,0x12,[0x00,0x03]),
            ctrlFrame(1,2,0xe1,[0x01]),
            ctrlFrame(8,8,0x79,[0]),
            Frame(idReply)!,
        ] {
            precondition(FishPocketBridge.validDatagram(staWrap(staFrame), address))
        }
        precondition(!FishPocketBridge.validDatagram(staWrap(ctrlFrame(1,2,0x12,[0x00,0x02])), address))
        // Verify 08/78 allows up to 20000 kbps, copy2SD (p[6]=2|3), and bitrateAdaptive (p[7]=0|1), while rejecting >20000.
        let rtmpUrl = Array(("rtmp://" + address + ":1935/live/pocket").utf8)
        func rtmpFrame(_ rate: Int, _ fovByte: UInt8, _ adaptiveByte: UInt8) -> Frame {
            let payload: [UInt8] = [0, UInt8(11 + rtmpUrl.count), 0, 0x0a, UInt8(rate & 0xff), UInt8(rate >> 8),
                                    fovByte, adaptiveByte, 3, 0, 0, 0, UInt8(rtmpUrl.count), 0] + rtmpUrl
            var d: [UInt8] = [0x55, UInt8(13 + payload.count), 4]
            d.append(UInt8(checksum(d[...], initial: 0x77, polynomial: 0x8c)))
            d += [2, 8, 0x55, 0, 0x40, 8, 0x78] + payload
            let c = checksum(d[...], initial: 0x3692, polynomial: 0x8408)
            d += [UInt8(truncatingIfNeeded: c), UInt8(c >> 8)]
            return Frame(d)!
        }
        precondition(allowed(rtmpFrame(10000, 3, 1), receiverAddress: address))
        precondition(allowed(rtmpFrame(20000, 2, 0), receiverAddress: address))
        precondition(!allowed(rtmpFrame(20001, 2, 0), receiverAddress: address))
        precondition(!allowed(rtmpFrame(6000, 4, 0), receiverAddress: address))
        precondition(!FishPocketBridge.validDatagram(staWrap(ctrlFrame(1,2,0x28,[0x01,0x01,0x80,0,0,0,0x40])), address))
        precondition(!FishPocketBridge.validDatagram(staWrap(ctrlFrame(1,2,0x8e,[1,1,0x39,0,1,1])), address))
        precondition(!FishPocketBridge.validDatagram(staWrap(ctrlFrame(1,2,0x4a,[0,1,9,0,0,0])), address))
        precondition(!FishPocketBridge.validDatagram(staWrap(ctrlFrame(1,2,0xa6,badTrack)), address))
        precondition(!FishPocketBridge.validDatagram(staWrap(ctrlFrame(1,2,0xa5,[1])), address))
        precondition(!FishPocketBridge.validDatagram(staWrap(ctrlFrame(1,2,0x72,[0])), address))
        precondition(!FishPocketBridge.validDatagram(staWrap(ctrlFrame(7,7,0x45,pairPayload)), address))
        var broken = valid; broken[broken.count-1] ^= 1
        for invalid in [packet(0x82), broken, Data(count:1024)] {
            precondition(checkedBLEWrite(invalid.base64EncodedString(),receiverAddress:address) == nil)
        }
        let id = UUID()
        precondition(PocketCandidate(id:id,advertisedName:nil,cachedName:nil,hasFFF0:false,rssi:-42,selected:id) != nil)
        precondition(PocketCandidate(id:UUID(),advertisedName:"Pocket 3",cachedName:nil,hasFFF0:true,rssi:-42,selected:id) == nil)
    }
    static func main() throws {
        if CommandLine.arguments.dropFirst().elementsEqual(["--webcam-fixture"]) {
            try PocketWebcam.emitWebcamFixture()
            return
        }
        if CommandLine.arguments.dropFirst().elementsEqual(["--webcam-self-test"]) {
            try PocketWebcam.webcamSelfTest()
            return
        }
        precondition(checkedDirectPeer([:],local:"192.168.2.18",usb:false) == "192.168.2.1")
        let wired = ["peer":"192.168.42.2"]
        precondition(checkedDirectPeer(wired,local:"192.168.42.1",usb:true) == "192.168.42.2")
        precondition(checkedDirectPeer(wired,local:"192.168.42.1",usb:false) == nil)
        for host in ["192.168.42.2","192.168.42.0","192.168.42.255","192.168.42.03","192.168.2.3"] {
            precondition(checkedDirectPeer(wired,local:host,usb:true) == nil)
        }
        for peer in ["192.168.42.3","192.168.2.1","10.0.0.1","127.0.0.1",""] {
            precondition(checkedDirectPeer(["peer":peer],local:"192.168.42.1",usb:true) == nil)
        }
        guard CommandLine.arguments.dropFirst().elementsEqual(["--self-test"]) else { exit(2) }
        try PocketWebcam.webcamSelfTest()
        PocketWebcam.webcamPlanarSelfTest()
        testGattTransfers()
        testJPEGSampling()
        testMediaPrivacy()
        let raw = Data([0x55,0x15,4,0xa9,2,4,0x55,0x70,0x40,4,0x14,0x32,0,0,0,0,0,4,10,1,0x46])
        var channels = PocketNotificationChannels(), arm = PocketArmGate()
        precondition(channels.receive("FFF4", raw.prefix(3)).isEmpty)
        precondition(channels.receive("FFF5", raw.prefix(8)).isEmpty)
        precondition(channels.receive("FFF4", raw.dropFirst(3)).first?.bytes == Array(raw))
        precondition(channels.receive("FFF5", raw.dropFirst(8)).first?.bytes == Array(raw))
        precondition(!arm.begin(connected:false) && !arm.confirmed)
        precondition(arm.begin(connected:true) && !arm.confirmed)
        precondition(!arm.acknowledge(channel:"FFF5",success:true))
        precondition(!arm.acknowledge(channel:"FFF4",success:false))
        precondition(arm.begin(connected:true) && arm.acknowledge(channel:"FFF4",success:true))
        precondition(!matchesPublisher("192.168.9.3",selected:"192.168.9.2"))
        precondition(!matchesPublisher("192.168.9.2",selected:nil))
        precondition(matchesPublisher("192.168.9.2",selected:"192.168.9.2"))
        precondition(samePrivateSubnet("172.20.10.1", "172.20.10.4"))
        precondition(!samePrivateSubnet("172.20.10.1", "172.20.10.1"))
        precondition(!samePrivateSubnet("172.20.10.1", "10.0.0.5"))
        precondition(!samePrivateSubnet("172.20.10.1", "8.8.8.8"))
        let peer = "192.168.9.2"
        precondition(permitsStaPeer(peer,configured:nil,confirmed:peer,piped:true,publishing:true))
        precondition(permitsStaPeer(peer,configured:nil,confirmed:peer,piped:false,publishing:true))
        precondition(!permitsStaPeer(peer,configured:nil,confirmed:nil,piped:false,publishing:true))
        precondition(!permitsStaPeer(peer,configured:nil,confirmed:"192.168.9.3",piped:true,publishing:true))
        precondition(!permitsStaPeer(peer,configured:nil,confirmed:peer,piped:true,publishing:false))
        precondition(!permitsStaPeer(peer,configured:"192.168.9.3",confirmed:peer,piped:true,publishing:true))
        let queue = PocketMediaQueue(capacity:2)
        for i in 0..<4 {
            _ = queue.offer(PocketMediaEvent(name:"frame",data:[:],at:Double(i)))
            _ = queue.offer(PocketMediaEvent(name:"camera",data:[:],at:Double(i)))
        }
        var items = [PocketMediaEvent]()
        while let item = queue.next() { items.append(item) }
        precondition(items.filter{$0.name == "frame"}.map(\.at) == [3])
        precondition(items.filter{$0.name == "camera"}.map(\.at) == [2,3])
        precondition(items.first?.data["dropped"] as? Int == 2)
        let pixels = (0..<144).map(UInt8.init)
        precondition(pixels.withUnsafeBufferPointer { pocketLuma($0.baseAddress!,width:16,height:9,stride:16) } == pixels)
        var reasm = PocketUDPMediaReassembler()
        let hdr1: [UInt8] = [0,0,1,0xff, 10,0,0,0, 0,0,0,0,0,0,0,0]
        precondition(reasm.push([1,2,3]) == nil) // ignores orphan continuation before start marker
        precondition(reasm.push(hdr1 + [0,0,0,1,0x67,0x42]) == nil)
        precondition(reasm.push([0,0,1,0x68,0xce]) == nil)
        let flushed = reasm.push(hdr1 + [0,0,0,1,0x65,0x88])
        precondition(flushed == [0,0,0,1,0x67,0x42,0,0,1,0x68,0xce])
        let nalus = splitAnnexBNALUs(flushed!)
        precondition(nalus.count == 2 && nalus[0] == [0x67,0x42] && nalus[1] == [0x68,0xce])
        // Verify pocketCrop produces a valid JPEG for valid normalized ROI and rejects invalid boxes.
        let sampleCtx = CGContext(data:nil,width:160,height:90,bitsPerComponent:8,bytesPerRow:160*4,
                                  space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.noneSkipLast.rawValue)!
        sampleCtx.setFillColor(red:0.2,green:0.5,blue:0.8,alpha:1)
        sampleCtx.fill(CGRect(x:0,y:0,width:160,height:90))
        let sampleImg = sampleCtx.makeImage()!
        let sampleData = NSMutableData()
        let sampleDst = CGImageDestinationCreateWithData(sampleData,"public.jpeg" as CFString,1,nil)!
        CGImageDestinationAddImage(sampleDst,sampleImg,nil)
        precondition(CGImageDestinationFinalize(sampleDst))
        precondition(pocketPhoto(sampleData as Data)?.starts(with:[0xff,0xd8]) == true)
        precondition(pocketPhoto(Data([0xff,0xd8,0xff,0xd9])) == nil)
        let sampleB64 = (sampleData as Data).base64EncodedString()
        let cropped = pocketCrop(["jpeg":sampleB64,"x":0.25,"y":0.2,"width":0.5,"height":0.5])
        precondition(cropped != nil && cropped!.starts(with:[0xff,0xd8]))
        precondition(pocketCrop(["jpeg":sampleB64,"x":0.8,"y":0.2,"width":0.5,"height":0.5]) == nil)
        precondition(pocketCrop(["jpeg":sampleB64,"x":0.1,"y":0.1,"width":0.01,"height":0.5]) == nil)
        try testRound6Rtmp()
        // Verify VideoDecoder accepts 1920x1080 RTMP AVCDecoderConfigurationRecord and rejects >1920x1080.
        let dec1080 = VideoDecoder { _, _ in }
        try dec1080.configure([0x01, 0x42, 0xc0, 0x28, 0xff, 0xe1, 0x00, 0x0a, 0x67, 0x42, 0xc0, 0x28, 0xf4, 0x03, 0xc0, 0x11, 0x3f, 0x2a, 0x01, 0x00, 0x03, 0x68, 0xce, 0xd0])
        precondition(dec1080.session != nil)
        let dec1440 = VideoDecoder { _, _ in }
        do {
            try dec1440.configure([0x01, 0x42, 0xc0, 0x28, 0xff, 0xe1, 0x00, 0x0a, 0x67, 0x42, 0xc0, 0x28, 0xf4, 0x01, 0x40, 0x05, 0xac, 0x80, 0x01, 0x00, 0x03, 0x68, 0xce, 0xd0])
            preconditionFailure("1440p RTMP should be rejected")
        } catch MediaError.invalid {}
        // Fixed RTMP publish and FLV media tags from the independent Gate 0 reference encoder.
        let bytes = Data(base64Encoded:"AwAAAAAAIxQAAAAAAgAHY29ubmVjdAA/8AAAAAAAAAMAA2FwcAIABGxpdmUAAAkDAAAAAAAZFAAAAAACAAxjcmVhdGVTdHJlYW0AQAAAAAAAAAAFAwAAAAAAJBQBAAAAAgAHcHVibGlzaAAAAAAAAAAAAAUCAAZwb2NrZXQCAARsaXZlBgAAAAAABgkBAAAAFwEAAAABBAAAAAAAAwgBAAAArwEC")!
        var response = Data(), kinds = [Int]()
        let receiver = RTMPPublisher(send:{response = $0}, media:{kind,_,_ in kinds.append(kind)})
        try receiver.feed(Data([3])+Data(repeating:0,count:1536))
        try receiver.feed(Data(response[1..<1537]))
        for byte in bytes { try receiver.feed(Data([byte])) }
        precondition(receiver.published && kinds == [9,8])

        let cameraID = UUID()
        let candidate = PocketCandidate(id:cameraID,advertisedName:nil,cachedName:"DJI Osmo Pocket 3",
                                        hasFFF0:false,rssi:-41)!
        precondition(candidate.scanResult["rssi"] as? Int == -41 && candidate.scanResult["id"] as? String == cameraID.uuidString)
        let unknownRSSI = PocketCandidate(id:cameraID,advertisedName:"HG212",cachedName:nil,hasFFF0:true,rssi:127)!
        precondition(unknownRSSI.scanResult["rssi"] is NSNull)
        for name in ["Pocket 4", "DJI Osmo Pocket 4 Pro", "OsmoPocket"] {
            precondition(PocketCandidate(id:cameraID,advertisedName:name,cachedName:nil,hasFFF0:false,rssi:-38)?.name == name)
            precondition(PocketCandidate(id:cameraID,advertisedName:name,cachedName:nil,hasFFF0:true,rssi:-38,selected:UUID()) == nil)
        }
        precondition(PocketCandidate(id:cameraID,advertisedName:"Other device",cachedName:nil,hasFFF0:false,rssi:-33) == nil)
        precondition(PocketCandidate(id:cameraID,advertisedName:nil,cachedName:nil,hasFFF0:true,rssi:-33)?.name == "FFF0 设备")
        let lease = try FishPocketBridge.embedded(deviceID:nil,address:nil)
        defer { lease.bridge.close(); Darwin.close(lease.nodeFD) }
        let file = FileHandle(fileDescriptor:lease.nodeFD,closeOnDealloc:false)
        func rpc(_ file:FileHandle,_ request:[String:Any]) throws -> [String:Any] {
            try file.write(contentsOf:JSONSerialization.data(withJSONObject:request)+Data([10]))
            var line = Data()
            while line.last != 10 && line.count < 4096 {
                var fd = pollfd(fd:file.fileDescriptor,events:Int16(POLLIN),revents:0)
                guard poll(&fd,1,2000)>0, let bytes = try file.read(upToCount:1), bytes.count == 1 else { throw BridgeFault.closed }
                line.append(bytes)
            }
            return try JSONSerialization.jsonObject(with:line) as! [String:Any]
        }
        let hello = try rpc(file,["v":1,"kind":"auth","token":lease.token])
        let denied = ["ble.connect","ble.arm","ble.write","rtmp.listen","mic.open","audio.begin","rtmp.pipeOpenSta","ble.scan"]
        for (index,method) in denied.enumerated() {
            // Nonempty scan args also fail admission before any real scanner is created.
            let reply = try rpc(file,["v":1,"kind":"call","id":index+1,"method":method,"args":["id":cameraID.uuidString],
                    "epoch":hello["epoch"]!, "expires":Int64(Date().timeIntervalSince1970*1000)+5000])
            precondition(reply["ok"] as? Bool == false)
            precondition(reply["value"] is NSNull && reply["error"] as? [String:String] == ["code":"NATIVE_REJECTED"])
        }
        let stopped = try rpc(file,["v":1,"kind":"call","id":denied.count+1,"method":"stop","args":[:],
            "epoch":hello["epoch"]!, "expires":Int64(Date().timeIntervalSince1970*1000)+5000])
        precondition(stopped["ok"] as? Bool == true)
        let bound = try FishPocketBridge.embedded(deviceID:cameraID.uuidString,address:"192.168.9.1")
        defer { bound.bridge.close(); Darwin.close(bound.nodeFD) }
        let fd = FileHandle(fileDescriptor:bound.nodeFD,closeOnDealloc:false)
        let ready = try rpc(fd,["v":1,"kind":"auth","token":bound.token])
        precondition(ready["clockProbe"] as? Bool == true)
        precondition(ready["motionPolicy"] as? Int == 2)
        let probe=UUID().uuidString
        let pong=try rpc(fd,["v":1,"kind":"ping","probe":probe,"epoch":ready["epoch"]!,
            "expires":Int64(Date().timeIntervalSince1970*1000)+5000])
        precondition(pong["kind"] as? String == "pong" && pong["probe"] as? String == probe)
        precondition((pong["atMs"] as! Double) >= (ready["atMs"] as! Double))
        // Verify heartbeat ping without probe (used by remote-bridge.ts acceptRemoteBridge) also receives a valid pong.
        let heartbeatPong=try rpc(fd,["v":1,"kind":"ping","epoch":ready["epoch"]!,
            "expires":Int64(Date().timeIntervalSince1970*1000)+5000])
        precondition(heartbeatPong["kind"] as? String == "pong" && heartbeatPong["probe"] == nil)
        // Verify EmbeddedBinding openpocket_open_discovery and openpocket_open_device C entry points.
        if let discPtr = openpocketOpenDiscovery() {
            defer { free(discPtr); openpocketReleaseBinding() }
            let discData = Data(String(cString: discPtr).utf8)
            let discObj = try JSONSerialization.jsonObject(with: discData) as! [String: Any]
            let discFD = Int32(discObj["fd"] as! Int)
            defer { Darwin.close(discFD) }
            precondition(discFD >= 0 && (discObj["token"] as? String)?.count ?? 0 >= 32)
        } else {
            preconditionFailure("openpocketOpenDiscovery failed")
        }
        let specStr = "{\"deviceId\":\"\(cameraID.uuidString)\",\"localAddress\":\"172.20.10.1\"}"
        for field in ["\"publisher\":true", "\"maximumDelayMs\":true"] {
            let invalid = specStr.dropLast() + "," + field + "}"
            precondition(String(invalid).withCString { openpocketOpenDevice($0) } == nil)
        }
        if let devPtr = specStr.withCString({ openpocketOpenDevice($0) }) {
            defer { free(devPtr); openpocketReleaseBinding() }
            let devData = Data(String(cString: devPtr).utf8)
            let devObj = try JSONSerialization.jsonObject(with: devData) as! [String: Any]
            let devFD = Int32(devObj["fd"] as! Int)
            precondition(devFD >= 0 && devObj["localAddress"] as? String == "172.20.10.1")
            precondition(FishPocketSelection.shared.currentStatus.active)
            Darwin.close(devFD)
            let deadline = DispatchTime.now() + .seconds(2)
            while FishPocketSelection.shared.currentStatus.active && DispatchTime.now() < deadline { usleep(1000) }
            precondition(!FishPocketSelection.shared.currentStatus.active)
            try FishPocketSelection.shared.select(deviceID:cameraID.uuidString, address:"172.20.10.1")
        } else {
            preconditionFailure("openpocketOpenDevice failed")
        }
        // Both operations fail before instantiating CBCentralManager.
        for (index,op) in ["ble.arm","ble.write"].enumerated() {
            let args:[String:Any] = op == "ble.arm" ? [:] : ["bytes":"malformed-input"]
            let failure = try rpc(fd,["v":1,"kind":"call","id":index+1,"method":op,"args":args,
                "epoch":ready["epoch"]!, "expires":Int64(Date().timeIntervalSince1970*1000)+5000])
            let code = op == "ble.arm" ? "BLE_DISCONNECTED" : "NATIVE_REJECTED"
            precondition(failure["ok"] as? Bool == false && failure["value"] is NSNull)
            precondition(failure["error"] as? [String:String] == ["code":code])
        }
        print("PASS selected UUID, required FFF4/optional FFF5, MTU/pacing, arm ACK, safe IPC errors, RTMP/FLV, AVC, HEVC/hvcC, Enhanced RTMP and bounded media")
    }
}
#endif
