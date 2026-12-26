import type {WebcamBridge} from './bridge.js'
import type {WebcamPosition} from './webcam.js'
import {DumlStream} from './duml.js'
import {angleDifference,levelPitchDeg,normalizeYawTravel} from './gimbal.js'
import {readAttitude,readBatteryTelemetry} from './telemetry.js'

export type WebcamTelemetry = Readonly<{
  state:'waiting'|'live'|'lost'|'mismatch'
  yawDeg?:number
  pitchDeg?:number
  rollDeg?:number
  batteryPercent?:number
  charging?:boolean
}>

// This receiver owns no command channel. Never feed these frames to a motion witness,
// an ACK waiter or the network session. The operator chooses the matching camera.
// Similar poses can reject a mismatch, but cannot establish a unique device identity.
export function watchWebcamTelemetry(open:NonNullable<WebcamBridge['openTelemetry']>,
    publish:(data:WebcamTelemetry)=>void) {
  let active:AbortController|undefined
  let closing=Promise.resolve()
  let reference:WebcamPosition|undefined
  let refresh:(()=>void)|undefined

  function stop() {
    active?.abort()
    active=undefined
    reference=undefined
    refresh=undefined
    return closing
  }
  function compare(position?:WebcamPosition) {
    reference=position
    refresh?.()
    if (active) return
    if (position?.pan===undefined || position.tilt===undefined) {
      publish({state:'waiting'})
      return
    }
    const owner=active=new AbortController()
    const {signal}=owner
    const streams={FFF4:new DumlStream(),FFF5:new DumlStream()}
    let seq:number|undefined, matches=0, misses=0
    let lastPose=-Infinity, lastBattery=-Infinity, lastRender=-Infinity
    let power:Pick<WebcamTelemetry,'batteryPercent'|'charging'>={}
    let angles:Pick<WebcamTelemetry,'yawDeg'|'pitchDeg'|'rollDeg'>={}
    let state:WebcamTelemetry['state']='waiting'
    function reset(next:'waiting'|'lost'|'mismatch') {
      matches=0
      if (next==='lost') misses=0
      if (state===next) return
      state=next
      publish({state})
    }
    publish({state})
    refresh=()=>{ if (!signal.aborted) { misses=0; reset('waiting') } }
    const disconnect=()=>{
      if (!signal.aborted) { reset('lost'); owner.abort() }
    }
    function receive(channel:'FFF4'|'FFF5',bytes:Uint8Array) {
      if (signal.aborted) return
      const now=performance.now()
      for (const frame of streams[channel].push(bytes)) {
        const battery=readBatteryTelemetry(frame)
        if (battery) {
          power={batteryPercent:battery.batteryPercent,...(battery.charging===null?{}:{charging:battery.charging})}
          lastBattery=now
          if (state==='live' && now-lastPose<=750) publish({state,...angles,...power})
          continue
        }
        const pose=readAttitude(frame)
        if (!pose || pose.i16At20Deg===undefined) continue
        const delta=seq===undefined ? 1 : (frame.seq-seq)&0xffff
        if (!delta || delta>=0x8000) continue
        seq=frame.seq
        if (lastPose!==-Infinity && now-lastPose>750) reset('lost')
        lastPose=now
        if (reference?.pan===undefined || reference.tilt===undefined) continue
        const yawDeg=Math.round(normalizeYawTravel(pose.yawRelativeDeg)*10)/10
        const pitchDeg=levelPitchDeg(pose),rollDeg=pose.rollDeg
        if (Math.abs(pose.yawRelativeDeg)>360 || Math.abs(pitchDeg)>95 || Math.abs(rollDeg)>180 ||
            Math.abs(angleDifference(yawDeg,-reference.pan))>2 || Math.abs(pitchDeg-reference.tilt)>2) {
          ++misses
          reset(misses>=3?'mismatch':'waiting')
          continue
        }
        misses=0
        if (++matches<3 || (state==='live' && now-lastRender<200)) continue
        lastRender=now
        state='live'
        angles={yawDeg,pitchDeg,rollDeg}
        publish({state,...angles,...(now-lastBattery<=3000?power:{})})
      }
    }
    // Serialize helper lifetimes even across immediate pause/resume. A stalled or
    // disconnected radio cannot block USB startup or trigger an automatic retry.
    closing=closing.then(async()=>{
      if (signal.aborted) return
      const timer=setTimeout(disconnect,12000)
      try {
        const source=await open(signal)
        clearTimeout(timer)
        const off:(()=>void)[]=[]
        try {
          if (signal.aborted) return
          const cancelled=new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}))
          off.push(source.onClose(disconnect),source.onNotification(receive))
          const started=performance.now()
          const expiry=setInterval(()=>{
            const now=performance.now()
            if (signal.aborted) return
            if (now-Math.max(lastPose,started)>5000) disconnect()
            else if (now-lastPose>750 && lastPose!==-Infinity) reset('lost')
          },200)
          off.push(()=>clearInterval(expiry))
          await cancelled
        } finally {
          for (const fn of off) fn()
          await source.close()
        }
      } finally {clearTimeout(timer)}
    }).catch(disconnect)
  }
  return {compare,stop}
}
