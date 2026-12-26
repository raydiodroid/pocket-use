// macOS offline smoke test. Use the official Electron in Node mode, never the GUI.
// H=$(mktemp -d /private/tmp/openpocket-dsh.XXXXXXXX)
// env -i HOME="$H" TMPDIR="$H" PATH=/usr/bin:/bin ELECTRON_RUN_AS_NODE=1 \
//   "$ELECTRON" --expose-internals "$PWD/tests/harness/test_desktop_dsh.cjs" \
//   "$RESOURCES/app.asar/dsh" "$UNPACKED_PACKAGE" "$TEMP_APPLE_HELPER"
// Pass a fresh, empty 0700 HOME. The caller owns its cleanup. No helper is executed.

'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const {createRequire, registerHooks, syncBuiltinESMExports} = require('node:module')
const {pathToFileURL} = require('node:url')
const {EventEmitter} = require('node:events')
const {randomBytes, randomUUID} = require('node:crypto')
const {runInNewContext} = require('node:vm')
const {setTimeout: delay} = require('node:timers/promises')

// Keep library logs, assertion payloads, temporary paths and panel capabilities private.
const report = process.stdout.write.bind(process.stdout)
for (const stream of [process.stdout,process.stderr]) {
  stream.write = (_chunk, encoding, cb) => {
    if (typeof encoding === 'function') cb = encoding
    if (cb) queueMicrotask(cb)
    return true
  }
}
let phase = 'environment'
function fail(error) {
  const line = String(error?.stack).match(/test_desktop_dsh\.cjs:(\d+):/)?.[1] ?? '?'
  report('FAIL ' + phase + ' at test_desktop_dsh.cjs:' + line + '\n', () => process.exit(1))
}
process.once('uncaughtException',fail)
process.once('unhandledRejection',fail)

function isolate(runtime) {
  assert(process.platform === 'darwin' && process.versions.electron && process.env.ELECTRON_RUN_AS_NODE === '1')
  assert.equal(typeof registerHooks, 'function')
  const home = fs.realpathSync(process.env.HOME)
  assert.match(home, /^\/private\/tmp\/openpocket-dsh\.[a-zA-Z0-9]+$/)
  assert.equal(fs.realpathSync(os.homedir()),home)
  assert.equal(fs.realpathSync(os.tmpdir()),home)
  const info = fs.statSync(home)
  assert(info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o777) === 0o700)
  assert.deepEqual(fs.readdirSync(home),[])
  process.chdir(home)
  process.umask(0o077)
  for (const key of Object.keys(process.env)) {
    if (!['HOME','TMPDIR','PATH','ELECTRON_RUN_AS_NODE'].includes(key)) delete process.env[key]
  }
  for (const key of ['DSH_HOME','DSH_DATA_DIR','DSH_CONFIG_DIR','DSH_STATE_DIR','DSH_CACHE_DIR',
    'XDG_DATA_HOME','XDG_CONFIG_HOME','XDG_STATE_HOME','XDG_CACHE_HOME']) {
    process.env[key] = path.join(home,key)
    fs.mkdirSync(process.env[key],{mode:0o700})
  }
  process.env.DSH_DESKTOP_NODE_EXECUTABLE = process.execPath
  process.env.DSH_DESKTOP_RESOURCES_PATH = path.dirname(path.dirname(runtime))
}

const panels = new Map()
let forbiddenCalls = 0, metadataReads = 0
function forbidden() {
  forbiddenCalls++
  throw Error('External operation disabled in fixture')
}

// Keep the actual panel router and private-prefix admission checks, replacing
// only the listening socket. All GETs are delivered through in-memory streams.
function listen(loopbackHandler,handle,port,matchDebugUrl) {
  assert.equal(port,0)
  const origin = 'http://127.0.0.1:39123'
  const prefix = '/p/' + randomBytes(32).toString('hex') + '/'
  const url = origin + prefix
  const handler = loopbackHandler(handle,()=>origin,prefix,matchDebugUrl)
  panels.set(url,async file => {
    const chunks = []
    const res = new EventEmitter()
    res.writeHead = (status,headers) => Object.assign(res,{status,headers,headersSent:true})
    res.write = chunk => { chunks.push(Buffer.from(chunk)); return true }
    res.end = () => { res.ended = true }
    await handler({method:'GET',url:prefix+file,headers:{host:new URL(origin).host}},res)
    assert(res.ended && res.status === 200)
    return new Response(Buffer.concat(chunks),{status:res.status,headers:res.headers})
  })
  return {url, async close(){panels.delete(url)}}
}

