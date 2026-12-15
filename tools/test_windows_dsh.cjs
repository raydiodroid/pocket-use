// Offline smoke test for an unpacked plugin and Windows bridge. Run in an isolated
// process using the desktop application's Electron Node mode. Never start the DSH
// profile, enumerate cameras, open audio endpoints, or contact a model provider.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {createRequire} = require('node:module')
const {spawn,spawnSync} = require('node:child_process')
const {setTimeout: delay} = require('node:timers/promises')

function run(file, args, input) {
  const p = spawnSync(file, args, {input, encoding:'utf8', windowsHide:true, timeout:15000})
  assert.equal(p.status, 0, 'Local helper failed: ' + path.basename(file))
  return JSON.parse(p.stdout)
}

async function syntheticMedia(plugin,paths,sel,signal) {
  // Keep worker.main, the pipe, QPC and DSH media adapter. Only the test process
  // substitutes an in-memory publisher and a way to advance it deterministically.
  const code = `
import sys, pathlib, ctypes
from types import SimpleNamespace
root = pathlib.Path.cwd()
# Keep fixtures outside the installed bridge. Resolve production modules first.
fixtures = pathlib.Path(sys.argv.pop(1))
sys.path[:0] = [str(root/'desktop/windows'), str(root/'tools'),
                str(fixtures/'tools'), str(fixtures/'tests')]
import worker
from win_audio import Header, Format, system_driver
from win_media import MediaDecoder
from gate0_swift_fixture import transcript
from test_gate0_rtmp_wire import FakePeer
from gate0_rtmp_wire import Publisher
assert ctypes.sizeof(Format)==18 and ctypes.sizeof(Header)==48 and system_driver().waveInStart
serve = worker.serve
def fixture(media, audio, stdin, send, clock):
    frames, sound = [], []
    def decode():
        def collect(key, data):
            (frames if key=='frame' else sound).append(data)
        Publisher(FakePeer(transcript()), lambda:MediaDecoder(media.codec,collect)).run()
        assert len(frames)==2 and sound and sound[0]['sampleRateHz']==48000 and sound[0]['channels']==2
        # Model an established connection while the test advances decoded samples.
        assert media.expected is None
        media.peer = '192.168.10.2'
        media.client = SimpleNamespace(getpeername=lambda:(media.peer,5000),
            getsockname=lambda:(media.local,1935), shutdown=lambda *_:None, close=lambda:None)
        media.publisher = SimpleNamespace(published=True, done=False)
    def forbidden(*args):
        raise RuntimeError('Hardware disabled')
    media.listen, media.open_sta, audio.open = decode, forbidden, forbidden
    class Input:
        def readline(self, limit):
            while True:
                line = stdin.readline(limit)
                if line.strip() == b'fixture:end':
                    media.emit('lifecycle',dict(type='link',link='rtmp',connected=False))
                elif line.strip() in (b'fixture:0',b'fixture:1'):
                    media.emit('frame', frames[int(line.split(b':')[1])])
                    media.emit('camera', sound[-1])
                else:
                    return line
    serve(media, audio, Input(), send, clock)
worker.serve = fixture
raise SystemExit(worker.main())
`
  const {openWindowsPort}=require(path.join(plugin,'native/windows.mjs'))
  let child
  const port=await openWindowsPort(sel,{
    ble:()=>assert.fail('Hardware disabled'),
    media(){
      child=spawn(paths.python,['-I','-B','-u','-c',code,path.dirname(__dirname),
        '--private-media',sel.localAddress,'-',paths.ffmpeg,'-'],
        {stdio:['pipe','pipe','ignore'],windowsHide:true})
      child.stdin.on('error',()=>{})
      return child
    },
  },signal)
  let pictures=0, sound=0, stopped=false
  port.onEvent(e=>{
    if(e.name==='frame') pictures++
    if(e.name==='camera') sound++
    if(e.name==='lifecycle' && e.data.connected===false) stopped=true
  })
  async function inject(i) {
    const n=pictures+1
    const complete=()=>i==='end'?stopped:pictures===n && sound===n
    child.stdin.write('fixture:'+i+'\n')
    for(let j=0;j<150 && !complete();j++) await delay(10)
    assert(complete(),'Missing synthetic worker event')
    await delay(10)
  }
  return {port,inject}
}

