import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, configuredSpeech, cordisSpeechHooks, EchoGuard, mockBridge, mountPocket, ObservationGate, VoicePipeline } from '../lib/index.js'
import { sentences } from '../lib/speech.js'

const signal = () => new AbortController().signal
const tick = () => new Promise(resolve => setImmediate(resolve))
const tokens = async function* (...parts) { yield* parts }
const frame = (time, level, earliest = time, epoch = 'mock') => ({
  received: { epoch, atMs: time }, ptsMs: time, captureEarliestMs: earliest,
  jpeg: Uint8Array.of(1), lumaGrid: Uint8Array.of(level, level),
})
const audio = (source, time, loud = true) => ({
  received: { epoch: 'mock', atMs: time }, source, sampleRateHz: 48000, channels: 1,
  pcm: loud ? Uint8Array.of(0, 64, 0, 32) : new Uint8Array(4),
})

test('visual gate accumulates changes, masks movement and rejects pre-settle/old-epoch frames', () => {
  const gate = new ObservationGate('mock', { cooldownMs: 10, maxPerMinute: 2 })
  gate.enable(true)
  assert.equal(gate.sample(frame(0, 0)), null)
  assert.equal(gate.sample(frame(1, 20)), null)
  const ticket = gate.sample(frame(2, 40))
  assert.ok(ticket)
  for (const expected of [true, true, true, false]) assert.equal(gate.reserveTurn(ticket), expected)
  assert.equal(gate.sample(frame(3, 100)), null)
  assert.deepEqual(gate.finish(ticket, 'NO_OP'), { kind: 'tombstone', count: 1 })
  assert.equal(gate.reserveTurn(ticket), false)
  assert.equal(gate.sample(frame(4, 0)), null)
  gate.motion(true, 5)
  assert.equal(gate.sample(frame(30, 255)), null)
  gate.motion(false, 40)
  for (const f of [frame(60, 255, 40), frame(62, 255, null), frame(62, 255, 50, 'old')])
    assert.equal(gate.sample(f), null)
  assert.equal(gate.history().length, 0)
  assert.equal(gate.sample(frame(70, 255)), null)
  assert.equal(gate.sample(frame(80, 0), true), null)
  const next = gate.sample(frame(90, 255))
  assert.ok(next > ticket)
  assert.equal(gate.finish(next, 'NO_OP').count, 2)
  assert.equal(gate.sample(frame(110, 10)), null)
  assert.ok(gate.sample(frame(60100, 255)))
  gate.enable(false)
  assert.equal(gate.sample(frame(70000, 0)), null)
})

function voices(transcript = src => src + ' question') {
  const records = { streams: [], tts: [], reply: [], events: [] }
  const provider = {
    outputRateHz: 24000,
    openSTT(src) {
      records.streams.push(src)
      return { async push(p) { assert.ok(p.length) }, async finish() { return transcript(src) }, cancel() {} }
    },
    async *tts(text) { records.tts.push(text); yield Uint8Array.of(1, 2) },
  }
  const hooks = cordisSpeechHooks({ emit: (event, data) => records.events.push([event, data]) },
    async function* (src, text) { records.reply.push([src, text]); yield '**声音**。'; yield '听到了！' })
  return { provider, hooks, records }
}

test('independent VAD/STT lanes feed one conversation, sentence TTS and labeled Cordis media', async () => {
  const m = mockBridge(), { provider, hooks, records } = voices()
  const v = new VoicePipeline(m.bridge, provider, hooks, 'both', new EchoGuard(1000, 100))
  await v.input(audio('user_mic', 0)); await v.input(audio('camera_mic', 1))
  m.advance(700)
  await Promise.all([v.input(audio('user_mic', 600, false)), v.input(audio('camera_mic', 601, false))])
  await v.drained()
  assert.deepEqual(records.streams, ['user_mic', 'camera_mic'])
  assert.equal(records.reply.length, 2)
  assert.deepEqual(records.tts, ['声音。', '听到了！', '声音。', '听到了！'])
  assert.ok(records.events.some(([event, data]) => event === 'openpocket/audio-output' && data.phase === 'pcm'))
  assert.ok(records.events.some(([event, data]) => event === 'openpocket/audio-input' && data.source === 'camera_mic'))
  await v.input(audio('camera_mic', 1200)); assert.equal(records.streams.length, 2)
  v.setInputs('camera_mic')
  await v.input(audio('user_mic', 3000)); assert.equal(records.streams.length, 2)
  v.stop()
})

