import assert from 'node:assert/strict'
import test from 'node:test'
import { bindPocketCommands } from '../lib/pocket-command.js'
import { consoleSupport } from '../lib/platform.js'
import { apply, validatePluginConfig } from '../lib/index.js'

const url = 'http://127.0.0.1:52389/p/' + 'a'.repeat(64) + '/'
const signal = () => new AbortController().signal
function agent(id) {
  const disposed = new Set()
  const result = { id, ctx: { on(event, fn) {
    assert.equal(event, 'agent/disposed')
    disposed.add(fn)
    return () => disposed.delete(fn)
  } } }
  return Object.assign(result, {dispose() { for (const fn of disposed) fn({agent: result}) }})
}
function setup(overrides = {}, deps = {}) {
  let command, options, opened = 0, listened = 0, closed = 0
  const ctx = {commands: {register(c) { command = c }}, ...overrides}
  const { mac: isMac, platform, windowsPaths, ...rest } = deps
  const support = platform !== undefined ? consoleSupport(platform) : { supported: isMac ?? true, externalBrowser: isMac ?? true }
  const mac = bindPocketCommands(ctx, {}, { helperPath: '/example/pocket-use-mac', ...(windowsPaths ? { windowsPaths } : {}) }, {
    support,
    async listen(_host, opts) {
      options = opts; listened++
      return {url, async close() { closed++ }}
    },
    async open(address) { assert.equal(address, url); opened++ },
    ...rest,
  })
  return {mac, command, counts: () => [listened, opened, closed], options: () => options,
    run: (who, rawInput = '', op = signal()) => command.handler({agent: who, rawInput, signal: op})}
}

test('Cordis registers fifteen tools and the supported operator commands without device I/O', async () => {
  let command, register, disposed, host, systemPromptBound = false
  const tools = []
  apply({
    tools: {register(t) { tools.push(t) }},
    inject(services, cb) {
      if (services[0] === 'commands') register = cb
      else if (services[0] === 'systemPrompt') systemPromptBound = true
      else assert.deepEqual(services, ['connection'])
    },
    provide(name, value) { assert.equal(name, 'pocketUse'); host = value },
    on(event, cb) { assert.equal(event, 'dispose'); disposed = cb },
  })
  assert.equal(systemPromptBound, true)
  assert.equal(tools.length, 15)
  assert.equal(host.session('sample'), undefined)
  if (['darwin','ios','win32'].includes(process.platform)) {
    register({commands: {register(c) { command = c }}})
    assert.equal(command.name, 'pocket')
    assert.equal(command.recordInput, false)
  } else assert.equal(register, undefined)
  const idle = await tools.find(t => t.name === 'pocket_status').execute({}, {agent: {id: 'sample'}, signal: signal()})
  assert.equal(idle.rtmp, 'stopped')
  await disposed()
})

test('commands exclusively bind a panel to the invoking conversation until explicit close or agent disposal', async () => {
  const a = agent('a'), b = agent('b'), h = setup()
  assert.deepEqual(h.counts(), [0, 0, 0])
  const [first, other] = await Promise.all([h.run(a), h.run(b)])
  assert.equal(first.kind, 'success')
  assert.equal(other.kind, 'error')
  assert.deepEqual(h.counts(), [1, 1, 0])
  assert.equal(h.options().sessionId, a.id)
  assert.equal(h.options().helperPath, '/example/pocket-use-mac')
  assert.equal((await h.run(a)).kind, 'success')
  assert.equal((await h.run(b, ' close')).kind, 'error')
  assert.deepEqual(h.counts(), [1, 2, 0])
  assert.equal((await h.run(a, ' close ')).kind, 'success')
  assert.equal((await h.run(b)).kind, 'success')
  b.dispose()
  assert.equal((await h.run(a)).kind, 'success')
  await h.mac.dispose()
  assert.deepEqual(h.counts(), [3, 4, 3])
  assert.equal((await h.run(b)).kind, 'error')
  assert.doesNotMatch(JSON.stringify([first, other]), /127\.0\.0\.1|aaaaaaaa/)
})

