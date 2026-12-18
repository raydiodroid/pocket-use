import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import test from 'node:test'

const code=readFileSync(new URL('../lib/client.js',import.meta.url),'utf8')
const pkg=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'))
const kind='dsh-openpocket:console',id='dsh-openpocket/console'
const privateUrl='http://127.0.0.1:54321/p/'+ 'a'.repeat(64)+'/'
const later=()=>new Promise(ok=>setImmediate(ok))
function source(value){
  const subs=new Set()
  return {getSnapshot:()=>value,subscribe:f=>{subs.add(f);return ()=>subs.delete(f)},set(v){value=v;for(const f of subs)f()}}
}
function client({origin='dsh-app://app',local=true,remoteBoot=false,document}={}){
  let module,definition,focused,expanded=false,cleanup
  const graph=[],calls=[],slots=new Map(),watches=new Map(),starts=new Map(),opens=[],closes=[]
  const generation=source({id:1}),mounted=source('first'),openTabs=source([{sessionId:'first',tabId:'files',kind:'files'}])
  const React={createElement:(type,props,...children)=>({type,props,children}),useSyncExternalStore:(_on,get)=>get()}
  const window={location:new URL(origin),...(remoteBoot?{__DSH_REMOTE_CHANNEL_BOOT__:{}}:{}),__ModuleLoader__:{load(reg){graph.push(reg.id);module=reg.factory(name=>{
    assert.equal(name,'react');return React
  })}}}
  runInNewContext(code,{window,document,URL,AbortController,AbortSignal,setTimeout,clearTimeout,Promise})
  assert.deepEqual(graph,['dsh-openpocket'])
  async function call(channel,endpoint,payload,signal){
    assert.equal(channel,'/api')
    calls.push([endpoint,{...payload}])
    const key=payload.sessionId
    if(endpoint==='openpocket/release')return {ok:true,value:{action:'close',revision:payload.revision+1}}
    return new Promise((ok,no)=>{
      const pending=endpoint==='openpocket/watch'?watches:starts
      assert.ok(!pending.has(key),'each session has a single pending request per operation')
      pending.set(key,v=>{pending.delete(key);ok({ok:true,value:v})})
      signal?.addEventListener('abort',()=>{pending.delete(key);no(Error())},{once:true})
    })
  }
  function open(sessionId,tabKind){
    opens.push([sessionId,tabKind])
    if(!openTabs.getSnapshot().some(t=>t.sessionId===sessionId&&t.kind===tabKind))
      openTabs.set([...openTabs.getSnapshot(),{sessionId,kind:tabKind,tabId:tabKind+'/'+sessionId}])
  }
  function close(key,tabId){closes.push([key,tabId]);openTabs.set(openTabs.getSnapshot().filter(t=>t.sessionId!==key||t.tabId!==tabId))}
  module.apply({
    effect(install){cleanup=install()},
    slots:{inject(_name,fn){return fn()},register({name,key},body){assert.equal(key,id);slots.set(name,body);return ()=>slots.delete(name)}},
    sidebarRightTabs:{register(v){definition=v;return ()=>{definition=undefined}}},
    sidebarRight:{openTabs,mounted,openTabIn:open,closeIn:close,isExpanded:()=>expanded,
      toggleExpanded:()=>{expanded=!expanded},focus:t=>{focused=t}},
    connection:{isLoopback:local,generation,rpc:{call}},
  })
  function body(key){return slots.get('sidebar.right.pane.tab')({sessionId:key,useTabInfo:()=>({tab:{actions:{close:()=>close(key,kind+'/'+key)}}})})}
  return {get definition(){return definition},get focused(){return focused},module,openTabs,opens,closes,starts,watches,calls,body,
    generation,mounted,open,close,slots,dispose:()=>cleanup()}
}

test('DSH package client entry registers the native kind, Guide card and keyed slots without runtime dependencies',async()=>{
  assert.equal(pkg.exports['./client'].default,'./lib/client.js')
  assert.deepEqual(pkg.dependencies,{})
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'))
  const c=client()
  const def=c.definition
  assert.deepEqual([def.kind,def.id,def.keepMounted,def.priority,def.title()],[kind,id,true,'extension','OpenPocket'])
  assert.equal(def.guide[0].title(),'OpenPocket');assert.equal(def.guide[0].icon().type,'svg')
  assert.ok(c.slots.has('sidebar.right.pane.tab.title'));assert.ok(c.slots.has('sidebar.right.pane.tab'))
  assert.deepEqual(Array.from(c.module.inject).sort(),['connection','sidebarRight','sidebarRightTabs','slots'])
  await c.dispose();assert.equal(c.slots.size,0);assert.equal(c.definition,undefined)
})

