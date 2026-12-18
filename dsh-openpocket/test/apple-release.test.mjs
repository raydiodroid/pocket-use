import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdir, mkdtemp, writeFile, readFile, readdir, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopBridge, nativeMethods} from '../lib/desktop-bridge.js'
import {checkEdgeCall} from '../lib/edge-policy.js'
import {embeddedNativeReceiver} from '../native/apple-bridge.mjs'
import {createDebugLeaseStore, createDiagnosticFileSink, createSavedWifiStore, joinCameraWifi} from '../native/apple-console.mjs'
import {fakeSavedWifiStore} from './fixtures/saved-wifi.mjs'

const selected = {enable:true, deviceId:'synthetic-apple', localAddress:'192.168.2.44'}

test('a failed debug lease replacement does not leave a temporary bearer URL', async t => {
  const dir=await mkdtemp(join(tmpdir(),'openpocket-lease-failure-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const store=createDebugLeaseStore(dir)
  await mkdir(store.filePath)
  await assert.rejects(store.write({url:'http://127.0.0.1:12345/d/'+'a'.repeat(64)+'/'}))
  assert.deepEqual(await readdir(dir),['debug-session.json'])
})

test('diagnostic clear fences pending and rotating writes across console instances', async t => {
  const dir=await mkdtemp(join(tmpdir(),'openpocket-diag-reopen-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const old=createDiagnosticFileSink(dir), current=createDiagnosticFileSink(dir + '/.')
  const file=join(dir,'openpocket-diag.jsonl')
  await writeFile(file,'x'.repeat(524289))
  old({level:'error',event:'before-clear'})
  old({level:'info',event:'queued'})
  await current.clear()
  await old.flush()
  assert.deepEqual(await readdir(dir),[])
  current({level:'info',event:'after-clear'})
  await current.flush()
  assert.equal(JSON.parse(await readFile(file,'utf8')).event,'after-clear')
})

test('privacy boundaries survive pending display ACKs and drop queued, late and pre-resume native media', async t => {
  const calls=[], received=[], actions=[], lifecycle=[]
  let now=1000, emit, acknowledge
  const pending = new Promise(resolve => { acknowledge=resolve })
  const port = {
    epoch:'test', now:()=>now, close(){}, onClose(){return ()=>{}},
    onEvent(fn) {
      emit=(name,data,atMs=now)=>fn({name,data,atMs,epoch:'test'})
      return ()=>{}
    },
    async request(method,args) {
      if(method === 'display.update') {
        calls.push(args.view.privacyPaused)
        if(calls.length===1) await pending
      }
      return true
    },
  }
  const lease=createDesktopBridge(port, selected)
  t.after(()=>lease.close())
  const {rtmp,lifecycle:life,display}=lease.bridge
  const signal=AbortSignal.timeout(1000)
  const media=await rtmp.listen({localAddress:selected.localAddress,port:1935,app:'live',streamKey:'pocket'},signal)
  media.onFrame(frame=>received.push(['frame',frame.received.atMs]))
  media.onCameraPcm(chunk=>received.push(['camera',chunk.received.atMs]))
  await life.openUserMic(chunk=>received.push(['mic',chunk.received.atMs]),signal)
  life.onEvent(event=>lifecycle.push(event.type))
  display.onAction(action=>actions.push(action))
  const show=privacyPaused=>display.update({rtmp:'streaming',privacyPaused})
  const frame={jpeg:'/9j/2Q==',lumaGrid:Buffer.alloc(144).toString('base64'),ptsMs:0,captureEarliestMs:null}
  const pcm={pcm:'AQACAA==',channels:1,sampleRateHz:48000}
  const push=at=>{emit('frame',frame,at);emit('camera',pcm,at);emit('mic',pcm,at)}
  show(false)
  push(999)
  show(true)
  now=1800
  push(now)
  now=2000
  show(false)
  assert.deepEqual(calls,[false,true,false])
  acknowledge()
  now=2002
  push(1800)
  push(2000)
  emit('frame',{...frame,captureEarliestMs:2000},2001)
  await Promise.resolve()
  assert.deepEqual(received,[])
  push(2002)
  await Promise.resolve()
  assert.deepEqual(received,[['frame',2002],['camera',2002],['mic',2002]])
  display.update({rtmp:'stopped',privacyPaused:false})
  now=8001
  push(now)
  emit('action',{action:'togglePrivacy'})
  emit('lifecycle',{type:'micInvalidated'},2001)
  await Promise.resolve()
  assert.equal(received.length,3)
  assert.deepEqual(actions,['togglePrivacy'])
  assert.deepEqual(lifecycle,['micInvalidated'])
})

test('iOS unconfigured STA requires one live approval and rejects injected peer arguments', async () => {
  const calls=[]
  let emit, permission
  const port={
    epoch:'embedded', onEvent(fn){emit=data=>fn({name:'lifecycle',epoch:this.epoch,data});return ()=>{}},
    onClose(){return ()=>{}},close(){},async request(...args){calls.push(args)},
  }
  const receiver=embeddedNativeReceiver(port,{confirmPublisher:(_address,signal)=>{
    permission=signal
    return new Promise(()=>{})
  }})
  const peer='192.168.2.5', signal=AbortSignal.timeout(1000)
  emit({type:'rtmpPhase',phase:'published',peer})
  await assert.rejects(receiver.request('sta.open',{peer},signal))
  await assert.rejects(receiver.request('rtmp.pipeOpenSta',{peer},signal))
  const opening=receiver.request('sta.open',{},signal)
  await assert.rejects(receiver.request('sta.open',{},signal))
  emit({type:'link',link:'rtmp',connected:false})
  assert.equal(permission.aborted,true)
  await assert.rejects(opening)
  emit({type:'rtmpPhase',phase:'published',peer})
  const preview=receiver.verifyPublisher(signal)
  assert.equal(permission.aborted,false)
  emit({type:'rtmpPhase',phase:'failed'})
  await assert.rejects(preview)
  assert.equal(permission.aborted,true)
  assert.deepEqual(calls,[])
  receiver.close()
})

test('CoreWLAN preflight records recovery before association and keeps cancellation and DHCP errors secret', async () => {
  for (const scenario of ['unknown','cancelled','dhcp','already']) {
    const steps=[], outcomes=[]
    const controller=new AbortController()
    const promise=joinCameraWifi('/synthetic/helper','SyntheticAP','synthetic-secret',controller.signal,{
      platform:'darwin', onPrepared:plan=>steps.push(plan), onOutcome:outcome=>outcomes.push(outcome),
      async helper(_path,flag,payload) {
        steps.push(flag)
        if(flag==='--openpocket-wifi-state') {
          assert.deepEqual(payload,{})
          if(scenario==='unknown') return {ok:false}
          return {ok:true,interface:'en1',ssid:scenario==='already' ? 'SyntheticAP' : 'Original'}
        }
        assert.equal(payload.interface,'en1')
        assert.equal(payload.password,'synthetic-secret')
        if(scenario==='cancelled') controller.abort()
        if(scenario==='dhcp') return {ok:false,code:'MAC_WIFI_DHCP_TIMEOUT'}
        return {ok:true,interface:'en1',localAddress:'192.168.2.8'}
      },
    })
    if (scenario==='already') {
      assert.equal((await promise).localAddress,'192.168.2.8')
      assert.deepEqual(steps,['--openpocket-wifi-state','--openpocket-wifi-join'])
    } else {
      const code={unknown:'MAC_WIFI_SWITCH_FAILED',cancelled:'START_CANCELLED',dhcp:'MAC_WIFI_DHCP_TIMEOUT'}[scenario]
      await assert.rejects(promise,{code})
      assert.deepEqual(outcomes,[{ok:false,code}])
      assert.deepEqual(steps,scenario==='unknown' ? ['--openpocket-wifi-state'] : [
        '--openpocket-wifi-state',{cameraSsid:'SyntheticAP',restoreSsid:'Original',interface:'en1'},'--openpocket-wifi-join',
      ])
    }
  }
})

test('saved Wi-Fi fails closed without a local vault and never auto-imports old files or exposes an RPC', async t => {
  const dir=await mkdtemp(join(tmpdir(),'openpocket-vault-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const missing=createSavedWifiStore(dir)
  await assert.rejects(missing.save('Fixture','secret'),{code:'WIFI_SAVED_UNAVAILABLE'})
  assert.deepEqual(await readdir(dir),[])
  const store=fakeSavedWifiStore(dir)
  for(const path of [store.filePath,store.keyPath]) await writeFile(path,'old untrusted fixture')
  assert.deepEqual(await store.loadMeta(),{legacy:true,ssid:'',hasPassword:false,savedAt:''})
  await assert.rejects(store.readPassword('Fixture'),{code:'WIFI_SAVED_UNAVAILABLE'})
  await store.save('Fixture','one-time')
  assert.deepEqual(await readdir(dir),[])
  assert.equal(await store.readPassword('Fixture'),'one-time')
  await writeFile(store.keyPath,'partial old key')
  await store.clear()
  assert.deepEqual(await readdir(dir),[])
  assert.equal(await store.loadMeta(),null)
  assert.equal(nativeMethods.includes('openPocketSavedWifi'),false)
  assert.equal(checkEdgeCall('openPocketSavedWifi',{action:'password',ssid:'Fixture'},selected),false)
})
