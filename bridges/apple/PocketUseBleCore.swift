import Foundation
import CoreBluetooth

typealias NativeReply = (Result<Any,Error>) -> Void
typealias NativeEmit = (String,[String:Any]) -> Void

struct PocketBLEFailure: PocketCodedFailure {
    let fault: PocketBLEFault, attStatus: UInt8?
    var wireCode: String { fault.wireCode }
    init(_ fault:PocketBLEFault, cause:Error?) {
        self.fault = fault
        if let error = cause as NSError?, error.domain == CBATTErrorDomain, (1...255).contains(error.code) {
            attStatus = UInt8(error.code)
        } else { attStatus = nil }
    }
}

func nativeErrorFields(_ error:Error) -> [String:Any] {
    var fields:[String:Any] = ["code":(error as? PocketCodedFailure)?.wireCode ?? BridgeFault.unavailable.wireCode]
    if let status = (error as? PocketBLEFailure)?.attStatus { fields["attStatus"] = Int(status) }
    return fields
}

struct PocketCandidate {
    let id: UUID
    let name: String
    let rssi: Int?

    init?(id: UUID, advertisedName: String?, cachedName: String?, hasFFF0: Bool, rssi: Int, selected: UUID? = nil) {
        // CoreBluetooth may expose only the advertised service or only the Pocket model name.
        // Candidates still require a user selection and subsequent FFF0/FFF4/FFF5 discovery.
        if let selected, id != selected { return nil }
        let names = [advertisedName, cachedName].compactMap { $0 }.filter { !$0.isEmpty }
        let modelName = names.first { name in
            let compact = name.lowercased().filter { $0.isLetter || $0.isNumber }
            return ["pocket3", "pocket4", "osmopocket"].contains { compact.contains($0) }
        }
        guard selected != nil || hasFFF0 || modelName != nil else { return nil }
        self.id = id
        self.name = String((modelName ?? names.first ?? "FFF0 设备").prefix(128))
        self.rssi = (-127...20).contains(rssi) ? rssi : nil
    }

    var scanResult: [String:Any] {
        ["id":id.uuidString, "name":name, "rssi":rssi.map { $0 as Any } ?? NSNull()]
    }
}

