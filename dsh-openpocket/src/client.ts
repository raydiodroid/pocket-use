// DSH executes client bundles as classic scripts and supplies React from its module table.
type Off = () => void
interface Snapshot<T> { getSnapshot(): T; subscribe(fn: Off): Off }
interface Tab {sessionId:string; tabId:string; kind:string}
interface BodyProps {sessionId:string; useTabInfo():{tab:{actions:{close():void}}}}
interface ClientContext {
  connection: {
    isLoopback:boolean
    generation:Snapshot<unknown>
    rpc:{call(channel:string,endpoint:string,payload:object,signal?:AbortSignal):Promise<{ok:boolean;value?:unknown}>}
  }
  sidebarRight: {
    mounted:Snapshot<string|undefined>; openTabs:Snapshot<readonly Tab[]>
    openTabIn(sessionId:string,kind:string):void; closeIn(sessionId:string,tabId:string):void
    focus(tabId:string):void; isExpanded():boolean; toggleExpanded():void
  }
  sidebarRightTabs:{register(definition:object):Off}
  slots:{inject(name:string,install:()=>Off):Off; register(definition:object,component:(props:BodyProps)=>unknown):Off}
  effect(install:()=>()=>void|Promise<void>,name:string):unknown
}
interface ClientReact {
  createElement(type:unknown,props:object|null,...children:unknown[]):unknown
  useSyncExternalStore<T>(subscribe:(f:Off)=>Off,get:()=>T):T
}
interface LoaderWindow {
  __ModuleLoader__:{load(bundle:{id:string;factory:(require:(id:'react')=>ClientReact)=>object}):void}
}
interface LeaseUpdate {action:'idle'|'open'|'close'; revision:number; url?:string}
interface SidebarSession {
  revision:number
  url?:string
  error?:string
  starting?:Promise<void>
  startCancelled?:boolean
  closedCount:number
  hadTab:boolean
  watch?:AbortController
}

