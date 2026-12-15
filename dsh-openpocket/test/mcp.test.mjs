import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { createPocketHost, mockBridge } from '../lib/index.js'
import {
  createMemoryAttachmentStore,
  createPocketMcpServer,
  extractWindowsPathsFromPatchYml,
  parseJpegDimensions,
  serveMcpStdio,
} from '../lib/mcp.js'
import { parseMcpCliArgs, startOpenPocketMcp } from '../bin/openpocket-mcp.mjs'

function makeSampleJpeg(width = 320, height = 180) {
  // Minimal valid JPEG SOI + SOF0 marker header + EOI so parseJpegDimensions reads real width/height.
  const sof = Uint8Array.of(
    0xff, 0xd8, // SOI
    0xff, 0xc0, 0x00, 0x0b, // SOF0, length 11
    0x08, // 8-bit precision
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00, // 1 component
    0xff, 0xd9, // EOI
  )
  return sof
}

async function rpcRoundTrip(input, output, message) {
  return new Promise((resolve, reject) => {
    let buf = ''
    const onData = chunk => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl >= 0) {
        output.off('data', onData)
        resolve(JSON.parse(buf.slice(0, nl)))
      }
    }
    output.on('data', onData)
    input.write(JSON.stringify(message) + '\n', err => { if (err) reject(err) })
  })
}

test('parseJpegDimensions extracts SOF0 size and falls back safely on synthetic bytes', () => {
  assert.deepEqual(parseJpegDimensions(makeSampleJpeg(1280, 720)), { width: 1280, height: 720 })
  assert.deepEqual(parseJpegDimensions(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)), { width: 640, height: 360 })
})

test('extractWindowsPathsFromPatchYml parses DSH cordis.patch.yml windowsPaths cleanly', () => {
  const sample = [
    'plugins:',
    '  dsh-openpocket:',
    '    sessionScope: shared',
    '    windowsPaths:',
    '      python: "C:\\\\Users\\\\alice\\\\Python312\\\\python.exe"',
    "      worker: 'C:\\Users\\alice\\OpenPocket\\worker.py'",
    '      ble: C:\\Users\\alice\\OpenPocket\\OpenPocketBLE.exe',
    '      ffmpeg: C:\\Users\\alice\\ffmpeg.exe # trailing comment',
    '  other-plugin:',
    '    foo: bar',
  ].join('\n')
  const parsed = extractWindowsPathsFromPatchYml(sample)
  assert.deepEqual(parsed, {
    python: 'C:\\Users\\alice\\Python312\\python.exe',
    worker: 'C:\\Users\\alice\\OpenPocket\\worker.py',
    ble: 'C:\\Users\\alice\\OpenPocket\\OpenPocketBLE.exe',
    ffmpeg: 'C:\\Users\\alice\\ffmpeg.exe',
  })
  assert.equal(extractWindowsPathsFromPatchYml('plugins:\n  dsh-openpocket:\n    sessionScope: shared\n'), null)
  assert.equal(extractWindowsPathsFromPatchYml('windowsPaths:\n  python: \\\\unc\\bad.exe\n  worker: C:\\a\\worker.py\n  ble: C:\\a\\b.exe\n  ffmpeg: C:\\a\\f.exe\n'), null)
})

