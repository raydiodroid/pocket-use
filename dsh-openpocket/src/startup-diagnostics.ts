// Only this catalogue and bounded protocol observations can reach the operator.
const codes = {
  FORM_INVALID:['form','请核对设备、私网 IPv4、画质及热点名称的 UTF-8 字节长度。'],
  WIFI_KEYCHAIN_UNAVAILABLE:['wifi-keychain','未能从系统读取该网络密码（可能未保存密码、通过 iPhone 自动热点连接，或取消了系统授权），请取消勾选后手动输入密码。'],
  WIFI_SAVED_UNAVAILABLE:['wifi-saved','未能读取已保存的 Wi-Fi 凭据，请重新输入密码或点击「清除已保存」后重试。'],
  START_FAILED:['startup','设备启动未完成，请重新扫描后重试。'],
  WEBCAM_UNAVAILABLE:['webcam','请用 USB 数据线连接一台 Pocket 3，在相机上选择 Webcam，并关闭占用相机的应用。'],
  WEBCAM_AMBIGUOUS:['webcam','找到多个候选设备，无法唯一确认相机或机身麦。请只连接一台相机。'],
  WEBCAM_PERMISSION:['webcam','请检查相机权限。启用机身麦时也需要麦克风权限。'],
  WEBCAM_FORMAT:['webcam','无法使用所选视频规格，请尝试 720p 和 30 fps。'],
  WEBCAM_AUDIO:['webcam','无法确认或打开同一台相机的 USB 机身麦。可关闭机身麦后重试。'],
  WEBCAM_DISCONNECTED:['webcam','USB 相机已断开或停止送出媒体。请检查数据线并手动重连。'],
  WEBCAM_TIMEOUT:['webcam','等待 USB 相机视频或已选机身麦超时。'],
  WEBCAM_PROTOCOL:['webcam','相机助手返回的媒体或协议不符合预期，请检查助手版本。'],
  HELPER_START:['helper','无法启动或认证本机助手，请重新编译并检查 helper 路径和执行权限。'],
  APPLE_BRIDGE_VERSION:['helper','云台控制版本不匹配。请使用配套源码重新编译助手或更新内嵌宿主。'],
  WINDOWS_WORKER_START:['helper','媒体助手握手失败。请将原生助手与插件一同升级。使用旧版桥时请检查 Python、worker.py 和 FFmpeg 路径。'],
  BLE_SCAN_TIMEOUT:['scan','蓝牙扫描未在期限内完成，请检查系统蓝牙权限并重试。'],
  BLE_UNAUTHORIZED:['bluetooth','系统未授权蓝牙，请在系统隐私设置中检查本机助手的权限。'],
  BLE_UNAVAILABLE:['bluetooth','系统蓝牙当前不可用，请检查蓝牙状态。'],
  BLE_CONNECT_TIMEOUT:['ble-connect','连接所选相机超时，请靠近相机并重新扫描。'],
  BLE_CONNECT_FAILED:['ble-connect','无法连接所选相机，请检查相机状态和其他客户端连接。'],
  BLE_SERVICE_MISSING:['gatt','所选设备未提供 FFF0 服务。'],
  BLE_CHARACTERISTICS_MISSING:['gatt','相机未提供所需的 FFF4/FFF5 特征或属性。'],
  BLE_NOTIFY_FAILED:['gatt','未能启用 FFF4 必需通知，请检查相机是否已被其他客户端占用。'],
  BLE_ARM_UNSUPPORTED:['gatt','FFF4 不支持带 GATT 回执的写入，无法确认通知通道就绪。'],
  BLE_ARM_FAILED:['gatt','FFF4 通知通道就绪写入未得到确认。'],
  BLE_WRITE_UNSUPPORTED:['gatt','FFF5 无可用的写入模式或有效写入长度。'],
  BLE_WRITE_FAILED:['gatt','FFF5 写入失败或未在期限内送出。'],
  BLE_DISCONNECTED:['ble-connect','相机蓝牙连接已断开。'],
  NATIVE_REJECTED:['helper','本机助手拒绝了该操作。'],
  NATIVE_UNAVAILABLE:['helper','本机助手无法完成该操作。'],
  PAIR_WAKE:['pairing','相机唤醒（00/2B）失败。'],
  PAIR_REGISTER:['pairing','客户端注册（00/81）失败。'],
  PAIR_RESULT:['pairing','未能确认 07/45 配对结果。'],
  PAIR_APPROVAL:['approval','未能确认 07/46，请检查 Pocket 3 屏幕上的配对提示。'],
  PAIR_REQUIRED:['approval','机身返回已配对状态，本次要求首次配对确认。'],
  AP_CREDS_FAILED:['ap-prepare','未能通过蓝牙读取 Pocket 3 自带热点的名称或密码（07/07 / 07/0E），请确认相机已开启无线连接。'],
  WIFI_SWITCH_FAILED:['wifi-switch','未能自动连接 Pocket 3 热点。请检查当前网络，必要时手动连接相机热点后重试。'],
  WIFI_DHCP_TIMEOUT:['wifi-switch','连接 Pocket 3 热点后未及时获取到 192.168.2.x 地址。请检查当前网络后重试。'],
  MAC_WIFI_SWITCH_FAILED:['wifi-switch','未能自动连接 Pocket 3 热点。请检查当前网络后重试。'],
  MAC_WIFI_DHCP_TIMEOUT:['wifi-switch','连接 Pocket 3 热点后未及时获取到 192.168.2.x 地址。请检查当前网络后重试。'],
  AP_LIVEVIEW_TIMEOUT:['waiting','已连上 Pocket 3 热点并完成 UDP:9004 握手，但 15 秒内未收到原生 H.264 实时画面（00/88）。'],
  STREAM_ENTER:['entering','未确认进入直播模式（02/E1）。'],
  WIFI_JOIN:['joining','相机加入热点（07/47）未获确认，请核对热点可用性和本次使用的密码。'],
  RTMP_CONFIG:['configuring','相机未确认 RTMP 接收地址和画质设置（08/78）。'],
  STREAM_START:['starting','相机未确认启动直播（02/8E）。'],
  STREAM_STOP:['stopping','相机未确认停止直播（02/8E），请核对机身状态。'],
  STREAM_EXIT:['exiting','相机未确认退出直播模式（02/E1），请核对机身状态。'],
  RTMP_BIND_ADDRESS:['rtmp-listen','本机没有可绑定的所选 IPv4，请重新选择接收网卡。'],
  RTMP_BIND_PORT:['rtmp-listen','RTMP 端口 1935 已被占用，请检查已有接收器。'],
  RTMP_BIND:['rtmp-listen','本机 RTMP 接收器未能开始监听。'],
  RTMP_EARLY:['rtmp-receive','相机起播前已收到其他推流连接。请停止旧推流后重试，或填写固定的相机 IPv4。'],
  RTMP_HANDSHAKE:['rtmp-handshake','已收到 TCP 连接，RTMP 握手未通过。'],
  RTMP_COMMAND:['rtmp-publish','RTMP 命令、应用或流名称未通过校验。'],
  RTMP_HEVC_UNAVAILABLE:['rtmp-media','系统未提供可用的 HEVC 解码器。请安装系统 HEVC 视频扩展，或将相机切换为 H.264。'],
  RTMP_MEDIA:['rtmp-media','RTMP 媒体解析或音视频解码失败。'],
  RTMP_TIMEOUT:['rtmp-receive','RTMP 发布端数据超时。'],
  RTMP_DISCONNECTED:['rtmp-receive','RTMP 发布端已断开。'],
  RTMP_PIPE:['rtmp-receive','桌面接收器与媒体助手之间的传输失败。'],
  MEDIA_WAIT:['waiting','30 秒内未同时收到起播回执之后的 JPEG 和机身麦 PCM。'],
  STA_CONTROL:['sta','无法确认发布者或建立相机 STA 控制通道，请核对发布地址和相机状态。'],
  STA_HANDSHAKE:['sta','UDP:9004 未完成 Datalink 握手（link_ver=1）。请检查连接模式、本机地址与相机状态。'],
  STA_IDENTITY:['sta','UDP:9004 握手已完成，未取得匹配的 PP-101 型号回包，云台控制未启用。'],
  SESSION_START:['session','未能为当前会话启用控制或声源。'],
  START_CANCELLED:['startup','启动已中止。'],
  RECONNECT_UNAVAILABLE:['reconnect','当前没有可用的已保存重连记录。连接新设备或切换新 Wi-Fi 后需在 OpenPocket 面板重新选择并输入信息；出于安全考虑，插件仅保留最近一次成功连接的单条记录，不会保存所有历史设备或 Wi-Fi 凭据。'],
  RECONNECT_WIFI_CHANGED:['reconnect','当前主机连接的 Wi-Fi 与已保存网络不一致。切换新 Wi-Fi 后请在 OpenPocket 面板重新输入网络信息；出于安全考虑，插件不会保存所有历史 Wi-Fi 凭据，且不会自动切换宿主网络。'],
  RECONNECT_DEVICE_NOT_FOUND:['reconnect','附近未扫描到上次绑定的 Pocket 3（可能已关机、超出蓝牙距离或更换了新设备）。请确认相机已开机；若连接新设备，请在 OpenPocket 面板重新扫描并连接（出于安全考虑，插件不会盲连未绑定的陌生蓝牙设备）。'],
  RECONNECT_INTERFACE_UNAVAILABLE:['reconnect','上次使用的局域网接收地址已不可用且当前存在多块网卡，无法自动确定接收接口。请在 OpenPocket 面板确认接收网卡后连接。'],
  RECONNECT_BUSY:['reconnect','控制台当前正在扫描、连接或停止中，请稍后再试。'],
} as const
export type DiagnosticCode = keyof typeof codes
const reasons = {write:'写入未确认', timeout:'等待应答超时', shape:'应答格式未识别', status:'相机返回失败状态'} as const
export interface FrameCoordinate {
  readonly sender: number
  readonly cmdSet: number
  readonly cmdId: number
  readonly flags: number
  readonly length: number
}
const maxCoordinates = 6
function unsigned(value:unknown, max:number):value is number {
  return typeof value==='number' && Number.isInteger(value) && value>=0 && value<=max
}
function hexByte(value:number):string { return value.toString(16).padStart(2,'0') }
/** Keep only numeric DUML header fields and payload length, in first-seen order. */
export function recordCoordinate(coordinates:FrameCoordinate[], candidate:FrameCoordinate):void {
  if (coordinates.length>=maxCoordinates || !candidate || typeof candidate!=='object') return
  const {sender,cmdSet,cmdId,flags,length}=candidate
  if (!unsigned(sender,255) || !unsigned(cmdSet,255) || !unsigned(cmdId,255) ||
      !unsigned(flags,255) || !unsigned(length,1010)) return
  if (!coordinates.some(c=>c.sender===sender && c.cmdSet===cmdSet && c.cmdId===cmdId && c.flags===flags && c.length===length)) {
    coordinates.push(Object.freeze({sender,cmdSet,cmdId,flags,length}))
  }
}
function formatCoordinate({sender,cmdSet,cmdId,flags,length}:FrameCoordinate):string {
  return `${hexByte(sender)}:${hexByte(cmdSet)}/${hexByte(cmdId)}:${hexByte(flags)}:${length}`
}
interface Detail {
  command?: string
  reason?: keyof typeof reasons
  length?: number
  status?: number
  substatus?: number
  coordinates?: readonly FrameCoordinate[]
  attStatus?: number
  tcp?: boolean
  published?: boolean
  earlyVideo?: boolean
  earlyAudio?: boolean
  video?: boolean
  audio?: boolean
}
export interface PublicDiagnostic {stage:string; code:DiagnosticCode; message:string}
function validCode(value:unknown):value is DiagnosticCode {
  return typeof value==='string' && Object.hasOwn(codes,value)
}
function nativeCode(value:unknown):value is DiagnosticCode {
  return validCode(value) && /^(?:BLE_|WEBCAM_|NATIVE_|RTMP_(?:BIND|HANDSHAKE|COMMAND|MEDIA|HEVC_UNAVAILABLE|TIMEOUT|DISCONNECTED|PIPE))/.test(value)
}
export function nativeFailure(value:unknown):StartupError|undefined {
  const code=(value as {code?:unknown}|null)?.code
  if(nativeCode(code))return new StartupError(code,{attStatus:(value as {attStatus?:number}).attStatus})
}
export class StartupError extends Error {
  readonly code:DiagnosticCode
  readonly stage:string
  readonly detail:Readonly<Detail>
  constructor(code:DiagnosticCode, observations:Detail={}) {
    const safeCode=validCode(code)?code:'START_FAILED'
    const [stage,text]=codes[safeCode]
    const detail:Detail={}, notes:string[]=[]
    if(observations.command && ['00/2B','00/81','07/45','07/46','02/E1','07/47','08/78','02/8E'].includes(observations.command)) {
      detail.command=observations.command;notes.push(detail.command)
    }
    if(typeof observations.reason==='string' && Object.hasOwn(reasons,observations.reason)) {
      detail.reason=observations.reason;notes.push(reasons[observations.reason])
    }
    const {length,status,substatus,attStatus}=observations
    if(unsigned(length,1010)) {
      detail.length=length;notes.push('回复长度 '+detail.length+' B')
    }
    if(unsigned(status,255)) {
      detail.status=status
      let bytes='0x'+hexByte(status)
      if(length===2 && unsigned(substatus,255)) {
        detail.substatus=substatus
        bytes+=' 0x'+hexByte(substatus)
      }
      notes.push('状态字节 '+bytes)
    }
    if(detail.reason==='timeout' && Array.isArray(observations.coordinates)) {
      const coordinates:FrameCoordinate[]=[]
      for(const candidate of observations.coordinates.slice(0,maxCoordinates)) recordCoordinate(coordinates,candidate)
      detail.coordinates=Object.freeze(coordinates)
      notes.push(coordinates.length ? '收到的帧坐标 '+coordinates.map(formatCoordinate).join('、') : '未收到可解析的 DUML 帧')
    }
    if(safeCode.startsWith('BLE_') && typeof attStatus==='number' && Number.isInteger(attStatus) && attStatus>=1 && attStatus<=255) {
      detail.attStatus=attStatus;notes.push('ATT 0x'+attStatus.toString(16).padStart(2,'0'))
    }
    for(const [key,label] of [['tcp','TCP'],['published','publish'],['video','JPEG'],['audio','PCM']] as const) {
      if(typeof observations[key]==='boolean') {detail[key]=observations[key];notes.push(label+(detail[key]?' 已收到':' 未收到'))}
    }
    for(const [key,label] of [['earlyVideo','JPEG'],['earlyAudio','PCM']] as const) {
      if(observations[key]===true){detail[key]=true;notes.push('起播回执前收到 '+label)}
    }
    super(notes.length ? text.replace(/。$/,'')+'（'+notes.join('，')+'）。' : text)
    this.code=safeCode;this.stage=stage;this.detail=Object.freeze(detail)
    Object.freeze(this)
  }
}
export function startupFailure(error:unknown, fallback:DiagnosticCode):StartupError {
  return error instanceof StartupError ? new StartupError(error.code,error.detail) : new StartupError(fallback)
}
export function publicDiagnostic(error:unknown, fallback:DiagnosticCode):PublicDiagnostic {
  const {stage,code,message}=startupFailure(error,fallback)
  return {stage,code,message}
}
