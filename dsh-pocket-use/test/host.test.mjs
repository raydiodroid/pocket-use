import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, createCordisConversation, createPocketHost, mockBridge, validatePluginConfig } from 'dsh-pocket-use'
import {decodeDuml, encodeDuml} from '../lib/duml.js'
const signal=()=>new AbortController().signal
const parts=[{type:'text',text:'synthetic observation'}]
async function collect(xs) { let s='';for await(const x of xs)s+=x;return s }

function conversationFixture(silent=false,mixed=false){
  const listeners=new Map(), appended=[], messages=[]
  const ctx={on(name,fn){
    if(!listeners.has(name))listeners.set(name,new Set())
    const set=listeners.get(name);set.add(fn);return ()=>set.delete(fn)
  }}
  function emit(name,...args){for(const fn of listeners.get(name)??[])fn(...args)}
  const session={surface:{nodes:[]},append(type,data,intent){appended.push({type,data,intent});return {seq:12}}}
  const agent={id:'main',ctx,session, inbox:{remove(){return true}},cancel(){},followup(input){
    messages.push(input)
    const event=(seq,type,data,surfaceOp)=>emit('session/event',session,{seq,type,data,surfaceOp})
    emit('agent/inbox/claimed',{agent,message:input,turn:4})
    event(2,'user/message',input,'append')
    if(mixed)event(3,'user/message',{id:'human'},'append')
    emit('agent/assistant-stream',{agent,frame:{type:'start',turn:4,attemptId:'ours'}})
    for(const [attemptId,type,text] of [['foreign','text-delta','another session'],['ours','reasoning-delta','hidden'],
      ...((silent?['NO','_OP']:['可见','回复']).map(x=>['ours','text-delta',x]))])
      emit('agent/assistant-stream',{agent,frame:{type:'chunk',attemptId,chunk:{type,text}}})
    event(6,'assistant/message',{turn:4},'append')
    session.surface.nodes=mixed?[2,3,6]:[2,6]
    event(7,'turn/end',{turn:4,reason:{kind:'completed'}})
  }}
  return {ctx:{agents:{get:()=>agent}},agent,appended,listeners,messages}
}
test('main conversation filters other attempts/reasoning and safely folds an owned NO_OP turn',async()=>{
  const f=conversationFixture(true), c=createCordisConversation(f.ctx,'main')
  assert.equal(await c.wake(parts,signal()),'NO_OP')
  c.reclaim(1)
  assert.deepEqual(f.appended[0].intent,{surfaceOp:{op:'replace',startSeq:2,endSeq:6},sourceEventSeqs:[2,6]})
  assert.ok([...f.listeners.values()].every(s=>!s.size))
  const shared=conversationFixture(true,true), other=createCordisConversation(shared.ctx,'main')
  assert.equal(await other.wake(parts,signal()),'NO_OP');other.reclaim(1)
  assert.equal(shared.appended.length,0)
  const live=conversationFixture()
  const resumed=createCordisConversation({typert:{lookups:{get:()=>({resolve:async id=>id==='main'?live.agent:null})}}},'main')
  assert.equal(await collect(resumed.reply(parts,signal())),'可见回复')
})
test('apply binds the panel, JPEG attachment and dynamic tool lookup to exactly one DSH session',async()=>{
  const fake=mockBridge(), s=signal(), f=conversationFixture()
  let host, off, saves=0
  const tools=new Map()
  const provider={outputRateHz:24000,openSTT(){throw Error('unused')},async *tts(){}}
  const context={...f.ctx,provide(name,value){assert.equal(name,'pocketUse');host=value},
    on(name,fn){assert.equal(name,'dispose');off=fn},tools:{register:t=>tools.set(t.name,t)},
    attachments:{async saveImage({data}){saves++;return {attachmentId:'fake',mediaType:'image/jpeg',bytes:data.length,width:2,height:2}}},
    pocketUsePlatform:{bridge:fake.bridge,acceptsImages:()=>true,speechProvider:provider,resolveCredential(){throw Error('unused')}}}
  apply(context, {watchOptions:{threshold:0.25,cooldownMs:3000,maxPerMinute:3}})
  assert.deepEqual(fake.writes,[])
  await assert.rejects(host.start({sessionId:'main',execute:false,confirmRisk:false}),/explicitly/)
  const link=await fake.bridge.ble.connect('fixture',s), media=await fake.bridge.rtmp.listen({},s)
  await host.attach({sessionId:'main',link,media,execute:true,confirmRisk:true})
  const pose={received:{epoch:'mock',atMs:0},captureEarliestMs:0,ptsMs:0,jpeg:Uint8Array.of(255,216,255,217)}
  fake.frame(pose)
  const look=tools.get('pocket_look')
  await assert.rejects(look.execute({},{signal:s,agent:{id:'other'}}),/unavailable/)
  const frame=await look.execute({},{signal:s,agent:{id:'main'}})
  assert.equal(frame.attachment.attachmentId,'fake');assert.equal(saves,1)
  for(const [time,level] of [[1,0],[2,5],[3,180]]){
    fake.advance(1)
    fake.frame({...pose,ptsMs:time,received:fake.bridge.lifecycle.now(),lumaGrid:Uint8Array.of(level)})
  }
  const recent=await look.execute({view:'recent'},{signal:s,agent:{id:'main'}})
  assert.deepEqual(recent.sequence.map(f=>f.ptsMs),[1,3])
  assert.equal(look.output.render({},recent).filter(part=>part.type==='image').length,2)
  host.panel.dispatch('toggleLayout');assert.equal(fake.view.layout,'viewfinder')
  host.panel.dispatch('profile720');assert.equal(fake.view.profile,'720p')
  assert.throws(()=>host.panel.dispatch('inputBoth'))
  await host.setInputMode('both')
  assert.deepEqual(fake.view.activeInputs,['camera_mic','user_mic'])
  fake.lifecycle({type:'link',link:'rtmp',connected:false})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(host.session('main'),undefined);assert.deepEqual(fake.writes,[])
  await off()
})
test('unknown config fields and raw credentials are rejected without echo',()=>{
  for(const cfg of [{input:'air'},{controlRoute:'usb'},{profile:'4k'},{vision:{baseUrl:'https://example.invalid',model:'a',credentialRef:'ref',key:'secret-fixture'}}]){
    assert.throws(()=>validatePluginConfig(cfg),e=>!e.message.includes('secret-fixture'))
  }
})