test('connect explicitly probes the exact current DSH model and resolves credentials per provider request', async () => {
  const a = agent('a')
  let route = {provider: 'test', model:'alpha'}, calls = 0, keyCalls = 0
  a.model = { current: () => route }
  const services = {
    llm: {async resolveModelInfo(provider, id) { calls++; return {provider, id, inputModalities:['image']} }},
    credentials: {async resolve(ref) {
      keyCalls++; assert.equal(ref, 'MOCK_REF')
      return {value:'synthetic-' + keyCalls}
    }},
  }
  const h = setup({get: key => services[key]})
  await h.run(a)
  const platform = h.options()
  assert.equal(platform.acceptsImages(), false)
  assert.deepEqual([calls, keyCalls], [0, 0])
  await platform.prepareSession(signal())
  assert.equal(platform.acceptsImages(), true)
  route = {provider:'test', model:'beta'}
  assert.equal(platform.acceptsImages(), false)
  services.llm.resolveModelInfo = async () => ({provider: 'test', id:'alpha', inputModalities:['image']})
  await platform.prepareSession(signal())
  assert.equal(platform.acceptsImages(), false)
  services.llm.resolveModelInfo = async () => { throw Error('offline') }
  await platform.prepareSession(signal())
  assert.equal(platform.acceptsImages(), false)
  assert.equal((await platform.resolveCredential('MOCK_REF')).get('authorization'), 'Bearer synthetic-1')
  assert.equal((await platform.resolveCredential('MOCK_REF')).get('authorization'), 'Bearer synthetic-2')
  await assert.rejects(platform.resolveCredential('bad/ref'))
  assert.equal(keyCalls, 2)
  await h.mac.dispose()
})

test('late model availability and temporary failures recover without parallel or stale lookups', async t => {
  let now = 0, route, calls = 0
  t.mock.method(performance, 'now', () => now)
  const a = agent('retry')
  a.model = { current: () => route }
  const h = setup({llm:{async resolveModelInfo(provider,id) {
    if (++calls === 1) throw Error('temporary')
    return {provider,id,inputModalities:['image']}
  }}})
  t.after(() => h.mac.dispose())
  await h.run(a)
  const platform = h.options()
  const lifetime = new AbortController()
  await platform.prepareSession(lifetime.signal)
  route = {provider:'test', model:'alpha'}
  assert.equal(platform.acceptsImages(), false)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(platform.acceptsImages(), false)
  assert.equal(calls, 1)
  now += 5001
  assert.equal(platform.acceptsImages(), false)
  assert.equal(platform.acceptsImages(), false)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(platform.acceptsImages(), true)
  assert.equal(calls, 2)
  lifetime.abort()
  assert.equal(platform.acceptsImages(), false)
})

test('a slow provider cannot block GUI control, and user cancellation propagates', async () => {
  const a = agent('a')
  a.model = {current: () => ({provider:'test', model:'slow'})}
  let lookupSignal
  const h = setup({llm: {resolveModelInfo(_provider, _id, op) {
    lookupSignal = op
    return new Promise(() => {})
  }}})
  await h.run(a)
  const service = h.options()
  // Keep Node's test process alive while the unref'ed AbortSignal timeout expires.
  const keepAlive = setTimeout(() => {}, 5000)
  try {
    await service.prepareSession(signal())
    assert.ok(lookupSignal.aborted)
    assert.equal(service.acceptsImages(), false)
    const cancelled = new AbortController()
    const pending = service.prepareSession(cancelled.signal)
    cancelled.abort()
    await assert.rejects(pending)
  } finally { clearTimeout(keepAlive); await h.mac.dispose() }
})