function installFixtures(plugin) {
  const child = require('node:child_process')
  for (const key of ['exec','execSync','execFile','execFileSync','spawn','spawnSync','fork']) child[key] = forbidden
  const net = require('node:net')
  net.Server.prototype.listen = net.Socket.prototype.connect = forbidden
  require('node:dgram').createSocket = os.networkInterfaces = globalThis.fetch = forbidden
  syncBuiltinESMExports()
  globalThis.__openPocketFixture = {listen,forbidden,async loadMeta(){metadataReads++;return null}}
  const native = pathToFileURL(path.join(plugin,'native/apple-console.mjs')).href
  const loopback = pathToFileURL(path.join(plugin,'web/loopback.mjs')).href
  // Use the shipped runtimeInfo (stat + executable access on the supplied binary).
  // Replace all storage, Wi-Fi and browser side effects before importing the plugin.
  return registerHooks({load(url,context,next) {
    if (url !== native && url !== loopback) return next(url,context)
    const original = JSON.stringify(url+'?fixture-base')
    const source = url === loopback ? `
      import {loopbackHandler} from ${original}
      export const listen = (...args) => globalThis.__openPocketFixture.listen(loopbackHandler,...args)
    ` : `
      export * from ${original}
      const {forbidden,loadMeta} = globalThis.__openPocketFixture
      export const openSystemBrowser=forbidden, wifiPassword=forbidden,
        joinCameraWifi=forbidden, restoreMacWifi=forbidden
      export const privateInterfaces=()=>[], wifiPicker=async()=>[]
      export const createDiagnosticFileSink=()=>()=>{}
      export const createDebugLeaseStore=()=>({filePath:null,write:forbidden,async clear(){}})
      export const createSystemSavedWifiStore=()=>({loadMeta,save:forbidden,readPassword:forbidden,clear:forbidden})
    `
    return {format:'module',shortCircuit:true,source}
  }})
}

// Run the shipped panel script against its real state with a small, non-graphical DOM.
async function checkDisplay(get,state) {
  const html = await (await get('')).text()
  assert(html.includes('id="release-version"'))
  assert((await (await get('panel.css')).text()).length > 500)
  const script = await (await get('panel.mjs')).text()
  class Element {
    dataset = {}; children = []; attrs = {}; value = ''; hidden = false; checked = false
    addEventListener() {}
    setAttribute(k,v){this.attrs[k]=v}
    getAttribute(k){return this.attrs[k]??null}
    removeAttribute(k){delete this.attrs[k]}
    append(...kids){this.children.push(...kids)}
    replaceChildren(){this.children=[]}
    querySelectorAll(){return []}
  }
  const nodes = new Map()
  function byId(id) {
    if (!nodes.has(id)) nodes.set(id,new Element())
    return nodes.get(id)
  }
  const document={getElementById:byId,querySelectorAll:()=>[],createElement:()=>new Element()}
  let onView
  class EventSource {
    addEventListener(name,fn){if (name==='view') onView=fn}
  }
  function fetch(file,init={}) {
    if (!['api/interfaces','api/wifi-networks'].includes(file) || (init.method && init.method!=='GET')) forbidden()
    return get(file)
  }
  runInNewContext(script,{document,EventSource,fetch,AbortSignal,performance},{timeout:3000})
  onView({data:JSON.stringify(state)})
  await delay(0)
  const label = byId('release-version')
  assert.equal(label.hidden,false)
  assert.equal(label.textContent,'OpenPocket '+state.release.version.replace(/^(\d+\.\d+)\.0$/,'$1')+' · 构建 '+state.release.buildId)
  assert.equal(byId('connection-form').hidden,false)
}

