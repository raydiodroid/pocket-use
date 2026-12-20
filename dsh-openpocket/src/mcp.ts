import { packBytes } from './native-port.js'
import { buildOpenPocketSystemPrompt, registerTools } from './agent-tools.js'
import type { ToolHostHooks } from './agent-tools.js'
import type { Observation, PocketSession } from './types.js'
import { validateWindowsPaths } from './platform-config.js'
import type { WindowsPaths } from './platform-config.js'
import { version as pluginVersion } from './release.js'

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const
const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
const MAX_LINE_BYTES = 4 * 1024 * 1024
const MAX_CALLS = 8
const MAX_PENDING = 64
const MAX_QUEUE_BYTES = 16 * 1024 * 1024

export interface MemoryAttachmentStore {
  saveImage(
    input: { mediaType: 'image/jpeg'; data: Uint8Array },
    options?: { signal?: AbortSignal },
  ): Promise<Observation['attachment']>
  get(id: string): Uint8Array | undefined
  take(id: string): Uint8Array | undefined
  clear(): void
  size(): number
}

export interface McpToolDescriptor {
  name: string
  description: string
  inputSchema: object
}

export interface McpConsoleInfo {
  url: string | null
  stage?: string
  connected?: boolean
  sessionScope?: 'bound' | 'shared'
}

export interface PocketMcpOptions {
  session: PocketSession | ((id?: string) => PocketSession | undefined)
  attachments?: MemoryAttachmentStore
  sessionId?: string
  getConsoleInfo?: () => McpConsoleInfo
  hooks?: ToolHostHooks
  serverInfo?: { name: string; version: string }
  instructions?: string
}

interface JsonRpcRequest {
  jsonrpc?: unknown
  id?: string | number | null
  method?: unknown
  params?: unknown
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface RegisteredTool {
  name: string
  description: string
  parameters: object
  output: {
    schema: object
    render(args: unknown, result: unknown): Array<Record<string, unknown>>
  }
  execute(args: Record<string, unknown>, exec: { signal: AbortSignal; agent?: { id: string } }): Promise<unknown>
}

/** Extract pixel dimensions from JPEG SOF0..SOF15 markers, falling back to 640x360 for synthetic fixtures. */
export function parseJpegDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2
    while (offset + 3 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset++
        continue
      }
      while (offset < bytes.length && bytes[offset] === 0xff) offset++
      if (offset >= bytes.length) break
      const marker = bytes[offset++]
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
      if (marker === 0xd9 || marker === 0xda) break
      if (offset + 1 >= bytes.length) break
      const segLen = (bytes[offset] << 8) | bytes[offset + 1]
      if (segLen < 2 || offset + segLen > bytes.length) break
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isSof && segLen >= 7) {
        const height = (bytes[offset + 3] << 8) | bytes[offset + 4]
        const width = (bytes[offset + 5] << 8) | bytes[offset + 6]
        if (width > 0 && height > 0) return { width, height }
      }
      offset += segLen
    }
  }
  return { width: 640, height: 360 }
}

/** Bounded in-memory JPEG attachment store backing pocket_look / pocket_zoom / pocket_move_gimbal in MCP mode. */
export function createMemoryAttachmentStore(maxEntries = 16): MemoryAttachmentStore {
  const limit = Math.max(1, Math.min(64, Math.floor(maxEntries)))
  const items = new Map<string, Uint8Array>()
  let seq = 0
  return {
    async saveImage(input, options) {
      options?.signal?.throwIfAborted()
      if (!input || input.mediaType !== 'image/jpeg' || !(input.data instanceof Uint8Array) || input.data.byteLength === 0) {
        throw new Error('Expected non-empty JPEG image bytes.')
      }
      const copy = input.data.slice()
      const { width, height } = parseJpegDimensions(copy)
      const attachmentId = `mcp-img-${++seq}`
      items.set(attachmentId, copy)
      while (items.size > limit) {
        const oldest = items.keys().next().value
        if (oldest !== undefined) items.delete(oldest)
        else break
      }
      return { attachmentId, mediaType: 'image/jpeg', bytes: copy.byteLength, width, height }
    },
    get(id) {
      return items.get(id)
    },
    take(id) {
      const value = items.get(id)
      if (value !== undefined) items.delete(id)
      return value
    },
    clear() {
      items.clear()
    },
    size() {
      return items.size
    },
  }
}