test('browser failures or cancellation close an unused listener without returning its private URL', async () => {
  const a = agent('a')
  const errs = setup({}, {async open() { throw Error(url) }})
  assert.equal((await errs.run(a, ' other-private-input')).kind, 'error')
  assert.equal((await errs.run(a, '', AbortSignal.abort())).kind, 'error')
  assert.deepEqual(errs.counts(), [0, 0, 0])
  const failure = await errs.run(a)
  assert.equal(failure.kind, 'error')
  assert.doesNotMatch(failure.text, /127\.0\.0\.1|aaaaaaaa/)
  assert.deepEqual(errs.counts(), [1, 0, 1])
  await errs.mac.dispose()

  let mark, resume, closed = 0
  const listening = new Promise(ok => { mark = ok })
  const blocked = setup({}, { async listen() {
    mark()
    await new Promise(ok => { resume = ok })
    return {url, async close() { closed++ }}
  }})
  const cmd = blocked.run(a)
  await listening
  const finishing = blocked.mac.dispose()
  resume()
  assert.equal((await cmd).kind, 'error')
  await finishing
  assert.equal(closed, 1)
  assert.deepEqual(blocked.counts(), [0, 0, 0])
})

test('Cordis strict property lookup uses ctx.get for optional services and awaits the fiber cleanup effect', async () => {
  let dispose, host, commandRegistration
  const tools = []
  const ctx = new Proxy({
    get: key => key === 'pocketUse' ? host : undefined,
    provide(_name, value) { host = value },
    tools:{register(t){ tools.push(t) }},
    effect(setup,label) { assert.equal(label, 'pocket-use.close()'); dispose = setup() },
    on() { return () => {} },
    inject(_service, fn) { commandRegistration = fn },
  }, {get(target, prop) {
    if (!(prop in target)) throw Error('cannot get property without inject: ' + String(prop))
    return target[prop]
  }})
  apply(ctx)
  assert.equal(tools.length, 15)
  if (['darwin','ios','win32'].includes(process.platform)) assert.equal(typeof commandRegistration, 'function')
  assert.ok(host.panel)
  await dispose()
  assert.equal((await host.panel.handle(new Request('http://127.0.0.1/api/state'))).status, 410)
})

test('plugin-scope listener survives agent scope disposal and unload of commands closes only its own lease', async () => {
  let cmd, releaseScope, observation
  const scope = {
    commands:{register(value) { cmd = value }},
    on(event, fn) {
      assert.equal(event, 'agent/disposed')
      observation = fn
      return () => { if (observation === fn) observation = undefined }
    },
    effect(setup){ releaseScope = setup() },
  }
  let closed = 0
  const boot = bindPocketCommands({inject(_deps, register) { register(scope) }}, {}, {}, {
    support: consoleSupport('darwin'), async listen() { return {url, async close() {closed++}} }, async open() {},
  })
  const owner = {id:'modelled-agent', ctx:{on() { throw Error('Agent scope will be disposed before dispatch') }}}
  const run = (rawInput='') => cmd.handler({agent:owner, rawInput, signal:signal()})
  assert.equal((await run()).kind, 'success')
  observation({agent:{...owner}})
  assert.equal((await run()).kind, 'success')
  assert.equal(closed,0)
  observation({agent:owner})
  await run()
  assert.equal(closed,1)
  await releaseScope()
  assert.equal(closed,2)
  await boot.dispose()
  assert.equal(closed,2)
})

