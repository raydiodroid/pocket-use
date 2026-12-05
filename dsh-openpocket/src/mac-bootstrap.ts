// Structural contracts from the installed DSH command, agent, LLM and credentials services.
import { createMacConsole } from './mac-console.js'
import { createSidebarRelay, registerSidebarRoutes, sidebarHandler } from './sidebar-rpc.js'
import type { SidebarState, SidebarConnection } from './sidebar-rpc.js'
import { untilAbort } from './transaction.js'

type Host = Parameters<typeof createMacConsole>[0]
type ConsoleOptions = Parameters<typeof createMacConsole>[1]
type Panel = Awaited<ReturnType<typeof createMacConsole>>
interface Route { provider: string; model: string }
interface Agent {
  id: string
  model?: {current(): Route | undefined}
  ctx?: {on(event: 'agent/disposed', fn: (event: {agent: Agent}) => void): () => void}
}
interface Invocation {agent: Agent; rawInput: string; signal: AbortSignal}
interface Result {kind: 'success' | 'error'; text: string}
interface CommandScope {
  connection?: SidebarConnection
  commands?: {register(command: {
    name: string
    description: string
    input: {hint: string}
    recordInput: false
    handler(invocation: Invocation): Promise<Result>
  }): unknown}
  on?(event: 'agent/disposed', listener: (event: {agent: Agent}) => void): () => void
  effect?(setup: () => () => Promise<void>, label: string): unknown
}
export interface MacContext extends Pick<CommandScope, 'commands'|'connection'> {
  inject?(services: string[], register: (scope: CommandScope) => void): unknown
  get?(service: string): unknown
  llm?: {resolveModelInfo(provider: string, model: string, signal: AbortSignal): Promise<{
    provider: string; id: string; inputModalities?: readonly string[]
  }>}
  credentials?: {resolve(ref: string): Promise<{value: string} | undefined>}
}

function service<K extends 'llm' | 'credentials'>(ctx: MacContext, key: K): MacContext[K] {
  return ctx.get ? ctx.get(key) as MacContext[K] : ctx[key]
}

function sessionOptions(ctx: MacContext, agent: Agent, host: Host, helperPath?: string): ConsoleOptions {
  let images: Route | undefined
  return {
    sessionId: agent.id, helperPath,
    async prepareSession(signal) {
      images = undefined
      signal.throwIfAborted()
      try {
        const route = agent.model?.current()
        const llm = service(ctx, 'llm')
        if (!route || !llm) {
          host.diagnostics?.record('info', 'session', 'model.capabilities', { hasRoute: !!route, hasLlm: !!llm, acceptsImages: false })
          return
        }
        const bounded = AbortSignal.any([signal, AbortSignal.timeout(1200)])
        const info = await untilAbort(llm.resolveModelInfo(route.provider, route.model, bounded), bounded)
        const ok = info.provider === route.provider && info.id === route.model && !!info.inputModalities?.includes('image')
        if (ok) images = {provider: route.provider, model: route.model}
        host.diagnostics?.record('info', 'session', 'model.capabilities', {
          provider: route.provider, model: route.model, acceptsImages: ok,
        })
      } catch { signal.throwIfAborted() }
    },
    acceptsImages() {
      if (!images) return false
      try {
        const current = agent.model?.current()
        return current?.provider === images.provider && current.model === images.model
      } catch { return false }
    },
    async resolveCredential(ref) {
      try {
        if (/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(ref)) {
          const record = await service(ctx, 'credentials')?.resolve(ref)
          if (record?.value) return new Headers({Authorization: 'Bearer ' + record.value})
        }
      } catch { /* Service errors may contain credential values. */ }
      throw Error('请检查 DSH 中配置的服务凭据。')
    },
  }
}

