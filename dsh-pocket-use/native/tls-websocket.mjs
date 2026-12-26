import {createHash} from 'node:crypto'
import {Server as HttpsServer} from 'node:https'
import {Server as HttpServer} from 'node:http'
import {TLSSocket} from 'node:tls'

const limit=2*1024*1024
const guid='258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

// This endpoint only negotiates text messages; extensions are never negotiated.
export function socketWire(socket,head=Buffer.alloc(0)) {
  let tail=head,parts=[],length=0,fragmented=false,dead=false
  function frame(op,data) {
    if(dead||socket.writableLength>limit||data.length>limit)throw Error('Bridge transport unavailable')
    const size=data.length,width=size<126?2:size<=65535?4:10
    const h=Buffer.alloc(width);h[0]=0x80|op;h[1]=width===2?size:width===4?126:127
    if(width===4) h.writeUInt16BE(size,2)
    if(width===10) h.writeBigUInt64BE(BigInt(size),2)
    socket.write(Buffer.concat([h,data]))
  }
  return {send(text){frame(1,Buffer.from(text))},close(){
      if(dead)return
      try{frame(8,Buffer.from([3,232]))}catch{/* A saturated or already closed socket has a bounded lifetime. */}
      dead=true
      // The edge is already revoked. Flush the final response before TLS close_notify.
      const force=setTimeout(()=>socket.destroy(),300).unref()
      socket.once('close',()=>clearTimeout(force))
      socket.end()
    },
    receive(fn,ended){
      const decoder=new TextDecoder('utf-8',{fatal:true})
      function read(chunk) {
        try{
          if(dead)return
          if(tail.length+chunk.length>limit+65536)throw Error()
          tail=Buffer.concat([tail,chunk])
          while(!dead&&tail.length>=2){
            const fin=Boolean(tail[0]&128),op=tail[0]&15
            if(tail[0]&0x70||!(tail[1]&128)||![0,1,8,9,10].includes(op))throw Error()
            let n=tail[1]&127, pos=2
            if(n===126){if(tail.length<4)return;n=tail.readUInt16BE(2);if(n<126)throw Error();pos=4}
            else if(n===127){
              if(tail.length<10)return
              const wide=tail.readBigUInt64BE(2)
              if(wide<=65535n||wide>BigInt(limit))throw Error()
              n=Number(wide);pos=10
            }
            if(op>=8&&(!fin||n>125)||n>limit)throw Error()
            if(tail.length<pos+4+n)return
            const key=tail.subarray(pos,pos+4),data=tail.subarray(pos+4,pos+4+n)
            for(let i=0;i<n;i++)data[i]^=key[i&3]
            tail=tail.subarray(pos+4+n)
            if(op===8){ended();return}
            if(op===9){frame(10,data);continue}
            if(op===10)continue
            if(op===0&&!fragmented||op===1&&fragmented||length+n>limit||parts.length>=1024)throw Error()
            parts.push(data);length+=n;fragmented=!fin
            if(fin){const s=decoder.decode(Buffer.concat(parts,length));parts=[];length=0;fn(s)}
          }
        }catch{ended()}
      }
      socket.on('data',read);socket.on('end',ended);socket.on('close',ended);socket.on('error',ended)
      // Installation returns before an early pipelined auth frame can close the session.
      if(head.length)queueMicrotask(()=>read(Buffer.alloc(0)))
      return ()=>{socket.off('data',read);socket.off('end',ended);socket.off('close',ended);socket.off('error',ended);parts=[];tail=Buffer.alloc(0)}
    }}
}

// The caller owns TLS keys and the listener. No default listener or cleartext mode.
export function mount(server,path,accept,loopbackTest=false) {
  const loopback = ip => ip === '127.0.0.1' || ip === '::1'
  const local = loopbackTest && server instanceof HttpServer && loopback(server.address()?.address)
  if((!(server instanceof HttpsServer) && !local)||!/^\/[a-zA-Z0-9/_-]+$/.test(path))throw Error('An existing HTTPS server and fixed path are required')
  const sessions=new Map()
  function upgrade(req,socket,head) {
    if(req.url!==path)return
    const key=req.headers['sec-websocket-key']
    const trusted = socket instanceof TLSSocket && socket.encrypted || local && loopback(socket.localAddress) && loopback(socket.remoteAddress)
    if(!trusted||req.method!=='GET'||req.headers.upgrade?.toLowerCase()!=='websocket'||
      !req.headers.connection?.toLowerCase().split(/\s*,\s*/).includes('upgrade')||req.headers['sec-websocket-version']!=='13'||
      req.headers.origin||typeof key!=='string'||!/^[A-Za-z0-9+/]{22}==$/.test(key)||sessions.size>=8){socket.destroy();return}
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+
      createHash('sha1').update(key+guid).digest('base64')+'\r\n\r\n')
    const wire=socketWire(socket,head)
    socket.once('close',()=>sessions.delete(wire))
    try{const owner=accept(wire);sessions.set(wire,()=>owner?.close())}catch{wire.close()}
  }
  server.on('upgrade',upgrade)
  return ()=>{server.off('upgrade',upgrade);for(const [wire,release] of sessions){release();wire.close()}sessions.clear()}
}

