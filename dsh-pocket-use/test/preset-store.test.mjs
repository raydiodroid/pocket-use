import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPresetStore } from '../native/preset-store.mjs'
import { createPocketHost, mockBridge } from '../lib/index.js'
import { encodeDuml } from '../lib/duml.js'
import { registerTools } from '../lib/agent-tools.js'
import { parseDeviceControlPayload } from '../lib/panel-validate.js'
import { sanitizeDeviceTelemetry } from '../lib/panel-project.js'

const zero = { yawRelativeDeg: 0, pitchDeg: 0, rollDeg: 0 }
const s = new AbortController().signal
async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pocket-poses-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, store: createPresetStore(dir) }
}

test('named poses carry over once from the pre-rename directory without touching the old file', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pocket-poses-legacy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const current = join(root, 'pocket-use'), legacy = join(root, 'openpocket')
  await mkdir(legacy, { recursive: true })
  const old = JSON.stringify({ v: 1, presets: { B: { ...zero, label: '门口' } } }) + '\n'
  await writeFile(join(legacy, 'gimbal-presets.json'), old)
  const store = createPresetStore(current, legacy)
  assert.deepEqual(await store.load(), { B: { ...zero, label: '门口' } })
  await store.save({ B: { ...zero, label: '门口' }, C: zero })
  assert.deepEqual(Object.keys(await store.load()).sort(), ['B', 'C'])
  assert.equal(await readFile(join(legacy, 'gimbal-presets.json'), 'utf8'), old)
  // An explicit sandbox directory never looks for legacy data.
  assert.deepEqual(await createPresetStore(join(root, 'other')).load(), {})
})

test('preset files are private, atomic, serialized, and contain only pose data', async t => {
  const { dir, store } = await sandbox(t)
  assert.deepEqual(await store.load(), {})
  const first = store.save({ A: zero })
  const second = createPresetStore(dir).save({ D: { ...zero, label: ' 窗\u0000边 ', ssid: 'secret', password: 'secret', mac: 'secret' } })
  await Promise.all([first, second])
  const presets = { D: { ...zero, label: '窗边' } }
  assert.deepEqual(await store.load(), presets)
  assert.deepEqual(JSON.parse(await readFile(store.filePath)), { v: 1, presets })
  if (process.platform !== 'win32') assert.equal((await stat(store.filePath)).mode & 0o777, 0o600)
  await assert.rejects(store.save({}, AbortSignal.abort()))
  assert.deepEqual(await store.load(), presets)
  await rm(store.filePath)
  await mkdir(store.filePath)
  await assert.rejects(store.save({ A: zero }))
  assert.deepEqual(await readdir(dir), ['gimbal-presets.json'])
  await rm(store.filePath, { recursive: true })
  await store.save({ A: zero })
  assert.deepEqual(await store.load(), { A: zero })
})

test('a corrupt record never blocks mounting, invalid poses are discarded and labels cannot alias slots', async t => {
  const { store } = await sandbox(t)
  for (const doc of ['{', 'null', '{"v":2}', '{"v":1,"presets":[]}', ' '.repeat(17000)]) {
    await writeFile(store.filePath, doc)
    assert.deepEqual(await store.load(), {})
  }
  await writeFile(store.filePath, JSON.stringify({ v: 1, presets: {
    A: { ...zero, label: 'desk', savedAt: 'bad' }, B: { ...zero, label: 'desk' },
    C: { ...zero, pitchDeg: 500 }, D: { ...zero, rollDeg: '0' },
    E: { ...zero, yawRelativeDeg: 'bad' }, F: { ...zero, label: 'A' }, G: zero,
  } }).replace('"yawRelativeDeg":"bad"', '"yawRelativeDeg":1e999'))
  assert.deepEqual(await store.load(), { A: { ...zero, label: 'desk' }, B: zero, F: zero })
  await store.save({ A: { ...zero, label: '00:11:22:33:44:55' }, B: { ...zero, rollDeg: NaN } })
  assert.deepEqual(await store.load(), { A: zero })
})

