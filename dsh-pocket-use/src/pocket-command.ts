// Structural contracts from the installed DSH command, agent, LLM and credentials services.
import { createPocketConsole } from './console.js'
import { consoleSupport, openSystemBrowser } from './platform.js'
import type { PlatformConfig } from './platform-config.js'
import { createSidebarRelay, registerSidebarRoutes, sidebarHandler } from './sidebar-rpc.js'
import type { SidebarState, SidebarConnection } from './sidebar-rpc.js'
import { untilAbort } from './transaction.js'

type Host = Parameters<typeof createPocketConsole>[0] & {
  panel: {
    handlePaired(request: Request): Promise<Response>
    isBusy?(): boolean
    connectionStatus?(): { stage: string; panelOpen: boolean }
    onConnectionEvent?(fn: (stage: string) => void): () => void
  }
  getSessionScope?(): 'bound' | 'shared'
  activeSessionId?(): string | undefined
}
type ConsoleOptions = Parameters<typeof createPocketConsole>[1]
type Panel = Awaited<ReturnType<typeof createPocketConsole>>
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
export interface ConsoleContext extends Pick<CommandScope, 'commands'|'connection'> {
  inject?(services: string[], register: (scope: CommandScope) => void): unknown
  get?(service: string): unknown
  llm?: {resolveModelInfo(provider: string, model: string, signal: AbortSignal): Promise<{
    provider: string; id: string; inputModalities?: readonly string[]
  }>}
  credentials?: {resolve(ref: string): Promise<{value: string} | undefined>}
}

function service<K extends 'llm' | 'credentials'>(ctx: ConsoleContext, key: K): ConsoleContext[K] {
  return ctx.get ? ctx.get(key) as ConsoleContext[K] : ctx[key]
}