test('owner Connection routes open, refocus and release only the matching sidebar lease', async t=>{
  const routes=new Map(), a=agent('workspace-a'), b=agent('workspace-b')
  const h=setup({connection:{fetch:{register(route){
    assert.equal(route.requestBody,'buffered');assert.deepEqual(route.methods,['POST'])
    routes.set(route.path,route);return async()=>{routes.delete(route.path)}
  }}},get:key=>key==='agents' ? {get:id=>id===a.id?a:id===b.id?b:undefined} : undefined})
  t.after(()=>h.mac.dispose())
  async function request(op,id,revision,abort=new AbortController().signal) {
    const rpcId=crypto.randomUUID(),endpoint='pocket-use/'+op
    const route=routes.get('/api/'+endpoint)
    const req=new Request('http://localhost'+route.path,{method:'POST',headers:{'Content-Type':'application/json'},
      signal:abort,body:JSON.stringify({rpcId,type:'client-request',method:endpoint,payload:{sessionId:id,revision}})})
    const response=await route.fetch(req)
    assert.equal(response.headers.get('cache-control'),'no-store')
    const result=await response.json()
    assert.equal(result.rpcId,rpcId)
    return result.result
  }
  const wait=(op,id,rev)=>request(op,id,rev)
  assert.equal(routes.size,3)
  const watching=wait('watch',a.id,0)
  await new Promise(resolve=>setImmediate(resolve))
  const command=await h.run(a)
  assert.match(command.text,/右侧栏/);assert.ok(!JSON.stringify(command).includes(url))
  const first=(await watching).value
  assert.equal(first.action,'open');assert.equal(first.url,url)
  assert.deepEqual(h.counts(),[1,0,0])
  const focus=wait('watch',a.id,first.revision)
  await new Promise(resolve=>setImmediate(resolve))
  await h.run(a)
  const second=(await focus).value
  assert.ok(second.revision>first.revision);assert.equal(second.url,url)
  assert.equal((await request('start',b.id)).ok,false)
  const idleTab=wait('watch',b.id,0)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal((await h.run(b,'close')).kind,'success')
  assert.equal((await idleTab).value.action,'close')
  await request('release',a.id,first.revision)
  assert.equal(h.counts()[2],0)
  const close=wait('watch',a.id,second.revision)
  await h.run(a,'close')
  assert.equal((await close).value.action,'close')
  const guide=(await request('start',b.id)).value
  assert.equal(guide.url,url);assert.deepEqual(h.counts(),[2,0,1])
  const disposal=wait('watch',b.id,guide.revision)
  b.dispose()
  assert.equal((await disposal).value.action,'close')
  const again=(await request('start',a.id)).value
  await request('release',a.id,again.revision);assert.deepEqual(h.counts(),[3,0,3])
  assert.equal((await request('start','unknown')).ok,false)
  await h.mac.dispose();assert.equal(routes.size,0)
})

test('shared sessionScope releases idle previous panel and transfers live camera panel without closing', async t=>{
  const routes=new Map(), a=agent('workspace-a'), b=agent('workspace-b')
  let activeId, listened=0, closed=0
  const mac=bindPocketCommands({
    connection:{fetch:{register(route){routes.set(route.path,route);return async()=>{routes.delete(route.path)}}}},
    get:key=>key==='sessionController'?{async resolveAgent(id){return {agent:id===a.id?a:id===b.id?b:undefined}}}:undefined,
  },{
    getSessionScope:()=>'shared',
    activeSessionId:()=>activeId,
  },{helperPath:'/example/pocket-use-mac'},{
    support:consoleSupport('darwin'),
    async listen(){listened++;return {url,async close(){closed++}}},
    async open(){},
  })
  t.after(()=>mac.dispose())
  async function request(op,id,revision) {
    const rpcId=crypto.randomUUID(), endpoint='pocket-use/'+op
    const res=await routes.get('/api/'+endpoint).fetch(new Request('http://localhost/api/'+endpoint,{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({rpcId,type:'client-request',method:endpoint,payload:op==='start'?{sessionId:id}:{sessionId:id,revision}}),
    }))
    return (await res.json()).result
  }
  const first=(await request('start',a.id)).value
  assert.equal(first.action,'open');assert.equal(listened,1);assert.equal(closed,0)
  // Idle handoff: closes old tab & disposes idle listener, opens new panel on b
  const waitCloseA=request('watch',a.id,first.revision)
  await new Promise(resolve=>setImmediate(resolve))
  const second=(await request('start',b.id)).value
  assert.equal(second.action,'open');assert.equal(listened,2);assert.equal(closed,1)
  assert.equal((await waitCloseA).value.action,'close')
  // Live stream handoff: activeSessionId() set -> transfers existing panel to a without closing listener
  activeId=b.id
  const waitCloseB=request('watch',b.id,second.revision)
  await new Promise(resolve=>setImmediate(resolve))
  const transferred=(await request('start',a.id)).value
  assert.equal(transferred.action,'open');assert.equal(transferred.url,url)
  assert.equal(listened,2);assert.equal(closed,1)
  assert.equal((await waitCloseB).value.action,'close')
  await mac.dispose()
})