// Pass the private panel URL on stdin. DSH persists slash-command results and process argv is observable.
const openURLScript = `
  ObjC.import('AppKit')
  const bytes = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const address = $.NSString.alloc.initWithDataEncoding(bytes, $.NSUTF8StringEncoding)
  if (!$.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString(address))) throw Error('Open failed')
`
async function openBrowser(address: string, signal: AbortSignal): Promise<void> {
  const builtin = 'node:child_process'
  const {spawn} = await import(builtin)
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const task = spawn('/usr/bin/osascript', ['-l', 'JavaScript', '-e', openURLScript], {
      stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000, signal,
    })
    const fail = () => reject(Error('无法打开本机浏览器。'))
    task.once('error', fail)
    task.once('close', (code: number | null) => { if (code === 0) resolve(); else fail() })
    task.stdin.once('error', fail)
    task.stdin.end(address)
  })
}
interface Dependencies {
  mac?: boolean
  listen?: typeof createMacConsole
  open?: typeof openBrowser
}

export function bindMacCommands(ctx: MacContext, host: Host, helperPath?: string, deps: Dependencies = {}) {
  const platform = (globalThis as {process?: {platform: string}}).process?.platform
  let disposed = false
  let pending = Promise.resolve()
  const shutdown = new AbortController()
  type Owner = {id: string; scope: CommandScope; panel?: Panel; off?: () => void; lifetime: AbortController}
  let owner: Owner | undefined
  const sidebar=createSidebarRelay()
  let removeConnection:(()=>Promise<void>)|undefined
  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation)
    pending = result.then(() => {}, () => {})
    return result
  }
  async function release(target: Owner) {
    if(sidebar.current(target.id)?.action==='open')sidebar.publish(target.id)
    target.lifetime.abort()
    target.off?.()
    try { await target.panel?.close() }
    finally { if (owner === target) owner = undefined }
  }

  async function ensurePanel(agent:Agent, signal:AbortSignal, scope:CommandScope, fromGuide=false):Promise<'browser'|'sidebar'> {
    if(disposed || signal.aborted || !agent.id.trim() || owner && owner.id!==agent.id)throw Error('Unavailable session')
    const existing = !!owner
    const target: Owner = owner ?? {id: agent.id, scope, lifetime: new AbortController()}
    const active = AbortSignal.any([signal, target.lifetime.signal, shutdown.signal])
    try {
      if (!existing) {
        owner = target
        // AgentLoop releases agent.ctx before emitting agent/disposed. Register on the plugin scope.
        const observe = (event: {agent: Agent}) => {
          if (event.agent !== agent) return
          target.lifetime.abort()
          void enqueue(async () => { if (owner === target) await release(target) }).catch(() => {})
        }
        target.off = scope.on ? scope.on('agent/disposed', observe) : agent.ctx?.on('agent/disposed', observe)
        target.panel = await (deps.listen ?? createMacConsole)(host, sessionOptions(ctx, agent, host, helperPath))
      }
      active.throwIfAborted()
      const address = new URL(target.panel!.url)
      if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || !address.port ||
          address.username || address.password || address.search || address.hash || !/^\/p\/[a-f0-9]{64}\/$/.test(address.pathname)) {
        throw Error('无效的控制台地址。')
      }
      const nativeTab=fromGuide || sidebar.hasClient(agent.id)
      if (!nativeTab) await (deps.open ?? openBrowser)(address.href, active)
      active.throwIfAborted()
      sidebar.publish(agent.id,address.href)
      return nativeTab ? 'sidebar' : 'browser'
    } catch (error) {
      if (!existing && owner === target) await release(target)
      throw error
    }
  }

  async function execute(invocation: Invocation, scope: CommandScope): Promise<Result> {
    const {agent, signal} = invocation
    const action = invocation.rawInput.trim()
    if (action !== '' && action !== 'close') return {kind:'error', text:'用法：/pocket 或 /pocket close。'}
    if (!agent.id.trim() || disposed || signal.aborted) return {kind:'error', text:'当前会话不可用。'}
    if (action === 'close') {
      if (owner?.id===agent.id) await release(owner)
      else if (sidebar.hasClient(agent.id)) sidebar.publish(agent.id)
      else if (owner) return {kind:'error',text:'控制台由另一个会话使用。'}
      return {kind:'success', text:'本会话的 OpenPocket 控制台已关闭。'}
    }
    if (owner && owner.id !== agent.id) return {kind:'error', text:'请先在原会话运行 /pocket close。'}
    try {
      const surface=await ensurePanel(agent,signal,scope)
      return {kind:'success',text:surface==='sidebar' ? 'OpenPocket 控制台已在当前会话的右侧栏打开。' : 'OpenPocket 控制台已在本机浏览器打开。'}
    } catch { return {kind:'error',text:'无法打开本机控制台，请检查当前会话和插件状态。'} }
  }

  function registerConnection(scope:CommandScope) {
    const connection=scope.connection
    if(!connection)return
    const lifetime=new AbortController()
    const handler=sidebarHandler(sidebar,lifetime.signal,
      (id,signal)=>enqueue(async()=>{
        signal.throwIfAborted()
        if(owner && owner.id!==id)throw Error('Another session is active')
        const agents=ctx.get?.('agents') as {get(id:string):Agent|undefined}|undefined
        const typert=ctx.get?.('typert') as {lookups:{get(kind:string):{resolve?(id:string):Promise<Agent>}|undefined}}|undefined
        const bounded=AbortSignal.any([signal,shutdown.signal,AbortSignal.timeout(10000)])
        const agent=agents?.get(id) ?? await untilAbort(Promise.resolve(typert?.lookups.get('agent')?.resolve?.(id)),bounded)
        if(agent?.id!==id)throw Error('Unknown session')
        await ensurePanel(agent,signal,scope,true)
        return sidebar.current(id)!
      }),
      (id,revision)=>enqueue(async():Promise<SidebarState>=>{
        const state=sidebar.current(id)
        if(owner?.id===id && state?.action==='open' && state.revision===revision)await release(owner)
        return {action:'idle',revision:sidebar.current(id)?.revision ?? 0}
      }))
    const off=registerSidebarRoutes(connection,handler)
    let removed=false
    const remove=async()=>{
      if(removed)return
      removed=true
      // Settle outstanding watches before removing their authenticated carrier.
      const target=owner
      if(target && sidebar.current(target.id)?.action==='open')sidebar.publish(target.id)
      lifetime.abort()
      if(target && target.scope===scope) {
        target.lifetime.abort()
        await enqueue(async()=>{if(owner===target)await release(target)})
      }
      await off()
      if(removeConnection===remove)removeConnection=undefined
    }
    removeConnection=remove
    scope.effect?.(()=>remove,'openpocket.sidebarScope()')
  }

  function register(scope: CommandScope) {
    scope.commands?.register({
      name: 'pocket', description: '打开当前会话的本机 OpenPocket 控制台，或关闭控制台。',
      input: {hint: '[close]'}, recordInput: false,
      handler: invocation => enqueue(() => execute(invocation, scope)).catch(() => ({
        kind:'error', text:'关闭控制台时未能确认设备状态，请检查相机。',
      })),
    })
    scope.effect?.(() => async () => {
      const target = owner
      if (target?.scope !== scope) return
      target.lifetime.abort()
      await enqueue(async () => { if (owner === target) await release(target) })
    }, 'openpocket.commandScope()')
  }
  if (deps.mac ?? platform === 'darwin') {
    if (ctx.inject) {
      ctx.inject(['connection'], registerConnection)
      ctx.inject(['commands'], register)
    } else {
      if(ctx.connection)registerConnection(ctx)
      register(ctx)
    }
  }
  return {
    dispose() {
      disposed = true
      shutdown.abort()
      const remove=removeConnection
      const released=enqueue(async () => { if (owner) await release(owner) })
      return released.finally(()=>remove?.())
    },
  }
}
