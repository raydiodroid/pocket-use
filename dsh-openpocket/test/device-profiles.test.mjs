import test from 'node:test'
import assert from 'node:assert/strict'
import {windowsConsoleIO} from '../native/windows.mjs'
import {deviceProfiles, detectDeviceProfile, createPocketPanel} from '../lib/index.js'

test('model hints are immutable, conservative, and distinguish the longer Pro token',()=>{
  const cases = [
    ['DJI Osmo Pocket 3', 'pocket3'], ['Pocket3-0123','pocket3'], ['osmo_pocket_4','pocket4'],
    ['POCKET4-TEST','pocket4'], ['OsmoPocket4Pro-047','pocket4pro'], ['pocket ４ pro','pocket4pro'],
    [null,'unknown'], [1,'unknown'], ['FFF0','unknown'], ['OsmoPocket','unknown'],
    ['pocket40','unknown'], ['Pocket 3 Pocket 4','unknown'],
  ]
  for (const [name,id] of cases) {
    const profile = detectDeviceProfile(name)
    assert.equal(profile,deviceProfiles[id],String(name))
    assert.equal(profile.verified,id==='pocket3')
    assert.ok(Object.isFrozen(profile) && Object.isFrozen(profile.capabilities) && Object.isFrozen(profile.videoCodecs))
  }
  assert.deepEqual(deviceProfiles.pocket3.videoCodecs,['h264'])
  assert.deepEqual(deviceProfiles.pocket4pro.videoCodecs,['h264','hevc'])
  assert.ok(Object.values(deviceProfiles.unknown.capabilities).every(flag=>!flag))
})
test('redacting the BLE address preserves the detected model and never upgrades an unknown camera', async()=>{
  const names=[
    ['Pocket 3 AA:BB:CC:DD:EE:FF','pocket3'],
    ['Pocket4-AA-BB-CC-DD-EE-FF','pocket4'],
    ['Pocket4-0123-AA-BB-CC-DD-EE-FF','pocket4'],
    ['OsmoPocket4Pro aabbccddeeff','pocket4pro'],
    ['Osmo Pocket AA BB CC DD EE FF','unknown'],
    ['OsmoPocket5-aa:bb:cc:dd:ee:ff','unknown'],
  ]
  for(const [name,expected] of names) {
    const io=windowsConsoleIO('fixture.exe',{list:async()=>[{id:'aabbccddeeff',name,rssi:-50}]})
    const [row]=await io.discover('',new AbortController().signal)
    assert.equal(detectDeviceProfile(row.name).id,expected)
    assert.ok(!row.name.toLowerCase().replace(/[^a-z0-9]/g,'').includes('aabbccddeeff'))
  }
})

test('scan and status expose model hints without accepting a supplied profile or revealing the scan to public viewers',async t=>{
  const panel = createPocketPanel()
  t.after(()=>panel.close())
  const id='00000000-0000-4000-8000-000000000007'
  const origin='http://127.0.0.1:31120'
  panel.bindConnection({async interfaces(){return []}, async connect(){},async stop(){},
    async scan(){return [{id,name:'Osmo Pocket 4 Pro',rssi:-52,verified:true}]}})
  const scan = await panel.handleLoopback(new Request(origin+'/api/scan',{method:'POST',
    headers:{origin,'content-type':'application/json','x-openpocket-action':'1'},body:JSON.stringify({generation:0})}))
  const reply=await scan.json()
  assert.equal(reply.candidateProfiles[id].verified,false)
  assert.equal(reply.candidateProfiles[id].id,'pocket4pro')
  panel.setDeviceProfile(deviceProfiles.pocket4pro)
  const state=await (await panel.handle(new Request(origin+'/api/state'))).json()
  assert.deepEqual(state.connection.deviceProfile,reply.candidateProfiles[id])
  assert.ok(!JSON.stringify(state).includes(id))
})
