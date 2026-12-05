import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeDuml, encodeDuml } from '../lib/duml.js'
import { createLivestream } from '../lib/livestream.js'
import { publicDiagnostic, StartupError } from '../lib/startup-diagnostics.js'

test('Wi-Fi diagnostics keep both status bytes in wire order and reject invalid status values', () => {
  for (const [status,substatus,text] of [[1,0,'0x01 0x00'],[0,1,'0x00 0x01']]) {
    const error=new StartupError('WIFI_JOIN',{reason:'status',length:2,status,substatus})
    assert.deepEqual(error.detail,{reason:'status',length:2,status,substatus})
    assert.ok(publicDiagnostic(error,'START_FAILED').message.includes('状态字节 '+text))
  }
  for (const substatus of [-1,256,1.5,'synthetic-secret']) {
    const error=new StartupError('WIFI_JOIN',{reason:'status',length:2,status:4,substatus})
    assert.equal(error.detail.substatus,undefined)
    assert.equal(error.message.match(/0x[0-9a-f]{2}/g).length,1)
    assert.doesNotMatch(error.message,/synthetic-secret/)
  }
  const malformed=new StartupError('WIFI_JOIN',{reason:'shape',length:3,status:1,substatus:255})
  assert.equal(malformed.detail.substatus,undefined)
})

test('coordinate observations copy only bounded header numbers when projecting a timeout', () => {
  const header={sender:7,cmdSet:7,cmdId:0x47,flags:0xc0,length:1010}
  const coordinates=[null,'synthetic-secret',{...header,flags:'synthetic-secret'},{...header,length:1011},
    {...header,payload:'synthetic-secret',token:'synthetic-secret'},header]
  const failure=new StartupError('WIFI_JOIN',{reason:'timeout',coordinates})
  assert.deepEqual(failure.detail.coordinates,[header])
  header.sender=24
  assert.equal(failure.detail.coordinates[0].sender,7)
  assert.ok(Object.isFrozen(failure.detail.coordinates))
  assert.ok(Object.isFrozen(failure.detail.coordinates[0]))
  const diagnostic=publicDiagnostic(failure,'START_FAILED')
  assert.match(diagnostic.message,/07:07\/47:c0:1010/)
  assert.doesNotMatch(JSON.stringify(diagnostic),/synthetic-secret|payload|token/)
  assert.match(new StartupError('PAIR_APPROVAL',{reason:'timeout',coordinates:[]}).message,/未收到可解析的 DUML 帧/)
})

test('07/47 timeout reports at most six distinct coordinates from both GATT channels for this wait only', async t => {
  const deadline=new AbortController()
  const otherDeadline=AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal,'timeout',ms=>ms===45000 ? deadline.signal : otherDeadline(ms))
  const config={receiver:'192.168.0.10',resolution:'480p',ssid:'fixture-ssid',password:'fixture-password'}
  const privateText='fixture-ssid/fixture-password/token-fixture'
  const privatePayload=new TextEncoder().encode(privateText)
  let receive, joins=0
  function emit(channel,request,cmdId,seq,payload) {
    const packet=encodeDuml({...request,sender:request.receiver,receiver:2,flags:0xc0,cmdId,seq,payload})
    receive(channel,packet.subarray(0,5))
    receive(channel,packet.subarray(5))
  }
  const link={
    async armNotifications() {},
    async subscribeNotifications(listener) { receive=listener;return ()=>{receive=undefined} },
    async writeFFF5(raw) {
      const request=decodeDuml(raw)
      if (request.cmdId===0x45) emit('FFF4',request,0x45,request.seq,Uint8Array.of(0,1))
      if (request.cmdId===0xe1) {
        emit('FFF5',request,0xee,0,privatePayload)
        emit('FFF4',request,0xe1,request.seq,Uint8Array.of(0))
      }
      if (request.cmdId===0x47) {
        joins++
        // Wrong sequence with the expected coordinate. Different sequences and channels dedupe.
        for(const [seq,channel] of [[13,'FFF4'],[14,'FFF5']]) emit(channel,request,0x47,seq,Uint8Array.of(0,1))
        for(let id=0x50; id<=0x59; id++) emit(id%2 ? 'FFF4' : 'FFF5',request,id,0,privatePayload)
        setImmediate(()=>deadline.abort())
      }
    },
  }
  const stream=createLivestream(link,undefined,{pause:async()=>{}})
  await assert.rejects(stream.start(config,{execute:true,confirmRisk:true},new AbortController().signal),error=>{
    assert.equal(error.code,'WIFI_JOIN')
    assert.equal(error.detail.reason,'timeout')
    assert.deepEqual(error.detail.coordinates.map(c=>c.cmdId),[0x47,0x50,0x51,0x52,0x53,0x54])
    assert.deepEqual(error.detail.coordinates[0],{sender:7,cmdSet:7,cmdId:0x47,flags:0xc0,length:2})
    const publicError=publicDiagnostic(error,'START_FAILED')
    assert.match(publicError.message,/07:07\/47:c0:2/)
    assert.ok(publicError.message.includes('07:07/50:c0:'+privatePayload.length))
    for(const secret of ['fixture-ssid','fixture-password','token-fixture',Buffer.from(privatePayload).toString('hex')]) {
      assert.ok(!JSON.stringify([error.detail,publicError]).includes(secret))
    }
    return true
  })
  assert.equal(joins,1)
  assert.equal(receive,undefined)
})

test('pairing result and approval timeouts start fresh observation windows before the Wi-Fi steps', async t => {
  for(const [code,limit] of [['PAIR_RESULT',15000],['PAIR_APPROVAL',25000]]) {
    await t.test(code,async context=>{
      let receive
      const emit=(cmdId,payload)=>receive('FFF5',encodeDuml({
        sender:7,receiver:2,cmdSet:7,cmdId,flags:0xc0,seq:0x8092,payload:Uint8Array.from(payload),
      }))
      const original=AbortSignal.timeout.bind(AbortSignal)
      context.mock.method(AbortSignal,'timeout',ms=>{
        if(ms!==limit) return original(ms)
        const deadline=new AbortController()
        setImmediate(()=>{
          emit(0x55,new TextEncoder().encode('private-notification'))
          deadline.abort()
        })
        return deadline.signal
      })
      const link={
        async subscribeNotifications(listener) { receive=listener;return ()=>{receive=undefined} },
        async armNotifications() {},
        async writeFFF5(raw) {
          const {cmdId}=decodeDuml(raw)
          if(cmdId===0x81) emit(0xee,[9])
          if(cmdId===0x45 && code==='PAIR_APPROVAL') emit(0x45,[0,2])
        },
      }
      const stream=createLivestream(link,undefined,{pause:async()=>{}})
      const config={receiver:'192.168.0.10',resolution:'480p',ssid:'fixture-ssid',password:'fixture-password'}
      await assert.rejects(stream.start(config,{execute:true,confirmRisk:true},new AbortController().signal),error=>{
        assert.equal(error.code,code)
        assert.deepEqual(error.detail.coordinates,[{sender:7,cmdSet:7,cmdId:0x55,flags:0xc0,length:20}])
        assert.match(error.message,/07:07\/55:c0:20/)
        assert.doesNotMatch(error.message,/private-notification|fixture-ssid|fixture-password/)
        return true
      })
    })
  }
})