test('MCP stdio server handles handshake, 13 tools, live JPEG pocket_look, privacy pause, and cancellation', async () => {
  const attachments = createMemoryAttachmentStore(8)
  const mock = mockBridge('mock')
  const host = createPocketHost({
    attachments,
    openpocketPlatform: {
      bridge: mock.bridge,
      acceptsImages: () => true,
      resolveCredential: () => new Headers(),
    },
  }, { sessionScope: 'shared' })

  const consoleUrl = 'http://127.0.0.1:49999/p/' + 'a'.repeat(64) + '/'
  const server = createPocketMcpServer({
    session: id => host.session(id),
    attachments,
    sessionId: 'mcp',
    getConsoleInfo: () => ({
      url: consoleUrl,
      stage: host.session('mcp') ? 'connected' : 'idle',
      connected: Boolean(host.session('mcp')?.status().rtmp === 'streaming'),
      sessionScope: host.getSessionScope(),
    }),
  })

  const input = new PassThrough()
  const output = new PassThrough()
  const stdio = serveMcpStdio(server, input, output)

  try {
    // 1. Handshake
    const init = await rpcRoundTrip(input, output, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', clientInfo: { name: 'test-client', version: '0.1' }, capabilities: {} },
    })
    assert.equal(init.result.protocolVersion, '2025-06-18')
    assert.equal(init.result.serverInfo.name, 'openpocket-mcp')
    assert.ok(init.result.instructions.includes('DJI Osmo Pocket 3'))
    assert.ok(init.result.instructions.includes('pocket_console'))

    // Notification produces no reply
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')

    // 2. Ping & tools/list
    const ping = await rpcRoundTrip(input, output, { jsonrpc: '2.0', id: 2, method: 'ping' })
    assert.deepEqual(ping.result, {})

    const listed = await rpcRoundTrip(input, output, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
    const toolNames = listed.result.tools.map(t => t.name)
    assert.equal(toolNames.length, 13)
    for (const expected of [
      'pocket_console', 'pocket_status', 'pocket_look', 'pocket_zoom', 'pocket_move_gimbal',
      'pocket_recenter', 'pocket_gimbal_settings', 'pocket_camera_control', 'pocket_track_subject',
      'pocket_compare_frames', 'pocket_privacy_pause', 'pocket_stop_gimbal', 'pocket_gimbal_path',
    ]) {
      assert.ok(toolNames.includes(expected), `Missing tool ${expected}`)
    }

    // 3. Disconnected status & console URL
    const idleStatus = await rpcRoundTrip(input, output, {
      jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'pocket_status', arguments: {} },
    })
    assert.equal(idleStatus.result.isError, false)
    assert.equal(JSON.parse(idleStatus.result.content[0].text).rtmp, 'stopped')

    const consoleRes = await rpcRoundTrip(input, output, {
      jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'pocket_console', arguments: {} },
    })
    const consoleBody = JSON.parse(consoleRes.result.content[0].text)
    assert.equal(consoleBody.url, consoleUrl)
    assert.equal(consoleBody.connected, false)

    // 4. Attach a live mock camera session and call pocket_look -> returns MCP image content block
    const link = await mock.bridge.ble.connect('fixture', AbortSignal.timeout(5000))
    const media = await mock.bridge.rtmp.listen({ localAddress: '127.0.0.1', port: 1935, app: 'live', streamKey: 'pocket' }, AbortSignal.timeout(5000))
    await host.attach({ sessionId: 'mcp', execute: true, confirmRisk: true, link, media })
    const jpeg = makeSampleJpeg(1280, 720)
    mock.advance(100)
    mock.frame({ jpeg, ptsMs: 100, received: { epoch: 'mock', atMs: 100 }, captureEarliestMs: 90 })

    const look = await rpcRoundTrip(input, output, {
      jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'pocket_look', arguments: { view: 'stable' } },
    })
    assert.equal(look.result.isError, false)
    assert.equal(look.result.content.length, 2)
    assert.equal(look.result.content[0].type, 'text')
    assert.equal(look.result.content[1].type, 'image')
    assert.equal(look.result.content[1].mimeType, 'image/jpeg')
    assert.deepEqual(Buffer.from(look.result.content[1].data, 'base64'), Buffer.from(jpeg))
    // Consumed attachment should be freed immediately from memory store
    assert.equal(attachments.size(), 0)

    // 5. Privacy pause blocks pocket_look cleanly with isError=true, resume restores
    const pause = await rpcRoundTrip(input, output, {
      jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'pocket_privacy_pause', arguments: { paused: true } },
    })
    assert.equal(pause.result.isError, false)
    assert.equal(JSON.parse(pause.result.content[0].text).paused, true)

    const blockedLook = await rpcRoundTrip(input, output, {
      jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'pocket_look', arguments: {} },
    })
    assert.equal(blockedLook.result.isError, true)
    assert.ok(blockedLook.result.content[0].text.includes('隐私暂停'))

    const resume = await rpcRoundTrip(input, output, {
      jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'pocket_privacy_pause', arguments: { paused: false } },
    })
    assert.equal(resume.result.isError, false)
    assert.equal(JSON.parse(resume.result.content[0].text).paused, false)

    // 6. Error responses: parse error, unknown method, unknown tool
    input.write('{bad json\n')
    const parseErr = await new Promise(resolve => {
      output.once('data', chunk => resolve(JSON.parse(chunk.toString('utf8').trim())))
    })
    assert.equal(parseErr.error.code, -32700)

    const unknownMethod = await rpcRoundTrip(input, output, { jsonrpc: '2.0', id: 10, method: 'resources/list' })
    assert.equal(unknownMethod.error.code, -32601)

    const unknownTool = await rpcRoundTrip(input, output, {
      jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'pocket_nope', arguments: {} },
    })
    assert.equal(unknownTool.error.code, -32602)
  } finally {
    input.end()
    await stdio.done
    mock.lifecycle({ type: 'link', link: 'ble', connected: false })
    await host.dispose()
  }
})

