import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { Duplex, PassThrough, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { createPocketHost, mockBridge } from '../lib/index.js'
import {
  createMemoryAttachmentStore,
  createPocketMcpServer,
  extractWindowsPathsFromPatchYml,
  parseJpegDimensions,
  serveMcpStdio,
} from '../lib/mcp.js'
import {
  parseMcpCliArgs,
  pumpStreamsToBroker,
  startPocketUseBroker,
  startPocketUseMcp,
  tryConnectBrokerSocket,
} from '../bin/pocket-use-mcp.mjs'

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
    const cleanup = () => {
      output.off('data', onData)
      output.off('end', onEnd)
      output.off('close', onEnd)
    }
    const onEnd = () => {
      cleanup()
      reject(new Error('MCP output stream closed before JSON-RPC response'))
    }
    const onData = chunk => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl >= 0) {
        cleanup()
        resolve(JSON.parse(buf.slice(0, nl)))
      }
    }
    output.on('data', onData)
    output.once('end', onEnd)
    output.once('close', onEnd)
    input.write(JSON.stringify(message) + '\n', err => { if (err) { cleanup(); reject(err) } })
  })
}

test('parseJpegDimensions extracts SOF0 size and falls back safely on synthetic bytes', () => {
  assert.deepEqual(parseJpegDimensions(makeSampleJpeg(1280, 720)), { width: 1280, height: 720 })
  assert.deepEqual(parseJpegDimensions(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)), { width: 640, height: 360 })
})

test('extractWindowsPathsFromPatchYml parses DSH cordis.patch.yml windowsPaths cleanly', () => {
  const sample = [
    'plugins:',
    '  dsh-pocket-use:',
    '    sessionScope: shared',
    '    windowsPaths:',
    '      python: "C:\\\\Profiles\\\\alice\\\\Python312\\\\python.exe"',
    "      worker: 'C:\\Profiles\\alice\\PocketUse\\worker.py'",
    '      ble: C:\\Profiles\\alice\\PocketUse\\PocketUseBLE.exe',
    '      ffmpeg: C:\\Profiles\\alice\\ffmpeg.exe # trailing comment',
    '  other-plugin:',
    '    foo: bar',
  ].join('\n')
  const parsed = extractWindowsPathsFromPatchYml(sample)
  assert.deepEqual(parsed, {
    python: 'C:\\Profiles\\alice\\Python312\\python.exe',
    worker: 'C:\\Profiles\\alice\\PocketUse\\worker.py',
    ble: 'C:\\Profiles\\alice\\PocketUse\\PocketUseBLE.exe',
    ffmpeg: 'C:\\Profiles\\alice\\ffmpeg.exe',
  })
  assert.equal(extractWindowsPathsFromPatchYml('plugins:\n  dsh-pocket-use:\n    sessionScope: shared\n'), null)
  assert.equal(extractWindowsPathsFromPatchYml('windowsPaths:\n  python: \\\\unc\\bad.exe\n  worker: C:\\a\\worker.py\n  ble: C:\\a\\b.exe\n  ffmpeg: C:\\a\\f.exe\n'), null)
})