test('speaker delay and normalized transcript suppress playback while new words survive', async () => {
  const m = mockBridge()
  let response = '我，看到了。'
  const { provider, hooks, records } = voices(() => response)
  const g = new EchoGuard(1000, 200)
  const v = new VoicePipeline(m.bridge, provider, hooks, 'camera_mic', g)
  await v.speak(tokens('我看到了。'), signal())
  assert.ok(g.blocks(1200)); assert.equal(g.blocks(1201), false)
  m.advance(2000)
  await v.input(audio('camera_mic', 1300)); await v.input(audio('camera_mic', 1900, false)); await v.drained()
  assert.deepEqual(records.reply, [])
  response = '镜头左边是什么'
  await v.input(audio('camera_mic', 2100)); await v.input(audio('camera_mic', 2700, false)); await v.drained()
  assert.deepEqual(records.reply, [['camera_mic', response]])
  v.stop()
})

test('headset near-field speech can interrupt output without suspending camera capture', async () => {
  const m = mockBridge(), { provider, hooks, records } = voices()
  const v = new VoicePipeline(m.bridge, provider, hooks, 'both', new EchoGuard(1500, 300))
  v.route = 'headphones'; m.lifecycle({ type: 'audioRoute', output: 'headphones', userMic: 'headset' })
  let release, entered
  const waiting = new Promise(r => { release = r }), started = new Promise(r => { entered = r })
  provider.tts = async function* (_text, s) { yield Uint8Array.of(1, 2); entered(); await waiting; assert.ok(s.aborted) }
  const playing = v.speak(tokens('先说话。'), signal())
  await started
  await v.input(audio('user_mic', 20))
  await v.input(audio('camera_mic', 21))
  release(); await playing
  assert.deepEqual(records.streams, ['user_mic', 'camera_mic'])
  v.stop()
})

test('credential references, split markdown fences and generation cleanup', async () => {
  const parts = []
  for await (const part of sentences(tokens('**你好**。', '`', '``js\nignore()', '``', '`', '再见！'))) parts.push(part)
  assert.deepEqual(parts, ['你好。', '再见！'])
  const { provider } = voices()
  const config = { provider: 'mock', credentialRef: 'host-ref', sttModel: 'stt', ttsModel: 'tts', voice: 'voice' }
  const map = new Map([['mock', opts => { assert.ok(Object.isFrozen(opts)); return provider }]])
  assert.equal(configuredSpeech(config, map), provider)
  assert.throws(() => configuredSpeech({ ...config, credentialRef: '' }, map))
})

test('mount binds one mock epoch to Cordis; observes, speaks, folds silent turns and honors UI stop', async () => {
  const m = mockBridge(), { provider, hooks, records } = voices()
  const link = await m.bridge.ble.connect('fixture', signal())
  const media = await m.bridge.rtmp.listen({ localAddress: 'mock', port: 1935, app: 'live', streamKey: 'pocket' }, signal())
  const reclaimed = [], woke = []
  let stopped = 0
  const services = { ...hooks, status: () => ({ ble: 'connected', rtmp: 'streaming', control: 'ble' }),
    async stopCameraStream() { stopped++ },
    async wake(f) { woke.push(f.length); return woke.length === 1 ? 'NO_OP' : { reply: tokens('新物体。') } },
    reclaim: n => reclaimed.push(n), image() { throw Error('no photo') }, quiet: () => false,
    interruptMotion() {}, report(message) { assert.fail(message) } }
  const opts = { execute: true, confirmRisk: false, observe: true, input: 'both', delayMs: 500, jitterMs: 200 }
  await assert.rejects(mountPocket(m.bridge, link, media, services, provider, opts), /risk/)
  const app = await mountPocket(m.bridge, link, media, services, provider, { ...opts, confirmRisk: true })
  const registry = new Map()
  apply({ tools: { register: t => registry.set(t.name, t) }, openpocket: { session: () => app.session } })
  assert.equal((await registry.get('pocket_status').execute({}, { signal: signal() })).control, 'ble')
  assert.equal(m.view.layout, 'embodied')
  m.frame(frame(1, 0)); m.frame(frame(2, 255)); await tick()
  assert.deepEqual(reclaimed, [1])
  m.frame(frame(5000, 0)); await tick()
  assert.deepEqual(woke, [2, 3]); assert.deepEqual(records.tts, ['新物体。']); assert.equal(m.view.subtitle, '新物体。')
  m.action('toggleLayout'); m.action('togglePreview')
  assert.equal(m.view.layout, 'viewfinder'); assert.equal(m.view.previewVisible, false)
  m.action('mute'); m.action('stopWatch')
  assert.equal(m.view.muted, true); assert.equal(m.view.watching, false)
  m.frame(frame(10000, 255)); await tick(); assert.equal(woke.length, 2)
  m.lifecycle({ type: 'memoryPressure' })
  assert.equal(m.view.rtmp, 'stopped'); assert.deepEqual(m.writes, []); assert.equal(app.session.status().control, 'none')
  await assert.rejects(app.session.look('stable', signal()))
  await app.stop()
  assert.equal(stopped,1)
})