for (const resumeImmediately of [false, true]) {
  test('privacy pause discards in-flight look, zoom and wake (immediate resume: ' + resumeImmediately + ')', async t => {
    const fake = mockBridge(), s = signal(), conversation = conversationFixture(true)
    const compose = Promise.withResolvers(), crop = Promise.withResolvers(), save = Promise.withResolvers()
    const composing = Promise.withResolvers(), cropping = Promise.withResolvers(), saving = Promise.withResolvers()
    const saved = []
    const host = createPocketHost({
      ...conversation.ctx,
      pocketUsePlatform: {
        bridge: fake.bridge,
        acceptsImages: () => true,
        speechProvider: {outputRateHz:24000, openSTT() { throw Error('unexpected STT') }, async *tts() {}},
        composeMontage(_frames, signal) { composing.resolve(signal); return compose.promise },
        cropImage(_bytes, _region, signal) { cropping.resolve(signal); return crop.promise },
      },
      attachments: {
        async saveImage({data}, {signal}) {
          saved.push(data[2])
          if (data[2] !== 3) { saving.resolve(signal); await save.promise }
          return {attachmentId: 'frame-' + data[2], mediaType:'image/jpeg', bytes:data.length, width:2, height:2}
        },
      },
    })
    t.after(async () => {
      fake.lifecycle({type:'link', link:'rtmp', connected:false})
      await host.dispose()
    })
    const link = await fake.bridge.ble.connect('fixture',s), media = await fake.bridge.rtmp.listen({},s)
    await host.attach({sessionId:'main', link, media, execute:true, confirmRisk:true})
    const session = host.session('main')
    function frame(id, luma) {
      fake.advance(1)
      const received = fake.bridge.lifecycle.now()
      fake.frame({received, ptsMs:received.atMs, captureEarliestMs:received.atMs,
        jpeg:Uint8Array.of(255,216,id,255,217), lumaGrid:Uint8Array.of(luma)})
    }
    host.setWatch(true)
    frame(1, 0)
    frame(2, 255)
    const oldLook = assert.rejects(session.look('recent',s))
    const oldZoom = assert.rejects(session.zoom({x:0, y:0, width:0.5, height:0.5}, s))
    const [composeSignal, cropSignal, saveSignal] = await Promise.all([composing.promise, cropping.promise, saving.promise])
    assert.equal(saveSignal.aborted, false)
    // The wake is waiting for its first attachment. Both image transforms ignore abort deliberately.
    assert.deepEqual(saved, [1])
    await session.setPrivacyPause(true,s)
    if (resumeImmediately) await session.setPrivacyPause(false,s)
    assert.ok(composeSignal.aborted && cropSignal.aborted && saveSignal.aborted)
    compose.resolve(Uint8Array.of(255,216,1,255,217))
    crop.resolve(Uint8Array.of(255,216,2,255,217))
    save.resolve()
    await Promise.all([oldLook, oldZoom])
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(saved, [1])
    assert.deepEqual(conversation.messages, [])
    if (!resumeImmediately) await session.setPrivacyPause(false,s)
    const fresh = session.look('recent',s)
    frame(3, 0)
    assert.equal((await fresh).attachment.attachmentId, 'frame-3')
  })
}

