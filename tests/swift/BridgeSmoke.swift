import Foundation
import CoreVideo
import CoreImage
import ImageIO
import Darwin
@main struct BridgeSmoke {
    static func main() throws {
        let useCodec = CommandLine.arguments.dropFirst().elementsEqual(["--codec"])
        let transcript = FileHandle.standardInput.readDataToEndOfFile()
        precondition(!transcript.isEmpty)
        var pictures = [Int](), peak = 0, samples = 0, media = [Int](), sent = [Data]()
        var thumbnails = [[String:Any]]()
        let ci = useCodec ? CIContext(options:[.useSoftwareRenderer:true]) : nil
        let video = VideoDecoder { image,pts in
            let thumb=pocketThumbnail(image,context:ci!)!
            thumbnails.append(["ptsMs":Double(pts),"jpeg":thumb.jpeg.base64EncodedString()])
            let source=CGImageSourceCreateWithData(thumb.jpeg as CFData,nil)!
            let jpeg=CGImageSourceCreateImageAtIndex(source,0,nil)!
            precondition(jpeg.width==32 && jpeg.height==32 && thumb.grid.count==144)
            precondition(thumb.grid.allSatisfy{abs(Int($0)-Int(thumb.grid[0]))<3})
            precondition(CVPixelBufferLockBaseAddress(image,.readOnly) == kCVReturnSuccess)
            defer { CVPixelBufferUnlockBaseAddress(image,.readOnly) }
            precondition(CVPixelBufferGetWidthOfPlane(image,0)==32)
            pictures.append(Int(CVPixelBufferGetBaseAddressOfPlane(image,0)!.load(as:UInt8.self)))
        }
        let audio = AudioDecoder { data,rate,channels in
            precondition(rate==48000 && channels==2 && data.count%4==0)
            data.withUnsafeBytes { (p:UnsafeRawBufferPointer) in
                for i in stride(from:0,to:p.count,by:2) {
                    peak=max(peak,abs(Int(Int16(littleEndian:p.loadUnaligned(fromByteOffset:i,as:Int16.self)))))
                }
            }
            samples += data.count/4
        }
        let r=RTMPPublisher(send:{sent.append($0)},media:{kind,stamp,body in
            media.append(kind)
            if useCodec { if kind==8 {try audio.process(body,stamp)} else {try video.process(body,stamp)} }
        })
        try r.feed(Data([3])+Data(repeating:0,count:1536))
        precondition(sent.count==1 && sent[0].count==3073)
        try r.feed(Data(sent[0][1..<1537]))
        var i=0
        for size in [1,13,128,7].cycled(until:transcript.count) {
            let end = min(i+size,transcript.count)
            try r.feed(Data(transcript[i..<end]));i=end
            if i==transcript.count {break}
        }
        precondition(r.done && r.published && media.filter{$0==9}.count==3 && media.filter{$0==8}.count==7)
        if useCodec { precondition(pictures.count==2 && pictures[1]-pictures[0]>180 && samples>=5000 && peak>200) }
        if useCodec {
            let sheet=pocketMontage(thumbnails)!
            let src=CGImageSourceCreateWithData(sheet as CFData,nil)!
            let pic=CGImageSourceCreateImageAtIndex(src,0,nil)!
            precondition(pic.width==640 && pic.height==208)
        }
        let bad=RTMPPublisher(send:{_ in},media:{_,_,_ in preconditionFailure()})
        do {try bad.feed(Data([4]));preconditionFailure()} catch RTMPFault.malformed {}
        let embedded=try FishPocketBridge.embedded(deviceID:UUID().uuidString,address:"192.168.10.10")
        defer {embedded.bridge.close();Darwin.close(embedded.nodeFD)}
        let io=FileHandle(fileDescriptor:embedded.nodeFD,closeOnDealloc:false)
        func exchange(_ fields:[String:Any], preceding:[[String:Any]] = []) throws -> [String:Any] {
            var data=Data()
            for message in preceding + [fields] {
                data.append(try JSONSerialization.data(withJSONObject:message))
                data.append(10)
            }
            try io.write(contentsOf:data)
            var output=Data()
            while output.last != 10 && output.count<4096 {
                var p=pollfd(fd:embedded.nodeFD,events:Int16(POLLIN),revents:0)
                guard poll(&p,1,2000)>0 else {throw BridgeFault.unavailable}
                var bytes=[UInt8](repeating:0,count:4096)
                let n=Darwin.read(embedded.nodeFD,&bytes,bytes.count)
                guard n>0 else {throw BridgeFault.closed};output.append(contentsOf:bytes.prefix(n))
            }
            return try JSONSerialization.jsonObject(with:output) as! [String:Any]
        }
        let hello=try exchange(["v":1,"kind":"auth","token":embedded.token])
        let epoch=hello["epoch"] as! String, deadline=Int64(Date().timeIntervalSince1970*1000)+5000
        let denied=try exchange(["v":1,"kind":"call","id":1,"epoch":epoch,"expires":deadline,
            "method":"ble.connect","args":["id":"unselected"]])
        precondition(denied["ok"] as? Bool == false)
        let stopped=try exchange(["v":1,"kind":"call","id":3,"epoch":epoch,"expires":deadline,"method":"stop","args":[:]], preceding:[
            ["v":1,"kind":"call","id":2,"epoch":epoch,"expires":deadline,"method":"audio.end","args":["id":"never-played"]],
            ["v":1,"kind":"cancel","id":2,"epoch":epoch,"expires":deadline]
        ])
        precondition(stopped["ok"] as? Bool == true)
        print("RTMP fragmentation/handshake/publish/dual track and private socketpair passed; system codec exercised = \(useCodec)")
    }
}
private extension Array where Element==Int {
    func cycled(until n:Int)->AnySequence<Int> {
        AnySequence((0..<n).lazy.map{self[$0%self.count]})
    }
}

