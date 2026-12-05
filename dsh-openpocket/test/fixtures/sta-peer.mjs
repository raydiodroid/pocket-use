import {ackPacket,commandPacket,parseDatagram} from '../../lib/datalink.js'
import {decodeDuml,encodeDuml} from '../../lib/duml.js'

export function socketPeer(model = 'PP-101') {
  let receive, sessionId, closed = false
  const sent = []
  const sendFrame = (frame, kind=5) => {
    const data = kind === 1 ? ackPacket(sessionId,8,8,8,8) : commandPacket(sessionId,0x20,8,1,frame)
    if (kind !== 1) { receive(data); return }
    const piggy = new Uint8Array(34+frame.length)
    piggy.set(data); piggy.set(frame,34)
    const h=new DataView(piggy.buffer)
    h.setUint16(0,0x8000 | piggy.length,true); h.setUint16(32,frame.length,true)
    piggy[6]=1; piggy[7]=piggy.subarray(0,7).reduce((a,b)=>a^b)
    receive(piggy)
  }
  const socket = { onDatagram(cb) { receive=cb; return () => { receive=undefined } },
    async close() { closed=true }, async send(raw) {
      const d=parseDatagram(raw)
      if (!d.kind) {
        sessionId=d.session
        const h=raw.slice(0,9); h[0]=9; h[6]=0x80; h[7]=h.subarray(0,7).reduce((a,b)=>a^b); h[8]=1
        receive(h)
      } else if (d.kind===5) {
        const f=decodeDuml(d.content); sent.push(f)
        if (f.cmdSet===0 && f.cmdId===1) {
          const payload=new Uint8Array(18); payload.set(new TextEncoder().encode(model),2)
          sendFrame(encodeDuml({...f,sender:1,receiver:2,flags:0xc0,payload}),1)
        } else sendFrame(encodeDuml({...f,sender:f.receiver,receiver:2,flags:0xc0,payload:Uint8Array.of(0)}))
      }
    } }
  return {socket,sent,sendFrame,closed:()=>closed}
}