test('MCP stdio server handles handshake, 16 tools, live JPEG pocket_look, privacy pause, and cancellation', async () => {
  const attachments = createMemoryAttachmentStore(8)
  const mock = mockBridge('mock')
  const host = createPocketHost({
    attachments,
    pocketUsePlatform: {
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
    assert.equal(init.result.serverInfo.name, 'pocket-use-mcp')
    assert.ok(init.result.instructions.includes('DJI Osmo Pocket 3'))
    assert.ok(init.result.instructions.includes('pocket_console'))

    // Notification produces no reply
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')

    // 2. Ping & tools/list
    const ping = await rpcRoundTrip(input, output, { jsonrpc: '2.0', id: 2, method: 'ping' })
    assert.deepEqual(ping.result, {})

    const listed = await rpcRoundTrip(input, output, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
    const toolNames = listed.result.tools.map(t => t.name)
    assert.equal(toolNames.length, 16)
    for (const expected of [
      'pocket_console', 'pocket_status', 'pocket_look', 'pocket_zoom', 'pocket_move_gimbal',
      'pocket_recenter', 'pocket_gimbal_settings', 'pocket_camera_control', 'pocket_track_subject',
      'pocket_compare_frames', 'pocket_privacy_pause', 'pocket_stop_gimbal', 'pocket_gimbal_path',
      'pocket_reconnect', 'pocket_diagnostics', 'pocket_fetch_media',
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

test('late stdout failures after EOF or explicit shutdown are handled', async () => {
  for (const force of [false, true]) {
    const input = new PassThrough()
    let fail
    const output = new Writable({ write(_data, _encoding, callback) { fail = callback } })
    const stdio = serveMcpStdio(createPocketMcpServer({ session: () => undefined }), input, output)
    input.end(line({ jsonrpc: '2.0', id: 1, method: 'ping' }))
    await new Promise(resolve => setImmediate(resolve))
    if (force) stdio.close()
    const closed = new Promise(resolve => output.once('close', resolve))
    fail(new Error('pipe closed'))
    await Promise.all([closed, stdio.done])
    assert.equal(output.listenerCount('error'), 0)
  }
})

test('pocket-use-mcp CLI parses flags cleanly and spawns end-to-end over stdio with clean stdout', async () => {
  assert.deepEqual(parseMcpCliArgs(['--helper', '/Applications/PocketUse.app/Contents/MacOS/pocket-use-mac', '--open']), {
    helperPath: '/Applications/PocketUse.app/Contents/MacOS/pocket-use-mac',
    windowsPathsFile: undefined,
    windowsPaths: undefined,
    consoleStateFile: undefined,
    openBrowser: true,
    noConsole: false,
    codexSidebar: false,
    help: false,
  })
  assert.equal(
    parseMcpCliArgs(['--console-state-file', '/tmp/pocket-use-console.json']).consoleStateFile,
    '/tmp/pocket-use-console.json',
  )
  assert.throws(() => parseMcpCliArgs(['--console-state-file', 'relative/console.json']))
  assert.throws(() => parseMcpCliArgs(['--helper', 'relative/path']))

  const rt = await startPocketUseMcp({ noConsole: true }, { log: () => {} })
  try {
    const res = await rt.server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.equal(res.result.tools.length, 16)
    const diag = await rt.server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'pocket_diagnostics', arguments: { limit: 5 } } })
    assert.equal(diag.result.isError, false)
    const diagBody = JSON.parse(diag.result.content[0].text)
    assert.equal(Object.hasOwn(diagBody, 'pid'), false)
    const rec = await rt.server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'pocket_reconnect', arguments: {} } })
    assert.equal(rec.result.isError, false)
    assert.equal(JSON.parse(rec.result.content[0].text).code, 'RECONNECT_UNAVAILABLE')
  } finally {
    await rt.close()
  }

  const binPath = fileURLToPath(new URL('../bin/pocket-use-mcp.mjs', import.meta.url))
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
  assert.equal(lines[0].result.serverInfo.name, 'pocket-use-mcp')
  assert.equal(JSON.parse(lines[1].result.content[0].text).dsh, 'registered')
  assert.equal(JSON.parse(lines[2].result.content[0].text).url, null)
})

test('MCP CLI exits after EOF even if the parent never drains its output pipe', async t => {
  const bin = fileURLToPath(new URL('../bin/pocket-use-mcp.mjs', import.meta.url))
  const child = spawn(process.execPath, [bin, '--no-console'], { stdio: ['pipe', 'pipe', 'ignore'] })
  const timeout = setTimeout(() => child.kill('SIGKILL'), 5000)
  t.after(() => { clearTimeout(timeout); child.stdout.destroy() })
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  child.stdin.end(Array.from({length:32}, (_, id) => line({jsonrpc:'2.0', id, method:'tools/list'})).join(''))
  assert.equal(await exited, 0)
})

test('extractWindowsPathsFromPatchYml handles quoted paths with trailing comments and abrupt stdin close cancels in-flight calls', async () => {
  const yml = [
    'plugins:',
    '  pocket-use:',
    '    windowsPaths:',
    '      python: "C:\\\\Python312\\\\python.exe" # inline comment',
    "      worker: 'C:\\Bridge\\worker.py' # single-quoted comment",
    '      ble: "C:\\\\Bridge\\\\PocketUseBLE.exe"',
    '      ffmpeg: C:\\ffmpeg\\ffmpeg.exe # bare comment',
  ].join('\n')
  assert.deepEqual(extractWindowsPathsFromPatchYml(yml), {
    python: 'C:\\Python312\\python.exe',
    worker: 'C:\\Bridge\\worker.py',
    ble: 'C:\\Bridge\\PocketUseBLE.exe',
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

const toolCall = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
const patrol = id => toolCall(id, 'pocket_gimbal_path', { presets: ['A', 'B'] })
const line = message => JSON.stringify(message) + '\n'
const tick = () => new Promise(resolve => setImmediate(resolve))

test('MCP selects exactly one scoped Windows config and rejects mixed, duplicate or nested values', () => {
  const paths = ['windowsPaths:', '  python: C:/p.exe', '  worker: C:/worker.py', '  ble: C:/b.exe', '  ffmpeg: C:/f.exe']
  const plugin = name => ['  ' + name + ':', ...paths.map(s => '    ' + s)].join('\n')
  const a = plugin('other').replace('C:/worker.py', 'C:/other/worker.py')
  const b = plugin('dsh-pocket-use')
  const pick = (...rows) => extractWindowsPathsFromPatchYml(['plugins:', ...rows].join('\n'))
  assert.equal(pick(a, b).worker, 'C:/worker.py')
  assert.equal(pick(a), null)
  assert.equal(pick(b, b), null)
  assert.equal(pick(b, '      python: C:/other.exe'), null)
  assert.equal(pick(b, ...paths.map(s => '    ' + s)), null)
  assert.equal(pick(b.replace('  python:', '  extra:\n        python:')), null)
  const cordis = [
    '- insert:',
    '    - id: first',
    '      name: other',
    '      config:',
    ...paths.map(s => '        ' + s.replace('C:/worker.py', 'C:/other/worker.py')),
    '    - id: second',
    '      name: dsh-pocket-use',
    '      config:',
    '        sessionScope: shared',
    ...paths.map(s => '        ' + s),
  ].join('\n')
  assert.equal(extractWindowsPathsFromPatchYml(cordis).worker, 'C:/worker.py')
  assert.equal(extractWindowsPathsFromPatchYml(cordis + '\n' + cordis), null)
  const topLevelList = [
    '- id: other-plugin',
    '  config:',
    ...paths.map(s => '    ' + s.replace('C:/worker.py', 'C:/other/worker.py')),
    '- id: dsh-pocket-use',
    '  config:',
    ...paths.map(s => '    ' + s),
  ].join('\n')
  assert.equal(extractWindowsPathsFromPatchYml(topLevelList).worker, 'C:/worker.py')
  assert.equal(extractWindowsPathsFromPatchYml(topLevelList + '\n- id: dsh-pocket-use\n  config:\n' + paths.map(s => '    ' + s).join('\n')), null)
  const mismatchedName = [
    '- id: dsh-pocket-use',
    '  name: other-plugin',
    '  config:',
    ...paths.map(s => '    ' + s),
  ].join('\n')
  assert.equal(extractWindowsPathsFromPatchYml(mismatchedName), null)
})

test('MCP exposes the local control URL on request and never logs it, even if browser launch fails', async () => {
  const messages = []
  const url = 'http://127.0.0.1:39991/p/' + 'a'.repeat(64) + '/'
  const runtime = await startPocketUseMcp({ openBrowser: true }, {
    log: message => messages.push(message),
    createConsole: async () => ({ url, async close() {} }),
    openBrowser: async () => { throw Error(url) },
  })
  try {
    const result = await runtime.server.handleMessage(toolCall(1, 'pocket_console'))
    assert.equal(JSON.parse(result.result.content[0].text).url, url)
    assert.ok(messages.some(s => s.includes('pocket_console')))
    assert.ok(messages.every(s => !s.includes(url)))
  } finally { await runtime.close() }
})

test('MCP EOF cancels active motion without dispatching a partial tail, stdout closure also cancels', async () => {
  for (const end of ['end', 'output']) {
    const signals = []
    const server = createPocketMcpServer({ session: {
      runGimbalPath: (_, signal) => new Promise((_, reject) => {
        signals.push(signal)
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }),
    } })
    const input = new PassThrough(), output = new PassThrough()
    const stdio = serveMcpStdio(server, input, output)
    input.write(line(patrol(1)))
    await tick()
    assert.equal(signals[0].aborted, false)
    if (end === 'end') input.end(JSON.stringify(patrol(2)))
    else output.destroy()
    await stdio.done
    assert.equal(signals.length, 1)
    assert.equal(signals[0].aborted, true)
    assert.equal(output.readableLength, 0)
    input.destroy()
    output.destroy()
  }
})

test('MCP caps outstanding calls, preserves cancellation ownership and reserves capacity for stopping', async () => {
  const signals = []
  let stopped = false
  const server = createPocketMcpServer({ session: {
    runGimbalPath: (_, signal) => new Promise((_, reject) => {
      signals.push(signal)
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
    async stopGimbal() { stopped = true; return {} },
  } })
  const tasks = Array.from({ length: 8 }, (_, id) => server.handleMessage(patrol(id)))
  try {
    for (const id of [0, null, 1.5, false, {}]) {
      assert.equal((await server.handleMessage(patrol(id))).error.code, -32600)
    }
    assert.equal((await server.handleMessage(patrol(9))).error.code, -32000)
    assert.equal(signals.length, 8)
    await server.handleMessage(toolCall('stop', 'pocket_stop_gimbal'))
    assert.equal(stopped, true)
    await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 0 } })
    assert.equal(signals[0].aborted, true)
    assert.equal(signals[1].aborted, false)
  } finally {
    server.cancelAll()
    assert.ok((await Promise.all(tasks)).every(response => response === null))
  }
})

test('MCP discards an oversized line through its newline, then reassembles split UTF-8', async () => {
  const input = new PassThrough(), output = new PassThrough()
  const replies = []
  output.on('data', chunk => replies.push(JSON.parse(chunk)))
  const server = createPocketMcpServer({ session: () => undefined })
  const stdio = serveMcpStdio(server, input, output)
  const ping = id => line({ jsonrpc: '2.0', id, method: 'ping' })
  input.write(Buffer.alloc(4 * 1024 * 1024 + 1, 32))
  input.write(ping('discarded'))
  const bytes = Buffer.from(ping('你好'))
  const split = bytes.indexOf('你') + 1
  input.write(bytes.subarray(0, split))
  input.end(bytes.subarray(split))
  await stdio.done
  assert.deepEqual(replies.map(r => r.error?.code ?? r.id), [-32600, '你好'])
})

test('MCP waits for drain in order and cancels work even when stdout is blocked', async () => {
  const input = new PassThrough()
  const written = []
  let flushNext
  const output = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      written.push(String(chunk))
      flushNext = callback
    },
  })
  let signal
  const server = createPocketMcpServer({ session: {
    runGimbalPath: (_, s) => new Promise((_, reject) => {
      signal = s
      s.addEventListener('abort', () => reject(s.reason), { once: true })
    }),
  } })
  const stdio = serveMcpStdio(server, input, output)
  input.write(line(patrol('motion')))
  for (const id of [1, 2, 3]) input.write(line({ jsonrpc: '2.0', method: 'ping', id }))
  await tick()
  assert.equal(output.writableNeedDrain, true)
  assert.equal(written.length, 1)
  input.write(line({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'motion' } }))
  await tick()
  assert.equal(signal.aborted, true)
  assert.equal(written.length, 1)
  for (const id of [1, 2, 3]) {
    assert.equal(JSON.parse(written[id - 1]).id, id)
    const release = flushNext
    flushNext = undefined
    release()
    await tick()
  }
  input.end()
  await stdio.done
  assert.equal(written.length, 3)
})

test('MCP closes stalled or saturated transports without waiting on an uncooperative caller', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const mode of ['eof', 'saturated', 'blocked']) {
    const input = new PassThrough(), output = new PassThrough({ highWaterMark: 1 })
    let signal
    const server = createPocketMcpServer({ session: {
      runGimbalPath: (_, s) => { signal = s; return new Promise(() => {}) },
    } })
    const stdio = serveMcpStdio(server, input, output)
    input.write(line(patrol('motion')))
    await tick()
    assert.equal(signal.aborted, false)
    if (mode === 'eof') {
      input.end()
      await tick()
      assert.equal(signal.aborted, true)
      t.mock.timers.tick(250)
    } else {
      for (let i = 0; i < 70; i++) {
        input.write(line({ jsonrpc: '2.0', method: 'ping', id: i }))
        if (mode === 'blocked') await tick()
      }
    }
    await stdio.done
    assert.equal(signal.aborted, true)
    assert.equal(input.listenerCount('data'), 0)
    assert.equal(output.listenerCount('drain'), 0)
    input.destroy()
    output.destroy()
  }
})

