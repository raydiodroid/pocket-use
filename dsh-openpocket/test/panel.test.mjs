import test from 'node:test'
import assert from 'node:assert/strict'
import { createPocketPanel, listenPocketPanel } from 'dsh-openpocket'
const base='http://panel.invalid'
const get=(p,path,signal)=>p.handle(new Request(base+path,{signal}))
const headers={'Content-Type':'application/json','X-OpenPocket-Action':'1'}
const post=(p,action,epoch)=>p.handle(new Request(base+'/api/action',{method:'POST',headers,body:JSON.stringify({action,epoch})}))
async function next(reader) {
  const line=new TextDecoder().decode((await reader.read()).value).match(/^data: (.*)$/m)
  return JSON.parse(line[1])
}
test('panel serves packaged assets and only currently displayed image references',async()=>{
  const refs=[]
  const p=createPocketPanel({readImage:async ref=>{refs.push(ref);return {type:'image/jpeg',bytes:Uint8Array.of(1)}}})
  for(const file of ['/','/panel.css','/panel.mjs']) assert.equal((await get(p,file)).status,200)
  for(const file of ['/loopback.mjs','/api/missing','/api/card']) assert.equal((await get(p,file)).status,404)
  assert.equal((await get(p,'/api/action')).status,405)
  assert.equal((await post(p,'rawWrite',0)).status,400)
  assert.equal((await post(p,'A'.repeat(1024),0)).status,413)
  assert.equal((await post(p,'center',0)).status,409)
  p.display.update({...p.snapshot(),cardImage:'only-this-asset'})
  assert.ok(!(await (await get(p,'/api/state')).text()).includes('only-this-asset'))
  assert.equal((await get(p,'/api/card')).status,200)
  assert.deepEqual(refs,['only-this-asset'])
  await assert.rejects(listenPocketPanel(p,{enable:false}))
  p.close()
  assert.equal((await get(p,'/api/state')).status,410)
})
test('SSE layout switch retains media, subtitle and epoch',async()=>{
  const p=createPocketPanel(), ac=new AbortController()
  const result=await get(p,'/api/events',ac.signal), reader=result.body.getReader()
  assert.match(result.headers.get('Content-Type'),/text\/event-stream/)
  assert.equal((await next(reader)).view.layout,'embodied')
  p.display.update({...p.snapshot(),rtmp:'streaming',previewId:'private-surface',subtitle:'现场字幕'})
  await next(reader)
  p.setPreview('private-surface',Uint8Array.of(255,216,255,217))
  const before=await next(reader)
  assert.ok(before.hasPreview)
  assert.ok(!JSON.stringify(before).includes('private-surface'))
  await post(p,'toggleLayout',before.epoch)
  const after=await next(reader)
  assert.equal(after.view.layout,'viewfinder')
  assert.equal(after.epoch,before.epoch)
  assert.equal(after.previewVersion,before.previewVersion)
  assert.equal(after.view.subtitle,'现场字幕')
  assert.deepEqual([...new Uint8Array(await (await get(p,'/api/preview')).arrayBuffer())],[255,216,255,217])
  ac.abort()
  assert.equal((await reader.read()).done,true)
  p.close()
})
test('urgent stop invalidates an ordinary action still in flight',async()=>{
  const p=createPocketPanel(), got=[]
  const off=p.display.onAction(a=>got.push(a))
  const {epoch}=await (await get(p,'/api/state')).json()
  let release
  const body=new ReadableStream({start(c){release=()=>{
    c.enqueue(new TextEncoder().encode(JSON.stringify({action:'nudgeLeft',epoch})));c.close()
  }}})
  const pending=p.handle(new Request(base+'/api/action',{method:'POST',body,duplex:'half',headers}))
  assert.equal((await post(p,'emergencyStop',epoch)).status,204)
  off();p.display.onAction(a=>got.push(a));release()
  assert.equal((await pending).status,409)
  assert.deepEqual(got,['emergencyStop'])
  p.close()
})
