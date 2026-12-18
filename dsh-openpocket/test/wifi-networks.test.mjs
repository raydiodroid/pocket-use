import assert from 'node:assert/strict'
import test from 'node:test'
import {wifiNetworks,wifiPicker} from '../native/apple-console.mjs'

const device = 'en12'
const ports = ['Hardware Port: Ethernet','Device: en0','','Hardware Port: Wi-Fi','Device: '+device,'Ethernet Address: (unused)'].join('\n')
const current = '  Phone hotspot  '
const saved = '家'.repeat(10)+'AB'
function query(outputs, platform='darwin', inspect=wifiNetworks) {
  const calls=[]
  return {calls, result:inspect({platform, async run(args) {
    calls.push(args)
    const value=outputs[args[0]]
    if (value instanceof Error) throw value
    return value
  }})}
}
function fixture(currentOutput, entries) {
  return {'-listallhardwareports':ports, '-getairportnetwork':currentOutput,
    '-listpreferredwirelessnetworks':'Preferred networks on '+device+':\n'+entries.map(s=>'\t'+s).join('\n')+'\n'}
}

test('read-only Wi-Fi picker uses the discovered device, exact SSID bytes, current first and at most 64 names',async()=>{
  const rows=[saved,current,saved,'\0bad','has\tcontrol','<redacted>','', '   ','家'.repeat(11),
    ...Array.from({length:200},(_,i)=>'Fixture '+i)]
  const q=query(fixture('Current Wi-Fi Network: '+current+'\n',rows))
  const got=await q.result
  assert.deepEqual(q.calls,[['-listallhardwareports'],['-getairportnetwork',device],['-listpreferredwirelessnetworks',device],['getsummary',device]])
  assert.equal(got.length,64)
  assert.deepEqual(got[0],{ssid:current,current:true,saved:true})
  assert.deepEqual(got[1],{ssid:saved,current:false,saved:true})
  assert.equal(got[2].ssid,'Fixture 0');assert.equal(got.at(-1).ssid,'Fixture 61')
})

test('ipconfig projects only the current encryption class and current-name availability',async()=>{
  for(const [association,mode,hidden,security] of [
    ['You are not associated with an AirPort network.','WPA3_SAE',true,'wpa3'],
    ['Current Wi-Fi Network: <redacted>','WPA2/WPA3',true,'wpa3'],
    ['Current Wi-Fi Network: valid','WPA2_PSK',false,'wpa2'],
    ['Current Wi-Fi Network: valid','unspecified',false,'unknown'],
  ]) {
    const source=fixture(association,['saved fixture'])
    source.getsummary='SSID : <redacted>\n  Security : '+mode+'\nprivate note : synthetic-sensitive-field'
    const {networks,...info}=await query(source,'darwin',wifiPicker).result
    assert.deepEqual(info,{security,currentHidden:hidden})
    assert.equal(networks.some(row=>row.current),!hidden)
    assert.ok(!JSON.stringify([networks,info]).includes('synthetic-sensitive-field'))
  }
  assert.deepEqual(await query({},'linux',wifiPicker).result,{networks:[],security:'unknown',currentHidden:false})
})

test('missing/redacted association or command failures keep manual entry available without leaking command text',async()=>{
  for(const currentOutput of ['You are not associated with an AirPort network.\n','Current Wi-Fi Network: <redacted>\n',
    'Current Wi-Fi Network: red\nacted\n','Current Wi-Fi Network: bad\rvalue','Current Wi-Fi Network: \n',new Error('synthetic-private-value')]) {
    const q=query(fixture(currentOutput,['guest']))
    assert.deepEqual(await q.result,[{ssid:'guest',current:false,saved:true}])
  }
  const bad=fixture('Current Wi-Fi Network: guest\n',[])
  bad['-listpreferredwirelessnetworks']=new Error('synthetic-private-value')
  assert.deepEqual(await query(bad).result,[{ssid:'guest',current:true,saved:true}])
  for(const hardware of [new Error('fixture'),'',ports.replace('en12','en2; unexpected'),ports+'x'.repeat(65536)]) {
    const q=query({...bad,'-listallhardwareports':hardware})
    assert.deepEqual(await q.result,[]);assert.deepEqual(q.calls,[['-listallhardwareports']])
  }
  for(const platform of ['win32','linux']) {
    const q=query(bad,platform)
    assert.deepEqual(await q.result,[]);assert.deepEqual(q.calls,[])
  }
})
