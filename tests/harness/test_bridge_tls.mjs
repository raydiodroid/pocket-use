// Apple/Unix offline smoke. TLS keys live in memory. Neither end binds a TCP port.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {Duplex} from 'node:stream'
import {once} from 'node:events'
import https from 'node:https'
import tls from 'node:tls'
import {randomBytes,createHash,generateKeyPairSync} from 'node:crypto'
import {mountRemoteBridge,connectBridgeWire} from '../../dsh-openpocket/lib/index.js'

import {remoteEnvelopeWire} from '../../dsh-openpocket/lib/remote-bridge.js'

const key=generateKeyPairSync('ec',{namedCurve:'prime256v1',
  privateKeyEncoding:{type:'pkcs8',format:'pem'}}).privateKey
const pem=spawnSync('openssl',['req','-new','-x509','-key','/dev/stdin','-days','1','-subj','/CN=localhost'],
  {input:key,env:{...process.env,RANDFILE:'/dev/null'}})
if(pem.status!==0)throw Error('Local OpenSSL fixture generation unavailable')
const cert=pem.stdout.toString()
const channels=[]
for(let i=0;i<2;i++) channels.push(new Duplex({
  read(){},write(chunk,_enc,cb){channels[1-i].push(Buffer.from(chunk));cb()},
  final(cb){channels[1-i].push(null);cb()}
}))
const httpsServer=https.createServer({key,cert}),token=randomBytes(32).toString('hex')
let acquired=0,released=0
const off=await mountRemoteBridge(httpsServer,'/pocket',{enable:true,deviceId:'fixture',localAddress:'192.168.22.33',credentialRef:'fixture',resolveCredential:()=>({authorization:'Bearer '+token})},()=>{
  acquired++
  return {now:()=>performance.now(),request:async()=>[],onEvent:()=>()=>{},close(){released++}}
})
const client=tls.connect({socket:channels[0],ca:cert,servername:'localhost'})
client.on('error',()=>{})
const timeout=setTimeout(()=>{client.destroy(Error('Local TLS smoke timed out'))},6000)
try {
  httpsServer.emit('connection',channels[1])
  await once(client,'secureConnect')
  assert.equal(client.authorized,true)
  const challenge=randomBytes(16).toString('base64'),upgrade=once(client,'data')
  client.write('GET /pocket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'+
    'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: '+challenge+'\r\n\r\n')
  const [head]=await upgrade
  assert.match(head.toString(),/^HTTP\/1\.1 101 /)
  assert.ok(head.toString().includes(createHash('sha1').update(challenge+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')))
  assert.equal(acquired,0)
  let buffer=Buffer.alloc(0)
  const wire={send(s){
    const b=Buffer.from(s),k=randomBytes(4),n=b.length
    const h=n<126?Buffer.from([129,128+n]):Buffer.from([129,254,n>>>8,n&255])
    for(let i=0;i<n;i++)b[i]^=k[i%4]
    client.write(Buffer.concat([h,k,b]))
  },receive(fn,closed){
    const read=chunk=>{
      buffer=Buffer.concat([buffer,chunk])
      while(buffer.length>=2){
        if(buffer[0]===136){closed();return}
        assert.equal(buffer[0],129)
        let n=buffer[1],h=2
        if(n===126){if(buffer.length<4)return;n=buffer.readUInt16BE(2);h=4}
        if(buffer.length<h+n)return
        const s=buffer.toString('utf8',h,h+n);buffer=buffer.subarray(h+n);fn(s)
      }
    }
    client.on('data',read);client.on('close',closed);client.on('end',closed)
    return ()=>{client.off('data',read);client.off('close',closed);client.off('end',closed)}
  },close(){client.end()}}
  const port=await connectBridgeWire(remoteEnvelopeWire(wire),token,AbortSignal.timeout(5000),true)
  assert.deepEqual(await port.request('ble.scan',{},AbortSignal.timeout(1000)),[])
  assert.equal(acquired,1)
  await port.request('stop',{},AbortSignal.timeout(1000))
  assert.equal(released,1);port.close()
  console.log('In-memory TLS certificate verification, RFC6455 upgrade, authentication, request and stop passed')
} finally {
  clearTimeout(timeout);off();client.destroy();for(const c of channels)c.destroy();httpsServer.close()
}