test('shared sessionScope preserves in-flight or live camera across tab release, /pocket close, and handed-off agent disposal', async t=>{
  const routes=new Map(), a=agent('session-a'), b=agent('session-b'), c=agent('session-c')
  let activeId, busy=false, listened=0, closed=0, connListener, command, opts
  const mac=bindPocketCommands({
    commands:{register(cmd){command=cmd}},
    connection:{fetch:{register(route){routes.set(route.path,route);return async()=>{routes.delete(route.path)}}}},
    get:key=>key==='sessionController'?{async resolveAgent(id){
      return {agent:id===a.id?a:id===b.id?b:id===c.id?c:undefined}
    }}:undefined,
  },{
    getSessionScope:()=>'shared',
    activeSessionId:()=>activeId,
    panel:{
      handlePaired:async()=>new Response(null,{status:404}),
      isBusy:()=>busy,
      connectionStatus:()=>({stage:activeId?'connected':busy?'connecting':'idle',panelOpen:true}),
      onConnectionEvent(fn){connListener=fn;return ()=>{if(connListener===fn)connListener=undefined}},
      setHandedOff(){},
    },
  },{helperPath:'/example/pocket-use-mac'},{
    support:consoleSupport('darwin'),
    async listen(_host,o){opts=o;listened++;return {url,async close(){closed++}}},
    async open(){},
  })
  t.after(()=>mac.dispose())
  async function request(op,id,revision) {
    const rpcId=crypto.randomUUID(), endpoint='pocket-use/'+op
    const res=await routes.get('/api/'+endpoint).fetch(new Request('http://localhost/api/'+endpoint,{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({rpcId,type:'client-request',method:endpoint,payload:op==='start'?{sessionId:id}:{sessionId:id,revision}}),
    }))
    return (await res.json()).result
  }
  // 1. Pre-session startup window (busy=true, activeId=undefined): opening b transfers panel without aborting/closing!
  const openA=(await request('start',a.id)).value
  assert.equal(openA.action,'open');assert.equal(listened,1);assert.equal(closed,0)
  assert.equal(opts.conversationId(),a.id)
  busy=true
  const openB=(await request('start',b.id)).value
  assert.equal(openB.action,'open');assert.equal(listened,1);assert.equal(closed,0)
  assert.equal(opts.conversationId(),b.id,'voice and observation follow the conversation holding the panel')

  // 2. Camera is now live: disposing handed-off session b detaches tab b WITHOUT stopping camera!
  activeId=a.id
  b.dispose()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(closed,0)
  assert.equal(opts.conversationId(),'','a detached panel has no conversation to wake')

  // 3. Opening session c reattaches immediately to the live panel; sidebar release and /pocket close detach without closing!
  const openC=(await request('start',c.id)).value
  assert.equal(openC.action,'open');assert.equal(listened,1);assert.equal(closed,0)
  assert.equal(opts.conversationId(),c.id)
  await request('release',c.id,openC.revision)
  assert.equal(closed,0)
  const reopenA=await command.handler({agent:a,rawInput:'',signal:signal()})
  assert.equal(reopenA.kind,'success');assert.equal(listened,1);assert.equal(closed,0)
  const closeUiA=await command.handler({agent:a,rawInput:'close',signal:signal()})
  assert.equal(closeUiA.kind,'success');assert.equal(closed,0)

  // 4. Once camera stops while panel is detached, the idle panel listener cleans itself up automatically.
  activeId=undefined;busy=false
  connListener?.('idle')
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(closed,1)
})

test('bound sessionScope returns pocket-use/busy error code when another session holds panel', async t=>{
  const routes=new Map(), a=agent('workspace-a'), b=agent('workspace-b')
  const h=setup({connection:{fetch:{register(route){routes.set(route.path,route);return async()=>{routes.delete(route.path)}}}},
    get:key=>key==='agents'?{get:id=>id===a.id?a:id===b.id?b:undefined}:undefined})
  t.after(()=>h.mac.dispose())
  async function start(id){
    const res=await routes.get('/api/pocket-use/start').fetch(new Request('http://localhost/api/pocket-use/start',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({rpcId:crypto.randomUUID(),type:'client-request',method:'pocket-use/start',payload:{sessionId:id}}),
    }))
    return (await res.json()).result
  }
  assert.equal((await start(a.id)).ok,true)
  const busy=await start(b.id)
  assert.equal(busy.ok,false)
  assert.equal(busy.error.code,'pocket-use/busy')
  assert.match(busy.error.message,/另一个会话/)
})