test('multiple concurrent MCP conversations share one broker console, isolate cancellations, preserve console-state-file across exits, and auto-shutdown when idle', async t => {
  const { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } = await import('node:fs')
  const { Duplex } = await import('node:stream')
  const { join } = await import('node:path')
  const runtimeDir = mkdtempSync('/tmp/pocket-use-broker-test-')
  const leaseFile = join(runtimeDir, 'broker-lease.json')
  const stateFile = join(runtimeDir, 'antigravity-console.json')
  t.after(() => { try { rmSync(runtimeDir, { recursive: true, force: true }) } catch {} })

  // In-memory half-open duplex socket pair so offline sandboxes without outbound TCP still test the full broker wire protocol.
  function createMemorySocketPair() {
    let peerA, peerB
    function makeSide(getPeer) {
      const d = new Duplex({
        allowHalfOpen: true,
        read() {},
        write(chunk, _enc, cb) {
          const peer = getPeer()
          if (peer && !peer.destroyed) peer.push(Buffer.from(chunk))
          cb()
        },
        final(cb) {
          const peer = getPeer()
          if (peer && !peer.destroyed) peer.push(null)
          cb()
        },
        destroy(err, cb) {
          const peer = getPeer()
          if (peer && !peer.destroyed) setImmediate(() => peer.destroy())
          cb(err)
        },
      })
      d.setNoDelay = () => {}
      return d
    }
    peerA = makeSide(() => peerB)
    peerB = makeSide(() => peerA)
    return [peerA, peerB]
  }

  let acceptServerSocket
  let ipcClosed = false
  const consoleUrl = 'http://127.0.0.1:45123/p/' + 'b'.repeat(64) + '/'
  let consoleCloseCount = 0

  const broker = await startPocketUseBroker({
    leaseFile,
    idleMs: 120,
  }, {
    log: () => {},
    createConsole: async () => ({ url: consoleUrl, async close() { consoleCloseCount++ } }),
    listenIpc: async onSocket => {
      acceptServerSocket = onSocket
      const keepAlive = setInterval(() => {}, 1000)
      return {
        port: 45124,
        async close() {
          clearInterval(keepAlive)
          ipcClosed = true
          acceptServerSocket = undefined
        },
      }
    },
  })
  t.after(() => broker.close())

  function memoryConnect() {
    const [clientSock, serverSock] = createMemorySocketPair()
    setImmediate(() => {
      if (!acceptServerSocket || ipcClosed) {
        clientSock.destroy(new Error('ECONNREFUSED'))
        return
      }
      acceptServerSocket(serverSock)
      clientSock.emit('connect')
    })
    return clientSock
  }

  // Reject unauthenticated connections without touching stateFile.
  await assert.rejects(
    tryConnectBrokerSocket({ ...broker.lease, secret: '0'.repeat(64) }, { consoleStateFile: stateFile }, memoryConnect),
  )
  assert.equal(existsSync(stateFile), false)

  async function openClientSession() {
    const conn = await tryConnectBrokerSocket(broker.lease, { consoleStateFile: stateFile }, memoryConnect)
    const clientIn = new PassThrough()
    const clientOut = new PassThrough()
    const done = pumpStreamsToBroker(clientIn, clientOut, conn.socket, conn.leftover)
    return { clientIn, clientOut, done }
  }

  // Spawn 3 concurrent conversation sessions against the single broker.
  const [c1, c2, c3] = await Promise.all([openClientSession(), openClientSession(), openClientSession()])
  assert.equal(broker.activeClientCount(), 3)

  const [r1, r2, r3] = await Promise.all([c1, c2, c3].map(async (c, idx) => {
    await rpcRoundTrip(c.clientIn, c.clientOut, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    const res = await rpcRoundTrip(c.clientIn, c.clientOut, { jsonrpc: '2.0', id: 10 + idx, method: 'tools/call', params: { name: 'pocket_console', arguments: {} } })
    return JSON.parse(res.result.content[0].text)
  }))

  assert.equal(r1.url, consoleUrl)
  assert.equal(r2.url, consoleUrl)
  assert.equal(r3.url, consoleUrl)
  assert.equal(existsSync(stateFile), true)
  const stateBefore = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(stateBefore.url, consoleUrl)
  assert.equal(stateBefore.pid, process.pid)

  // Closing conversations 1 and 2 must NOT delete antigravity-console.json or close the shared console!
  c1.clientIn.end()
  c2.clientIn.end()
  await Promise.all([c1.done, c2.done])
  assert.equal(broker.activeClientCount(), 1)
  assert.equal(consoleCloseCount, 0)
  assert.equal(existsSync(stateFile), true)
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).url, consoleUrl)

  // Conversation 3 continues operating normally with overlapping request IDs.
  const ping3 = await rpcRoundTrip(c3.clientIn, c3.clientOut, { jsonrpc: '2.0', id: 1, method: 'ping' })
  assert.deepEqual(ping3.result, {})

  // Closing the final conversation triggers idle auto-shutdown and cleans up both leaseFile and stateFile.
  c3.clientIn.end()
  await c3.done
  await broker.done
  assert.equal(consoleCloseCount, 1)
  assert.equal(existsSync(leaseFile), false)
  assert.equal(existsSync(stateFile), false)

  // Also verify fallback safety: an isolated/fallback idle MCP instance never clobbers a live owner's console-state-file.
  const protectedState = join(runtimeDir, 'protected-console.json')
  const foreignUrl = 'http://127.0.0.1:49999/p/' + 'f'.repeat(64) + '/'
  // Simulate another live PID (parent pid is guaranteed alive and !== our fake or real pid check when using ppid).
  const liveOtherPid = process.ppid > 1 ? process.ppid : 1
  writeFileSync(protectedState, JSON.stringify({ url: foreignUrl, pid: liveOtherPid, startedAt: '2026-01-01T00:00:00Z' }) + '\n')
  const fallbackRt = await startPocketUseMcp({ consoleStateFile: protectedState }, {
    log: () => {},
    createConsole: async () => ({ url: 'http://127.0.0.1:48888/p/' + 'e'.repeat(64) + '/', async close() {} }),
  })
  try {
    assert.equal(JSON.parse(readFileSync(protectedState, 'utf8')).url, foreignUrl, 'idle fallback instance must not clobber live console-state-file')
  } finally {
    await fallbackRt.close()
  }
  assert.equal(existsSync(protectedState), true, 'closing non-owning fallback instance must not delete live owner state file')

  // When OS loopback connect() is permitted (normal desktop / CI outside deny-network Seatbelt),
  // also verify three real spawned CLI processes share one detached daemon PID and console URL.
  const canConnectLoopback = await new Promise(resolve => {
    import('node:net').then(({ createServer, connect }) => {
      const srv = createServer(s => s.end())
      srv.on('error', () => resolve(false))
      srv.listen(0, '127.0.0.1', () => {
        const port = srv.address().port
        const cli = connect({ host: '127.0.0.1', port })
        cli.once('connect', () => { cli.end(); srv.close(() => resolve(true)) })
        cli.once('error', () => { cli.destroy(); srv.close(() => resolve(false)) })
      })
    })
  })
  if ((process.platform === 'darwin' || process.platform === 'win32') && canConnectLoopback) {
    const cliDir = mkdtempSync('/tmp/pocket-use-cli-broker-')
    const cliState = join(cliDir, 'antigravity-console.json')
    t.after(() => { try { rmSync(cliDir, { recursive: true, force: true }) } catch {} })
    const binPath = fileURLToPath(new URL('../bin/pocket-use-mcp.mjs', import.meta.url))
    const env = { ...process.env, POCKET_USE_RUNTIME_DIR: cliDir, POCKET_USE_DAEMON_IDLE_MS: '250' }
    const procs = [0, 1, 2].map(() => spawn(process.execPath, [binPath, '--console-state-file', cliState], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    }))
    t.after(() => { for (const p of procs) { try { p.kill() } catch {} } })
    const urls = await Promise.all(procs.map(async (p, idx) => {
      await rpcRoundTrip(p.stdin, p.stdout, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
      const res = await rpcRoundTrip(p.stdin, p.stdout, { jsonrpc: '2.0', id: 20 + idx, method: 'tools/call', params: { name: 'pocket_console', arguments: {} } })
      return JSON.parse(res.result.content[0].text).url
    }))
    assert.ok(typeof urls[0] === 'string' && urls[0].startsWith('http://127.0.0.1:'))
    assert.equal(urls[1], urls[0])
    assert.equal(urls[2], urls[0])
    await Promise.all([procs[0], procs[1]].map(p => new Promise(r => { p.once('close', r); p.stdin.end() })))
    assert.equal(JSON.parse(readFileSync(cliState, 'utf8')).url, urls[0])
    await new Promise(r => { procs[2].once('close', r); procs[2].stdin.end() })
    const deadline = Date.now() + 5000
    while (existsSync(cliState) && Date.now() < deadline) await new Promise(r => setTimeout(r, 40))
    assert.equal(existsSync(cliState), false)
  }
})