async function smoke() {
  assert(process.platform==='win32' && process.arch==='x64' && process.versions.electron)
  const [runtime,plugin,python,ffmpeg,ble] = process.argv.slice(2)
  const paths={python,ffmpeg,ble,worker:path.resolve('desktop/windows/worker.py')}
  assert([runtime,plugin,...Object.values(paths)].every(p=>p && path.isAbsolute(p)))
  const dsh = createRequire(path.join(runtime,'package.json'))
  const mod = name => dsh('@deepseek-ai/'+name)
  const {Context} = mod('cordis')
  const pkg = require(path.join(plugin,'package.json'))
  const [patch] = dsh('yaml').parse(fs.readFileSync(path.join(plugin,pkg.dsh.bundle.patch),'utf8'))
  const [row] = patch.insert
  const m = require(path.join(plugin,pkg.main))
  assert.equal(row.name,m.name)
  assert.equal(m.version,pkg.version)
  assert.match(m.buildId,/^[a-f0-9]{20}$/)
  console.log('Build',m.version,m.buildId)
  const ctx = new Context()
  const signal = AbortSignal.timeout(25000)
  const events=[]
  const agent={id:'fixture',session:{append(type,data){events.push({type,data});return {seq:events.length}}}}
  const fake = m.mockBridge()
  let mediaLease
  let saved=0,received=0,video=0
  console.log('DSH',dsh('./package.json').version,'Electron',process.versions.electron,'Node',process.versions.node)
  try {
    for(const name of ['dsh-session-data','dsh-session-projection','dsh-system-prompt','dsh-tools',
      'dsh-tool-registry-native','dsh-commands','dsh-client-connection']) {
      const service=mod(name)
      ctx.plugin(service.default ?? service.SessionDataService ?? service)
    }
    ctx.provide('agents', {get:id=>id===agent.id?agent:undefined})
    ctx.provide('openpocketPlatform',{get bridge(){return mediaLease?.bridge ?? fake.bridge},acceptsImages:()=>true})
    ctx.provide('attachments',{imageLimits:{maxMessageImageBytes:8*1024*1024}, async saveImage({data},{signal}){
      signal.throwIfAborted()
      assert(data[0]===255 && data[1]===216)
      return {attachmentId:'offline-'+(++saved),mediaType:'image/jpeg',width:32,height:32,bytes:data.length}
    }})
    ctx.on('openpocket/audio-input', chunk=>{if(chunk.sampleRateHz===48000)received++})
    for(const key of ['tools','commands','connection']) {
      for(let i=0;i<100 && !ctx.get(key);i++) await delay(20)
      assert(ctx.get(key),'Missing DSH service '+key)
    }
    const tools=ctx.get('tools'), commands=ctx.get('commands'), connection=ctx.get('connection')
    assert(tools && commands && connection)
    const handler=connection.createSharedFetchHandler('/api')
    const peer=connection.createPeer({principal:{kind:'owner'}})
    const request = async (op,revision) => {
      const method='openpocket/'+op, rpcId=crypto.randomUUID()
      const payload={sessionId:agent.id,revision}
      const req=new Request('http://localhost/api/'+method,{method:'POST',signal,
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({type:'client-request',method,rpcId,payload})})
      return handler.fetch(req,peer)
    }
    const rpc=async(op,revision)=>{
      const response=await request(op,revision)
      assert.equal(response.status,200)
      const envelope=mod('dsh-client-connection').serverResponseSchema.parse(await response.json())
      assert(envelope.result.ok)
      return envelope.result.value
    }
    const command=async line=>{
      const result=await commands.execute(agent,line,[],signal)
      assert.equal(result?.result.kind,'success')
      assert(!JSON.stringify(events).includes('/p/'))
    }
    const tool=(name,input={})=>tools.get('pocket_'+name,agent).execute(input,{agent,signal})
    const state=async url=>{
      const u=new URL(url)
      assert.equal(u.protocol,'http:')
      assert.equal(u.hostname,'127.0.0.1')
      assert(/^\/p\/[a-f0-9]{64}\/$/.test(u.pathname))
      for(const file of ['','panel.mjs','panel.css']){
        const response=await fetch(url+file,{signal,redirect:'error'})
        assert.equal(response.status,200)
        const asset=await response.text()
        assert(asset.length>500)
        if(file!=='panel.css')assert.doesNotMatch(asset,/confirm-publisher|pendingPublisher/)
        if(file==='panel.mjs')assert.match(asset,/detectedPublisher/)
        if(file===''){
          assert.doesNotMatch(asset,/id="mic-source"|id="mic-retry"/)
          for(const id of ['camera-level','remember-wifi','clear-saved-wifi'])assert(asset.includes('id="'+id+'"'))
        }
      }
      const response=await fetch(url+'api/state',{signal,redirect:'error'})
      assert.equal(response.status,200)
      const body=await response.json()
      assert.deepEqual(body.release,{version:m.version,buildId:m.buildId})
      const normalized=JSON.stringify(body).replaceAll('\\\\','/').toLowerCase()
      for(const value of Object.values(paths)) assert(!normalized.includes(value.replaceAll('\\','/').toLowerCase()))
      return body
    }
    const ready=async config=>{
      const fiber=ctx.plugin(m,config)
      for(let i=0;i<100 && (!ctx.get('openpocket') || !commands.find(agent,'pocket'));i++) await delay(20)
      assert(ctx.get('openpocket'))
      const names=tools.getAll(agent).map(t=>t.name).filter(n=>n.startsWith('pocket_'))
      assert.equal(new Set(names).size,12)
      assert.equal((await tool('status')).rtmp,'stopped')
      console.log('Native tools registered:',names.length,'/pocket:',!!commands.find(agent,'pocket'))
      return fiber
    }

    const initial=await ready(row.config)
    assert(commands.find(agent,'pocket'), 'Missing /pocket')
    await command('/pocket')
    const tab=await rpc('watch',0)
    const unconfigured=await state(tab.url)
    assert.equal(unconfigured.connection.platform,undefined)
    assert.equal(unconfigured.connection.capabilities.bridgeReady,false)
    assert.equal(unconfigured.connection.available,false)
    await command('/pocket close')
    assert.equal((await rpc('watch',tab.revision)).action,'close')
    await initial.dispose()
    assert.equal(commands.find(agent,'pocket'),undefined)
    assert.equal((await request('start')).status,404)
    console.log('Default configuration: desktop command, workbench, blocked unconfigured bridge, unload OK')

    const missing=await ready({...row.config,windowsPaths:{...paths,ble:path.resolve('not-installed','bridge.exe')}})
    const missingTab=await rpc('start')
    const incomplete=await state(missingTab.url)
    assert.equal(incomplete.connection.capabilities.bridgeReady,false)
    assert.equal(incomplete.connection.available,false)
    await rpc('release',missingTab.revision)
    await missing.dispose()
    console.log('Absent helper blocks selection without opening a radio OK')

    const fiber=await ready({...row.config,windowsPaths:paths})
    const active=await rpc('start')
    assert.equal(active.action,'open')
    const panel=await state(active.url)
    assert.equal(panel.connection.capabilities.bridgeReady,true)
    assert.equal(panel.connection.available,true)
    assert.equal(panel.connection.capabilities.wifiPicker,true)
    assert.equal(panel.connection.capabilities.wifiStore,true)
    assert.equal(panel.connection.capabilities.debugAccess,false)
    assert.equal(panel.sessionScope,'shared')
    assert.equal(panel.debugAccess,undefined)
    assert(Object.hasOwn(panel,'savedWifi') && !Object.hasOwn(panel.savedWifi??{},'password'))
    await rpc('release',active.revision)
    assert.equal((await rpc('watch',active.revision)).action,'close')
    await assert.rejects(fetch(active.url,{signal:AbortSignal.timeout(1500)}))
    console.log('Configured bridge: sidebar start, watch, loopback assets, release and listener shutdown OK')

    const sel={enable:true,deviceId:'aabbccddeeff',localAddress:'192.168.10.1',publisher:'192.168.10.2'}
    // No BLE lease exists. Disconnect is the only message sent to the C++ helper.
    assert.deepEqual(run(ble,['--private-ble',sel.deviceId],JSON.stringify({id:1,op:'ble.disconnect'})+'\n'),{id:1,ok:true})
    const lease=await m.launchWindowsBridge(sel,paths,signal)
    try {
      const before=lease.bridge.lifecycle.now()
      await delay(20)
      const after=lease.bridge.lifecycle.now()
      assert(before.epoch && before.epoch===after.epoch && before.atMs<after.atMs)
    } finally { await lease.close() }
    let peerChecks=0
    const auto={...sel,publisher:undefined,async confirmPublisher(ip){
      assert.equal(ip,sel.publisher)
      peerChecks++
      return true
    }}
    const {port,inject}=await syntheticMedia(plugin,paths,auto,signal)
    mediaLease=m.createDesktopBridge(port,auto)
    const media=await mediaLease.bridge.rtmp.listen({localAddress:sel.localAddress,port:1935,app:'live',streamKey:'pocket'},signal)
    console.log('WinRT idle shutdown, Python QPC, WinMM ABI and synthetic FFmpeg decode OK')

    const host=ctx.get('openpocket')
    host.onVideoFrame(()=>video++)
    await host.attach({sessionId:agent.id,execute:true,confirmRisk:true,
      link:await fake.bridge.ble.connect('fixture',signal),media})
    assert.equal(peerChecks,1)
    console.log('Automatic publisher selection: one verified synthetic TCP peer, no radio or LAN access')
    await inject(0)
    assert.deepEqual([video,received],[1,1])
    assert.equal((await tool('look')).attachment.attachmentId,'offline-1')
    assert.equal((await tool('privacy_pause',{paused:true})).paused,true)
    await inject(1)
    assert.deepEqual([video,received,saved],[1,1,1])
    await assert.rejects(tool('look'))
    await tool('privacy_pause',{paused:false})
    await delay(40)
    await inject(1)
    assert.equal((await tool('look')).attachment.attachmentId,'offline-2')
    assert.deepEqual([video,received,saved],[2,2,2])
    await inject('end')
    for(let i=0;i<100 && host.activeSessionId();i++) await delay(10)
    assert.equal((await tool('status')).rtmp,'stopped')
    assert.equal(fake.writes.length,0)
    await fiber.dispose()
    assert.equal(ctx.get('openpocket'),undefined)
    assert.equal(tools.getAll(agent).filter(t=>t.name.startsWith('pocket_')).length,0)
    await peer.dispose()
    console.log('Worker pipe to DSH: video, audio, in-memory attachment, privacy pause, resume, disconnect and unload OK')
  } finally {
    try { await ctx.fiber.dispose() } finally { await mediaLease?.close() }
  }
}
smoke().catch(error=>{
  // Never include private loopback addresses or user directory names in test output.
  const at=String(error.stack).match(/test_windows_dsh\.cjs:\d+:\d+/)?.[0]
  console.error('Test failed',at,error.code??error.name,
    /^(Missing DSH service|Missing \/pocket|Local helper failed)/.test(error.message)?error.message:'')
  process.exitCode=1
})
