import {StartupError} from './startup-diagnostics.js'
import {isPresetSlot} from './presets.js'
import type {PresetSlot} from './types.js'
import type {WebcamReading} from './bridge.js'
import {untilAbort} from './transaction.js'
import type {HardwareBridge, MediaListener, Unsubscribe, WebcamControl, WebcamInfo, WebcamSource, WebcamBridge} from './bridge.js'

export type WebcamResolution = '720p' | '1080p' | '4k'
export type WebcamFps = 24 | 25 | 30
export type WebcamProfile = { resolution:WebcamResolution; fps:WebcamFps; audio:boolean }
export type WebcamRequest = WebcamControl | {axis:'read'} | {axis:'step';pan:number;tilt:number}
  | {axis:'preset';action:'save'|'goto'|'clear';slot:PresetSlot}
export type WebcamPosition = Readonly<{pan?:number;tilt?:number;roll?:number;zoom?:number;atMs:number}>
export type WebcamState = Readonly<{
  position?:WebcamPosition
  presets:Readonly<Partial<Record<PresetSlot,Readonly<{pan:number;tilt:number}>>>>
}>
export type {WebcamControl, WebcamInfo, WebcamSource, WebcamBridge} from './bridge.js'

function record(v:unknown):v is Record<string,unknown> {
  return v!==null && typeof v==='object' && !Array.isArray(v)
}
function exact(v:Record<string,unknown>, keys:string[]) {
  return Object.keys(v).length===keys.length && keys.every(k=>Object.hasOwn(v,k))
}
function integer(v:unknown,low:number,high:number) {
  return typeof v==='number' && Number.isInteger(v) && v>=low && v<=high
}

export function validWebcamControl(v:unknown):v is WebcamControl {
  if (!record(v)) return false
  if (v.axis==='panTilt') return exact(v,['axis','pan','tilt']) && integer(v.pan,-35,215) && integer(v.tilt,-90,90)
  return exact(v,['axis','value']) && (v.axis==='roll' && integer(v.value,-30,30) ||
    v.axis==='zoom' && integer(v.value,100,400))
}

// Only absolute targets cross the native write boundary. A step or a saved
// position is resolved in the live session, never in an untrusted client.
export function validWebcamRequest(v:unknown):v is WebcamRequest {
  if (!record(v)) return false
  if (v.axis==='read') return exact(v,['axis'])
  if (v.axis==='step') return exact(v,['axis','pan','tilt']) &&
    integer(v.pan,-5,5) && integer(v.tilt,-5,5) && (v.pan!==0 || v.tilt!==0)
  if (v.axis==='preset') return exact(v,['axis','action','slot']) && isPresetSlot(v.slot) &&
    (v.action==='save'||v.action==='goto'||v.action==='clear')
  return validWebcamControl(v)
}

export function validWebcamReading(v:unknown,info:WebcamInfo):v is WebcamReading {
  if (!record(v) || !info.readback || !info.controls.length) return false
  const axes=info.controls
  const keys=axes.flatMap(k=>k==='panTilt'?['panArcsec','tiltArcsec']:[k])
  return exact(v,keys) &&
    (!axes.includes('panTilt') || (integer(v.panArcsec,-126000,774000) && integer(v.tiltArcsec,-324000,324000))) &&
    (!axes.includes('roll') || integer(v.roll,-30,30)) &&
    (!axes.includes('zoom') || integer(v.zoom,100,400))
}

export function webcamPosition(reading:WebcamReading,info:WebcamInfo):WebcamPosition {
  if (!validWebcamReading(reading,info)) throw Error('Webcam 读回数据异常。')
  return Object.freeze({
    ...(reading.panArcsec!==undefined ? {pan:reading.panArcsec/3600,tilt:reading.tiltArcsec!/3600} : {}),
    ...(reading.roll!==undefined ? {roll:reading.roll}:{}),
    ...(reading.zoom!==undefined ? {zoom:reading.zoom}:{}),
    atMs:Date.now(),
  })
}

export function webcamMatches(pos:WebcamPosition,goal:WebcamControl) {
  return goal.axis==='panTilt' ? goal.pan===pos.pan && goal.tilt===pos.tilt : pos[goal.axis]===goal.value
}

