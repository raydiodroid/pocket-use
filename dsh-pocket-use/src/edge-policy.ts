import {AP_PEER, USB_PEER, directInterface} from './stream-config.js'
import {decodeDuml} from './duml.js'
import {appIdentityReplyPayload,appPresencePayload,handshakePacket,parseDatagram} from './datalink.js'
import {unpackBytes} from './native-port.js'
import type {BridgeSelection, Fields, NativeMethod} from './native-port.js'

const same=(a:Uint8Array,b:ArrayLike<number>)=>a.length===b.length&&a.every((v,i)=>v===b[i])
const text=new TextEncoder()
function frameOK(raw:Uint8Array,receiver:string,sta:boolean) {
  const f=decodeDuml(raw),p=f.payload
  if(f.version!==1||f.sender!==2)return false
  if(f.flags===0x40 && f.receiver===4 && f.cmdSet===4){
    if(f.cmdId===0x4c)return (p.length===2 && p[0]===254 && [1,2,3,4,5,6,8,9].includes(p[1])) ||
      (p.length===2 && [0,1,2].includes(p[0]) && p[1]===8)
    if(f.cmdId===0x50)return (p.length===4 && p[0]===0 && p[1]===4 && p[2]===1 && [0,1].includes(p[3])) ||
      (p.length===4 && p[0]===0 && p[1]===5 && p[2]===1 && [0,1,2].includes(p[3]))
    if(f.cmdId===0x0c){
      if(p.length!==8 || p[7]!==0)return false
      const d=new DataView(p.buffer,p.byteOffset,p.byteLength)
      const yaw=d.getInt16(0,true), roll=d.getInt16(2,true), pitch=d.getInt16(4,true)
      if(p[6]===0)return yaw===0 && roll===0 && pitch===0
      if(p[6]!==0xc1)return false
      // Live-calibrated Pocket 3 (01.07.05.01) 04/0C scale: 21.6 wire units per 1.0 deg/s => 2592 = 120 deg/s ceiling.
      return (yaw!==0 || roll!==0 || pitch!==0) &&
        Math.abs(yaw)<=2592 && Math.abs(roll)<=2592 && Math.abs(pitch)<=2592 &&
        yaw*yaw+roll*roll+pitch*pitch<=6718464
    }
    if(f.cmdId!==0x14 || p.length!==8)return false
    const rollIgnored=p[6]===4 && p[2]===0 && p[3]===0
    const threeAxis=p[6]===0
    if(!rollIgnored && !threeAxis)return false
    const d=new DataView(p.buffer,p.byteOffset,p.byteLength)
    const yaw=d.getInt16(0,true), roll=d.getInt16(2,true), pitch=d.getInt16(4,true)
    if(Math.abs(yaw)>450 || Math.abs(pitch)>300 || Math.abs(roll)>300 || (yaw===0 && pitch===0 && roll===0))return false
    const dist=Math.hypot(yaw,pitch,roll)
    // Hard bounds: 5..120 deg/s angular rate and >=0.2s (2 ticks) minimum motor duration.
    const minTicks=Math.max(2,Math.ceil(dist/120)), maxTicks=Math.min(255,Math.max(5,Math.ceil(dist/5)))
    return p[7]>=minTicks && p[7]<=maxTicks
  }
  if(f.flags===0x40 && f.receiver===1 && f.cmdSet===2){
    if(f.cmdId===0x01)return same(p,[1])
    if(f.cmdId===0x02)return same(p,[0])||same(p,[1])
    if(f.cmdId===0x12)return same(p,[0,1])||same(p,[0,3])
    if(f.cmdId===0x1e)return same(p,[1,0])||same(p,[4,0])
    if(f.cmdId===0x24)return p.length===1 && (p[0]===1 || p[0]===2)
    if(f.cmdId===0x28){
      if(p.length!==7 || p[0]!==1 || p[3]!==0 || p[4]!==0 || p[5]!==0 || p[6]!==0x40)return false
      const code=p[1]|(p[2]<<8)
      const denom=code&0x7fff
      return (code&0x8000)!==0 ? (denom>=30 && denom<=8000) : [1,2,4,8].includes(code)
    }
    if(f.cmdId===0x29 || f.cmdId===0x2b || f.cmdId===0x69 || f.cmdId===0xa0)return p.length===0
    if(f.cmdId===0x2a)return p.length===1 && (p[0]===0 || (p[0]>=2 && p[0]<=9))
    if(f.cmdId===0x2c){
      if(same(p,[0,0,0,0,0]))return true
      if(p.length===5 && p[0]===6 && p[3]===0 && p[4]===0){
        const k=p[1]|(p[2]<<8)
        return k>=20 && k<=100
      }
      return false
    }
    if(f.cmdId===0x2e)return p.length===1 && p[0]>=7 && p[0]<=25
    if(f.cmdId===0x42)return p.length===1 && [0x00,0x3c,0x3d].includes(p[0])
    if(f.cmdId===0x46)return p.length===1 && [0,1,2].includes(p[0])
    if(f.cmdId===0x4a)return p.length===6 && p[0]===0 && p[1]===1 && [0,3,5,7].includes(p[2]) && p[3]===0 && p[4]===0 && p[5]===0
    if(f.cmdId===0x68)return p.length===1 && (p[0]===0 || p[0]===1)
    if(f.cmdId===0x8e){
      if(same(p,[0,1,0x0f,0]) || same(p,[0,1,0x3b,0]))return true
      if(p.length===6 && p[0]===1 && p[1]===1 && p[2]===0x0f && p[3]===0 && p[4]===1 && p[5]>=1 && p[5]<=7)return true
      if(p.length===7 && p[0]===1 && p[1]===1 && p[2]===0x3b && p[3]===0 && p[4]===2 && p[5]===1 && (p[6]===0 || p[6]===1))return true
      return false
    }
    if(f.cmdId===0xa5)return same(p,[0])
    if(f.cmdId===0xa6){
      if(p.length!==21 || p[1]!==0 || p[2]!==0)return false
      const dv=new DataView(p.buffer,p.byteOffset,p.byteLength)
      const cx=dv.getFloat32(5,true), cy=dv.getFloat32(9,true), w=dv.getFloat32(13,true), h=dv.getFloat32(17,true)
      if(![cx,cy,w,h].every(Number.isFinite))return false
      if(p[0]===0 && cx===0 && cy===0 && w===0 && h===0)return true
      if(p[0]!==1)return false
      const minTrackSpan=Math.fround(0.02)
      return cx>=0 && cx<=1 && cy>=0 && cy<=1 && w>=minTrackSpan && w<=1 && h>=minTrackSpan && h<=1
    }
    if(f.cmdId===0xb8){
      if(same(p,[0xff,0,0,0]))return true
      if(p.length===4 && p[0]===0x0a && p[1]===0x4e){
        const pos=p[2]|(p[3]<<8)
        return pos>=200 && pos<=800
      }
      return false
    }
    if(f.cmdId===0xe1)return p.length===1 && [0x00,0x01,0x02,0x05,0x0a,0x0c,0x18,0x1a,0x28].includes(p[0])
    if(f.cmdId===0xff)return same(p,[0,0x15,0,0x0d,0,0,0])||same(p,[0,0x15,0,0x01,0,0,0])
  }
  if(f.flags===0x40 && f.receiver===8 && f.cmdSet===8 && f.cmdId===0x79)return same(p,[0])
  if(f.cmdSet===0 && f.cmdId===1 && [1,4].includes(f.receiver))return f.flags===0x40 && !p.length
  if(f.cmdSet===0 && f.cmdId===0x81 && f.receiver===0x48 && f.flags===0xc0)return same(p,appIdentityReplyPayload)
  if(f.cmdSet===0 && f.cmdId===0x88 && f.receiver===0x28)return f.flags===0x40 && same(p,appPresencePayload)
  if(sta)return false
  if(f.receiver===7 && f.cmdSet===7 && f.cmdId===0x46)return f.flags===0xc0&&same(p,[0])
  if(f.flags!==0x40)return false
  if(f.receiver===240&&f.cmdSet===0&&f.cmdId===0x2b)return same(p,[4,0])
  if(f.receiver===72&&f.cmdSet===0&&f.cmdId===0x81)return same(p,[65,80,80,0,0,0,0,0,2,...new Uint8Array(8),2,8,...new Uint8Array(11)])
  if(f.receiver===7&&f.cmdSet===7){
    if(f.cmdId===0x19 || f.cmdId===0x07 || f.cmdId===0x0e)return !p.length
    if(f.cmdId===0x48)return same(p,[0])
    if(f.cmdId===0x45)return same(p,[14,...text.encode('dsh-pocket-use'),4,...text.encode('osmo')])
    if(f.cmdId===0x47)return p[0]>=1&&p[0]<=32&&p.length===p[0]+2+p[p[0]+1]
  }
  if(f.receiver!==8)return false
  if(f.cmdSet===2 && f.cmdId===0xe1)return same(p,[1])||same(p,[26])
  if(f.cmdSet===2 && f.cmdId===0x8e)return [0,1].some(n=>same(p,[1,1,26,0,1,n]))
  if(f.cmdSet===8 && f.cmdId===0x78 && p.length>=15){
    const url=text.encode('rtmp://'+receiver+':1935/live/pocket'),rate=p[4]+p[5]*256
    return [0x04,0x0a,0x47].includes(p[3]) && rate>=1000 && rate<=20000 &&
      [2,3].includes(p[6]) && [0,1].includes(p[7]) && [2,3].includes(p[8]) &&
      same(p,[0,url.length+11,0,p[3],p[4],p[5],p[6],p[7],p[8],0,0,0,url.length,0,...url])
  }
  return false
}
export function checkEdgeCall(method:NativeMethod,args:Fields,selection:BridgeSelection) {
  const keys=Object.keys(args)
  const usb=selection.deviceId==='usb_rndis'
  if (usb && (method.startsWith('ble.') || method.startsWith('rtmp.') || method==='sta.open' || method==='sta.close')) return false
  if (method==='ap.open') {
    const peer=keys.length===0 ? AP_PEER : args.peer
    return (keys.length===0 || (keys.length===1 && keys[0]==='peer')) &&
      peer===(usb ? USB_PEER : AP_PEER) && directInterface(selection.localAddress,peer)
  }
  if(method==='ble.connect')return keys.length===1 && args.id===selection.deviceId
  if(method==='rtmp.listen')return keys.length===4 && args.localAddress===selection.localAddress &&
    args.port===1935&&args.app==='live'&&args.streamKey==='pocket'
  if(method==='ble.write'||method==='sta.send'){
    if(keys.length!==1)return false
    const raw=unpackBytes(args.bytes,method==='ble.write'?1023:16383)
    if(method==='ble.write')return frameOK(raw,selection.localAddress,false)
    const d=parseDatagram(raw)
    if(!d)return false
    if(d.kind===0)return same(raw,handshakePacket(d.session))
    if(d.kind===4)return raw.length===34 && !d.content.length
    return d.kind===5 && frameOK(d.content,selection.localAddress,true)
  }
  const validId=typeof args.id==='string'&&args.id.length>0&&args.id.length<=256
  if(method==='audio.begin')return keys.length===2&&validId&&Number.isSafeInteger(args.rate)&&Number(args.rate)>=8000&&Number(args.rate)<=192000
  if(method==='audio.chunk')return keys.length===2&&validId&&unpackBytes(args.bytes,65536).length%2===0
  if(method==='audio.end')return keys.length===1&&validId
  if(method==='display.montage') {
    const rows=args.frames
    return keys.length===1 && Array.isArray(rows) && rows.length>=2 && rows.length<=8 &&
      rows.every(r=>r && Number.isFinite(r.ptsMs) && typeof r.jpeg==='string' && r.jpeg.length>0) &&
      rows.reduce((size,r)=>size+r.jpeg.length,0)<=1500000
  }
  if(method==='display.crop') {
    const {jpeg,x,y,width,height}=args as Record<string,unknown>
    return keys.length===5 && typeof jpeg==='string' && jpeg.length>0 && jpeg.length<=1500000 &&
      typeof x==='number' && typeof y==='number' && typeof width==='number' && typeof height==='number' &&
      [x,y,width,height].every(Number.isFinite) && x>=0 && y>=0 && width>=0.05 && height>=0.05 &&
      width<=1 && height<=1 && x+width<=1.001 && y+height<=1.001
  }
  if(method==='display.update')return keys.length===1&&!!args.view&&typeof args.view==='object'&&!Array.isArray(args.view)&&JSON.stringify(args.view).length<65536
  return keys.length===0 && ['ble.scan','ble.arm','ble.disconnect','rtmp.stop','sta.open','sta.close',
    'ap.close','audio.stop','mic.open','mic.close','stop'].includes(method)
}