async function mount(t, presetStore) {
  const m = mockBridge()
  const host = createPocketHost({
    pocketUsePlatform: { bridge: m.bridge, acceptsImages: () => true, presetStore },
    attachments: {},
  })
  const link = await m.bridge.ble.connect('fixture', s)
  const media = await m.bridge.rtmp.listen({}, s)
  await host.attach({ execute: true, confirmRisk: true, sessionId: 'test', link, media })
  const close = async () => {
    m.lifecycle({ type: 'link', link: 'rtmp', connected: false })
    await host.dispose()
  }
  t.after(close)
  const session = host.session('test')
  const tools = new Map()
  registerTools({ tools: { register(tool) { tools.set(tool.name, tool) } } }, session)
  const payload = new Uint8Array(12)
  payload[6] = 0x42
  m.notify(encodeDuml({sender:4,receiver:2,cmdSet:4,cmdId:5,seq:1,flags:0,payload}))
  return { close, session, execute: (name, args) => tools.get(name).execute(args, { signal:s }),
    preset: preset => tools.get('pocket_gimbal_settings').execute({ preset }, { signal:s }) }
}

test('saved poses survive a new host, support exact label recall, mixed patrol and atomic clear', async t => {
  const { dir, store } = await sandbox(t)
  const a = await mount(t, store)
  await Promise.all([a.preset({ action:'save', slot:'D', label:'  桌\n面 ' }),
    a.preset({ action:'save', slot:'F', label:'景'.repeat(32) })])
  const saved = a.session.status().presetPoses
  assert.equal(saved.D.label, '桌面')
  assert.equal(new Date(saved.D.savedAt).toISOString(), saved.D.savedAt)
  assert.deepEqual(saved, await store.load())
  await a.close()
  const b = await mount(t, createPresetStore(dir))
  assert.deepEqual(b.session.status().presetPoses, saved)
  for (const bad of [
    {action:'save', label:'desk'}, {action:'save', slot:'G'}, {action:'save', slot:'B', label:'桌面'},
    {action:'save', slot:'B', label:'长'.repeat(33)}, {action:'clear', slot:'B', label:'桌面'},
    {action:'goto', label:'桌'}, {action:'goto', label:'桌\u0000面'}, {action:'goto', slot:'F', label:'桌面'},
  ]) await assert.rejects(b.preset(bad))
  assert.deepEqual((await b.preset({action:'goto', label:' 桌面 '})).applied, ['preset:D=goto'])
  const patrol = await b.execute('pocket_gimbal_path', { presets:['桌面', 'F'], dwell_ms:0 })
  assert.equal(patrol.visited, 2)
  assert.equal(patrol.applied[0], 'path=D→F')
  await b.preset({action:'clear', label:'桌面'})
  assert.deepEqual(await store.load(), { F: saved.F })
  assert.deepEqual(b.session.status().presets, ['F'])
})

test('store failure never reports success or exposes a disk path', async t => {
  const a = await mount(t, { async load() { throw Error('private-path') }, async save() { throw Error('private-path') } })
  await assert.rejects(a.preset({action:'save',slot:'D'}), /无法写入本地机位/)
  assert.equal(a.session.status().presetPoses, undefined)
})

test('panel uses the same slot and name policy and projects only safe pose fields', () => {
  const parse = preset => parseDeviceControlPayload({ scope:'gimbal', preset })
  assert.deepEqual(parse({ action:'goto',label:'  大门 ' }).input.preset, {action:'goto', label:'大门'})
  assert.equal(parse({action:'save',slot:'G'}), null)
  assert.equal(parse({action:'clear'}), null)
  assert.equal(parse({action:'save',slot:'A',label:'x'.repeat(33)}), null)
  assert.deepEqual(parseDeviceControlPayload({scope:'gimbal',path:{presets:[' F ', '大门']}}).path.presets, ['F','大门'])
  const projected = sanitizeDeviceTelemetry({presets:['A','G','F'], presetPoses:{F:{...zero,label:'大门',deviceId:'hidden'}}})
  assert.deepEqual(projected.presets, ['A','F'])
  assert.deepEqual(projected.presetPoses, {F:{...zero,label:'大门'}})
})