export function validWebcamProfile(v:unknown):v is WebcamProfile {
  if (!record(v) || !exact(v,['resolution','fps','audio'])) return false
  if (v.resolution!=='720p' && v.resolution!=='1080p' && v.resolution!=='4k') return false
  if (v.fps!==24 && v.fps!==25 && v.fps!==30) return false
  if (v.resolution==='720p' && v.fps===24) return false
  return typeof v.audio==='boolean'
}

export function validWebcamInfo(v:unknown):v is WebcamInfo {
  if (!record(v) || !exact(v,['width','height','fps','audio','controls',...(v.readback===true?['readback']:[])]) ||
      typeof v.audio!=='boolean' || (v.fps!==24 && v.fps!==25 && v.fps!==30) || !Array.isArray(v.controls) ||
      (v.readback===true && !v.controls.length) || v.controls.length>3 || new Set(v.controls).size!==v.controls.length ||
      !v.controls.every(c=>['panTilt','roll','zoom'].includes(c))) return false
  const {width:w,height:h}=v
  const is720 = w===1280 && h===720 || w===720 && h===1280
  if (is720 && v.fps===24) return false
  return is720 || w===1920 && h===1080 || w===1080 && h===1920 || w===3840 && h===2160 || w===2160 && h===3840
}

export function hasLiveVideo(state:{rtmp:string;networkMode?:string;webcam?:WebcamInfo}) {
  return state.rtmp==='streaming' || state.networkMode==='usb_webcam' && !!state.webcam
}

/** A ready event describes the format. Require actual samples before marking a session live. */
export async function waitForWebcam(webcam:WebcamBridge,signal:AbortSignal) {
  let video=false, audio=!webcam.info.audio
  let received!:()=>void
  const ready=new Promise<void>(resolve=>{received=resolve})
  const timeout=AbortSignal.timeout(8000)
  const off:Unsubscribe[]=[]
  try {
    off.push(webcam.media.onFrame(()=>{video=true; if (audio) received()}))
    if (!audio) off.push(webcam.media.onCameraPcm(()=>{audio=true; if (video) received()}))
    await untilAbort(ready,AbortSignal.any([signal,timeout]))
  } catch (error) {
    if (timeout.aborted && !signal.aborted) throw new StartupError('WEBCAM_TIMEOUT')
    throw error
  } finally { for (const fn of off) fn() }
}

/** The media bridge never scans, acquires a second mic or publishes to the network.
 * A selected telemetry source is independent of the command transport. */
export async function webcamLease(source:WebcamSource,profile:WebcamProfile,
    cropImage?:HardwareBridge['display']['cropImage'],openTelemetry?:WebcamBridge['openTelemetry']) {
  const data=source.info
  const expectedShortEdge = profile.resolution === '4k' ? 2160 : parseInt(profile.resolution, 10)
  if (!validWebcamProfile(profile) || !validWebcamInfo(data) || data.audio!==profile.audio ||
      (data.readback && typeof source.readControl!=='function') ||
      data.fps!==profile.fps || Math.min(data.width,data.height)!==expectedShortEdge) {
    await source.stop().catch(()=>{})
    throw new StartupError('WEBCAM_FORMAT')
  }
  const info=Object.freeze({...data,controls:Object.freeze([...data.controls])})
  const epoch=crypto.randomUUID()
  const now=()=>({epoch,atMs:performance.now()})
  const unused=async ():Promise<never>=>{throw new Error('Unsupported in USB Webcam mode')}
  const noop=()=>{}
  let closing:Promise<void>|undefined
  const close=()=>closing ??= source.stop()
  const media:MediaListener={
    previewId:epoch,stop:close,
    onFrame:fn=>source.onFrame(frame=>fn({...frame,received:now(),captureEarliestMs:null})),
    onCameraPcm:fn=>info.audio ? source.onCameraPcm(chunk=>fn({...chunk,source:'camera_mic',received:now()})) : noop,
  }
  const bridge:HardwareBridge={
    webcam:{info,media,openTelemetry,onClose:fn=>source.onClose(fn),setPrivacyPaused:p=>source.setPrivacyPaused(p),
      ...(info.readback ? {readControl:(s:AbortSignal)=>source.readControl!(s)} : {}),
      setControl:(cmd,s)=>source.setControl(cmd,s)},
    ble:{scan:unused,connect:unused},rtmp:{listen:unused},
    audioOut:{play:unused,stop:async()=>{},onPlayback:()=>noop},
    display:{cropImage,update:noop,onAction:()=>noop},
    lifecycle:{now,onEvent:()=>noop,openUserMic:unused},
  }
  return {bridge,close}
}