test('mute cancels audible output and keeps reading the same DSH reply for subtitles', async () => {
  const m = mockBridge(), { provider, hooks } = voices()
  const captions = []
  const v = new VoicePipeline(m.bridge, provider, { ...hooks, caption: text => captions.push(text) },
    'camera_mic', new EchoGuard(1000, 150))
  let entered
  const starting = new Promise(r => { entered = r })
  provider.tts = async function* (_text, s) {
    yield Uint8Array.of(1, 0)
    entered()
    await new Promise(resolve => s.addEventListener('abort', resolve, { once: true }))
    s.throwIfAborted()
  }
  const dialogue = v.speak(tokens('第一句话。', '下一句话。'), signal())
  await starting
  v.setMuted(true)
  await dialogue
  assert.deepEqual(captions, ['第一句话。', '下一句话。'])
  v.stop()
})

test('default camera-only and consent to observing are independent; emergency stop requests camera exit once', async () => {
  const m = mockBridge(), { provider, hooks } = voices()
  const link = await m.bridge.ble.connect('fixture', signal())
  const media = await m.bridge.rtmp.listen({ localAddress: 'mock', port: 1935, app: 'live', streamKey: 'pocket' }, signal())
  let requests = 0, woke = 0
  const services = { ...hooks, wake: async () => { woke++; return 'NO_OP' }, reclaim() {}, image() {}, quiet: () => false,
    status: () => ({ ble: 'connected', rtmp: 'streaming', control: 'ble' }), report: msg => assert.fail(msg),
    interruptMotion() {}, async stopCameraStream(s) { s.throwIfAborted(); requests++ } }
  const mounted = await mountPocket(m.bridge, link, media, services, provider,
    { execute: true, confirmRisk: true, delayMs: 700, jitterMs: 100 })
  assert.equal(m.view.watching, false); assert.deepEqual(m.view.activeInputs, ['camera_mic'])
  m.frame(frame(1, 0)); m.frame(frame(2, 255)); await tick()
  assert.equal(woke, 0)
  m.action('stopWatch')
  m.frame(frame(3, 0)); m.frame(frame(4, 255)); await tick()
  assert.equal(woke, 1)
  m.action('emergencyStop'); m.action('emergencyStop'); await tick()
  assert.equal(requests, 1); assert.equal(mounted.session.status().rtmp, 'stopped')
})

test('text-only main session receives the VL caption and timestamp of the move result', async () => {
  const registry = new Map()
  const frame = { epoch: 'mock', captureEarliestMs: 101, receivedAtMs: 120, visionText: '左边是一把蓝伞。',
    attachment: { attachmentId: 'newframe', mediaType: 'image/jpeg', bytes: 8, width: 2, height: 2 } }
  const session = { epoch: 'mock', async move() { return { settled: { epoch: 'mock', atMs: 100 }, frame } } }
  apply({ tools: { register: t => registry.set(t.name, t) }, openpocket: { session: () => session } })
  const tool = registry.get('pocket_move_gimbal'), args = { yaw_delta_deg: 5, pitch_delta_deg: 0 }
  const result = await tool.execute(args, { signal: signal() })
  assert.equal(result.attachment.attachmentId, 'newframe')
  const messages = tool.output.render(args, result)
  assert.deepEqual(messages.map(m => m.type), ['text'])
  assert.deepEqual(JSON.parse(messages[0].text), { epoch: 'mock', captureEarliestMs: 101,
    receivedAtMs: 120, visualDescription: '左边是一把蓝伞。' })
})