// Only understand block mappings and Cordis patch/insert rows. Never search the whole
// patch for an executable path or merge settings from separate plugin instances.
function blocks(lines: string[]) {
  const groups: string[][] = []
  const indent = lines[0]?.search(/\S/)
  for (const line of lines) {
    if (line.search(/\S/) <= indent) groups.push([])
    groups.at(-1)!.push(line)
  }
  return groups
}

function unquoteYamlScalar(raw: string): string {
  const value = raw.trim()
  const doubleQuoted = value.match(/^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/)
  if (doubleQuoted) return doubleQuoted[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"')
  const singleQuoted = value.match(/^'((?:[^']|'')*)'(?:\s+#.*)?$/)
  if (singleQuoted) return singleQuoted[1].replace(/''/g, "'")
  const commentIdx = value.indexOf(' #')
  return commentIdx >= 0 ? value.slice(0, commentIdx).trim() : value
}

function isOpenPocketPluginName(name: string): boolean {
  return /^(?:dsh-)?openpocket$/.test(name)
}

function collectCordisRowConfigs(row: string[], configs: string[][]) {
  const header = (line: string) => line.trim().replace(/\s+#.*$/, '')
  const fieldLines = header(row[0]) === '-' ? row.slice(1) : [row[0].replace(/^(\s*)-/, '$1 '), ...row.slice(1)]
  if (!fieldLines.length) return
  const fields = blocks(fieldLines)
  const names: string[] = []
  const ids: string[] = []
  for (const [line, ...nested] of fields) {
    const match = line.trim().match(/^(name|id)\s*:\s*(.+)$/)
    if (!match || nested.length) continue
    const val = unquoteYamlScalar(match[2])
    if (match[1] === 'name') names.push(val)
    else ids.push(val)
  }
  const matched = names.length > 0
    ? names.length === 1 && isOpenPocketPluginName(names[0])
    : ids.length === 1 && isOpenPocketPluginName(ids[0])
  if (!matched) return
  for (const [key, ...config] of fields) if (header(key) === 'config:') configs.push(config)
}

export function extractWindowsPathsFromPatchYml(ymlText: string): WindowsPaths | null {
  if (typeof ymlText !== 'string' || !ymlText.trim()) return null
  const lines = ymlText.split(/\r?\n/).filter(line => line.trim() && !line.trimStart().startsWith('#'))
  const configs: string[][] = []
  const header = (line: string) => line.trim().replace(/\s+#.*$/, '')
  for (const group of blocks(lines)) {
    const [root, ...body] = group
    if (header(root) === 'plugins:') {
      for (const [key, ...config] of blocks(body)) {
        const match = header(key).match(/^(.+?):$/)
        if (match && isOpenPocketPluginName(unquoteYamlScalar(match[1]))) configs.push(config)
      }
    } else if (header(root) === '- insert:') {
      for (const row of blocks(body)) collectCordisRowConfigs(row, configs)
    } else if (/^\s*-(?:\s|$)/.test(root)) {
      collectCordisRowConfigs(group, configs)
    }
  }
  if (configs.length !== 1) return null
  const paths = blocks(configs[0]).filter(([key]) => header(key) === 'windowsPaths:')
  if (paths.length !== 1) return null
  const found: Record<string, string> = {}
  for (const [line, ...nested] of blocks(paths[0].slice(1))) {
    const match = line.trim().match(/^(python|worker|ble|ffmpeg)\s*:\s*(.+)$/)
    if (!match || nested.length || Object.hasOwn(found, match[1])) return null
    found[match[1]] = unquoteYamlScalar(match[2])
  }
  try {
    validateWindowsPaths(found)
    return found
  } catch {
    return null
  }
}

function defaultInstructions(): string {
  return [
    buildOpenPocketSystemPrompt(),
    '',
    '[OpenPocket MCP 接入说明]',
    '- 未连接且无法 pocket_reconnect（首次/新设备/新 Wi-Fi）时，调 pocket_console 获取本机浏览器控制台链接请用户操作，勿在终端轮询。',
    '- 操作者开启的隐私暂停需在控制台恢复；故障排障调 pocket_diagnostics。',
  ].join('\n')
}

export function createPocketMcpServer(options: PocketMcpOptions) {
  const sessionId = options.sessionId ?? 'mcp'
  const resolveSession = (id?: string) => typeof options.session === 'function' ? options.session(id) : options.session
  const toolMap = new Map<string, RegisteredTool>()
  const serverInfo = options.serverInfo ?? { name: 'openpocket-mcp', version: pluginVersion }
  const instructions = options.instructions ?? defaultInstructions()

  registerTools({
    tools: {
      register(tool) {
        toolMap.set(tool.name, tool as unknown as RegisteredTool)
      },
    },
  }, resolveSession, options.hooks)

  toolMap.set('pocket_console', {
    name: 'pocket_console',
    description: 'Return the local loopback OpenPocket browser console URL and live connection status so the operator can scan, pair, connect Pocket 3, monitor preview/telemetry, or toggle privacy pause in their browser.',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
    output: {
      schema: { type: 'object' },
      render(_args, result) {
        return [{ type: 'text', text: JSON.stringify(result) }]
      },
    },
    async execute() {
      const info = options.getConsoleInfo?.() ?? { url: null }
      const liveSession = resolveSession(sessionId)
      const status = liveSession?.status()
      const connected = info.connected ?? Boolean(status && status.rtmp === 'streaming')
      return {
        url: info.url,
        connected,
        stage: info.stage ?? (connected ? 'connected' : 'idle'),
        ...(info.sessionScope ? { sessionScope: info.sessionScope } : {}),
        hint: info.url
          ? (connected
            ? 'Pocket 3 已连接；可在该本机浏览器控制台查看实时画面、使用摇杆或切换隐私暂停。'
            : '请在本机浏览器打开该控制台地址扫描并连接 DJI Osmo Pocket 3，连接成功后即可调用 pocket_look / pocket_move_gimbal 等工具。')
          : '本机控制台未启用（--no-console 模式）。',
      }
    },
  })

  const inFlight = new Map<string | number, AbortController>()

  function listTools(): McpToolDescriptor[] {
    return [...toolMap.values()].map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: t.parameters,
    }))
  }

  function cancelAll() {
    for (const controller of inFlight.values()) controller.abort(new Error('MCP server shutting down'))
    inFlight.clear()
  }

  function ok(id: string | number | null, result: unknown): JsonRpcResponse {
    return { jsonrpc: '2.0', id, result }
  }

  function fail(id: string | number | null, code: number, message: string): JsonRpcResponse {
    return { jsonrpc: '2.0', id, error: { code, message } }
  }

  async function handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return fail(null, -32600, 'Invalid Request')
    }
    const msg = raw as JsonRpcRequest
    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined
    const id = hasId && (typeof msg.id === 'string' || typeof msg.id === 'number' || msg.id === null) ? msg.id : null
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method) {
      return hasId ? fail(id, -32600, 'Invalid Request') : null
    }
    const method = msg.method
    const params = msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
      ? msg.params as Record<string, unknown>
      : {}

    if (!hasId && method === 'notifications/cancelled') {
      const targetId = params.requestId
      if (typeof targetId === 'string' || typeof targetId === 'number') {
        inFlight.get(targetId)?.abort(new Error(typeof params.reason === 'string' ? params.reason : 'Cancelled by client'))
      }
      return null
    }

    // Notifications without an id never produce a JSON-RPC response.
    if (!hasId) return null
    if (id === null || (typeof id === 'number' && !Number.isSafeInteger(id)) || inFlight.has(id)) {
      return fail(null, -32600, 'Invalid or duplicate request id')
    }

    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION
      return ok(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo,
        instructions,
      })
    }

    if (method === 'ping') {
      return ok(id, {})
    }

    if (method === 'tools/list') {
      return ok(id, { tools: listTools() })
    }

    if (method === 'tools/call') {
      const name = params.name
      if (typeof name !== 'string' || !name) {
        return fail(id, -32602, 'Invalid params: expected tool name.')
      }
      const tool = toolMap.get(name)
      if (!tool) {
        return fail(id, -32602, `Unknown tool: ${name}`)
      }
      const rawArgs = params.arguments
      if (rawArgs !== undefined && (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        return fail(id, -32602, 'Invalid params: arguments must be an object.')
      }
      const args = (rawArgs as Record<string, unknown> | undefined) ?? {}
      const urgent = name === 'pocket_stop_gimbal' || (name === 'pocket_privacy_pause' && args.paused === true)
      if (inFlight.size >= MAX_CALLS + (urgent ? 2 : 0)) return fail(id, -32000, 'Too many pending calls')
      const controller = new AbortController()
      inFlight.set(id, controller)
      try {
        const result = await tool.execute(args, { signal: controller.signal, agent: { id: sessionId } })
        if (controller.signal.aborted) return null
        const rendered = tool.output.render(args, result)
        const content: Array<Record<string, unknown>> = []
        for (const item of rendered) {
          if (item.type === 'text' && typeof item.text === 'string') {
            content.push({ type: 'text', text: item.text })
          } else if (item.type === 'image' && item.attachment && typeof item.attachment === 'object') {
            const ref = item.attachment as { attachmentId?: string; mediaType?: string }
            const bytes = ref.attachmentId ? options.attachments?.take(ref.attachmentId) : undefined
            if (!bytes) {
              throw new Error('Image attachment bytes unavailable in MCP attachment store.')
            }
            content.push({
              type: 'image',
              data: packBytes(bytes),
              mimeType: ref.mediaType || 'image/jpeg',
            })
          }
        }
        return ok(id, { content, isError: false })
      } catch (error) {
        if (controller.signal.aborted) return null
        const message = error instanceof Error ? error.message : String(error)
        return ok(id, {
          content: [{ type: 'text', text: message || 'Tool execution failed.' }],
          isError: true,
        })
      } finally {
        if (inFlight.get(id) === controller) inFlight.delete(id)
      }
    }

    return fail(id, -32601, `Method not found: ${method}`)
  }

  async function handleLine(line: string): Promise<string | null> {
    const trimmed = line.trim()
    if (!trimmed) return null
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return JSON.stringify(fail(null, -32700, 'Parse error'))
    }
    const response = await handleMessage(parsed)
    return response ? JSON.stringify(response) : null
  }

  return { handleMessage, handleLine, cancelAll, listTools }
}