test('authenticated watch focuses one exact session, follows hidden tabs and never passes the panel URL in tab state',async()=>{
  const c=client()
  c.watches.get('first')({action:'open',revision:1,url:privateUrl})
  await later();assert.deepEqual(c.opens,[['first',kind]])
  assert.equal(c.body('first').type,'iframe');assert.equal(c.body('first').props.src,privateUrl)
  assert.equal(c.body('first').props.referrerPolicy,'no-referrer')
  assert.equal(c.body('first').props.sandbox,'allow-scripts allow-same-origin allow-forms')
  c.watches.get('first')({action:'open',revision:2,url:privateUrl})
  await later();assert.equal(c.opens.length,1);assert.equal(c.focused,kind+'/first')
  c.mounted.set('second');assert.ok(c.watches.has('first')&&c.watches.has('second'))
  c.watches.get('first')({action:'close',revision:3})
  await later();assert.deepEqual(c.closes,[['first',kind+'/first']]);assert.equal(c.watches.has('first'),false)
  assert.deepEqual(c.openTabs.getSnapshot().map(t=>t.kind),['files'])
  assert.ok(!c.calls.some(([e])=>e==='openpocket/release'))
  assert.ok(!JSON.stringify([c.openTabs.getSnapshot(),c.opens,c.calls]).includes('/p/'))
  await c.dispose()
})

test('Guide auto-starts the console on first click; explicit close and unload release only matching OpenPocket leases',async()=>{
  const c=client()
  // Before URL arrives while online+local, Body renders calm auto-loading status without flashing start/close buttons.
  const loading=c.body('first')
  assert.equal(loading.type,'section')
  assert.equal(loading.children[0].type,'p')
  assert.equal(loading.children.some(child=>child && child.type==='button'),false)
  c.open('first',kind)
  assert.ok(c.starts.has('first'))
  c.starts.get('first')({action:'open',revision:4,url:privateUrl});await later()
  assert.equal(c.body('first').type,'iframe')
  c.close('first',kind+'/first');await later()
  assert.deepEqual(c.calls.filter(([e])=>e==='openpocket/release'),[['openpocket/release',{sessionId:'first',revision:4}]])
  c.watches.get('first')({action:'open',revision:5,url:privateUrl});await later()
  await c.dispose()
  assert.deepEqual(c.calls.at(-1),['openpocket/release',{sessionId:'first',revision:5}])
  assert.deepEqual(c.openTabs.getSnapshot().map(t=>t.tabId),['files'])
})

test('closing Guide while auto-start is pending releases its late success without reopening or delivering a stale URL',async()=>{
  const c=client()
  c.open('first',kind)
  assert.ok(c.starts.has('first'))
  c.close('first',kind+'/first')
  c.watches.get('first')({action:'open',revision:5,url:privateUrl})
  c.starts.get('first')({action:'open',revision:5,url:privateUrl})
  await later()
  assert.equal(c.opens.length,1)
  assert.ok(c.calls.some(([e,p])=>e==='openpocket/release'&&p.revision===5))
  await c.dispose()
})

test('remote Web pages and spoofed iframe destinations cannot receive a local console',async()=>{
  for(const opts of [{origin:'https://remote.invalid'},{local:false},{origin:'dsh-app://other'},{origin:'http://[::1]:5000'}]){
    const c=client(opts);c.open('first',kind)
    assert.equal(c.calls.length,0);assert.equal(c.body('first').children[0].type,'p');await c.dispose()
  }
  const c=client()
  c.watches.get('first')({action:'open',revision:1,url:privateUrl.replace('127.0.0.1','public.invalid')})
  await later();assert.equal(c.opens.length,0)
  await c.dispose()
})

test('connection loss clears the iframe and a new Host generation watches from zero',async()=>{
  const c=client()
  c.watches.get('first')({action:'open',revision:44,url:privateUrl});await later()
  c.generation.set(undefined);assert.equal(c.watches.size,0);assert.equal(c.body('first').type,'section')
  c.generation.set({id:2});assert.deepEqual(c.calls.at(-1),['openpocket/watch',{sessionId:'first',revision:0}])
  await c.dispose()
})

test('a host reload resets a live watch cursor; a poll overtaken by a newer start cannot clear it',async()=>{
  const c=client()
  c.open('first',kind)
  assert.ok(c.starts.has('first'))
  c.starts.get('first')({action:'open',revision:9,url:privateUrl});await later()
  // This request started at 0 before the Guide request completed.
  c.watches.get('first')({action:'close',revision:1});await later()
  assert.equal(c.body('first').type,'iframe')
  assert.deepEqual(c.calls.at(-1),['openpocket/watch',{sessionId:'first',revision:9}])
  // The host was reloaded without replacing the DSH Connection generation.
  c.watches.get('first')({action:'close',revision:0});await later()
  assert.deepEqual(c.closes,[['first',kind+'/first']])
  assert.deepEqual(c.calls.at(-1),['openpocket/watch',{sessionId:'first',revision:0}])
  await c.dispose()
})