test('MCP notifications/cancelled aborts an in-flight tool call without replying', async () => {
  let aborted = false
  const server = createPocketMcpServer({
    session: {
      epoch: 'e1',
      status: () => ({
        ble: 'connected', rtmp: 'streaming', control: 'sta', activeInputs: [],
        dsh: 'registered', modelLink: 'unknown', model: 'image', attitude: null,
        batteryPercent: 80, temperatureC: 35, overheat: false,
      }),
      look: (_view, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          aborted = true
          reject(signal.reason)
        }, { once: true })
      }),
      recenter: async () => { throw new Error('unused') },
      move: async () => { throw new Error('unused') },
    },
  })

  const input = new PassThrough()
  const output = new PassThrough()
  const replies = []
  output.on('data', chunk => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) replies.push(JSON.parse(line))
    }
  })
  const stdio = serveMcpStdio(server, input, output)

  input.write(JSON.stringify({ jsonrpc: '2.0', id: 'slow-1', method: 'tools/call', params: { name: 'pocket_look', arguments: {} } }) + '\n')
  await new Promise(r => setTimeout(r, 20))
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'slow-1', reason: 'operator stop' } }) + '\n')
  const ping = await rpcRoundTrip(input, output, { jsonrpc: '2.0', id: 'ping-2', method: 'ping' })
  assert.equal(ping.id, 'ping-2')
  assert.equal(aborted, true)
  assert.equal(replies.some(r => r.id === 'slow-1'), false)

  input.end()
  await stdio.done
})

test('openpocket-mcp CLI parses flags cleanly and spawns end-to-end over stdio with clean stdout', async () => {
  assert.deepEqual(parseMcpCliArgs(['--helper', '/Applications/OpenPocket.app/Contents/MacOS/openpocket-mac', '--open']), {
    helperPath: '/Applications/OpenPocket.app/Contents/MacOS/openpocket-mac',
    windowsPathsFile: undefined,
    windowsPaths: undefined,
    openBrowser: true,
    noConsole: false,
    help: false,
  })
  assert.throws(() => parseMcpCliArgs(['--helper', 'relative/path']))

  const rt = await startOpenPocketMcp({ noConsole: true }, { log: () => {} })
  try {
    const res = await rt.server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.equal(res.result.tools.length, 13)
  } finally {
    await rt.close()
  }

  const binPath = fileURLToPath(new URL('../bin/openpocket-mcp.mjs', import.meta.url))
  const child = spawn(process.execPath, [binPath, '--no-console'], { stdio: ['pipe', 'pipe', 'pipe'] })
  let stdoutText = ''
  child.stdout.on('data', chunk => { stdoutText += chunk.toString('utf8') })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n')
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'pocket_status', arguments: {} } }) + '\n')
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'pocket_console', arguments: {} } }) + '\n')
  child.stdin.end()

  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  assert.equal(code, 0)
  const lines = stdoutText.trim().split('\n').map(l => JSON.parse(l))
  assert.equal(lines.length, 3)
  assert.equal(lines[0].result.serverInfo.name, 'openpocket-mcp')
  assert.equal(JSON.parse(lines[1].result.content[0].text).dsh, 'registered')
  assert.equal(JSON.parse(lines[2].result.content[0].text).url, null)
})

test('extractWindowsPathsFromPatchYml handles quoted paths with trailing comments and abrupt stdin close cancels in-flight calls', async () => {
  const yml = [
    'plugins:',
    '  openpocket:',
    '    windowsPaths:',
    '      python: "C:\\\\Python312\\\\python.exe" # inline comment',
    "      worker: 'C:\\Bridge\\worker.py' # single-quoted comment",
    '      ble: "C:\\\\Bridge\\\\OpenPocketBLE.exe"',
    '      ffmpeg: C:\\ffmpeg\\ffmpeg.exe # bare comment',
  ].join('\n')
  assert.deepEqual(extractWindowsPathsFromPatchYml(yml), {
    python: 'C:\\Python312\\python.exe',
    worker: 'C:\\Bridge\\worker.py',
    ble: 'C:\\Bridge\\OpenPocketBLE.exe',
    ffmpeg: 'C:\\ffmpeg\\ffmpeg.exe',
  })

  let aborted = false
  const server = createPocketMcpServer({
    session: {
      epoch: 'e2',
      status: () => ({
        ble: 'connected', rtmp: 'streaming', control: 'sta', activeInputs: [],
        dsh: 'registered', modelLink: 'unknown', model: 'image', attitude: null,
        batteryPercent: 80, temperatureC: 35, overheat: false,
      }),
      look: (_view, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { aborted = true; reject(signal.reason) }, { once: true })
      }),
      recenter: async () => { throw new Error('unused') },
      move: async () => { throw new Error('unused') },
    },
    attachments: createMemoryAttachmentStore(4),
    sessionId: 'mcp',
  })
  const input = new PassThrough()
  const output = new PassThrough()
  const stdio = serveMcpStdio(server, input, output)
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 'hung-1', method: 'tools/call', params: { name: 'pocket_look', arguments: {} } }) + '\n')
  await new Promise(r => setTimeout(r, 20))
  // Abrupt close/destroy without normal 'end' must cancel in-flight calls and resolve done immediately.
  input.destroy()
  await stdio.done
  assert.equal(aborted, true)
})
