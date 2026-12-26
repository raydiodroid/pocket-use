// DSH plugin entry: Cordis `name`/`inject`/`apply` plus the package's public export list.
import { createPocketHost } from './host.js'
import type { HostContext, PluginConfig } from './host.js'
import { formatEntryLine } from './diagnostic-log.js'
import { platformConfig } from './platform-config.js'
import { bindPocketCommands } from './pocket-command.js'
import type { ConsoleContext } from './pocket-command.js'
import { registerSystemPrompt, registerTools } from './agent-tools.js'
import type { PromptContext, ToolHostHooks, ToolRegistry } from './agent-tools.js'
import { publicDiagnostic, StartupError } from './startup-diagnostics.js'
import type { PocketSession } from './types.js'

export const name = 'dsh-openpocket'
export const inject = ['tools']

interface PluginLogger {
  info?(message: string): unknown
  warn?(message: string): unknown
  error?(message: string): unknown
}
interface Context extends HostContext, ConsoleContext, ToolRegistry, PromptContext {
  provide?(name:string, value:unknown): unknown
  inject?(deps: readonly string[], callback: (scope: Context) => unknown): unknown
  effect?(setup:()=>((() => void) | (() => Promise<void>) | void), label:string): unknown
  logger?: PluginLogger | ((name: string) => PluginLogger)
  on?: {
    (event: 'dispose', fn:()=>Promise<void>): unknown
    (event: 'agent/disposed', fn:(event:{agent:{id:string}})=>void): () => void
  }
  /** Supplied only after explicit operator activation of an established bridge. */
  openpocket?: { session(id?:string): PocketSession | undefined }
}

/** Register tools and the desktop operator command. Device operations begin in the GUI. */
export function apply(ctx: Context, config: PluginConfig = {}): void {
  // Cordis 4 throws on direct access to optional services absent from `inject`.
  function optional<K extends keyof HostContext | 'openpocket'>(key: K): Context[K] {
    return ctx.get ? ctx.get(key) as Context[K] : ctx[key]
  }
  if (optional('openpocket')) {
    const resolve = (id?: string) => optional('openpocket')?.session(id)
    registerTools(ctx, resolve)
    registerSystemPrompt(ctx)
    return
  }
  const host = createPocketHost({
    get agents() { return optional('agents') },
    get typert() { return optional('typert') },
    get attachments() { return optional('attachments') },
    get openpocketPlatform() { return optional('openpocketPlatform') },
    ...(ctx.effect && ctx.on ? {onAgentDisposed: (fn:(event:{agent:{id:string}})=>void) =>
      ctx.on!('agent/disposed', fn)} : {}),
    emit: (event, payload) => ctx.emit?.(event, payload),
  }, config)
  const consoleBinding = bindPocketCommands(ctx, host, platformConfig(config))
  const hooks: ToolHostHooks = {
    connectionStatus: () => host.panel.connectionStatus(),
    diagnostics: opts => host.readDiagnostics(opts),
    async reconnect(agentId, signal) {
      signal.throwIfAborted()
      try {
        if (!host.panel.connectionStatus().panelOpen) {
          const opened = await consoleBinding.ensureSessionPanel(agentId, signal)
          if (!opened) throw new StartupError('RECONNECT_UNAVAILABLE')
        }
        await host.panel.triggerReconnect('agent', signal)
        return {
          connected: host.session(agentId)?.status().rtmp === 'streaming',
          stage: 'connected',
          message: '已通过受控 STA 模式重连上次保存的相机（未切换本机网络），可以开始查看画面或操控云台。',
        }
      } catch (error) {
        if (signal.aborted) throw error
        if ((error as { code?: string })?.code === 'openpocket/busy') {
          return {
            connected: false,
            stage: 'reconnect',
            code: 'RECONNECT_BUSY',
            message: '控制台正由另一个会话占用，请先关闭原会话的 OpenPocket 标签或运行 /pocket close。',
          }
        }
        const pub = publicDiagnostic(error, 'START_FAILED')
        return {
          connected: false,
          stage: pub.stage,
          code: pub.code,
          message: pub.message + ' 如需连接新设备或切换新 Wi-Fi，请在对话输入 /pocket 或点击右侧栏 OpenPocket 卡片打开面板重新配置。',
        }
      }
    },
  }
  registerTools(ctx, id => host.session(id), hooks)
  registerSystemPrompt(ctx)
  const rawLogger = optional('logger' as keyof HostContext) as Context['logger'] | undefined
  const logger = typeof rawLogger === 'function' ? rawLogger(name) : rawLogger
  const offLog = logger ? host.diagnostics.onRecord(entry => {
    if (!entry) return
    const line = formatEntryLine(entry)
    if (entry.level === 'error') logger.error?.(line)
    else if (entry.level === 'warn') logger.warn?.(line)
    else logger.info?.(line)
  }) : undefined
  ctx.provide?.('openpocket', host)
  const dispose = async () => {
    offLog?.()
    try { await consoleBinding.dispose() }
    finally { await host.dispose() }
  }
  if (ctx.effect) ctx.effect(() => dispose, 'openpocket.close()')
  else ctx.on?.('dispose', dispose)
}

