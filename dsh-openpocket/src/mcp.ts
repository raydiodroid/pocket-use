import { StringDecoder } from 'node:string_decoder'
import type { Readable, Writable } from 'node:stream'
import { buildOpenPocketSystemPrompt, registerTools } from './index.js'
import type { Observation, PocketSession } from './index.js'
import { validateWindowsPaths } from './platform-config.js'
import type { WindowsPaths } from './platform-config.js'
import { version as pluginVersion } from './release.js'

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const
const DEFAULT_PROTOCOL_VERSION = '2025-06-18'
const MAX_LINE_BYTES = 4 * 1024 * 1024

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

/** Extract only the 4 local executable paths from a DSH cordis.patch.yml windowsPaths block (zero dependencies). */
export function extractWindowsPathsFromPatchYml(ymlText: string): WindowsPaths | null {
  if (typeof ymlText !== 'string' || !ymlText.trim()) return null
  const lines = ymlText.split(/\r?\n/)
  let blockIndent: number | null = null
  const found: Record<string, string> = {}
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = rawLine.length - rawLine.trimStart().length
    if (blockIndent === null) {
      if (/^windowsPaths\s*:\s*$/.test(trimmed)) blockIndent = indent
      continue
    }
    if (indent <= blockIndent) break
    const match = trimmed.match(/^(python|worker|ble|ffmpeg)\s*:\s*(.+)$/)
    if (!match) continue
    const key = match[1]
    let value = match[2].trim()
    const doubleQuoted = value.match(/^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/)
    const singleQuoted = doubleQuoted ? null : value.match(/^'((?:[^']|'')*)'(?:\s+#.*)?$/)
    if (doubleQuoted) {
      value = doubleQuoted[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"')
    } else if (singleQuoted) {
      value = singleQuoted[1].replace(/''/g, "'")
    } else {
      const commentIdx = value.indexOf(' #')
      if (commentIdx >= 0) value = value.slice(0, commentIdx).trim()
    }
    found[key] = value
  }
  if (!['python', 'worker', 'ble', 'ffmpeg'].every(k => typeof found[k] === 'string' && found[k].length > 0)) {
    return null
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
    '- 如果 pocket_status 显示未连接（ble="disconnected" / rtmp="stopped"），先调用 pocket_console 获取本机浏览器控制台链接，请用户在浏览器中扫描并连接 Pocket 3（不要在终端轮询或伪造连接）。',
    '- 隐私暂停开启后画面工具会被宿主拦截，如需操作者恢复请在控制台点击恢复。',
  ].join('\n')
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
}

function requestKey(id: string | number): string {
  return `${typeof id}:${String(id)}`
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
  }, resolveSession)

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

  const inFlight = new Map<string, { controller: AbortController; cancelledByClient: boolean }>()

  function listTools(): McpToolDescriptor[] {
    return [...toolMap.values()].map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: t.parameters,
    }))
  }

  function cancelAll() {
    for (const entry of inFlight.values()) {
      entry.controller.abort(new Error('MCP server shutting down'))
    }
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

    if (method === 'notifications/initialized') return null
    if (method === 'notifications/cancelled') {
      const targetId = params.requestId
      if (typeof targetId === 'string' || typeof targetId === 'number') {
        const entry = inFlight.get(requestKey(targetId))
        if (entry) {
          entry.cancelledByClient = true
          entry.controller.abort(new Error(typeof params.reason === 'string' ? params.reason : 'Cancelled by client'))
        }
      }
      return null
    }

    // Notifications without an id never produce a JSON-RPC response.
    if (!hasId) return null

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
      const controller = new AbortController()
      const trackKey = id !== null ? requestKey(id) : null
      const entry = { controller, cancelledByClient: false }
      if (trackKey !== null) inFlight.set(trackKey, entry)
      try {
        const result = await tool.execute(args, { signal: controller.signal, agent: { id: sessionId } })
        if (entry.cancelledByClient) return null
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
              data: toBase64(bytes),
              mimeType: ref.mediaType || 'image/jpeg',
            })
          }
        }
        return ok(id, { content, isError: false })
      } catch (error) {
        if (entry.cancelledByClient) return null
        const message = error instanceof Error ? error.message : String(error)
        return ok(id, {
          content: [{ type: 'text', text: message || 'Tool execution failed.' }],
          isError: true,
        })
      } finally {
        if (trackKey !== null && inFlight.get(trackKey) === entry) inFlight.delete(trackKey)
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

/** Connect a Pocket MCP server to newline-delimited stdio streams (concurrent requests supported). */
export function serveMcpStdio(
  server: ReturnType<typeof createPocketMcpServer>,
  input: Readable,
  output: Writable,
  onDiagnostic?: (line: string) => void,
) {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let closed = false
  const pending = new Set<Promise<void>>()

  function writeLine(text: string) {
    if (closed || output.destroyed || output.writableEnded) return
    output.write(text + '\n')
  }

  function dispatchLine(line: string) {
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      writeLine(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Message too large' } }))
      return
    }
    const task = server.handleLine(line).then(
      reply => { if (reply !== null) writeLine(reply) },
      err => { onDiagnostic?.('[openpocket-mcp] dispatch error: ' + (err instanceof Error ? err.message : String(err))) },
    ).finally(() => { pending.delete(task) })
    pending.add(task)
  }

  let finishResolve!: () => void
  const done = new Promise<void>(resolve => { finishResolve = resolve })

  const onData = (chunk: Buffer | string) => {
    if (closed) return
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let nl: number
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      dispatchLine(line)
    }
    if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) {
      buffer = ''
      writeLine(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Line buffer overflow' } }))
    }
  }

  let finishing = false
  let endedNormally = false
  const finish = (abrupt = false) => {
    if (closed || finishing) return
    finishing = true
    input.off('data', onData)
    if (abrupt) {
      closed = true
      buffer = ''
      server.cancelAll()
      finishResolve()
      return
    }
    const tail = buffer + decoder.end()
    buffer = ''
    if (tail.trim()) dispatchLine(tail)
    void Promise.allSettled([...pending]).then(() => {
      closed = true
      finishResolve()
    })
  }

  input.on('data', onData)
  input.once('end', () => { endedNormally = true; finish(false) })
  input.once('close', () => finish(!endedNormally))
  input.once('error', () => finish(true))
  output.once('error', () => {
    if (closed) return
    closed = true
    input.off('data', onData)
    server.cancelAll()
    finishResolve()
  })

  return {
    done,
    close() {
      if (closed) return
      closed = true
      input.off('data', onData)
      server.cancelAll()
      finishResolve()
    },
  }
}