function sessionOptions(ctx: ConsoleContext, initialAgent: Agent, currentAgent: () => Agent | undefined, host: Host, config: PlatformConfig): ConsoleOptions {
  let sessionSignal: AbortSignal | undefined
  let probe: { key: string; images: boolean; retryAt: number } | undefined
  const probeRoute = async (route: Route, signal: AbortSignal) => {
    const key = `${route.provider}\0${route.model}`
    const current = { key, images: false, retryAt: Infinity }
    probe = current
    signal.throwIfAborted()
    try {
      const llm = service(ctx, 'llm')
      if (!llm) {
        current.retryAt = performance.now() + 5000
        host.diagnostics?.record('info', 'session', 'model.capabilities', { hasRoute: false, hasLlm: false, acceptsImages: false })
        return
      }
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(1200)])
      const info = await untilAbort(llm.resolveModelInfo(route.provider, route.model, bounded), bounded)
      if (probe !== current) return
      const matches = info.provider === route.provider && info.id === route.model
      if (!matches) current.retryAt = performance.now() + 5000
      current.images = matches && !!info.inputModalities?.includes('image')
      host.diagnostics?.record('info', 'session', 'model.capabilities', {hasRoute:true, hasLlm:true, acceptsImages:current.images})
    } catch {
      signal.throwIfAborted()
      current.retryAt = performance.now() + 5000
    }
  }
  return {
    ...config, sessionId: initialAgent.id,
    conversationId: () => currentAgent()?.id ?? '',
    async prepareSession(signal) {
      sessionSignal = signal
      probe = undefined
      signal.throwIfAborted()
      const route = currentAgent()?.model?.current()
      if (!route) {
        const llm = service(ctx, 'llm')
        host.diagnostics?.record('info', 'session', 'model.capabilities', { hasRoute: false, hasLlm: !!llm, acceptsImages: false })
        return
      }
      await probeRoute(route, signal)
    },
    acceptsImages() {
      try {
        const current = currentAgent()?.model?.current()
        if (!sessionSignal || sessionSignal.aborted) return false
        if (!current) { probe = undefined; return false }
        const key = `${current.provider}\0${current.model}`
        if (probe?.key === key && performance.now() < probe.retryAt) return probe.images
        void probeRoute(current, sessionSignal).catch(() => {})
        return false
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

export interface BootstrapDependencies {
  support?: ReturnType<typeof consoleSupport>
  listen?: typeof createPocketConsole
  open?: typeof openSystemBrowser
}

export function bindPocketCommands(ctx: ConsoleContext, host: Host, config: PlatformConfig = {}, deps: BootstrapDependencies = {}) {
  const support = deps.support ?? consoleSupport()
  let disposed = false
  let pending = Promise.resolve()
  const shutdown = new AbortController()
  type Owner = {
    id: string
    readonly bindingId: string
    activeAgent: Agent
    scope: CommandScope
    panel?: Panel
    off?: () => void
    offConn?: () => void
    lifetime: AbortController
  }
  let owner: Owner | undefined
  const sidebar=createSidebarRelay()
  let removeConnection:(()=>Promise<void>)|undefined
  let sidebarScope: CommandScope | undefined
  let commandScope: CommandScope | undefined
  let removeWebRoute:(()=>void)|undefined
  interface WebReq extends AsyncIterable<Uint8Array> {
    url?: string
    method?: string
    headers: Record<string, string | string[] | undefined>
  }
  interface WebRes {
    headersSent?: boolean
    writeHead(status: number, headers?: Record<string, string>): unknown
    flushHeaders?(): void
    write(chunk: Uint8Array): boolean
    end(): void
    destroy?(): void
    once(event: string, listener: () => void): unknown
  }
  function ensureWebRoute() {
    if (removeWebRoute || disposed) return
    let ws: { register?(route: { kind: 'prefix'; path: string; handler(req: WebReq, res: WebRes): void }): () => void } | undefined
    try { ws = ctx.get?.('webServer') as typeof ws } catch {}
    if (!ws?.register) return
    const hdr = (req: WebReq, name: string) => {
      const v = req.headers[name]
      return typeof v === 'string' ? v : Array.isArray(v) ? (v[0] ?? '') : ''
    }
    removeWebRoute = ws.register({
      kind: 'prefix',
      path: '/sidebar/pocket-use',
      handler(req, res) {
        void (async () => {
          const stop = (status: number) => {
            if (!res.headersSent) res.writeHead(status, { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
            res.end()
          }
          let paired = false
          try {
            const pairing = ctx.get?.('remoteWebUiPairing') as { isPairedDevice?(r: unknown): boolean } | undefined
            paired = pairing?.isPairedDevice?.(req) === true
          } catch {}
          if (!paired) return stop(403)
          const method = req.method ?? 'GET'
          if (method !== 'GET' && method !== 'POST') return stop(405)
          // Verify the browser's public origin before adapting to the internal loopback URL.
          if (['host','origin','sec-fetch-site'].some(key => Array.isArray(req.headers[key]))) return stop(403)
          const site = hdr(req, 'sec-fetch-site')
          if (site && site !== 'same-origin' && !(site === 'none' && method === 'GET')) return stop(403)
          const origin = hdr(req, 'origin')
          if (origin) {
            try {
              const source = new URL(origin)
              if (!['https:', 'http:'].includes(source.protocol) || source.origin !== origin ||
                  source.host !== hdr(req, 'host').toLowerCase()) return stop(403)
            } catch { return stop(403) }
          } else if (method === 'POST' && site !== 'same-origin') return stop(403)
          const panel = owner?.panel
          if (!panel?.url) return stop(404)
          let panelUrl: URL
          try { panelUrl = new URL(panel.url) } catch { return stop(404) }
          const prefix = '/sidebar/pocket-use' + panelUrl.pathname
          if (!req.url?.startsWith(prefix)) return stop(404)
          const suffix = req.url.slice(prefix.length)
          if (!/^(?:[a-zA-Z0-9./_-]*)$/.test(suffix) &&
              !(method === 'GET' && (/^api\/preview\?v=\d{1,16}$/.test(suffix) || /^api\/preview-stream(?:\?e=\d{1,10}&g=\d{1,10})?$/.test(suffix)))) return stop(404)
          if (suffix.includes('..') || suffix.includes('//') || suffix.startsWith('/')) return stop(404)
          const abort = new AbortController()
          const lifetime = owner!.lifetime.signal
          const signal = AbortSignal.any([lifetime, abort.signal])
          res.once('close', () => abort.abort())
          let reader: { read(): Promise<{ value?: Uint8Array; done: boolean }>; cancel(): Promise<unknown> } | undefined
          try {
            let body: Uint8Array | undefined
            if (method === 'POST') {
              const limit = suffix === 'api/connect' ? 2048 : (suffix === 'api/local-stream' || suffix === 'api/device-control') ? 512 : 256
              const chunks: Uint8Array[] = []
              let size = 0
              for await (const chunk of req) {
                if (signal.aborted) return stop(410)
                size += chunk.byteLength
                if (size > limit) return stop(413)
                chunks.push(chunk)
              }
              const merged = new Uint8Array(size)
              let offset = 0
              for (const c of chunks) { merged.set(c, offset); offset += c.byteLength }
              body = merged
            }
            if (signal.aborted) return stop(410)
            const request = new Request(panelUrl.origin + '/' + suffix, {
              method,
              body: body as BodyInit | undefined,
              signal,
              headers: {
                Origin: panelUrl.origin,
                'Sec-Fetch-Site': hdr(req, 'sec-fetch-site'),
                'Content-Type': hdr(req, 'content-type'),
                'X-Pocket-Use-Action': hdr(req, 'x-pocket-use-action'),
              },
            })
            body?.fill(0)
            const out = await host.panel.handlePaired(request)
            if (signal.aborted) { await out.body?.cancel(); return stop(410) }
            const outHeaders: Record<string, string> = {}
            out.headers.forEach((v, k) => { outHeaders[k] = v })
            res.writeHead(out.status, outHeaders)
            res.flushHeaders?.()
            if (out.body) {
              reader = out.body.getReader()
              while (!signal.aborted) {
                const { value, done } = await reader.read()
                if (done || signal.aborted) break
                if (value?.byteLength && !res.write(value)) {
                  await new Promise<void>(resolve => {
                    const ready = () => { signal.removeEventListener('abort', ready); resolve() }
                    res.once('drain', ready)
                    if (signal.aborted) ready()
                    else signal.addEventListener('abort', ready, { once:true })
                  })
                }
              }
            }
            res.end()
          } catch {
            if (!res.headersSent && !abort.signal.aborted) stop(500)
            else res.destroy?.()
          } finally {
            if (reader) await reader.cancel().catch(() => {})
          }
        })().catch(() => res.destroy?.())
      },
    })
  }
  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation)
    pending = result.then(() => {}, () => {})
    return result
  }
  function isSharedActive(): boolean {
    if (host.getSessionScope?.() !== 'shared') return false
    if (host.activeSessionId?.()) return true
    if (host.panel?.isBusy?.()) return true
    const stage = host.panel?.connectionStatus?.().stage
    return Boolean(stage && stage !== 'idle' && stage !== 'error')
  }
  async function release(target: Owner) {
    if(target.id && sidebar.current(target.id)?.action==='open')sidebar.publish(target.id)
    target.lifetime.abort()
    target.off?.()
    target.off = undefined
    target.offConn?.()
    target.offConn = undefined
    try { await target.panel?.close() }
    finally { if (owner === target) owner = undefined }
  }
  async function detachOrRelease(target: Owner, sessionId?: string) {
    if (owner !== target) return
    if (sessionId !== undefined && target.id !== sessionId) return
    if (isSharedActive() && target.panel) {
      if (target.id && sidebar.current(target.id)?.action === 'open') sidebar.publish(target.id)
      target.off?.()
      target.off = undefined
      target.id = ''
      host.panel?.setHandedOff?.(false)
      return
    }
    await release(target)
  }
  function bindOwnerDisposed(target: Owner, agent: Agent, scope: CommandScope) {
    target.off?.()
    const attachedId = agent.id
    // AgentLoop releases agent.ctx before emitting agent/disposed. Register on the plugin scope.
    const observe = (event: {agent: Agent}) => {
      if (event.agent !== agent) return
      if (!isSharedActive()) target.lifetime.abort()
      void enqueue(async () => { await detachOrRelease(target, attachedId) }).catch(() => {})
    }
    target.off = scope.on ? scope.on('agent/disposed', observe) : agent.ctx?.on('agent/disposed', observe)
  }

  async function ensurePanel(agent:Agent, signal:AbortSignal, scope:CommandScope, fromGuide=false):Promise<'browser'|'sidebar'> {
    if(disposed || signal.aborted || !agent.id.trim())throw Error('Unavailable session')
    if (owner && owner.id !== agent.id) {
      if (owner.id && host.getSessionScope?.() !== 'shared') {
        throw Object.assign(Error('Another session is active'), { code: 'pocket-use/busy' })
      }
      if (isSharedActive() && owner.panel) {
        const sharedOwner = owner
        if (sharedOwner.id && sidebar.current(sharedOwner.id)?.action === 'open') sidebar.publish(sharedOwner.id)
        sharedOwner.id = agent.id
        sharedOwner.activeAgent = agent
        sharedOwner.scope = scope
        bindOwnerDisposed(sharedOwner, agent, scope)
      } else {
        await release(owner)
        signal.throwIfAborted()
      }
    }
    const existing = !!owner
    const target: Owner = owner ?? {id: agent.id, bindingId: agent.id, activeAgent: agent, scope, lifetime: new AbortController()}
    const active = AbortSignal.any([signal, target.lifetime.signal, shutdown.signal])
    try {
      if (!existing) {
        owner = target
        bindOwnerDisposed(target, agent, scope)
        target.offConn = host.panel?.onConnectionEvent?.(nextStage => {
          if (owner === target && !target.id && (nextStage === 'idle' || nextStage === 'error') && !isSharedActive()) {
            void enqueue(async () => {
              if (owner === target && !target.id && !isSharedActive()) await release(target)
            }).catch(() => {})
          }
        })
        const options = sessionOptions(ctx, agent, () => target.id ? target.activeAgent : undefined, host, config)
        target.panel = await (deps.listen ?? createPocketConsole)(host, options)
        ensureWebRoute()
      }
      // Sharing transfers the controls only. The running conversation and model stay bound.
      host.panel?.setHandedOff?.(target.bindingId !== agent.id)
      active.throwIfAborted()
      const address = new URL(target.panel!.url)
      if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || !address.port ||
          address.username || address.password || address.search || address.hash || !/^\/p\/[a-f0-9]{64}\/$/.test(address.pathname)) {
        throw Error('无效的控制台地址。')
      }
      // A cold desktop client can subscribe after /pocket. The relay retains
      // the open event, so a late watch must not also launch a browser.
      const nativeTab = fromGuide || !!removeConnection || sidebar.hasClient(agent.id)
      if (!nativeTab && !support.externalBrowser) throw Error('Sidebar disconnected')
      if (!nativeTab) await (deps.open ?? openSystemBrowser)(address.href, active)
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
      if (owner?.id===agent.id) await detachOrRelease(owner, agent.id)
      else if (sidebar.hasClient(agent.id)) sidebar.publish(agent.id)
      else if (owner?.id) return {kind:'error',text:'控制台由另一个会话使用。'}
      return {kind:'success', text:'本会话的 PocketUse 控制台已关闭。'}
    }
    if (owner && owner.id && owner.id !== agent.id && host.getSessionScope?.() !== 'shared') return {kind:'error', text:'请先在原会话运行 /pocket close。'}
    if (!support.externalBrowser && !removeConnection) {
      return {kind:'error', text:'请在 DSH 中启用侧栏连接后重试。'}
    }
    try {
      const surface=await ensurePanel(agent,signal,scope)
      return {kind:'success',text:surface==='sidebar' ? 'PocketUse 控制台已在当前会话的右侧栏打开。' : 'PocketUse 控制台已在本机浏览器打开。'}
    } catch { return {kind:'error',text:'无法打开本机控制台，请检查当前会话和插件状态。'} }
  }

  async function resolveSessionAgent(id: string, signal: AbortSignal): Promise<Agent | undefined> {
    const lookup = (key: string) => ctx.get ? ctx.get(key) : (ctx as Record<string, unknown>)[key]
    const agents = lookup('agents') as {get(id:string):Agent|undefined}|undefined
    const typert = lookup('typert') as {lookups:{get(kind:string):{resolve?(id:string):Promise<Agent>}|undefined}}|undefined
    const sc = lookup('sessionController') as {resolveAgent?(id:string):Promise<{agent?:Agent}>}|undefined
    const bounded=AbortSignal.any([signal,shutdown.signal,AbortSignal.timeout(10000)])
    let agent = agents?.get(id)
    if (!agent && typert?.lookups.get('agent')?.resolve) {
      try { agent = await untilAbort(Promise.resolve(typert.lookups.get('agent')!.resolve!(id)), bounded) }
      catch (err) { if (bounded.aborted) throw err }
    }
    if (!agent && sc?.resolveAgent) {
      try { agent = (await untilAbort(Promise.resolve(sc.resolveAgent(id)), bounded))?.agent }
      catch (err) { if (bounded.aborted) throw err }
    }
    return agent?.id === id ? agent : undefined
  }

  function registerConnection(scope:CommandScope) {
    ensureWebRoute()
    const connection=scope.connection
    if(!connection)return
    sidebarScope = scope
    const lifetime=new AbortController()
    const handler=sidebarHandler(sidebar,lifetime.signal,
      (id,signal)=>enqueue(async()=>{
        signal.throwIfAborted()
        if(owner && owner.id && owner.id!==id && host.getSessionScope?.() !== 'shared') {
          throw Object.assign(Error('Another session is active'), { code: 'pocket-use/busy' })
        }
        const agent = await resolveSessionAgent(id, signal)
        if(!agent)throw Error('Unknown session')
        await ensurePanel(agent,signal,scope,true)
        return sidebar.current(id)!
      }),
      (id,revision)=>enqueue(async():Promise<SidebarState>=>{
        const state=sidebar.current(id)
        if(owner?.id===id && state?.action==='open' && state.revision===revision)await detachOrRelease(owner, id)
        return {action:'idle',revision:sidebar.current(id)?.revision ?? 0}
      }))
    const off=registerSidebarRoutes(connection,handler)
    let removed=false
    const remove=async()=>{
      if(removed)return
      removed=true
      if (sidebarScope === scope) sidebarScope = undefined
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
    scope.effect?.(()=>remove,'pocket-use.sidebarScope()')
  }

  function register(scope: CommandScope) {
    commandScope = scope
    scope.commands?.register({
      name: 'pocket', description: '打开当前会话的本机 PocketUse 控制台，或关闭控制台。',
      input: {hint: '[close]'}, recordInput: false,
      handler: invocation => enqueue(() => execute(invocation, scope)).catch(() => ({
        kind:'error', text:'关闭控制台时未能确认设备状态，请检查相机。',
      })),
    })
    scope.effect?.(() => async () => {
      if (commandScope === scope) commandScope = undefined
      const target = owner
      if (target?.scope !== scope) return
      target.lifetime.abort()
      await enqueue(async () => { if (owner === target) await release(target) })
    }, 'pocket-use.commandScope()')
  }
  if (support.supported) {
    if (ctx.inject) {
      ctx.inject(['connection'], registerConnection)
      ctx.inject(['commands'], register)
    } else {
      if(ctx.connection)registerConnection(ctx)
      register(ctx)
    }
  }
  return {
    /** Ensure the local operator panel is open for visibility before agent-initiated reconnect.
     *  Never returns or exposes the loopback capability URL to the caller or model context. */
    ensureSessionPanel(agentId: string | undefined, signal: AbortSignal): Promise<boolean> {
      return enqueue(async () => {
        if (disposed || signal.aborted) return false
        if (owner?.panel) {
          if (agentId && owner.id && owner.id !== agentId && host.getSessionScope?.() !== 'shared') {
            throw Object.assign(Error('Another session is active'), { code: 'pocket-use/busy' })
          }
          if (agentId?.trim()) {
            if (owner.id === agentId) {
              if (sidebar.hasClient(agentId) && sidebar.current(agentId)?.action !== 'open') {
                sidebar.publish(agentId, owner.panel.url)
              }
              return true
            }
            if (!owner.id || !isSharedActive()) {
              const scope = sidebarScope ?? commandScope
              const agent = scope ? await resolveSessionAgent(agentId, signal) : undefined
              if (agent && scope) {
                await ensurePanel(agent, signal, scope, !!removeConnection || sidebar.hasClient(agentId))
                return !!owner?.panel
              }
            }
          }
          return true
        }
        if (!support.supported || !agentId?.trim()) return false
        const scope = sidebarScope ?? commandScope
        if (!scope) return false
        const nativeTab = !!removeConnection || sidebar.hasClient(agentId)
        if (!nativeTab && !support.externalBrowser) return false
        const agent = await resolveSessionAgent(agentId, signal)
        if (!agent) return false
        await ensurePanel(agent, signal, scope, nativeTab)
        return !!owner?.panel
      })
    },
    dispose() {
      disposed = true
      shutdown.abort()
      try { removeWebRoute?.() } catch {}
      removeWebRoute = undefined
      const remove=removeConnection
      const released=enqueue(async () => { if (owner) await release(owner) })
      return released.finally(()=>remove?.())
    },
  }
}