const windowsPaths = { python:'C:/Python/python.exe', worker:'D:/PocketUse/desktop/windows/worker.py',
  ffmpeg:'C:/Program Files/ffmpeg/bin/ffmpeg.exe', ble:'D:/PocketUse/PocketUseBLE.exe' }
test('Windows paths must be explicit local filenames, never a shell command, share or relative path', () => {
  assert.deepEqual(validatePluginConfig({windowsPaths}).windowsPaths,windowsPaths)
  for (const windowsPaths of [null,{}]) assert.throws(()=>validatePluginConfig({windowsPaths}))
  for (const invalid of [{worker:undefined}, {extra:true}, {ble:'PocketUseBLE.exe'}, {python:'C:python.exe'},
    {ffmpeg:'//example.invalid/share/ffmpeg.exe'}, {worker:'C:/tools/other.py'},
    {ble:'C:/dir/../other.exe'}, {python:'C:/tool.exe:stream.exe'}, {worker:'C:/bad\0/worker.py'},
    {ffmpeg:'C:/tools/ffmpeg.cmd'}, {ble:'C:/tools/bridge.exe --help'}]) {
    assert.throws(()=>validatePluginConfig({windowsPaths:{...windowsPaths,...invalid}}))
  }
})
test('a cold desktop sidebar wins over the external browser before its first watch', async t => {
  const h=setup({connection:{fetch:{register(){return async()=>{}}}}})
  t.after(()=>h.mac.dispose())
  const reply=await h.run(agent('cold-desktop'))
  assert.equal(reply.kind,'success')
  assert.match(reply.text,/侧栏/)
  assert.deepEqual(h.counts(),[1,0,0])
})
test('Windows uses the authenticated sidebar and never passes its URL to a browser', async t => {
  const who=agent('windows-session')
  const disconnected=setup({}, {mac:undefined,platform:'win32',windowsPaths})
  t.after(()=>disconnected.mac.dispose())
  assert.equal((await disconnected.run(who)).kind,'error')
  assert.deepEqual(disconnected.counts(),[0,0,0])
  const routes=new Map()
  const h=setup({connection:{fetch:{register(route){
    routes.set(route.path,route)
    return async()=>{routes.delete(route.path)}
  }}}},{mac:undefined,platform:'win32',windowsPaths})
  t.after(()=>h.mac.dispose())
  assert.equal(routes.size,3)
  const reply=await h.run(who)
  assert.equal(reply.kind,'success')
  assert.match(reply.text,/侧栏/)
  assert.doesNotMatch(reply.text,/127\.0\.0\.1|\.exe|\.py/)
  assert.deepEqual(h.options().windowsPaths,windowsPaths)
  assert.deepEqual(h.counts(),[1,0,0])
  assert.equal((await h.run(who,'close')).kind,'success')
  assert.deepEqual(h.counts(),[1,0,1])
})

test('ensureSessionPanel opens the authenticated sidebar panel without leaking the loopback URL', async t => {
  const who = agent('auto-panel')
  const other = agent('other-session')
  const agentsMap = new Map([[who.id, who], [other.id, other]])
  const h = setup({
    agents: { get: id => agentsMap.get(id) },
    connection: { fetch: { register() { return async () => {} } } },
  }, { mac: undefined, platform: 'win32', windowsPaths })
  t.after(() => h.mac.dispose())
  assert.deepEqual(h.counts(), [0, 0, 0])
  const opened = await h.mac.ensureSessionPanel(who.id, signal())
  assert.equal(opened, true)
  assert.deepEqual(h.counts(), [1, 0, 0])
  await assert.rejects(h.mac.ensureSessionPanel(other.id, signal()), { code: 'pocket-use/busy' })
})