function memoryBrokerTransport() {
  let accept
  function pair() {
    let a, b
    const side = peer => {
      const d = new Duplex({
        allowHalfOpen: true,
        read() {},
        write(chunk, _e, cb) { const p = peer(); if (p && !p.destroyed) p.push(Buffer.from(chunk)); cb() },
        final(cb) { const p = peer(); if (p && !p.destroyed) p.push(null); cb() },
        destroy(err, cb) { const p = peer(); if (p && !p.destroyed) setImmediate(() => p.destroy()); cb(err) },
      })
      d.setNoDelay = () => {}
      return d
    }
    a = side(() => b); b = side(() => a)
    return [a, b]
  }
  return {
    listenIpc: async onSocket => {
      accept = onSocket
      const keepAlive = setInterval(() => {}, 1000)
      return {
        port: 45200,
        async close() {
          clearInterval(keepAlive)
          accept = undefined
        },
      }
    },
    connect() {
      const [client, server] = pair()
      setImmediate(() => {
        if (!accept) { client.destroy(new Error('ECONNREFUSED')); return }
        accept(server)
        client.emit('connect')
      })
      return client
    },
  }
}

test('one broker serves Codex and URL hosts together, isolating privacy requesters and lazily opening the loopback console', async t => {
  const net = memoryBrokerTransport()
  const lateUrl = 'http://127.0.0.1:45201/p/' + 'c'.repeat(64) + '/'
  let listens = 0
  const embeddedConsole = () => {
    let url = ''
    return { get url() { return url }, async ensureListener() { listens++; url = lateUrl; return url }, async close() {} }
  }
  const broker = await startPocketUseBroker({ codexSidebar: true, idleMs: 60000 }, {
    log: () => {}, listenIpc: net.listenIpc, createConsole: async () => embeddedConsole(),
  })
  t.after(() => broker.close())
  assert.equal(broker.runtime.embedded, true)
  assert.equal(broker.runtime.consoleUrl, null, 'a Codex-first broker opens no HTTP listener')

  async function session(options) {
    const conn = await tryConnectBrokerSocket(broker.lease, options, net.connect)
    const input = new PassThrough(), output = new PassThrough()
    const done = pumpStreamsToBroker(input, output, conn.socket, conn.leftover)
    return { input, output, done }
  }
  const codex = await session({ codexSidebar: true })
  const codexTools = (await rpcRoundTrip(codex.input, codex.output, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools
  assert.ok(codexTools.some(tool => tool.name === 'pocket_panel_request'))
  assert.equal(listens, 0)

  // A URL host joins while Codex is attached: no restart, the listener opens on demand.
  const agy = await session({})
  assert.equal(listens, 1)
  const agyTools = (await rpcRoundTrip(agy.input, agy.output, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools
  assert.equal(agyTools.some(tool => tool.name === 'pocket_panel_request'), false)
  const info = await rpcRoundTrip(agy.input, agy.output, toolCall(2, 'pocket_console'))
  assert.equal(JSON.parse(info.result.content[0].text).url, lateUrl)
  assert.equal(broker.activeClientCount(), 2)

  // Every conversation is its own requester, so one cannot lift another's AI privacy pause.
  const seen = []
  broker.runtime.host.session = id => { seen.push(id); return undefined }
  await rpcRoundTrip(codex.input, codex.output, toolCall(3, 'pocket_status'))
  await rpcRoundTrip(agy.input, agy.output, toolCall(3, 'pocket_status'))
  assert.equal(new Set(seen).size, 2)
  assert.ok(seen.every(id => /^mcp-\d+$/.test(id)))

  codex.input.end(); agy.input.end()
  await Promise.all([codex.done, agy.done])
})

test('a stopping broker holds the spawn lock until the camera is released, then frees it', async t => {
  const { mkdtempSync, readFileSync, existsSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = mkdtempSync('/tmp/pocket-use-broker-lock-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const leaseFile = join(dir, 'b.json'), lockFile = join(dir, 'b.lock')
  const release = Promise.withResolvers()
  const net = memoryBrokerTransport()
  const broker = await startPocketUseBroker({ leaseFile, lockFile, idleMs: 60000 }, {
    log: () => {}, listenIpc: net.listenIpc,
    createConsole: async () => ({ url: 'http://127.0.0.1:45210/p/' + 'd'.repeat(64) + '/', async close() { await release.promise } }),
  })
  assert.equal(existsSync(leaseFile), true)
  const closing = broker.close()
  assert.equal(existsSync(leaseFile), false, 'new clients stop connecting to a stopping broker')
  const held = JSON.parse(readFileSync(lockFile, 'utf8'))
  assert.equal(held.pid, process.pid)
  assert.equal(held.shutdown, true)
  release.resolve()
  await closing
  assert.equal(existsSync(lockFile), false)
})

test('an idle Codex-only broker restarts for a URL host instead of serving it without local stream features', async t => {
  const net = memoryBrokerTransport()
  const broker = await startPocketUseBroker({ codexSidebar: true, idleMs: 60000 }, {
    log: () => {}, listenIpc: net.listenIpc,
    createConsole: async () => ({ url: '', async ensureListener() { throw Error('unexpected') }, async close() {} }),
  })
  t.after(() => broker.close())
  assert.deepEqual(await tryConnectBrokerSocket(broker.lease, {}, net.connect), { upgrade: true })
  await broker.done
})