test('non-null connection generation rollover preserves the iframe while restarting watch from zero',async()=>{
  const c=client()
  c.watches.get('first')({action:'open',revision:44,url:privateUrl});await later()
  assert.equal(c.body('first').type,'iframe')
  c.generation.set({id:2})
  assert.equal(c.body('first').type,'iframe')
  assert.equal(c.body('first').props.src,privateUrl)
  assert.deepEqual(c.calls.at(-1),['openpocket/watch',{sessionId:'first',revision:0}])
  c.watches.get('first')({action:'open',revision:44,url:privateUrl});await later()
  assert.equal(c.body('first').type,'iframe')
  assert.equal(c.body('first').props.src,privateUrl)
  await c.dispose()
})

test('paired dsh-remote-web-ui shell maps loopback panel URL to same-origin /remote/sidebar/openpocket prefix',async()=>{
  const c=client({origin:'https://pair.example.invalid',local:true,remoteBoot:true})
  c.watches.get('first')({action:'open',revision:1,url:privateUrl})
  await later()
  assert.equal(c.body('first').type,'iframe')
  assert.equal(c.body('first').props.src,'/remote/sidebar/openpocket/p/'+'a'.repeat(64)+'/')
  await c.dispose()
})

test('portrait controls never reuse a different session or a previous connection URL', async () => {
  function element() {
    return {style:{}, children:[], append(...items){this.children.push(...items)}, remove(){},
      setAttribute(){}, getAttribute(name){return this[name]}, removeAttribute(name){delete this[name]},
      addEventListener(name, fn){this[name]=fn}}
  }
  const body=element()
  body.classList={contains:()=>true}
  const c=client({origin:'https://pair.example.invalid',remoteBoot:true,document:{body,createElement:element}})
  const [pill,overlay]=body.children, frame=overlay.children[2]
  c.watches.get('first')({action:'open',revision:1,url:privateUrl})
  await later()
  pill.click()
  assert.equal(frame.src,c.body('first').props.src)
  c.mounted.set('second')
  assert.ok(!frame.src)
  pill.click()
  assert.ok(!frame.src && c.starts.has('second'))
  c.starts.get('second')({action:'open',revision:2,url:privateUrl.replace('aaaa','bbbb')})
  await later()
  assert.equal(frame.src,c.body('second').props.src)
  c.generation.set({id:2})
  assert.ok(!frame.src)
  c.watches.get('second')({action:'open',revision:2,url:privateUrl})
  await later()
  assert.ok(frame.src)
  c.generation.set(undefined)
  assert.ok(!frame.src)
  await c.dispose()
})

test('client surfaces openpocket/busy error message cleanly in sidebar status',async()=>{
  const calls=[]
  let module,definition,cleanup,slots=new Map()
  const generation=source({id:1}),mounted=source('first'),openTabs=source([{sessionId:'first',tabId:'files',kind:'files'}])
  const React={createElement:(type,props,...children)=>({type,props,children}),useSyncExternalStore:(_on,get)=>get()}
  const window={location:new URL('dsh-app://app'),__ModuleLoader__:{load(reg){module=reg.factory(()=>React)}}}
  runInNewContext(code,{window,URL,AbortController,AbortSignal,setTimeout,clearTimeout,Promise})
  module.apply({
    effect(install){cleanup=install()},
    slots:{inject(_n,fn){return fn()},register({name},body){slots.set(name,body);return ()=>slots.delete(name)}},
    sidebarRightTabs:{register(v){definition=v;return ()=>{definition=undefined}}},
    sidebarRight:{openTabs,mounted,openTabIn(s,k){openTabs.set([...openTabs.getSnapshot(),{sessionId:s,kind:k,tabId:k+'/'+s}])},closeIn(){},isExpanded:()=>false,toggleExpanded(){},focus(){}},
    connection:{isLoopback:true,generation,rpc:{async call(_ch,endpoint){
      calls.push(endpoint)
      if(endpoint==='openpocket/start')return {ok:false,error:{code:'openpocket/busy',message:'控制台正由另一个会话占用，请先关闭原会话的 OpenPocket 标签或运行 /pocket close。'}}
      return new Promise(()=>{})
    }}},
  })
  openTabs.set([...openTabs.getSnapshot(),{sessionId:'first',kind,tabId:kind+'/first'}])
  await later();await later()
  const tree=slots.get('sidebar.right.pane.tab')({sessionId:'first',useTabInfo:()=>({tab:{actions:{close(){}}}}) })
  assert.match(JSON.stringify(tree),/控制台正由另一个会话占用/)
  await cleanup()
})