// ---- Plugin, agent tools and domain types
export { registerTools, buildOpenPocketSystemPrompt } from './agent-tools.js'
export type {
  AbsoluteGimbalTarget, CameraControlInput, CameraParamsSnapshot, ControlCommandResult, DiagnosticsResult,
  DiagnosticSummaryEntry, FrameCompareInput, FrameCompareResult, GimbalPathInput, GimbalPathResult,
  GimbalSettingsInput, GimbalWaypoint, MoveGimbalOptions, Observation, ObservationAttitude, PocketSession,
  PresetPose, PresetSlot, PrivacyPauseResult, ReconnectResult, Status, StopGimbalInput, StopGimbalResult,
  TrackingState, TrackSubjectInput, VelocityGimbalInput,
} from './types.js'
export { version, buildId } from './release.js'

// ---- Host, operator console and workbench
export { createPocketHost, validatePluginConfig } from './host.js'
export type { PluginConfig, HostPlatform, StartOptions } from './host.js'
export type { PlatformConfig, WindowsPaths } from './platform-config.js'
export type { MediaInput, MediaResult, SdMediaReader } from './sd-media.js'
export type { PanelCapabilities } from './capabilities.js'
export { createPocketConsole } from './console.js'
export { createPocketPanel, listenPocketPanel } from './ui-server.js'
export { createCordisConversation } from './cordis-session.js'
export { mountPocket } from './runtime.js'
export type { Services } from './runtime.js'

// ---- Device protocol
export { createLivestream } from './livestream.js'
export { validateStreamConfig } from './stream-config.js'
export type { StreamConfig } from './stream-config.js'
export { detectDeviceProfile, deviceProfiles } from './device-profiles.js'
export type { DeviceModel, DeviceProfile } from './device-profiles.js'
export { openDatalink } from './datalink.js'

// ---- Perception, speech and model providers
export { ObservationGate, compareLumaGrids } from './observation.js'
export type { FrameDiffHotspot, FrameDiffMetrics } from './observation.js'
export { selectVisionFrames, prepareVisionInput } from './vision.js'
export type { VisionEndpoint, CaptionFrames, VisionInput } from './vision.js'
export { EchoGuard, VoicePipeline, configuredSpeech, cordisSpeechHooks } from './speech.js'
export type { SpeechConfig, SpeechHooks, SpeechProvider } from './speech.js'
export { createOpenAICompatibleSpeech, createOpenAICompatibleCaption } from './providers/openai-compat.js'
export type { ProviderTransport, OpenAICompatibleSpeechConfig } from './providers/openai-compat.js'

// ---- Hardware port and platform bridges
export type { HardwareBridge } from './bridge.js'
export {createDesktopBridge, connectEmbeddedBridge, launchDesktopBridge, launchWindowsBridge, createWindowsHostBridge, listWindowsPocketCameras} from './desktop-bridge.js'
export type {NativePort, NativeMethod, NativeEvent, BridgeSelection, WindowsHostBindings} from './desktop-bridge.js'
export {connectBridgeWire, connectRemoteBridge, mountRemoteBridge, edgeFromNativePort} from './remote-bridge.js'
export type {Edge, Wire} from './remote-bridge.js'

// ---- Test fixture (consumed through the package main by tools/test_*_dsh.cjs harnesses)
export { mockBridge } from './mock.js'
