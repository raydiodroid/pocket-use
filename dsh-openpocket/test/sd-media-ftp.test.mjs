import test from 'node:test'
import assert from 'node:assert/strict'
import {Duplex} from 'node:stream'
import {readFile} from 'node:fs/promises'
import {createSdMediaFtp} from '../native/sd-media-ftp.mjs'

const cameraIp='192.168.42.2', localAddress='192.168.42.3'
const jpeg=Buffer.from([255,216,1,2,255,217])
const file='/DCIM/100MEDIA/DJI_0002.JPG'
const tick=()=>new Promise(resolve=>setImmediate(resolve))

function server(patch={},options={}) {
  const lines=[],sockets=[]
  let cwd, data
  function connect({port,host,localAddress:local,family}) {
    assert.deepEqual([host,local,family],[cameraIp,localAddress,4])
    const socket=new Duplex({read(){},write(raw,_,done){
      const line=raw.toString('ascii')
      assert.match(line,/^[^\r\n]+\r\n$/)
      const [verb,arg]=line.trim().split(' ')
      lines.push(line.trim())
      const send=text=>socket.push(Buffer.from(text+'\r\n'))
      const transfer=bytes=>{
        send('150 opening')
        data.push(bytes.subarray(0,2));data.push(bytes.subarray(2));data.push(null)
        send(patch.complete ?? '226 complete')
      }
      switch(verb) {
        case 'USER':send('331 anonymous');break
        case 'PASS':send('230 accepted');break
        case 'TYPE':send('200 binary');break
        case 'CWD':cwd=arg;send('250 selected');break
        case 'EPSV':send(patch.epsv ?? '229 Entering Extended Passive Mode (|||51001|)');break
        case 'PASV':send(patch.pasv ?? '227 Entering Passive Mode (192,168,42,2,199,57)');break
        case 'MLSD':
          if (patch.legacy) {send('502 unavailable');break}
          transfer(Buffer.from(patch.rows ?? (cwd==='/DCIM' ?
            'type=dir; 100MEDIA\r\ntype=dir; ..\r\ntype=file;size=1; /bad.jpg\r\ntype=dir; bad/path\r\n':
            'type=file;size=4;modify=20260321123323; DJI_0001.dng\r\ntype=file;size=6;modify=20260421123323; DJI_0002.JPG\r\n'+
            'type=file;size=1000;modify=20260521123323; DJI_0003.MP4\r\ntype=file;size=6; bad.exe\r\ntype=OS.unix=slink; link.jpeg\r\n')))
          break
        case 'LIST':transfer(Buffer.from('-rw-r--r-- 1 user group 6 Mar  2 2025 one.JpEg\r\nlrwxrwxrwx 1 a b 32 Jan 20 2024 link.jpg -> target\r\n'));break
        case 'SIZE':send(patch.size ?? '213 6');break
        case 'RETR':
          if (patch.stall) {send('150 opening');break}
          transfer(patch.bytes ?? jpeg);break
        case 'QUIT':send('221 bye');break
        default:assert.fail('unlisted command')
      }
      done()
    }})
    socket.remoteAddress=port===21?cameraIp:(patch.peer ?? cameraIp)
    socket.localAddress=local
    sockets.push(socket)
    if (port!==21) {
      assert.equal(port,51001)
      data=socket
    }
    queueMicrotask(()=>{
      if (socket.destroyed) return
      socket.emit('connect')
      if (port===21) {
        socket.push(Buffer.from('220-fixture\r'))
        socket.push(Buffer.from('\n220 ready\r\n'))
      }
    })
    return socket
  }
  const ftp=createSdMediaFtp({cameraIp,localAddress,confirmed:true,...options},connect)
  return {ftp,lines,sockets}
}
test('anonymous EPSV, fragmented MLSD, recent DCIM files and exact byte fetch',async()=>{
  const {ftp,lines,sockets}=server()
  const entries=await ftp.list()
  assert.deepEqual(entries.map(row=>row.extension),['mp4','jpg','dng'])
  assert.equal(entries[1].path,file)
  assert.equal(entries[1].modifiedAt,'2026-04-21T12:33:23.000Z')
  assert.equal((await ftp.list(undefined,true))[0].path,file)
  assert.deepEqual(await ftp.fetch(file),jpeg)
  assert.deepEqual(lines.slice(-7),['USER anonymous','PASS anonymous@','TYPE I','SIZE '+file,'EPSV','RETR '+file,'QUIT'])
  assert.equal(sockets.every(s=>s.destroyed),true)
})
test('PASV/Unix LIST fallback ignores links and unrelated entries',async()=>{
  const {ftp,lines}=server({legacy:true,epsv:'502 unsupported'})
  const entries=await ftp.list()
  assert.deepEqual(entries,[{path:'/DCIM/one.JpEg',extension:'jpeg',bytes:6,modifiedAt:'2025-03-02T00:00:00.000Z'}])
  assert.ok(lines.includes('PASV') && lines.includes('LIST'))
})
test('only the newest 30 media rows survive; non-media and malformed names are ignored',async()=>{
  const rows=Array.from({length:45},(_,i)=>'type=file;size=1; '+String(i).padStart(2,'0')+'.jpg\r\n').join('')
  const files=await server({rows}).ftp.list()
  assert.equal(files.length,30)
  assert.equal(files.at(-1).path,'/DCIM/15.jpg')
})
test('never dial unconfirmed, public, noncanonical, local or aliased addresses',async()=>{
  const never=()=>assert.fail('unexpected dial')
  for (const ip of ['127.0.0.1','172.15.4.1','172.32.1.1','8.8.8.8','192.168.1.256','192.168.1.04','localhost',
    '::ffff:192.168.42.2','169.254.10.1','0.0.0.0','192.168.2.255','192.168.42.0',localAddress])
    assert.throws(()=>createSdMediaFtp({cameraIp:ip,confirmed:true,localAddress},never),/private/)
  assert.throws(()=>createSdMediaFtp({cameraIp},never),/private/)
  assert.throws(()=>createSdMediaFtp({cameraIp,confirmed:true,maxBytes:25*1024*1024+1},never),/limits/)
  for (const ip of ['172.16.0.1','172.31.0.1','10.0.0.1','192.168.2.1',cameraIp])
    assert.doesNotThrow(()=>createSdMediaFtp({cameraIp:ip,confirmed:true,localAddress},never))
})
test('path traversal, command injection and non-media suffixes are rejected before connecting',async()=>{
  const {ftp,sockets}=server()
  for (const path of ['../bad.jpg','/DCIM/../x.jpg','/DCIM/x..jpg','/DCIM/a/b/c/x.jpg','/DCIM/a\\x.jpg',
    '/DCIM/%2e%2e/x.jpg','/DCIM/x.jpg\r\nQUIT','/DCIM/x.jpg\n','/DCIM/bad\u0000.jpg','/DCIM/a.png','/DCIM/a.mp4.txt',
    '/DCIM//ok.jpg','/OTHER/ok.jpg','ftp://192.168.42.2/DCIM/a.jpg',null]) await assert.rejects(ftp.fetch(path),/Invalid/)
  assert.equal(sockets.length,0)
})
test('passive transfer refuses other hosts, invalid ports and mismatched connected peers',async()=>{
  for (const patch of [{epsv:'502 unsupported',pasv:'227 (192,168,42,3,199,57)'},{epsv:'502 unsupported',pasv:'227 (8,8,8,8,199,57)'},
    {epsv:'229 (|||21|)'},{epsv:'229 (|||65536|)'},{epsv:'229 (|1|10.0.0.1|51001|)'},{peer:'192.168.42.9'}]) {
    const {ftp,sockets,lines}=server(patch)
    await assert.rejects(ftp.fetch(file))
    assert.ok(!lines.some(x=>x.startsWith('RETR')))
    assert.ok(sockets.every(s=>s.destroyed))
  }
})
test('oversize SIZE, streamed overrun, premature and failed transfers never return partial files',async()=>{
  for (const patch of [{size:'213 7'},{size:'502 unavailable',bytes:Buffer.alloc(7)},{bytes:Buffer.alloc(7)},
    {size:'213 6',bytes:Buffer.alloc(5)},{complete:'426 interrupted'}]) {
    const {ftp,lines,sockets}=server(patch,{maxBytes:6})
    await assert.rejects(ftp.fetch(file))
    if (patch.size==='213 7') assert.ok(!lines.includes('EPSV'))
    assert.ok(sockets.every(s=>s.destroyed))
  }
})
test('caller abort and deadline close a stalled control and data socket together',async()=>{
  for (const abort of [true,false]) {
    const {ftp,sockets}=server({stall:true},{timeoutMs:abort?10000:25})
    const controller=new AbortController()
    const promise=ftp.fetch(file,controller.signal)
    await tick()
    if (abort) controller.abort()
    await assert.rejects(promise,abort?/abort/i:/timeout/i)
    assert.ok(sockets.length===2 && sockets.every(s=>s.destroyed))
  }
})
test('the FTP surface is read-only with fixed verbs and node:net as its only import',async()=>{
  const source=await readFile(new URL('../native/sd-media-ftp.mjs',import.meta.url),'utf8')
  assert.deepEqual(Object.keys(server().ftp),['list','fetch'])
  assert.deepEqual([...source.matchAll(/from '([^']+)'/g)].map(m=>m[1]),['node:net'])
  assert.doesNotMatch(source,/\b(?:DELE|STOR|STOU|APPE|RNFR|RNTO|MKD|RMD|SITE|PORT|EPRT)\b/)
})