test('pending STT finals release capture, preserve source order and drain accepted turns', async () => {
  const m=mockBridge(), f=voices(), waiting=[], replies=[]
  f.provider.openSTT=(src,_fmt,s)=>({async push(){},finish(){return new Promise(resolve=>waiting.push({src,resolve,s}))},cancel(){}})
  const v=new VoicePipeline(m.bridge,f.provider,{emit(){},async *reply(src,text){replies.push([src,text])}},'both',new EchoGuard(50,0))
  const segment=async(src,t)=>{await v.input(audio(src,t));await v.input(audio(src,t+500,false))}
  await segment('camera_mic',1); await tick()
  for(let i=0;i<40;i++) await v.input(audio('camera_mic',502+i*21,false))
  await segment('camera_mic',1500);await segment('user_mic',1501);await tick()
  assert.deepEqual(waiting.map(x=>x.src),['camera_mic','user_mic'])
  assert.equal(waiting[0].s.aborted,false)
  let drained=false
  const fence=v.drained().then(()=>{drained=true})
  waiting[1].resolve('user');await tick()
  assert.deepEqual(replies,[['user_mic','user']]);assert.equal(drained,false)
  waiting[0].resolve('one');await tick()
  waiting[2].resolve('two');await fence
  assert.deepEqual(replies,[['user_mic','user'],['camera_mic','one'],['camera_mic','two']])
  await segment('camera_mic',3000);await tick()
  v.setInputs('user_mic');v.setInputs('both')
  await v.drained();assert.ok(waiting[3].s.aborted)
  waiting[3].resolve('old');await tick();assert.equal(replies.length,3);v.stop()
})

test('a late physical end after cancellation releases the speaker tail, including a route transition', async () => {
  const m=mockBridge(),{provider,hooks}=voices(), guard=new EchoGuard(100,10)
  let event, id
  m.bridge.audioOut.onPlayback=f=>{event=f;return ()=>{}}
  m.bridge.audioOut.play=async(utterance,_pcm,_rate,s)=>{
    id=utterance;event({epoch:'mock',atMs:1,phase:'start',route:'headphones',utteranceId:id})
    await new Promise(resolve=>s.addEventListener('abort',resolve,{once:true}))
  }
  const v=new VoicePipeline(m.bridge,provider,hooks,'both',guard)
  v.route='headphones'
  const playing=v.speak(tokens('合成。'),signal());await tick()
  v.setRoute('speaker',10);assert.equal(guard.blocks(30),true)
  v.interrupt();await playing
  event({epoch:'mock',atMs:70,phase:'end',route:'speaker',utteranceId:id})
  assert.equal(guard.blocks(180),true);assert.equal(guard.blocks(181),false);v.stop()
})

test('foreground, serious heat and emergency stop interrupt initialization before tools become usable', async ()=>{
  for(const action of ['foreground','thermal','emergencyStop']){
    const m=mockBridge(),link=await m.bridge.ble.connect('fixture',signal()), media=await m.bridge.rtmp.listen({},signal())
    let release, requests=0
    link.armNotifications=async()=>new Promise(r=>{release=r})
    const app=mountPocket(m.bridge,link,media,{status:()=>({rtmp:'streaming'}), report(){},interruptMotion(){},
      stopCameraStream:async()=>{requests++}}, voices().provider,{execute:true,confirmRisk:true,delayMs:0,jitterMs:0})
    await tick()
    if(action==='emergencyStop')m.action(action)
    else m.lifecycle(action==='foreground'?{type:'foreground',active:false}:{type:'thermal',level:'serious'})
    release();await assert.rejects(app);assert.equal(requests,1)
  }
})