async function smoke() {
  const args = process.argv.slice(2)
  assert(args.length===3 && args.every(file=>path.isAbsolute(file)))
  const [runtime,packagePath,helperPath] = args
  isolate(runtime)
  phase = 'artifacts'
  const plugin = fs.realpathSync(packagePath)
  assert(fs.lstatSync(helperPath).isFile())
  fs.accessSync(helperPath,fs.constants.X_OK)
  const hooks = installFixtures(plugin)
  const dsh = createRequire(path.join(runtime,'package.json'))
  const dshVersion = dsh('./package.json').version
  assert.match(dshVersion,/^\d+\.\d+\.\d+[a-zA-Z0-9.+-]*$/)
  const mod = name => dsh('@deepseek-ai/'+name)
  const pkg = require(path.join(plugin,'package.json'))
  assert.equal(pkg.name,'dsh-openpocket')
  assert.match(pkg.version,/^1\.0\.\d+$/)
  const [patch] = dsh('yaml').parse(fs.readFileSync(path.join(plugin,pkg.dsh.bundle.patch),'utf8'))
  const [row] = patch.insert
  const m = require(path.join(plugin,pkg.main))
  assert.equal(row.name,m.name)
  assert.equal(m.version,pkg.version)
  assert.match(m.buildId,/^[a-f0-9]{20}$/)
  const signal = AbortSignal.timeout(20000)
  const events = []
  const agent={id:'fixture-'+randomUUID(),session:{append(type,data){events.push({type,data});return {seq:events.length}}}}
  phase = 'services'
  const ctx = new (mod('cordis').Context)()
  let peer
  try {
    for (const name of ['dsh-session-data','dsh-session-projection','dsh-system-prompt','dsh-tools',
      'dsh-tool-registry-native','dsh-commands','dsh-client-connection']) {
      const service=mod(name)
      ctx.plugin(service.default ?? service.SessionDataService ?? service)
    }
    ctx.provide('agents',{get:id=>id===agent.id?agent:undefined})
    ctx.provide('openpocketPlatform',{bridge:m.mockBridge().bridge,acceptsImages:()=>false})
    ctx.provide('attachments',{imageLimits:{maxMessageImageBytes:8*1024*1024},saveImage:forbidden})
    async function waitFor(test) {
      for(let i=0;i<150 && !test();i++) await delay(20)
      assert(test())
    }
    await waitFor(()=>ctx.get('tools') && ctx.get('commands') && ctx.get('connection'))
    const tools=ctx.get('tools'), commands=ctx.get('commands'), connection=ctx.get('connection')
    const handler=connection.createSharedFetchHandler('/api')
    peer=connection.createPeer({principal:{kind:'owner'}})
    const request=(op,revision)=>{
      const method='openpocket/'+op, payload={sessionId:agent.id,revision}
      return handler.fetch(new Request('http://localhost/api/'+method,{method:'POST',signal,
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({type:'client-request',method,rpcId:randomUUID(),payload})}),peer)
    }
    async function rpc(op,revision) {
      const response=await request(op,revision)
      assert.equal(response.status,200)
      const envelope=mod('dsh-client-connection').serverResponseSchema.parse(await response.json())
      assert(envelope.result.ok)
      return envelope.result.value
    }
    async function command(line) {
      const reply=await commands.execute(agent,line,[],signal)
      assert.equal(reply?.result.kind,'success')
      assert(!JSON.stringify([reply.result.text,events]).includes('/p/'))
    }

    phase = 'registration'
    const fiber=ctx.plugin(m,{...row.config,helperPath})
    await waitFor(()=>ctx.get('openpocket') && commands.find(agent,'pocket'))
    const names=()=>tools.getAll(agent).map(tool=>tool.name).filter(name=>name.startsWith('pocket_')).sort()
    const expected=['status','fetch_media','look','zoom','move_gimbal','recenter','gimbal_settings','camera_control',
      'track_subject','compare_frames','privacy_pause','stop_gimbal','gimbal_path','reconnect','diagnostics'].map(name=>'pocket_'+name).sort()
    assert.deepEqual(names(),expected)
    const status=await tools.get('pocket_status',agent).execute({},{agent,signal})
    assert.equal(status.rtmp,'stopped')
    phase = 'sidebar'
    const tab=await rpc('start') // Guide route explicitly opens the sidebar
    assert.equal(tab.action,'open')
    assert.deepEqual(await rpc('watch',0),tab)
    await command('/pocket') // the same connected sidebar, never the system browser
    const active=await rpc('watch',tab.revision)
    assert.equal(active.action,'open')
    assert.equal(active.url,tab.url)
    assert.equal(panels.size,1)
    assert.equal(metadataReads,1)
    phase = 'panel'
    const get=panels.get(active.url)
    const state=await (await get('api/state')).json()
    assert.equal(state.audience,'main')
    assert.equal(state.sessionScope,'shared')
    assert.deepEqual(state.release,{version:pkg.version,buildId:m.buildId})
    assert.equal(state.diagnostics.runtime.helperReady,true)
    assert.equal(state.diagnostics.runtime.version,m.version)
    assert.equal(state.diagnostics.runtime.buildTag,m.buildId)
    assert.equal(state.connection.available,true)
    assert.deepEqual(state.connection.capabilities,{bridgeReady:true,cameraAp:true,wifiPicker:true,
      wifiAutoSwitch:true,wifiLookup:true,wifiStore:true,debugAccess:true})
    assert.equal(state.debugAccess.enabled,false)
    assert.equal(state.savedWifi,null)
    assert(!JSON.stringify(state).includes(helperPath))
    phase = 'display'
    await checkDisplay(get,state)
    phase = 'close'
    await rpc('release',active.revision)
    assert.equal((await rpc('watch',active.revision)).action,'close')
    assert.equal(panels.size,0)
    const reopened=await rpc('start')
    assert(reopened.action==='open' && reopened.url!==active.url)
    await command('/pocket close')
    assert.equal((await rpc('watch',reopened.revision)).action,'close')
    assert.equal(panels.size,0)
    phase = 'unload'
    await fiber.dispose()
    assert.equal(ctx.get('openpocket'),undefined)
    assert.equal(commands.find(agent,'pocket'),undefined)
    assert.equal(names().length,0)
    assert.equal((await request('start')).status,404)
  } finally {
    try { await peer?.dispose() } finally {
      try { await ctx.fiber.dispose() } finally { hooks.deregister() }
    }
  }
  assert.equal(forbiddenCalls,0)
  report('PASS OpenPocket '+m.version+' build '+m.buildId+' / DSH '+dshVersion+' / Electron '+process.versions.electron+
    ' / 15 tools, sidebar, in-memory display, release and unload\n')
}

const deadline = setTimeout(()=>fail(Error('timeout')),30000)
smoke().then(()=>clearTimeout(deadline),fail)