test('a shared-session conversation resolves its target per turn and fails closed while detached',async()=>{
  const live=conversationFixture()
  let target='main'
  const ctx={agents:{get:id=>id===live.agent.id?live.agent:undefined}}
  const c=createCordisConversation(ctx,()=>target)
  assert.equal(await collect(c.reply(parts,signal())),'可见回复')
  assert.equal(live.messages.length,1)
  target=''
  await assert.rejects(collect(c.reply(parts,signal())),/unavailable/)
  target='disposed-session'
  await assert.rejects(collect(c.reply(parts,signal())),/unavailable/)
  assert.equal(live.messages.length,1)
  target='main'
  assert.equal(await collect(c.reply(parts,signal())),'可见回复')
  assert.throws(()=>createCordisConversation(ctx,' '))
})
test('cancelling while the consumer is paused releases all Cordis subscriptions',async()=>{
  const f=conversationFixture(), c=createCordisConversation(f.ctx,'main')
  const ac=new AbortController(), stream=c.reply(parts,ac.signal)
  assert.equal((await stream.next()).value,'可见')
  ac.abort()
  assert.ok([...f.listeners.values()].every(set=>set.size===0))
  await stream.return()
})

test('host-scoped agent disposal finishes a pending reply after the local event scope has closed', async () => {
  const f=conversationFixture()
  let disposed
  f.ctx.onAgentDisposed=fn=>{disposed=fn;return ()=>{disposed=undefined}}
  f.agent.followup=()=>{}
  const c=createCordisConversation(f.ctx,'main')
  const first=c.reply(parts,signal()).next()
  await new Promise(resolve=>setImmediate(resolve))
  for(const listeners of f.listeners.values())listeners.clear()
  disposed({agent:{id:'main'}})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(typeof disposed,'function')
  disposed({agent:f.agent})
  await assert.rejects(first,/turn did not complete/)
  assert.equal(disposed,undefined)
})

for (const failure of ['RTMP_MEDIA','STA_CONTROL']) {
  test('host preserves '+failure+' while opening STA after both media tracks', async t=>{
    const mock=mockBridge(), {bridge}=mock
    const connect=bridge.ble.connect
    bridge.ble.connect=async (...args)=>{
      const link=await connect(...args)
      return {...link,async writeFFF5(bytes,signal) {
        await link.writeFFF5(bytes,signal)
        const f=decodeDuml(bytes)
        if(f.cmdSet!==2 && f.cmdSet!==7 && f.cmdSet!==8)return
        const status=f.cmdId===0x45?[0,1]:f.cmdId===0x47?[0,0]:[0]
        mock.notify(encodeDuml({...f,sender:f.receiver,receiver:2,flags:0xc0,payload:Uint8Array.from(status)}))
      }}
    }
    let opened=false
    const listen=bridge.rtmp.listen
    bridge.rtmp.listen=async (...args)=>{
      const media=await listen(...args)
      return {...media,
        async openStaControl(signal) {
          opened=true
          if(failure==='STA_CONTROL')throw Error('Synthetic STA rejection')
          const interrupted=new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('STA cancelled')),{once:true}))
          mock.lifecycle({type:'rtmpPhase',phase:'failed',code:'RTMP_MEDIA'})
          mock.lifecycle({type:'link',link:'rtmp',connected:false})
          return interrupted
        },
        async stop() {
          mock.lifecycle({type:'link',link:'rtmp',connected:false})
          await media.stop()
        }}
    }
    const host=createPocketHost({})
    t.after(()=>host.dispose())
    const opts={sessionId:'fixture',deviceId:'fixture',receiver:'192.168.2.1',resolution:'480p',
      ssid:'offline-fixture',password:'',execute:true,confirmRisk:true}
    const hooks={controlRoute:'sta',localConsole:true,closed(){},progress(stage){
      if(stage!=='waiting')return
      const received=bridge.lifecycle.now()
      mock.frame({received,ptsMs:0,captureEarliestMs:null,jpeg:Uint8Array.of(1)})
      mock.pcm({received,source:'camera_mic',sampleRateHz:48000,channels:1,pcm:Uint8Array.of(0,0)})
    }}
    await assert.rejects(host.startOnBridge(opts,{bridge,acceptsImages:()=>false},hooks),error=>{
      assert.equal(error.code,failure)
      if(failure==='RTMP_MEDIA'){
        assert.equal(error.detail.video,true)
        assert.equal(error.detail.audio,true)
      }
      return true
    })
    assert.equal(opened,true)
    assert.equal(host.session('fixture'),undefined)
  })
}