// Structural stream contracts keep the public ESM entry usable without Node typings.
interface McpInput {
  on(event: 'data', listener: (chunk: Uint8Array | string) => void): unknown
  off(event: 'data', listener: (chunk: Uint8Array | string) => void): unknown
  off(event: 'end' | 'close' | 'error', listener: () => void): unknown
  once(event: 'end' | 'close' | 'error', listener: () => void): unknown
  pause(): unknown
}

interface McpOutput {
  readonly destroyed: boolean
  readonly writableEnded: boolean
  write(line: string, callback: (error?: Error | null) => void): boolean
  once(event: 'drain' | 'close' | 'error' | 'finish', listener: () => void): unknown
  off(event: 'drain' | 'close' | 'error' | 'finish', listener: () => void): unknown
}

/** Connect a Pocket MCP server to newline-delimited stdio streams (concurrent requests supported). */
export function serveMcpStdio(
  server: ReturnType<typeof createPocketMcpServer>,
  input: McpInput,
  output: McpOutput,
  onDiagnostic?: (line: string) => void,
) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let buffer = '', lineBytes = 0, pending = 0, writing = 0
  let ended = false, closed = false, blocked = false
  const queue: { text: string; bytes: number }[] = []
  let queuedBytes = 0
  let deadline: ReturnType<typeof setTimeout> | undefined
  let finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve })

  function close() {
    if (closed) return
    closed = true
    clearTimeout(deadline)
    input.off('data', onData)
    input.off('end', end)
    input.off('close', onClose)
    input.off('error', close)
    input.pause()
    output.off('drain', drain)
    output.off('close', close)
    output.off('finish', close)
    // A pipe can fail after EOF or forced shutdown. Keep the one-shot error
    // handler installed until the last write has actually succeeded.
    if (!writing) output.off('error', close)
    buffer = ''
    queue.length = 0
    server.cancelAll()
    finish()
  }

  function checkDone() {
    if (ended && !pending && !blocked && !writing) close()
  }

  function onWritten(error?: Error | null) {
    if (error) return close() // Node emits the corresponding error event next.
    writing--
    if (closed && !writing) output.off('error', close)
    checkDone()
  }

  // Keep reading cancellations and stops during stdout backpressure. A client
  // that exhausts either budget loses the connection and all active calls.
  function writeLine(text: string) {
    if (closed || output.destroyed || output.writableEnded) return close()
    if (blocked) {
      const bytes = encoder.encode(text).length + 1
      queuedBytes += bytes
      if (queue.length >= MAX_PENDING || queuedBytes > MAX_QUEUE_BYTES) return close()
      queue.push({ text, bytes })
      return
    }
    try {
      writing++
      blocked = !output.write(text + '\n', onWritten)
      if (blocked) output.once('drain', drain)
    } catch { writing--; close() }
  }

  function drain() {
    blocked = false
    while (!blocked && queue.length) {
      const next = queue.shift()!
      queuedBytes -= next.bytes
      writeLine(next.text)
    }
    checkDone()
  }

  function dispatchLine(line: string) {
    if (pending >= MAX_PENDING) return close()
    pending++
    void server.handleLine(line).then(
      reply => { if (reply !== null) writeLine(reply) },
      () => onDiagnostic?.('[openpocket-mcp] dispatch error'),
    ).finally(() => { pending--; checkDone() })
  }

  function onData(chunk: Uint8Array | string) {
    const bytes = typeof chunk === 'string' ? encoder.encode(chunk) : chunk
    let start = 0
    while (!closed && start < bytes.length) {
      const nl = bytes.indexOf(10, start)
      const end = nl < 0 ? bytes.length : nl
      if (lineBytes <= MAX_LINE_BYTES) {
        lineBytes += end - start
        if (lineBytes > MAX_LINE_BYTES) {
          buffer = ''
          decoder.decode()
          writeLine(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } }))
        } else {
          buffer += decoder.decode(bytes.subarray(start, end), { stream: nl < 0 })
        }
      }
      if (nl < 0) break // Discard oversized lines through their actual newline.
      if (buffer.trim()) dispatchLine(buffer)
      lineBytes = 0
      buffer = ''
      start = nl + 1
    }
  }

  function end() {
    if (closed) return
    ended = true
    // EOF ends control authority. Never launch an unterminated trailing request.
    server.cancelAll()
    deadline = setTimeout(close, 250)
    checkDone()
  }
  function onClose() { if (!ended) close() }
  input.once('end', end)
  input.once('close', onClose)
  input.once('error', close)
  output.once('error', close)
  output.once('close', close)
  output.once('finish', close)
  input.on('data', onData)

  return { done, close }
}