;(window as unknown as LoaderWindow).__ModuleLoader__.load({id:'dsh-openpocket',factory(require) {
  const React=require('react'), h=React.createElement
  const kind='dsh-openpocket:console', id='dsh-openpocket/console'
  const text='OpenPocket'
  function CameraIcon() {
    return h('svg',{width:18,height:18,viewBox:'0 0 24 24',fill:'none',stroke:'currentColor',
      strokeWidth:1.7,'aria-hidden':true},h('rect',{x:3,y:6,width:13,height:12,rx:3}),
      h('path',{d:'m16 10 5-3v10l-5-3z'}))
  }
  function apply(ctx:ClientContext) {
    const sidebar=ctx.sidebarRight, connection=ctx.connection
    const here=window.location
    const directLocal=connection.isLoopback && (here.protocol==='dsh-app:' && here.host==='app' ||
      here.protocol==='http:' && ['127.0.0.1','localhost'].includes(here.hostname))
    const pairedRemote=connection.isLoopback &&
      Boolean((window as unknown as Record<string, unknown>).__DSH_REMOTE_CHANNEL_BOOT__) &&
      (here.protocol==='http:' || here.protocol==='https:')
    const local=directLocal || pairedRemote
    const iframeSrcFor=(url:string)=>pairedRemote ? '/remote/sidebar/openpocket'+new URL(url).pathname : url
    const sessions=new Map<string,SidebarSession>()
    const subscribeFns=new Set<Off>()
    let updateCount=0, disposed=false
    const publish=()=>{updateCount++;for(const f of subscribeFns)f()}
    const subscribe=(f:Off)=>{subscribeFns.add(f);return ()=>{subscribeFns.delete(f)}}
    function session(key:string) {
      let s=sessions.get(key)
      if(!s){s={revision:0,hadTab:false,closedCount:0};sessions.set(key,s)}
      return s
    }
    const ownTabs=(key?:string)=>sidebar.openTabs.getSnapshot().filter(t=>t.kind===kind && (key===undefined || t.sessionId===key))
    async function rpc(op:'watch'|'start'|'release',payload:object,signal?:AbortSignal):Promise<LeaseUpdate> {
      const reply=await connection.rpc.call('/api','openpocket/'+op,payload,signal)
      const v=reply.value as LeaseUpdate|undefined
      if(!reply.ok || !v || !['idle','open','close'].includes(v.action) || !Number.isSafeInteger(v.revision) || v.revision<0) {
        const err = (reply as {error?:{code?:string;message?:string}}).error
        if(err?.code==='openpocket/busy' && typeof err.message==='string' && err.message.trim())
          throw Object.assign(Error(err.message), { userMessage: true })
        throw Error('OpenPocket RPC unavailable')
      }
      if(v.action==='open'){
        if(typeof v.url!=='string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/p\/[0-9a-f]{64}\/$/.test(v.url) ||
          new URL(v.url).href!==v.url)throw Error('Invalid local panel')
      }
      return v
    }
    function release(key:string,revision:number) {
      return rpc('release',{sessionId:key,revision},AbortSignal.timeout(5000)).catch(()=>undefined)
    }
    function receive(key:string,s:SidebarSession,v:LeaseUpdate,watchCursor?:number) {
      if(disposed || sessions.get(key)!==s)return
      // A host plugin may reload without replacing the DSH connection. Only its current
      // watch can reset the cursor. A poll overtaken by a newer start cannot roll it back.
      if(v.revision<s.revision && (watchCursor!==s.revision || v.action==='idle'))return
      if(v.action==='idle'){s.revision=v.revision;return}
      if(v.revision===s.revision)return
      s.revision=v.revision
      if(s.startCancelled && v.action==='open'){
        void release(key,v.revision)
        return
      }
      s.error=undefined
      s.url=v.action==='open'?v.url:undefined
      if(s.url){
        const tab=ownTabs(key)[0]
        if(!tab)sidebar.openTabIn(key,kind)
        else if(sidebar.mounted.getSnapshot()===key) {
          sidebar.focus(tab.tabId)
          if(!sidebar.isExpanded())sidebar.toggleExpanded()
        }
      }else{
        // Remove only this provider's occurrences. Clearing the URL first prevents a second release.
        for(const tab of ownTabs(key))sidebar.closeIn(key,tab.tabId)
      }
      publish()
    }
    async function start(key:string) {
      if(!local || disposed || !connection.generation.getSnapshot() || !ownTabs(key).length)return
      const s=session(key)
      if(s.starting)return
      const closed=s.closedCount
      const generation=connection.generation.getSnapshot()
      s.error=undefined
      s.starting=(async()=>{
        try {
          const v=await rpc('start',{sessionId:key},AbortSignal.timeout(15000))
          if(connection.generation.getSnapshot()!==generation)return
          if(disposed || s.closedCount!==closed || !ownTabs(key).length){
            if(v.action==='open')await release(key,v.revision)
          }else receive(key,s,v)
        }catch(err){if(s.closedCount===closed)s.error=(err as {userMessage?:boolean})?.userMessage && err instanceof Error ? err.message : '未能启动本机会话控制台，请重试。'}
        finally{s.starting=undefined;s.startCancelled=false;publish()}
      })()
      publish()
      await s.starting
    }
    function watch(key:string,s:SidebarSession) {
      const abort=new AbortController()
      s.watch=abort
      const again=(ms:number)=>new Promise<void>(done=>{
        const finish=()=>{clearTimeout(timer);abort.signal.removeEventListener('abort',finish);done()}
        const timer=setTimeout(finish,ms)
        if(abort.signal.aborted)finish();else abort.signal.addEventListener('abort',finish,{once:true})
      })
      void (async()=>{
        while(!abort.signal.aborted) {
          try {
            const cursor=s.revision
            const deadline=AbortSignal.any([abort.signal,AbortSignal.timeout(20000)])
            const v=await rpc('watch',{sessionId:key,revision:cursor},deadline)
            if(!abort.signal.aborted)receive(key,s,v,cursor)
            // A carrier can complete a long poll early. Yield before issuing another.
            if(v.action==='idle' || v.revision===cursor)await again(100)
          }catch{if(!abort.signal.aborted)await again(1000)}
        }
      })()
    }
    function sync() {
      if(disposed || !local)return
      const mounted=sidebar.mounted.getSnapshot()
      if(mounted)session(mounted)
      const tabs=ownTabs(), online=!!connection.generation.getSnapshot()
      for(const [key,s] of sessions){
        const hasTab=tabs.some(t=>t.sessionId===key)
        if(s.hadTab && !hasTab){
          if(s.starting)s.startCancelled=true
          s.closedCount++
          const held=s.url
          s.url=undefined;s.error=undefined
          if(held)void release(key,s.revision)
          publish()
        }
        const justOpened=!s.hadTab && hasTab
        s.hadTab=hasTab
        const needed=key===mounted || hasTab
        if(needed && online && !s.watch)watch(key,s)
        if((!needed || !online) && s.watch){s.watch.abort();s.watch=undefined}
        if(justOpened && online && !s.url && !s.starting && !s.error)void start(key)
        if(!needed && !s.starting)sessions.delete(key)
      }
    }
    function resetConnection() {
      const online=!!connection.generation.getSnapshot()
      for(const s of sessions.values()){
        s.watch?.abort();s.watch=undefined;s.revision=0;s.error=undefined;s.closedCount++
        if(!online || pairedRemote)s.url=undefined
      }
      publish();sync()
    }
    function Body({sessionId,useTabInfo}:BodyProps) {
      React.useSyncExternalStore(subscribe,()=>updateCount)
      const {tab}=useTabInfo(), s=sessions.get(sessionId)
      if(s?.url)return h('iframe',{title:'OpenPocket 控制台',src:iframeSrcFor(s.url),referrerPolicy:'no-referrer',
        sandbox:'allow-scripts allow-same-origin allow-forms',
        style:{display:'block',border:0,width:'100%',height:'100%',minHeight:0,
          background:'var(--dsw-alias-bg-base)',colorScheme:'light dark'}})
      const online=!!connection.generation.getSnapshot()
      const autoLoading=local && online && !s?.error
      return h('section',{style:{boxSizing:'border-box',height:'100%',padding:'20px 16px',overflow:'auto',
          display:'flex',flexDirection:'column',alignItems:'stretch',gap:'10px',
          background:'var(--dsw-alias-bg-base)',color:'var(--dsw-alias-label-primary)',
          fontFamily:'var(--dsw-font-family,system-ui,sans-serif)',fontSize:'13px',lineHeight:'20px'}},
        !local ? h('p',{style:{margin:0,padding:'12px 14px',borderRadius:'var(--dsw-radius-md,12px)',
          border:'1px solid var(--dsw-alias-border-l2)',background:'var(--dsw-alias-bg-layer-2)',
          color:'var(--dsw-alias-label-secondary)'}},'请在本机 DSH 桌面或本机回环页面打开 OpenPocket。') :
        autoLoading ? h('p',{role:'status',style:{margin:0,padding:'12px 14px',borderRadius:'var(--dsw-radius-md,12px)',
          border:'1px solid var(--dsw-alias-border-l2)',background:'var(--dsw-alias-bg-layer-2)',
          color:'var(--dsw-alias-label-secondary)'}},'正在打开 OpenPocket 控制台…') :
        h('button',{type:'button',disabled:!online,
          style:{minHeight:'38px',padding:'8px 16px',border:'none',borderRadius:'var(--dsw-radius-md,12px)',
            background:'var(--dsw-alias-button-primary-fill)',color:'var(--dsw-alias-label-primary-foreground)',
            fontWeight:500,fontSize:'13px',cursor:'pointer',
            opacity:(!online)?0.45:1},
          onClick:()=>{void start(sessionId)}},s?.error?'重试启动本会话控制台':'启动本会话控制台'),
        s?.error && h('p',{role:'status',style:{margin:0,padding:'10px 12px',borderRadius:'var(--dsw-radius-md,12px)',
          background:'var(--dsw-alias-interactive-bg-hover-danger)',color:'var(--dsw-alias-state-error-primary)',
          fontSize:'13px'}},s.error),
        !autoLoading && h('button',{type:'button',style:{minHeight:'36px',padding:'7px 14px',
          border:'1px solid var(--dsw-alias-border-l2)',borderRadius:'var(--dsw-radius-md,12px)',
          background:'var(--dsw-alias-bg-layer-2)',color:'var(--dsw-alias-label-secondary)',
          fontWeight:500,fontSize:'13px',cursor:'pointer'},
          onClick:()=>tab.actions.close()},'关闭标签'))
    }
    ctx.effect(()=>{
      const registrations:Off[]=[]
      const cleanup=async()=>{
        disposed=true
        for(const off of observers)off()
        const releases=[]
        for(const [key,s] of sessions){
          s.watch?.abort()
          if(s.url)releases.push(release(key,s.revision))
          if(s.starting)releases.push(s.starting)
          s.url=undefined
        }
        for(const tab of ownTabs())sidebar.closeIn(tab.sessionId,tab.tabId)
        for(const off of registrations.reverse())off()
        sessions.clear();subscribeFns.clear()
        await Promise.allSettled(releases)
      }
      const observers:Off[]=[]
      try {
        registrations.push(ctx.sidebarRightTabs.register({id,kind,priority:'extension',keepMounted:true,title:()=>text,
          guide:[{id:'console',order:60,title:()=>text,description:()=>'连接 Pocket 3 并控制云台',icon:CameraIcon}]}))
        for(const [name,component] of [['sidebar.right.pane.tab',Body],
          ['sidebar.right.pane.tab.title',()=>h('span',{style:{display:'inline-flex',alignItems:'center',gap:'6px'}},h(CameraIcon,null),text)]] as const){
          registrations.push(ctx.slots.inject(name,()=>ctx.slots.register({name,key:id},component)))
        }
        observers.push(sidebar.mounted.subscribe(sync),sidebar.openTabs.subscribe(sync),connection.generation.subscribe(resetConnection))
        if (typeof window !== 'undefined') {
          const w = window as unknown as Record<string, unknown>
          w.__OPENPOCKET_OPEN_TAB__ = () => {
            try {
              const sid = sidebar.mounted.getSnapshot()
              if (!sid) return false
              const sb = sidebar as typeof sidebar & { openTab?: (k: string) => void }
              if (typeof sb.openTab === 'function') sb.openTab(kind)
              else sidebar.openTabIn(sid, kind)
              if (!sidebar.isExpanded()) sidebar.toggleExpanded()
              return true
            } catch {
              return false
            }
          }
          w.__OPENPOCKET_COLLAPSE_SIDEBAR__ = () => {
            try {
              if (sidebar.isExpanded()) sidebar.toggleExpanded()
              return true
            } catch {
              return false
            }
          }
        }
        if (pairedRemote && typeof document !== 'undefined' && document.body) {
          let modalOpen = false
          const pill = document.createElement('button')
          pill.type = 'button'
          pill.textContent = 'Pocket 3'
          pill.title = '打开 OpenPocket 遥控与取景面板'
          pill.setAttribute('aria-label', '打开 OpenPocket 遥控与取景面板')
          pill.style.cssText = 'position:fixed;right:14px;bottom:76px;z-index:9998;display:none;align-items:center;gap:6px;height:38px;padding:0 14px;border-radius:999px;border:1px solid rgba(255,255,255,.18);background:var(--dsw-alias-bg-layer-2,#1f2329);color:var(--dsw-alias-label-primary,#f3f4f6);font-size:13px;font-weight:600;box-shadow:0 6px 20px rgba(0,0,0,.35);cursor:pointer;'
          const overlay = document.createElement('div')
          overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;display:none;flex-direction:column;background:var(--dsw-alias-bg-base,#0f1115);'
          const bar = document.createElement('div')
          bar.style.cssText = 'display:flex;align-items:center;justify-content:space-between;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1));'
          const title = document.createElement('strong')
          title.textContent = 'OpenPocket 控制台'
          title.style.cssText = 'font-size:14px;color:var(--dsw-alias-label-primary,#f3f4f6);'
          const closeBtn = document.createElement('button')
          closeBtn.type = 'button'
          closeBtn.textContent = '关闭'
          closeBtn.style.cssText = 'padding:5px 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.18));background:var(--dsw-alias-bg-layer-2,#1f2329);color:var(--dsw-alias-label-primary,#f3f4f6);font-size:12px;font-weight:600;'
          const frame = document.createElement('iframe')
          frame.title = 'OpenPocket 移动端控制台'
          frame.referrerPolicy = 'no-referrer'
          frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms')
          frame.style.cssText = 'flex:1 1 auto;width:100%;border:0;min-height:0;background:var(--dsw-alias-bg-base,#0f1115);'
          const waitBox = document.createElement('div')
          waitBox.style.cssText = 'display:none;padding:20px;text-align:center;font-size:13px;color:var(--dsw-alias-label-secondary,#9ca3af);'
          waitBox.textContent = '正在打开或同步当前会话的 OpenPocket 控制台…'
          bar.append(title, closeBtn)
          overlay.append(bar, waitBox, frame)
          document.body.append(pill, overlay)

          const activeUrl = () => {
            const key = sidebar.mounted.getSnapshot()
            return key && connection.generation.getSnapshot() ? sessions.get(key)?.url : undefined
          }
          const renderPortrait = () => {
            const portrait = document.body.classList?.contains('dsh-remote-portrait') === true
            pill.style.display = portrait && !modalOpen ? 'inline-flex' : 'none'
            overlay.style.display = portrait && modalOpen ? 'flex' : 'none'
            const raw = portrait && modalOpen ? activeUrl() : undefined
            if (raw) {
              const targetSrc = iframeSrcFor(raw)
              if (frame.getAttribute('src') !== targetSrc) frame.src = targetSrc
              frame.style.display = 'block'
              waitBox.style.display = 'none'
            } else {
              frame.removeAttribute('src')
              frame.style.display = 'none'
              const key = sidebar.mounted.getSnapshot()
              waitBox.textContent = (key && sessions.get(key)?.error) ||
                (connection.generation.getSnapshot() ? '正在打开或同步当前会话的 OpenPocket 控制台…' : '连接已断开。')
              waitBox.style.display = 'block'
            }
          }
          pill.addEventListener('click', () => {
            modalOpen = true
            const key = sidebar.mounted.getSnapshot()
            if (key && !activeUrl()) {
              if (!ownTabs(key).length) sidebar.openTabIn(key, kind)
              void start(key)
            }
            renderPortrait()
          })
          closeBtn.addEventListener('click', () => { modalOpen = false; renderPortrait() })
          const offPortraitSub = subscribe(renderPortrait)
          observers.push(sidebar.mounted.subscribe(() => { modalOpen = false; renderPortrait() }))
          const obs = typeof MutationObserver !== 'undefined'
            ? new MutationObserver(renderPortrait) : undefined
          obs?.observe(document.body, { attributes: true, attributeFilter: ['class'] })
          renderPortrait()
          registrations.push(() => { offPortraitSub(); obs?.disconnect(); pill.remove(); overlay.remove() })
        }
        sync()
      }catch(error){void cleanup();throw error}
      return cleanup
    },'dsh-openpocket.sidebar')
  }
  return {name:'dsh-openpocket',inject:['slots','sidebarRight','sidebarRightTabs','connection'],apply}
}})