final class PocketBLE: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate, @unchecked Sendable {
    private let q = DispatchQueue(label:"pocket-use.ble"), emit: NativeEmit
    private let service = CBUUID(string:"FFF0"), rxID = CBUUID(string:"FFF4"), txID = CBUUID(string:"FFF5")
    private var central: CBCentralManager?, peer: CBPeripheral?, rx: CBCharacteristic?, tx: CBCharacteristic?
    private var candidates = [UUID:(CBPeripheral,PocketCandidate)]()
    private var op = "", reply: NativeReply?, ticket = 0, selected: UUID?, write: PocketATTWrite?
    private let receiverAddress: String?
    private let detailedScan: Bool
    private var started = false, connected = false, closed = false
    private var arm = PocketArmGate(), notifications = PocketNotificationChannels()
    init(receiverAddress: String? = nil, detailedScan: Bool = false, emit: @escaping NativeEmit) {
        self.receiverAddress = receiverAddress; self.emit = emit; self.detailedScan = detailedScan
    }
    func handle(_ method:String,_ args:[String:Any],reply cb:@escaping NativeReply) {
        q.async {
            guard !self.closed else { return cb(.failure(BridgeFault.closed)) }
            if method == "ble.disconnect" { self.reset(); return cb(.success(true)) }
            guard self.reply == nil else { return cb(.failure(BridgeFault.rejected)) }
            switch method {
            case "ble.scan","ble.connect":
                guard self.peer == nil else { return cb(.failure(BridgeFault.rejected)) }
                if method == "ble.connect" {
                    guard let id = args["id"] as? String, let uuid = UUID(uuidString:id) else { return cb(.failure(BridgeFault.rejected)) }
                    self.selected = uuid
                }
            case "ble.write":
                guard let frame = checkedBLEWrite(args["bytes"],receiverAddress:self.receiverAddress) else { return cb(.failure(BridgeFault.rejected)) }
                guard self.connected, let p = self.peer, let tx = self.tx else { return cb(.failure(PocketBLEFault.disconnected)) }
                guard self.arm.confirmed else { return cb(.failure(PocketBLEFault.arm)) }
                let packetLimit = p.maximumWriteValueLength(for:.withoutResponse)
                let withResponse = !tx.properties.contains(.writeWithoutResponse) || packetLimit <= 0
                guard !withResponse || tx.properties.contains(.write) else { return cb(.failure(PocketBLEFault.writeUnsupported)) }
                // The acknowledged API can advertise 512 via ATT long writes. Keep each DUML fragment
                // within one negotiated ATT packet when the peripheral reports its packet capacity.
                let limit = withResponse ? p.maximumWriteValueLength(for:.withResponse) : packetLimit
                let chunkSize = packetLimit > 0 ? min(packetLimit,limit) : limit
                guard let write = PocketATTWrite(frame:frame,mtu:chunkSize,withResponse:withResponse)
                else { return cb(.failure(PocketBLEFault.writeUnsupported)) }
                self.write = write
            case "ble.arm": guard self.connected else { return cb(.failure(PocketBLEFault.disconnected)) }
            default: return cb(.failure(BridgeFault.rejected))
            }
            self.op = method; self.reply = cb; self.ticket += 1
            let t = self.ticket
            self.q.asyncAfter(deadline:.now() + (method == "ble.connect" ? 20 : method == "ble.scan" ? 13 : 7)) {
                guard self.ticket == t else { return }
                switch method {
                case "ble.scan": self.reset(.scanTimeout)
                case "ble.connect": self.reset(.connectTimeout)
                case "ble.arm": self.reset(.arm)
                default: self.reset(.write)
                }
            }
            if self.central == nil { self.central = CBCentralManager(delegate:self,queue:self.q,options:[CBCentralManagerOptionShowPowerAlertKey:false]) }
            else { self.drive() }
        }
    }
    func close() { q.async { self.closed = true; self.reset() } }
    private func finish(_ v: Result<Any,Error>) {
        let cb = reply; reply = nil; write = nil; started = false; ticket += 1; op = ""; cb?(v)
    }
    private func reset(_ fault:PocketBLEFault = .disconnected,cause:Error?=nil) {
        let was = connected
        central?.stopScan(); peer?.delegate = nil
        if let p = peer { central?.cancelPeripheralConnection(p) }
        central?.delegate = nil; central = nil; peer = nil; rx = nil; tx = nil
        connected = false; selected = nil; arm = PocketArmGate(); notifications = PocketNotificationChannels(); candidates = [:]
        let failure = PocketBLEFailure(fault,cause:cause)
        finish(.failure(failure))
        if was { emit("lifecycle",["type":"link","link":"ble","connected":false,"error":nativeErrorFields(failure)]) }
    }
    func centralManagerDidUpdateState(_ c:CBCentralManager) {
        guard c === central else { return }
        if c.state == .poweredOn { drive() }
        else if c.state == .unauthorized { reset(.unauthorized) }
        else if c.state != .unknown && c.state != .resetting || connected { reset(.unavailable) }
    }
    private func drive() {
        guard let c = central, c.state == .poweredOn, !started, reply != nil else { return }
        started = true
        switch op {
        case "ble.scan":
            candidates = [:]; c.scanForPeripherals(withServices:nil); let t = ticket
            q.asyncAfter(deadline:.now()+6) {
                guard self.ticket == t else { return }; c.stopScan()
                let rows = self.candidates.values.map { $0.1 }.sorted {
                    ($0.rssi ?? -128, $0.id.uuidString) > ($1.rssi ?? -128, $1.id.uuidString)
                }
                if self.detailedScan { self.finish(.success(rows.map(\.scanResult))) }
                else { self.finish(.success(rows.map { ["id":$0.id.uuidString,"name":$0.name] })) }
            }
        case "ble.connect":
            guard let id = selected else { return reset() }
            if let p = candidates[id]?.0 { select(p) }
            else if let p = c.retrievePeripherals(withIdentifiers:[id]).first(where: { $0.identifier == id }) { select(p) }
            else { c.scanForPeripherals(withServices:nil) }
        case "ble.arm":
            if arm.confirmed { return finish(.success(true)) }
            guard let rx, rx.properties.contains(.write) else { return reset(.armUnsupported) }
            guard arm.begin(connected:connected) else { return reset(.arm) }
            peer?.writeValue(Data([1,0]),for:rx,type:.withResponse)
        case "ble.write": sendBytes()
        default: reset()
        }
    }
    private func select(_ p:CBPeripheral) { guard peer == nil else { return }; central?.stopScan(); peer = p; p.delegate = self; central?.connect(p) }
    func centralManager(_ c:CBCentralManager,didDiscover p:CBPeripheral,advertisementData:[String:Any],rssi:NSNumber) {
        guard c === central else { return }
        guard op == "ble.scan" || (op == "ble.connect" && selected != nil) else { return }
        let services = (advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID] ?? []) +
            (advertisementData[CBAdvertisementDataOverflowServiceUUIDsKey] as? [CBUUID] ?? [])
        guard let candidate = PocketCandidate(id:p.identifier,
              advertisedName:advertisementData[CBAdvertisementDataLocalNameKey] as? String,
              cachedName:p.name, hasFFF0:services.contains(service), rssi:rssi.intValue,
              selected:op == "ble.connect" ? selected : nil) else { return }
        if op == "ble.connect" { select(p) }
        else if candidates[p.identifier] != nil || candidates.count < 128 {
            let isNew = candidates[p.identifier] == nil
            candidates[p.identifier] = (p, candidate)
            if isNew { emit("scanCandidate", candidate.scanResult) }
        }
    }
    func centralManager(_ c:CBCentralManager,didConnect p:CBPeripheral) { if c === central && p === peer { p.discoverServices([service]) } }
    func centralManager(_ c:CBCentralManager,didFailToConnect p:CBPeripheral,error:Error?) { if c === central && p === peer { reset(.connect) } }
    func centralManager(_ c:CBCentralManager,didDisconnectPeripheral p:CBPeripheral,error:Error?) { if c === central && p === peer { reset() } }
    func peripheral(_ p:CBPeripheral,didDiscoverServices error:Error?) {
        guard p === peer else { return };guard error == nil, let s = p.services?.first(where:{$0.uuid == service}) else { return reset(.service,cause:error) }
        p.discoverCharacteristics([rxID,txID],for:s)
    }
    func peripheral(_ p:CBPeripheral,didDiscoverCharacteristicsFor s:CBService,error:Error?) {
        guard p === peer, s.uuid == service else { return }
        let chars = s.characteristics ?? []
        rx = chars.first{$0.uuid == rxID}; tx = chars.first{$0.uuid == txID}
        guard error == nil, let tx, let rx else { return reset(.characteristics,cause:error) }
        guard tx.properties.contains(.write) || tx.properties.contains(.writeWithoutResponse) else { return reset(.writeUnsupported) }
        guard rx.properties.contains(.notify) || rx.properties.contains(.indicate) else { return reset(.notify) }
        p.setNotifyValue(true,for:rx)
        if tx.properties.contains(.notify) || tx.properties.contains(.indicate) { p.setNotifyValue(true,for:tx) }
    }
    func peripheral(_ p:CBPeripheral,didUpdateNotificationStateFor c:CBCharacteristic,error:Error?) {
        guard p === peer, c === rx || c === tx else { return }
        switch PocketNotifyDecision.result(required:c === rx,notifying:c.isNotifying,succeeded:error == nil) {
        case .ready: if op == "ble.connect" { connected = true; finish(.success(true)) }
        case .fail: reset(.notify,cause:error)
        case .ignore: break
        }
    }
    private func sendBytes() {
        guard let p = peer, let tx, let withResponse = write?.withResponse else { return reset(.write) }
        while let chunk = write?.next(hasCredit:p.canSendWriteWithoutResponse) {
            p.writeValue(chunk,for:tx,type:withResponse ? .withResponse : .withoutResponse)
            if withResponse { return } // Continue only after this chunk's GATT callback.
        }
        if let completed = write, completed.complete {
            finish(.success(["ok":true,"mtu":completed.mtu,"chunks":completed.chunks,"withResponse":completed.withResponse,"bytes":completed.bytes]))
        }
    }
    func peripheralIsReady(toSendWriteWithoutResponse p:CBPeripheral) { if p === peer && op == "ble.write" { sendBytes() } }
    func peripheral(_ p:CBPeripheral,didWriteValueFor c:CBCharacteristic,error:Error?) {
        guard p === peer else { return }
        if c === rx && op == "ble.arm" {
            guard arm.acknowledge(channel:"FFF4",success:error == nil) else { return reset(.arm,cause:error) }
            finish(.success(true))
        } else if c === tx && op == "ble.write", write?.withResponse == true {
            guard error == nil, write?.acknowledge() == true else { return reset(.write,cause:error) }
            sendBytes()
        }
    }
    func peripheral(_ p:CBPeripheral,didUpdateValueFor c:CBCharacteristic,error:Error?) {
        guard p === peer, connected, c === rx || c === tx else { return }
        guard error == nil,let data = c.value,!data.isEmpty,data.count <= 4096 else {
            if c === rx { reset(.notify,cause:error) }
            return
        }
        let channel = c === rx ? "FFF4" : "FFF5"
        for frame in notifications.receive(channel, data) {
            emit("notification", ["channel":channel, "bytes":Data(frame.bytes).base64EncodedString()])
        }
    }
}

