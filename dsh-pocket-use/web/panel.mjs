const byId = id => document.getElementById(id)
const inSidebar = document.documentElement?.hasAttribute?.('data-codex-sidebar') === true
const main = byId('panel')
const notice = byId('notice')
const statusText = { connected: '在线', disconnected: '离线', stopped: '未起播', listening: '监听中', streaming: '推流中',
  available: '可用', unavailable: '不可用', unknown: '未知', image: '图像直连', 'vl-fallback': 'VL 转述', text: '仅文本' }
const gimbalModeText = { follow: '跟随', fpv: 'FPV', lock: '锁定' }
const captureModeText = {
  slow_motion: '慢动作', video: '视频', timelapse: '延时', photo: '拍照',
  hyperlapse: '运动延时', panorama: '全景', motionlapse: '轨迹延时', livestream: '直播中', low_light: '低光',
}
let latest, connected = false, previousProfile
let selected, scannedGeneration, previousStage, shownFailure, scanRequest, submitPending, reconnectPending
let localStreamBusy = false, deviceCtrlBusy = false, debugAccessBusy = false, savedWifiBusy = false
let privacyBusy = false, controlSequence = 0, autoPublisher = ''
let uvcHold
const uvcStick = byId('uvc-joystick'), uvcSlot = byId('uvc-preset-slot')
const uvcDirections = [['uvc-pan-minus',-1,0],['uvc-pan-plus',1,0],['uvc-tilt-minus',0,-1],['uvc-tilt-plus',0,1]]
const uvcStepButtons = [['uvc-step-1',1],['uvc-step-2',2],['uvc-step-5',5]]
const uvcZoomPresets = [['uvc-zoom-100',100],['uvc-zoom-150',150],['uvc-zoom-200',200],['uvc-zoom-300',300],['uvc-zoom-400',400]]
const uvcRollPresets = [['uvc-roll-m15',-15],['uvc-roll-0',0],['uvc-roll-p15',15]]
const uvcPresetSlots = ['A','B','C','D','E','F']
let uvcSliderDragging = null
let savedWifiMeta = null, savedWifiHydrated = false, userEditedSsid = false, reconnectProfile = null
let access = {}, lookupBlocked = false, switchBlocked = false
const RATE_MIN = 5, RATE_MAX = 120, RATE_DEFAULT = 60
let desiredRateDps = RATE_DEFAULT, rateDragging = false, lastSyncedRateEpoch = null
let desiredCurve = 'progressive', lastSyncedCurveEpoch = null
let lastSyncedParamsEpoch = null, lastGimbalNotice = ''
let trackArmed = false, trackDrag = null
const gimbalRateSlider = byId('gimbal-rate-slider'), gimbalRateValue = byId('gimbal-rate-value')
const previewFrame = byId('preview-frame'), trackToggle = byId('track-toggle'), trackStop = byId('track-stop')
const trackOverlay = byId('track-overlay'), trackBoxLive = byId('track-box-live'), trackBoxDraft = byId('track-box-draft')
const privacyToggle = byId('privacy-toggle')
const privacyVeil = byId('privacy-veil'), privacyResumeBtn = byId('privacy-resume-btn')
const gimbalBrake = byId('gimbal-brake'), cameraAdvanced = byId('camera-advanced')
const presetSlot = byId('preset-slot'), presetLabel = byId('preset-label')
let presetEditKey
const presetPatrol = byId('preset-patrol'), cameraSyncBtn = byId('camera-sync-params')
const btnAeLock = byId('btn-ae-lock'), btnShowcase = byId('btn-showcase')
const joystickPad = byId('gimbal-joystick'), joystickThumb = byId('joystick-thumb'), joystickReadout = byId('joystick-readout')
const bitrate = byId('stream-bitrate'), bitrateValue = byId('stream-bitrate-value'), bitrateHint = byId('bitrate-hint')
const bitrateModeFixed = byId('bitrate-mode-fixed'), bitrateModeAdaptive = byId('bitrate-mode-adaptive')
const bitrateTickButtons = [1500, 3000, 4000, 6000, 10000, 20000].map(v => [v, byId('bitrate-tick-' + v)])
const recoveryRow = byId('recovery-row'), autoRecover = byId('auto-recover')
const reconnectBanner = byId('reconnect-banner'), quickReconnect = byId('quick-reconnect')
const suggestedRate = { '480p':'1500', '720p':'3000', '1080p':'4000' }
let bitrateAdaptiveMode = false
const clampBitrateKbps = raw => {
  const n = Math.round(Number(raw))
  if (!Number.isFinite(n)) return 4000
  return Math.max(1000, Math.min(20000, n))
}
const formatMbps = kbps => {
  const mbps = kbps / 1000
  return (Number.isInteger(mbps) ? String(mbps) : mbps.toFixed(1).replace(/\.0$/, '')) + ' Mbps'
}
function renderBitrateControls() {
  const kbps = clampBitrateKbps(bitrate?.value || 4000)
  if (bitrate && !bitrate.value) bitrate.value = String(kbps)
  if (bitrateValue) bitrateValue.textContent = (bitrateAdaptiveMode ? '自适应 ' : '') + formatMbps(kbps)
  if (bitrateModeFixed) bitrateModeFixed.setAttribute('aria-pressed', String(!bitrateAdaptiveMode))
  if (bitrateModeAdaptive) bitrateModeAdaptive.setAttribute('aria-pressed', String(bitrateAdaptiveMode))
  for (const [val, btn] of bitrateTickButtons) {
    if (btn) btn.setAttribute('aria-pressed', String(kbps === val))
  }
  if (bitrateHint) {
    const high = kbps > 6000
    bitrateHint.dataset.warning = String(high)
    bitrateHint.textContent = high
      ? '> 6 Mbps 需近距强 5 GHz 链路（实测吞吐上限约 10.5 Mbps，远距易掉帧）；1–6 Mbps 最稳。'
      : bitrateAdaptiveMode
        ? '自适应模式：相机按实时链路在目标码率附近自动调节；切换分辨率会自动更新建议值。'
        : '1–6 Mbps 实机稳跑满帧；切换分辨率会自动联动建议码率。'
  }
}
function selectQuality(profile) {
  const value = suggestedRate[profile]
  if (!value || !bitrate) return
  bitrate.value = value
  renderBitrateControls()
}
function syncWebcamFpsOptions() {
  const res = byId('webcam-resolution')?.value
  const fpsSelect = byId('webcam-fps')
  const fps24 = byId('webcam-fps-24')
  const disallow24 = res === '720p'
  if (fps24) fps24.disabled = disallow24
  if (disallow24 && fpsSelect && fpsSelect.value === '24') fpsSelect.value = '30'
}
byId('webcam-resolution')?.addEventListener('change', syncWebcamFpsOptions)
bitrate?.addEventListener('input', renderBitrateControls)
bitrate?.addEventListener('change', () => { renderBitrateControls(); permissions() })
bitrateModeFixed?.addEventListener('click', () => {
  if (bitrateModeFixed.disabled) return
  bitrateAdaptiveMode = false
  renderBitrateControls()
  permissions()
})
bitrateModeAdaptive?.addEventListener('click', () => {
  if (bitrateModeAdaptive.disabled) return
  bitrateAdaptiveMode = true
  renderBitrateControls()
  permissions()
})
for (const [val, btn] of bitrateTickButtons) {
  btn?.addEventListener('click', () => {
    if (btn.disabled || !bitrate) return
    bitrate.value = String(val)
    renderBitrateControls()
    permissions()
  })
}
renderBitrateControls()
syncWebcamFpsOptions()
function setCtrlStatus(text, pin = true) {
  const el = byId(latest?.view?.webcam ? 'webcam-status' : 'device-ctrl-status')
  if (!el) return
  el.textContent = text
  el.title = text
  if (el.dataset) el.dataset.pinned = pin ? '1' : '0'
}
const clampRate = value => {
  const n = Number(value)
  if (!Number.isFinite(n)) return RATE_DEFAULT
  return Math.min(RATE_MAX, Math.max(RATE_MIN, Math.round(n * 10) / 10))
}
function renderRateControls(dps, forceSlider = false) {
  const clamped = clampRate(dps)
  if (gimbalRateValue) gimbalRateValue.textContent = clamped + '°/s'
  if (gimbalRateSlider && (forceSlider || !rateDragging)) gimbalRateSlider.value = String(clamped)
  for (const btn of document.querySelectorAll('button[data-rate-preset]')) {
    const presetVal = Number(btn.dataset?.ratePreset)
    btn.setAttribute('aria-pressed', String(Math.abs(presetVal - clamped) < 0.05))
  }
}
function renderCurveControls(curve) {
  const next = curve === 'linear' ? 'linear' : 'progressive'
  for (const btn of document.querySelectorAll('button[data-steer-curve]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset?.steerCurve === next))
  }
}
const wizard = byId('wizard'), wizardNotice = byId('wizard-notice')
const networkMode = byId('network-mode'), staWifiFields = byId('sta-wifi-fields'), apModeFields = byId('ap-mode-fields')
const autoSwitchWifi = byId('auto-switch-wifi')
const publisherInput = byId('publisher'), publisherStatus = byId('publisher-status')
const wifiSelect = byId('wifi-select'), wifiPrompt = wifiSelect.firstElementChild
const wifiHint = byId('wifi-hint')
const wifiPassword = byId('wifi-password'), useKeychain = byId('use-keychain-password')
if (inSidebar) {
  byId('connection-form').prepend(networkMode.parentElement)
  byId('ssid').parentElement.after(wifiHint)
  byId('wifi-save-warning').textContent = 'Wi-Fi 未保存，请通过系统授权重新读取。'
  byId('legacy-wifi-note').textContent = '旧版凭据无法直接复用，请在独立本机控制台中更新。'
}
const rememberWifi = byId('remember-wifi'), clearSavedWifi = byId('clear-saved-wifi')
const canLookupWifi = () => access.wifiLookup && !lookupBlocked
const canSwitchWifi = () => access.wifiAutoSwitch && !switchBlocked
const usingSavedWifi = () => access.wifiStore && !isApMode() && !isUsbMode() && !isWebcamMode() && !useKeychain.checked && !!savedWifiMeta && !savedWifiMeta.legacy &&
  byId('ssid')?.value === savedWifiMeta.ssid && wifiPassword?.value === ''
const diagDrawer = byId('diagnostics'), diagLog = byId('diagnostics-log'), diagCount = byId('diagnostics-count')
const runtimeBadge = byId('runtime-badge'), diagStatus = byId('diagnostics-status')
const debugAccessRow = byId('debug-access-row'), debugAccessToggle = byId('debug-access-toggle')
const debugAccessBadge = byId('debug-access-badge'), debugAccessStatus = byId('debug-access-status')
const streamCard = byId('local-stream-card'), streamBadge = byId('local-stream-badge')
const streamPort = byId('local-stream-port'), streamToggle = byId('local-stream-toggle')
const streamUrls = byId('local-stream-urls'), streamStatus = byId('local-stream-status')
let wifiLoaded = false, wifiPending = false, diagLoadedRevision = -1, diagPending = false, diagText = ''
const isApMode = () => access.cameraAp && networkMode?.value === 'ap'
const isUsbMode = () => access.usbRndis && networkMode?.value === 'usb_rndis'
const isWebcamMode = () => access.usbWebcam && networkMode?.value === 'usb_webcam'
const webcamTelemetry = byId('webcam-telemetry')
webcamTelemetry.checked = false
const wantsTelemetry = () => isWebcamMode() && access.webcamTelemetry && webcamTelemetry.checked
let telemetryChoice
function clearTelemetrySelection() {
  telemetryChoice = selected = scannedGeneration = undefined
  byId('candidates').replaceChildren()
  byId('scan-result').hidden = true
}
let usbAddresses = new Set()
const wiredSession = () => latest?.view?.networkMode === 'usb_rndis' && latest.view.sta === 'connected'
const canPauseMedia = () => livePreviewSession() || wiredSession()

const stages = {
  idle: '准备连接', scanning: '正在扫描附近相机…', keychain: '请在系统弹窗中授权读取 Wi-Fi 密码…',
  'ap-prepare': '正在通过蓝牙读取相机热点信息…', 'wifi-switch': '正在将本机 Wi-Fi 切换至相机热点…',
  connecting: '正在连接蓝牙…', arming: '正在启用 FFF4 通知通道…', 'pair-request': '正在唤醒相机并申请配对…',
  entering: '正在进入直播模式…', starting: '正在发送起播指令…', pairing: '请在相机屏幕上点确认配对',
  wifi: '正在写入热点凭据…', rtmp: '正在配置 RTMP…', waiting: '等待相机画面与 Mic 音频…',
  connected: '已连接', stopping: '正在断开…', error: '操作未确认，请检查机身状态',
}
const inactive = step => ['idle', 'error'].includes(step)
const failureStages = {
  form: '连接表单', startup: '启动', helper: '本机助手', scan: '蓝牙扫描', bluetooth: '系统蓝牙',
  'wifi-keychain': '系统密码授权', 'wifi-saved': '已保存 Wi-Fi', 'ap-prepare': '读取相机热点', 'wifi-switch': '切换本机 Wi-Fi',
  'ble-connect': '蓝牙连接', gatt: '蓝牙 GATT', pairing: '配对', approval: '机身确认',
  entering: '进入直播模式', joining: '热点入网', configuring: '写入直播配置', starting: '起播',
  stopping: '停播', exiting: '退出直播模式', 'rtmp-listen': 'RTMP 监听', 'rtmp-handshake': 'RTMP 握手',
  'rtmp-publish': 'RTMP 发布', 'rtmp-media': '媒体解码', 'rtmp-receive': 'RTMP 接收',
  waiting: '等待音视频', sta: 'STA 控制', session: '会话准备',
}

function showFailure(error, generation) {
  shownFailure = { generation, stage: failureStages[error.stage] || '启动' }
  byId('connection-progress').textContent = shownFailure.stage + '失败'
  wizardNotice.textContent = error.message + ' [' + error.code + ']'
  if (error.code === 'WIFI_JOIN') wizardNotice.textContent += ' ' + byId('iphone-hotspot-action').textContent
  wizard.open = true
}

function livePreviewSession() {
  return (latest?.view?.rtmp === 'streaming' || !!latest?.view?.webcam) && !latest.view.streamOutcome && latest.connection?.stage !== 'stopping'
}
function streamStatusText() {
  const {streamOutcome, directPreview, rtmp} = latest.view
  const stage = latest.connection?.stage
  if (stage === 'stopping') return directPreview ? '正在断开直连…' : '正在停播…'
  if (streamOutcome === 'unconfirmed') return directPreview ? '断开未确认' : '停播未确认'
  if (streamOutcome === 'interrupted') return '连接中断'
  if (streamOutcome === 'stopped') return directPreview ? '已断开直连' : '已停播'
  if (canPauseMedia() && latest.view.privacyPaused) return '隐私暂停中'
  if (latest.view.webcam) return '实时取景'
  if (wiredSession()) return '有线控制 · 无实时视频'
  return ''
}

function wizardPermissions(connection) {
  const scanPending = !!scanRequest?.waiting || connection?.stage === 'scanning'
  const canConnectDuringScan = connection?.stage === 'scanning' && !!selected && scannedGeneration === connection?.scanGeneration
  const mayConfigure = connected && access.ready && (inactive(connection.stage) || canConnectDuringScan)
  const fieldsLocked = !mayConfigure || !!submitPending || !!reconnectPending
  if ((!access.cameraAp && networkMode.value === 'ap') || (!access.usbRndis && networkMode.value === 'usb_rndis') ||
      (!access.usbWebcam && networkMode.value === 'usb_webcam')) networkMode.value = 'sta'
  const webcam = isWebcamMode(), usb = isUsbMode() || webcam
  const telemetry = wantsTelemetry()
  byId('webcam-telemetry-row').hidden = !webcam || !access.webcamTelemetry
  byId('webcam-telemetry-hint').hidden = !telemetry
  byId('ble-selection').hidden = usb && !telemetry
  byId('ble-selection-title').textContent = telemetry ? '确认同一台 Pocket 3' : '1. 选择相机'
  if (inSidebar) main.dataset.webcamSetup = String(webcam && !latest?.interactive && !latest?.view?.webcam)
  byId('webcam-fields').hidden = !webcam
  byId('local-address-field').hidden = webcam
  byId('usb-refresh-row').hidden = !access.local || webcam
  byId('usb-refresh').disabled = fieldsLocked
  byId('usb-mode-hint').hidden = !isUsbMode()
  byId('network-title').textContent = usb ? 'USB 有线连接' : '2. 网络与画质'
  for (const id of ['stream-quality','advanced-connect','delay-hint']) byId(id).hidden = usb
  byId('auto-recover-row').hidden = usb || !access.local || typeof latest?.autoRecover !== 'boolean'
  byId('scan').disabled = (usb && !telemetry) || !connected || !access.ready || !inactive(connection.stage) || scanPending || !!submitPending || !!reconnectPending
  const telemetryReady = telemetryChoice && telemetryChoice === selected && scannedGeneration === connection?.scanGeneration
  byId('pair').disabled = fieldsLocked || (webcam ? !!telemetry && !telemetryReady : usb ? !usbAddresses.has(byId('local-address').value.trim()) :
    !selected || scannedGeneration !== connection?.scanGeneration)
  byId('pair').textContent = webcam ? '开启 USB 实时取景' : usb ? '连接 USB 相机' : isApMode() ? '连接相机热点' : '配对并起播'
  byId('pair').setAttribute('aria-describedby',webcam ? 'webcam-hint' : usb ? 'usb-mode-hint' : isApMode() ? 'ap-mode-hint' : 'iphone-hotspot-hint')
  if (quickReconnect) {
    const showQuick = !usb && access.local && access.wifiStore && !!reconnectProfile
    quickReconnect.hidden = !showQuick
    quickReconnect.disabled = !showQuick || !connected || !access.ready || !inactive(connection.stage) || scanPending || !!submitPending || !!reconnectPending
  }
  for (const field of wizard.querySelectorAll('input,select')) field.disabled = fieldsLocked
  webcamTelemetry.disabled = fieldsLocked || !webcam || !access.webcamTelemetry
  networkMode.disabled = fieldsLocked || (!access.cameraAp && !access.usbRndis && !access.usbWebcam)
  if (!access.cameraAp && !access.usbRndis && !access.usbWebcam) networkMode.value = 'sta'
  autoSwitchWifi.disabled = fieldsLocked || !canSwitchWifi()
  if (!canSwitchWifi()) autoSwitchWifi.checked = false
  wifiSelect.disabled = fieldsLocked || !access.wifiPicker
  if (!access.wifiStore) rememberWifi.checked = false
  const ap = isApMode(), direct = ap || usb
  const apAuto = ap && !!autoSwitchWifi?.checked
  if (staWifiFields) staWifiFields.hidden = direct
  if (apModeFields) apModeFields.hidden = !ap
  const ssidField = byId('ssid')
  if (ssidField) {
    if (direct) ssidField.removeAttribute('required')
    else ssidField.setAttribute('required', '')
  }
  const localAddrField = byId('local-address')
  if (localAddrField) {
    if (apAuto || webcam) {
      localAddrField.removeAttribute('required')
      localAddrField.disabled = true
      localAddrField.placeholder = '切换相机热点后自动获取 192.168.2.x'
    } else {
      localAddrField.setAttribute('required', '')
      localAddrField.placeholder = usb ? '选择本机 192.168.42.x 网卡' : '选择或输入私有 IPv4'
    }
  }
  const controlRouteField = byId('control-route')
  if (controlRouteField && direct) {
    controlRouteField.value = 'sta'
    controlRouteField.disabled = true
  }
  if (bitrate) bitrate.disabled = fieldsLocked || direct
  if (bitrateModeFixed) bitrateModeFixed.disabled = fieldsLocked || direct
  if (bitrateModeAdaptive) bitrateModeAdaptive.disabled = fieldsLocked || direct
  for (const [, btn] of bitrateTickButtons) if (btn) btn.disabled = fieldsLocked || direct
  byId('stream-fps').disabled = fieldsLocked || direct
  renderBitrateControls()
  syncWebcamFpsOptions()
  const copy2SdEl = byId('stream-copy2sd')
  if (copy2SdEl) { if (direct) copy2SdEl.checked = false; copy2SdEl.disabled = fieldsLocked || direct }
  if (direct || !canLookupWifi()) useKeychain.checked = false
  if (direct) wifiPassword.value = ''
  useKeychain.disabled = fieldsLocked || direct || !canLookupWifi()
  rememberWifi.disabled = fieldsLocked || direct || !access.wifiStore || savedWifiBusy || savedWifiMeta?.legacy === true
  clearSavedWifi.disabled = !connected || !access.wifiStore || (fieldsLocked && connection?.stage !== 'connected') || direct || savedWifiBusy || !savedWifiMeta
  wifiPassword.disabled = inSidebar || fieldsLocked || direct || useKeychain.checked
  wifiPassword.placeholder = useKeychain.checked
    ? '起播时向系统申请读取密码'
    : usingSavedWifi()
      ? (savedWifiMeta.hasPassword ? '已保存，留空使用原密码' : '已保存开放网络（留空直接使用）')
      : ''
  if (useKeychain.checked) wifiPassword.value = ''
  byId('maximum-delay').disabled = fieldsLocked || usb
  byId('require-new-pairing').disabled = fieldsLocked || usb
  publisherInput.disabled = fieldsLocked || usb
  const stopButton = byId('stream-stop')
  stopButton.disabled = !access.ready || ['idle', 'stopping'].includes(connection.stage)
  const directSession = latest?.view?.directPreview || (inSidebar && usb && inactive(connection?.stage))
  const cancelling = connection && !inactive(connection.stage) && !['connected','stopping'].includes(connection.stage)
  const stage = connection?.stage
  stopButton.textContent = stage === 'scanning' ? '取消扫描' : cancelling ? '取消连接'
    : stage === 'error' ? '清理连接'
    : stage === 'stopping' || (stage === 'idle' && latest?.view?.streamOutcome) ? streamStatusText()
    : directSession ? '断开直连' : '停止直播'
  stopButton.title = stopButton.textContent === '停止直播' ? '正常停止相机推流并断开连接' : stopButton.textContent
  byId('emergency-label').textContent = directSession || cancelling ? '紧急断开' : '紧急停播'
}

function uvcEnabled() {
  return connected && access.usbWebcam && latest?.interactive && latest.view.webcam &&
    latest.connection?.stage === 'connected' && !latest.view.privacyPaused && !privacyBusy &&
    livePreviewSession() && !pageHidden && !document.hidden
}

function renderWebcamTelemetry() {
  const status = byId('webcam-telemetry-status')
  const data = access.webcamTelemetry && uvcEnabled() && latest.view.webcamTelemetry
  const parts = []
  if (data) {
    const labels = {waiting:'等待读数',live:'已连接',lost:'连接已中断',mismatch:'姿态不匹配，请刷新 USB 读数并核对选机'}
    if (!latest.view.webcamState?.position && data.state === 'waiting')
      labels.waiting = '等待读数，请刷新 USB 位置'
    parts.push('蓝牙只读遥测', labels[data.state] || '状态未知')
    if (data.state === 'live') {
      for (const [key,label] of [['yawDeg','航向'],['pitchDeg','俯仰'],['rollDeg','横滚']]) {
        if (Number.isFinite(data[key])) parts.push(label + ' ' + data[key].toFixed(1) + '°')
      }
      if (Number.isFinite(data.batteryPercent)) parts.push('电量 ' + data.batteryPercent + '%')
      if (data.charging === true) parts.push('充电中')
    }
    parts.push('独立读数，不能确认 USB 动作')
  }
  if (latest?.view?.webcam) {
    const pillBle = byId('pill-ble'), bleEl = byId('ble')
    if (pillBle) {
      pillBle.hidden = !data
      if (data && pillBle.dataset) pillBle.dataset.state = data.state === 'live' ? 'ok' : 'warn'
    }
    if (bleEl && data) {
      bleEl.textContent = data.state === 'live' ? '遥测' : data.state === 'waiting' ? '等待' : '中断'
    }
    const batEl = byId('battery'), batChip = byId('battery-chip')
    if (batEl && latest.telemetry?.device?.batteryPercent == null) {
      const hasPct = data?.state === 'live' && Number.isFinite(data.batteryPercent)
      const charging = hasPct && data.charging === true
      batEl.textContent = hasPct ? (charging ? '⚡ ' + data.batteryPercent + '%' : data.batteryPercent + '%') : '—'
      if (batEl.dataset) {
        batEl.dataset.charging = String(charging)
        batEl.dataset.alarm = String(hasPct && data.batteryPercent <= 15 && !charging)
      }
      if (batChip) {
        batChip.hidden = !hasPct
        batChip.title = hasPct
          ? `相机电池：${charging ? '充电中' : '电池供电'} (${data.batteryPercent}%) · 蓝牙只读遥测`
          : '相机当前电池剩余电量与充电状态'
      }
    }
  }
  const text = parts.join(' · ')
  if (status.textContent === text && status.hidden === !text) return
  status.textContent = text
  status.hidden = !text
  status.dataset.warning = String(data?.state === 'lost' || data?.state === 'mismatch')
}

function renderWebcam(webcam) {
  renderWebcamTelemetry()
  const enabled = uvcEnabled()
  const readback = access.usbWebcam && webcam?.readback === true && webcam.controls.length > 0
  const steering = readback && webcam.controls.includes('panTilt')
  const hasRoll = access.usbWebcam && !!webcam?.controls.includes('roll')
  const hasZoom = access.usbWebcam && !!webcam?.controls.includes('zoom')
  const hasPanTilt = access.usbWebcam && !!webcam?.controls.includes('panTilt')
  if (uvcHold && (!enabled || !steering || uvcHold.epoch !== latest.epoch ||
      uvcHold.generation !== latest.previewGeneration)) endUvcHold()
  const locked = !enabled || deviceCtrlBusy || !!uvcHold
  for (const axis of ['panTilt','roll','zoom']) {
    const allowed = access.usbWebcam && webcam?.controls.includes(axis)
    byId('uvc-'+axis).hidden = !allowed
    byId('set-'+axis).disabled = !allowed || locked
  }
  const rollExact = byId('uvc-roll-exact'), zoomExact = byId('uvc-zoom-exact'), exactDetails = byId('uvc-exact-details')
  if (rollExact) rollExact.hidden = !hasRoll
  if (zoomExact) zoomExact.hidden = !hasZoom
  if (exactDetails) exactDetails.hidden = !hasPanTilt && !hasRoll && !hasZoom

  byId('uvc-zoom-reset').disabled = locked || !hasZoom
  byId('uvc-readback').hidden = !readback
  byId('uvc-read').disabled = !readback || locked
  byId('uvc-steering').hidden = !steering
  for (const [id] of uvcDirections) {
    const button = byId(id)
    // The held button must keep its pointer capture until release.
    button.disabled = !steering || (locked && uvcHold?.target !== button)
  }
  uvcStick.dataset.disabled = String(!steering || (locked && uvcHold?.target !== uvcStick))
  const currentStep = Number(byId('uvc-step-size').value) || 2
  byId('uvc-center').disabled = byId('uvc-step-size').disabled = uvcSlot.disabled = !steering || locked
  const flipBtn = byId('uvc-flip'), rollZeroBtn = byId('uvc-roll-zero')
  if (flipBtn) flipBtn.disabled = !steering || locked
  if (rollZeroBtn) {
    rollZeroBtn.hidden = !hasRoll
    rollZeroBtn.disabled = !hasRoll || locked
  }
  for (const [id, step] of uvcStepButtons) {
    const btn = byId(id)
    if (!btn) continue
    btn.disabled = !steering || locked
    btn.setAttribute('aria-pressed', String(currentStep === step))
  }
  const state = enabled && readback ? latest.view.webcamState : undefined
  const pos = state?.position
  const panSlider = byId('uvc-pan-slider'), tiltSlider = byId('uvc-tilt-slider')
  const zoomSlider = byId('uvc-zoom-slider'), rollSlider = byId('uvc-roll-slider')
  if (panSlider) {
    panSlider.disabled = !steering || locked
    if (uvcSliderDragging !== 'pan' && Number.isFinite(pos?.pan)) panSlider.value = String(Math.round(pos.pan))
    const out = byId('uvc-pan-readout')
    if (out && uvcSliderDragging !== 'pan') out.textContent = Number.isFinite(pos?.pan) ? Math.round(pos.pan) + '°' : '—'
  }
  if (tiltSlider) {
    tiltSlider.disabled = !steering || locked
    if (uvcSliderDragging !== 'tilt' && Number.isFinite(pos?.tilt)) tiltSlider.value = String(Math.round(pos.tilt))
    const out = byId('uvc-tilt-readout')
    if (out && uvcSliderDragging !== 'tilt') out.textContent = Number.isFinite(pos?.tilt) ? Math.round(pos.tilt) + '°' : '—'
  }
  for (const [id, val] of uvcZoomPresets) {
    const btn = byId(id)
    if (!btn) continue
    btn.disabled = !hasZoom || locked
    btn.setAttribute('aria-pressed', String(Number.isFinite(pos?.zoom) && Math.abs(pos.zoom - val) <= 3))
  }
  if (zoomSlider) {
    zoomSlider.disabled = !hasZoom || locked
    if (uvcSliderDragging !== 'zoom' && Number.isFinite(pos?.zoom)) zoomSlider.value = String(Math.round(pos.zoom))
    const out = byId('uvc-zoom-readout')
    if (out && uvcSliderDragging !== 'zoom') out.textContent = Number.isFinite(pos?.zoom) ? (pos.zoom / 100).toFixed(2) + '×' : '—'
  }
  for (const [id, val] of uvcRollPresets) {
    const btn = byId(id)
    if (!btn) continue
    btn.disabled = !hasRoll || locked
    btn.setAttribute('aria-pressed', String(Number.isFinite(pos?.roll) && Math.round(pos.roll) === val))
  }
  if (rollSlider) {
    rollSlider.disabled = !hasRoll || locked
    if (uvcSliderDragging !== 'roll' && Number.isFinite(pos?.roll)) rollSlider.value = String(Math.round(pos.roll))
    const out = byId('uvc-roll-readout')
    if (out && uvcSliderDragging !== 'roll') out.textContent = Number.isFinite(pos?.roll) ? Math.round(pos.roll) + '°' : '—'
  }

  let uvcSavedCount = 0
  for (const slot of uvcPresetSlots) {
    const btn = byId('uvc-preset-btn-' + slot)
    const savedPose = state?.presets?.[slot]
    if (savedPose) uvcSavedCount++
    if (!btn) continue
    btn.hidden = !savedPose
    btn.disabled = !steering || locked || !savedPose
    btn.textContent = savedPose ? `${slot} · ${savedPose.pan}°/${savedPose.tilt}°` : `${slot} · 空`
    btn.classList?.toggle('saved', !!savedPose)
  }
  const uvcEmpty = byId('uvc-preset-empty')
  if (uvcEmpty) uvcEmpty.hidden = uvcSavedCount > 0
  const uvcQuickSave = byId('uvc-preset-quick-save')
  if (uvcQuickSave) uvcQuickSave.disabled = !steering || locked || uvcSavedCount >= uvcPresetSlots.length
  const pose = state?.presets?.[uvcSlot.value]
  byId('uvc-preset-save').disabled = !steering || locked
  byId('uvc-preset-goto').disabled = byId('uvc-preset-clear').disabled = !steering || locked || !pose
  const saved = pose ? `水平 ${pose.pan}° · 俯仰 ${pose.tilt}°` : '空'
  byId('uvc-preset-info').textContent = steering && enabled ? `${uvcSlot.value} · ${saved} · 断开后清除` : ''
  const values = []
  for (const [key,label] of [['pan','水平'],['tilt','俯仰'],['roll','横滚']]) {
    if (Number.isFinite(pos?.[key])) values.push(label + ' ' + Number(pos[key].toFixed(2)) + '°')
  }
  if (Number.isFinite(pos?.zoom)) values.push('变焦 ' + (pos.zoom / 100).toFixed(2) + '×')
  const time = Number.isFinite(pos?.atMs) ? ' ' + new Date(pos.atMs).toTimeString().slice(0,8) : ''
  byId('uvc-position').textContent = values.length ? '上次读取' + time + ' · ' + values.join(' · ') : '尚无读数'
  const uvcReadout = byId('uvc-readout')
  if (uvcReadout && !uvcHold) {
    uvcReadout.textContent = values.length ? values.join(' · ') : '拖拽步进 · 外圈微调 · 滑块快速定位'
  }
}

function controlPermissions() {
  if (streamToggle) streamToggle.disabled = !connected || !access.local || !latest?.localStream || localStreamBusy
  if (streamPort) streamPort.disabled = !connected || !access.local || !latest?.localStream || localStreamBusy || latest.localStream.enabled === true
  if (debugAccessToggle) debugAccessToggle.disabled = !connected || !access.debugAccess || !latest?.debugAccess || debugAccessBusy
  const canInterrupt = connected && !!latest?.interactive
  const webcam = latest?.view?.webcam
  const canDevCtrl = canInterrupt && !deviceCtrlBusy && !webcam
  byId('video-link').textContent = webcam ? 'USB' : 'RTMP'
  byId('duml-block').hidden = byId('camera-controls').hidden = !!webcam
  byId('webcam-block').hidden = !webcam
  if (webcam) {
    const audio = webcam.audio ? '机身麦' : '无声'
    const help = webcam.controls.includes('roll')
      ? '支持摇杆步进、滑块定位、变焦与横滚。横滚可能改变俯仰，请核对画面。'
      : webcam.controls.length ? '支持摇杆步进与滑块定位，实际位置请核对画面。' : '当前仅可取景。'
    byId('webcam-summary').textContent = `${webcam.width} × ${webcam.height} · ${webcam.fps} fps · ${audio} · ${help}`
  }
  renderWebcam(webcam)
  const savedPresets = new Set(latest?.telemetry?.device?.presets || [])
  const poses = latest?.telemetry?.device?.presetPoses || {}
  const selectedPose = poses[presetSlot?.value]
  const editKey = JSON.stringify([latest?.epoch, presetSlot?.value, selectedPose])
  if (presetSlot && presetLabel) {
    presetSlot.disabled = presetLabel.disabled = !canDevCtrl
    if (presetEditKey !== editKey) {
      presetEditKey = editKey
      presetLabel.value = selectedPose?.label || ''
    }
  }
  for (const el of document.querySelectorAll('button[data-dev-scope], button[data-preset-action], #camera-controls button, #camera-controls select, #camera-controls input, #ctrl-follow-speed') || []) {
    if (el.dataset?.presetAction === 'goto') {
      const slot = el.dataset.presetSlot
      const has = savedPresets.has(slot)
      const label = poses[slot]?.label
      el.hidden = !has
      el.textContent = slot + ' · ' + (has ? label || '回到机位' : '空')
      el.title = has ? '转到机位 ' + slot + (label ? ' · ' + label : '') : '机位 ' + slot + ' 尚未保存'
      el.disabled = !canDevCtrl || !has
      el.classList?.toggle('saved', has)
    } else if (el.dataset?.presetAction === 'clear') {
      el.disabled = !canDevCtrl || !savedPresets.has(presetSlot?.value)
    } else {
      el.disabled = !canDevCtrl
    }
  }
  for (const slot of uvcPresetSlots) {
    const btn = byId('preset-goto-' + slot)
    if (!btn) continue
    const has = savedPresets.has(slot)
    const label = poses[slot]?.label
    btn.hidden = !has
    btn.textContent = slot + ' · ' + (has ? label || '回到机位' : '空')
    btn.disabled = !canDevCtrl || !has
    btn.classList?.toggle('saved', has)
  }
  const presetEmpty = byId('preset-empty')
  if (presetEmpty) presetEmpty.hidden = savedPresets.size > 0
  const presetQuickSave = byId('preset-quick-save')
  if (presetQuickSave) presetQuickSave.disabled = !canDevCtrl || savedPresets.size >= uvcPresetSlots.length
  if (gimbalBrake) gimbalBrake.disabled = !canInterrupt || !!webcam
  if (presetPatrol) {
    presetPatrol.hidden = savedPresets.size < 2
    presetPatrol.disabled = !canDevCtrl || savedPresets.size < 2
  }
  if (cameraSyncBtn) cameraSyncBtn.disabled = !canDevCtrl
  if (btnShowcase) btnShowcase.disabled = !canDevCtrl
  if (btnAeLock) btnAeLock.disabled = !canDevCtrl
  if (byId('ctrl-follow-speed')) byId('ctrl-follow-speed').disabled = !canDevCtrl
  if (joystickPad?.dataset) joystickPad.dataset.disabled = String(!connected || !latest?.interactive || !!webcam)
  const canPause = canInterrupt && canPauseMedia() && !privacyBusy
  const paused = canPauseMedia() && latest.view.privacyPaused === true
  const canResume = canPause && latest?.audience !== 'debug' && (!webcam || access.local)
  if (privacyToggle) {
    privacyToggle.disabled = paused ? !canResume : !canPause
    privacyToggle.setAttribute('aria-pressed', String(paused))
    privacyToggle.textContent = paused ? (wiredSession() ? '恢复媒体读取' : '恢复音视频') : '隐私暂停'
    privacyToggle.title = wiredSession() ? '暂停或恢复相机媒体读取，保持有线控制' : paused ? '恢复向 DSH、AI 和本机流提供画面与声音' : '暂停共享画面与声音，保持连接，不影响机身录卡'
  }
  if (privacyResumeBtn) privacyResumeBtn.disabled = !canResume
  const rateBar = byId('gimbal-speed-bar')
  if (rateBar) {
    const lockRate = connected && !!latest?.interactive && deviceCtrlBusy
    if (gimbalRateSlider) gimbalRateSlider.disabled = lockRate
    for (const btn of rateBar.querySelectorAll?.('button[data-rate-preset], button[data-steer-curve]') || []) btn.disabled = lockRate
  }
  return paused
}

function trackingPermissions(paused) {
  if (trackToggle) trackToggle.hidden = !!latest?.view?.webcam
  const canTrack = !latest?.view?.webcam && connected && !!latest?.interactive && livePreviewSession() && !paused && !!latest.hasPreview && latest.view.previewVisible !== false && !deviceCtrlBusy
  if (!canTrack && trackArmed) {
    trackArmed = false
    trackDrag = null
    if (previewFrame?.dataset) previewFrame.dataset.trackArmed = 'false'
    if (trackBoxDraft) trackBoxDraft.hidden = true
  }
  if (trackToggle) {
    trackToggle.disabled = !canTrack
    trackToggle.setAttribute('aria-pressed', String(trackArmed))
    trackToggle.textContent = trackArmed ? '取消框选' : '框选跟随'
  }
  const liveTrackActive = latest?.telemetry?.device?.tracking?.active === true
  if (trackStop) {
    trackStop.hidden = !liveTrackActive
    trackStop.disabled = !connected || !latest?.interactive || deviceCtrlBusy
  }
}

function permissions() {
  for (const button of document.querySelectorAll('[data-action]')) {
    const localView = button.dataset.action === 'togglePreview'
    button.disabled = !latest || (wiredSession() && (localView || button.dataset.action === 'startWatch')) || (button.dataset.action === 'emergencyStop'
      ? !(latest.interactive || latest.connection?.available && latest.connection.stage !== 'idle')
      : !connected || !localView && !latest.interactive)
  }
  if (steering && (!connected || !latest?.interactive)) endSteering(false)
  if (joystick && (!connected || !latest?.interactive || joystick.epoch !== latest.epoch)) endJoystick(false)
  wizardPermissions(latest?.connection)
  trackingPermissions(controlPermissions())
}

// Only one preview request is outstanding. A slow WebView skips superseded frames.
const preview = byId('preview')
const previewSurface = byId('preview-surface'), previewMessage = byId('preview-message')
const previewReturn = byId('preview-return'), previewDismiss = byId('preview-dismiss')
const previewPin = byId('preview-pin')
let scrolledPast = false, dismissed = false, pinnedFloat = false
let floatPos = null, floatDrag = null, suppressReturnClickUntil = 0
function clampFloatingPosition(left, top) {
  const rect = previewSurface?.getBoundingClientRect?.()
  const vw = typeof innerWidth === 'number' && innerWidth > 0 ? innerWidth : 0
  const vh = typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : 0
  const margin = 8
  const width = rect?.width > 0 ? rect.width : 0
  const height = rect?.height > 0 ? rect.height : 0
  const maxLeft = vw > 0 ? Math.max(margin, vw - width - margin) : left
  const maxTop = vh > 0 ? Math.max(margin, vh - height - margin) : top
  return {
    left: Math.round(Math.min(maxLeft, Math.max(margin, left))),
    top: Math.round(Math.min(maxTop, Math.max(margin, top))),
  }
}
function clearFloatingPositionStyle() {
  if (!previewSurface?.style) return
  previewSurface.style.left = ''
  previewSurface.style.top = ''
  previewSurface.style.right = ''
  previewSurface.style.bottom = ''
}
function applyFloatingPosition() {
  if (!previewSurface?.style) return
  if (previewSurface.dataset.floating !== 'true' || !floatPos) {
    clearFloatingPositionStyle()
    return
  }
  const clamped = clampFloatingPosition(floatPos.left, floatPos.top)
  floatPos = clamped
  previewSurface.style.left = clamped.left + 'px'
  previewSurface.style.top = clamped.top + 'px'
  previewSurface.style.right = 'auto'
  previewSurface.style.bottom = 'auto'
}
function endFloatingDrag(pointerId) {
  if (!floatDrag) return
  if (pointerId !== undefined && floatDrag.pointerId !== pointerId) return
  const dragged = floatDrag.moved
  floatDrag = null
  if (previewSurface?.dataset) previewSurface.dataset.dragging = 'false'
  if (dragged) suppressReturnClickUntil = Date.now() + 300
}
function canFloatPreview() {
  return connected && !document.hidden && !previewFrame.hidden && !preview.hidden &&
    livePreviewSession() && !latest.view.privacyPaused
}
function updateFloatingPreview() {
  const canFloat = canFloatPreview()
  if (!canFloat) {
    pinnedFloat = false
    floatPos = null
  }
  if (previewPin) {
    previewPin.hidden = !canFloat
    previewPin.disabled = !canFloat
    previewPin.setAttribute('aria-pressed', String(pinnedFloat))
    previewPin.textContent = pinnedFloat ? '归位' : '小窗'
  }
  const floating = canFloat && (pinnedFloat || (scrolledPast && !dismissed))
  if (previewSurface.dataset.floating === String(floating)) {
    if (floating && floatPos) applyFloatingPosition()
    return
  }
  previewSurface.dataset.floating = String(floating)
  previewReturn.hidden = previewDismiss.hidden = !floating
  if (!floating) {
    endFloatingDrag()
    clearFloatingPositionStyle()
  } else {
    applyFloatingPosition()
  }
  if (floating && trackDrag) finishTrackDrag(false)
}
function syncScrollPast() {
  const rect = previewFrame.getBoundingClientRect?.()
  if (!rect || !(rect.height > 0)) scrolledPast = false
  else {
    const vh = typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : 0
    const visible = vh > 0 ? Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0)) : rect.height
    scrolledPast = rect.top < 0 && (visible / rect.height) < 0.35
  }
  if (!scrolledPast) dismissed = false
  updateFloatingPreview()
}
if (typeof IntersectionObserver === 'function') {
  new IntersectionObserver(([entry]) => {
    const rect = entry.boundingClientRect
    scrolledPast = rect.height > 0 && rect.top < (entry.rootBounds?.top ?? 0) && entry.intersectionRatio < 0.35
    if (!scrolledPast) dismissed = false
    updateFloatingPreview()
  }, {threshold:[0, 0.35, 1]}).observe(previewFrame)
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('scroll', syncScrollPast, { passive: true })
  window.addEventListener('resize', () => { syncScrollPast(); applyFloatingPosition() }, { passive: true })
}
previewSurface?.addEventListener('pointerdown', event => {
  if (previewSurface.dataset.floating !== 'true') return
  if (event.button !== undefined && event.button !== 0 && event.pointerType === 'mouse') return
  if (event.target?.closest?.('#preview-dismiss')) return
  const rect = previewSurface.getBoundingClientRect?.()
  if (!rect) return
  floatDrag = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    originLeft: rect.left,
    originTop: rect.top,
    moved: false,
  }
})
previewSurface?.addEventListener('pointermove', event => {
  if (!floatDrag || (event.pointerId !== undefined && event.pointerId !== floatDrag.pointerId)) return
  const dx = event.clientX - floatDrag.startX
  const dy = event.clientY - floatDrag.startY
  if (!floatDrag.moved) {
    if (Math.hypot(dx, dy) < 6) return
    floatDrag.moved = true
    try { previewSurface.setPointerCapture?.(event.pointerId) } catch {}
    if (previewSurface.dataset) previewSurface.dataset.dragging = 'true'
  }
  event.preventDefault?.()
  floatPos = clampFloatingPosition(floatDrag.originLeft + dx, floatDrag.originTop + dy)
  applyFloatingPosition()
})
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  previewSurface?.addEventListener(ev, event => endFloatingDrag(event.pointerId))
}
function returnToPreview(force = false) {
  if (!force && Date.now() < suppressReturnClickUntil) return
  pinnedFloat = false
  floatPos = null
  previewFrame.scrollIntoView?.({block:'center'})
  updateFloatingPreview()
}
previewReturn.addEventListener('click', () => returnToPreview(false))
previewDismiss.addEventListener('click', () => {
  if (pinnedFloat) pinnedFloat = false
  if (scrolledPast) dismissed = true
  updateFloatingPreview()
})
previewPin?.addEventListener('click', () => {
  if (!canFloatPreview()) return
  pinnedFloat = !pinnedFloat
  if (pinnedFloat) dismissed = false
  updateFloatingPreview()
})
let loading, previewStreamJob, streamRetryTimer, streamFailures = 0, activeObjectUrl = null
let requested = -1, previewEpoch = -1, previewGeneration = -1, pageHidden = false
let useObjectUrl = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' &&
  typeof URL.revokeObjectURL === 'function' && typeof AbortController === 'function'
let previewStreamUnsupported = inSidebar
let usePreviewStream = !previewStreamUnsupported && useObjectUrl && typeof TextDecoder === 'function'
const streamHeaderDecoder = typeof TextDecoder === 'function' ? new TextDecoder('ascii') : null

function revokeActiveUrl() {
  if (!activeObjectUrl) return
  URL.revokeObjectURL(activeObjectUrl)
  activeObjectUrl = null
}

function releasePreviewRequest() {
  const job = loading
  loading = undefined
  const streamJob = previewStreamJob
  previewStreamJob = undefined
  if (streamRetryTimer !== undefined) {
    clearTimeout(streamRetryTimer)
    streamRetryTimer = undefined
  }
  preview.onload = preview.onerror = null
  if (job?.timer !== undefined) clearTimeout(job.timer)
  job?.controller?.abort()
  if (job?.url) URL.revokeObjectURL(job.url)
  if (streamJob) {
    streamJob.closed = true
    streamJob.pendingJpeg = null
    streamJob.controller?.abort()
    if (streamJob.pendingUrl) URL.revokeObjectURL(streamJob.pendingUrl)
  }
  revokeActiveUrl()
}

function previewFailed(job, fallback = false) {
  if (loading !== job) return
  loading = undefined
  preview.onload = preview.onerror = null
  if (job?.timer !== undefined) clearTimeout(job.timer)
  job?.controller?.abort()
  if (job?.url) URL.revokeObjectURL(job.url)
  if (fallback) {
    useObjectUrl = false
    usePreviewStream = false
    requested = -1
  }
  if (preview.hidden) {
    preview.removeAttribute('src')
    previewMessage.hidden = false
    updateFloatingPreview()
  }
  refreshPreview()
}

function showPreview(job, src) {
  preview.onload = () => {
    if (loading !== job) return
    loading = undefined
    preview.onload = preview.onerror = null
    if (job?.timer !== undefined) clearTimeout(job.timer)
    if (job?.url) {
      revokeActiveUrl()
      activeObjectUrl = job.url
      job.url = null
    }
    if (preview.naturalWidth > 0 && preview.naturalHeight > 0 && previewSurface?.dataset) {
      const nextPortrait = String(preview.naturalHeight > preview.naturalWidth)
      if (previewSurface.dataset.portrait !== nextPortrait) {
        previewSurface.dataset.portrait = nextPortrait
        applyFloatingPosition()
      }
    }
    if (preview.hidden) {
      preview.hidden = false
      previewMessage.hidden = true
      updateFloatingPreview()
    }
    renderTrackingOverlay()
    refreshPreview()
  }
  preview.onerror = () => previewFailed(job, !!job.url)
  preview.src = src
}

async function readPreview(job, path) {
  try {
    const image = await fetch(path, { signal: job.controller.signal, mode:'same-origin', redirect:'error', cache:'no-store' })
    if (loading !== job) return
    if (!image.ok || image.headers.get('Content-Type')?.split(';')[0] !== 'image/jpeg') return previewFailed(job)
    const version = image.headers.get('X-Pocket-Use-Preview-Version')
    // A relay may omit custom headers. Use the original request version in
    // that case, but never accept a partial or mismatched frame identity.
    const epoch = image.headers.get('X-Pocket-Use-Preview-Epoch')
    const generation = image.headers.get('X-Pocket-Use-Preview-Generation')
    if (version !== null || epoch !== null || generation !== null) {
      if (epoch !== String(previewEpoch) || generation !== String(previewGeneration) ||
          !/^\d+$/.test(version) || !Number.isSafeInteger(Number(version)) || Number(version) < requested) {
        return previewFailed(job)
      }
      // Skip all delayed SSE notifications for the image this GET actually returned.
      requested = Number(version)
    }
    const blob = await image.blob()
    if (loading !== job) return
    try { job.url = URL.createObjectURL(blob) }
    catch { return previewFailed(job, true) }
    showPreview(job, job.url)
  } catch { previewFailed(job) }
}

function findSequence(buf, len, seq, from = 0) {
  const limit = len - seq.length
  outer: for (let i = from; i <= limit; i++) {
    for (let j = 0; j < seq.length; j++) {
      if (buf[i + j] !== seq[j]) continue outer
    }
    return i
  }
  return -1
}
const HEADER_END_SEQ = new Uint8Array([13, 10, 13, 10])

function presentStreamFrame(job, jpeg) {
  if (previewStreamJob !== job || job.closed) return
  if (job.decoding) {
    // Latest-frame-only: supersede any frame still queued behind an active decode.
    job.pendingJpeg = jpeg
    return
  }
  let url
  try { url = URL.createObjectURL(new Blob([jpeg], { type: 'image/jpeg' })) }
  catch {
    useObjectUrl = false
    usePreviewStream = false
    releasePreviewRequest()
    refreshPreview()
    return
  }
  job.decoding = true
  job.pendingUrl = url
  preview.onload = () => {
    if (previewStreamJob !== job || job.closed) {
      URL.revokeObjectURL(url)
      return
    }
    job.decoding = false
    job.pendingUrl = null
    revokeActiveUrl()
    activeObjectUrl = url
    streamFailures = 0
    if (preview.naturalWidth > 0 && preview.naturalHeight > 0 && previewSurface?.dataset) {
      const nextPortrait = String(preview.naturalHeight > preview.naturalWidth)
      if (previewSurface.dataset.portrait !== nextPortrait) {
        previewSurface.dataset.portrait = nextPortrait
        applyFloatingPosition()
      }
    }
    if (preview.hidden) {
      preview.hidden = false
      previewMessage.hidden = true
      updateFloatingPreview()
    }
    renderTrackingOverlay()
    const next = job.pendingJpeg
    if (next) {
      job.pendingJpeg = null
      presentStreamFrame(job, next)
    }
  }
  preview.onerror = () => {
    URL.revokeObjectURL(url)
    if (previewStreamJob !== job || job.closed) return
    job.decoding = false
    job.pendingUrl = null
    const next = job.pendingJpeg
    if (next) {
      job.pendingJpeg = null
      presentStreamFrame(job, next)
    }
  }
  preview.src = url
}

async function runPreviewStream(job, path) {
  let stallTimer
  const armStall = () => {
    clearTimeout(stallTimer)
    // Fall back to single-frame GET if an external proxy buffers multipart responses.
    stallTimer = setTimeout(() => {
      if (previewStreamJob === job && !job.closed) {
        usePreviewStream = false
        job.controller.abort()
      }
    }, 2500)
  }
  try {
    armStall()
    const res = await fetch(path, { signal: job.controller.signal, mode: 'same-origin', redirect: 'error', cache: 'no-store' })
    if (previewStreamJob !== job || job.closed) return
    const ct = res.headers.get('Content-Type') || ''
    if (!res.ok || !ct.startsWith('multipart/x-mixed-replace') || !res.body) {
      if (res.status === 405 || res.status === 501) {
        previewStreamUnsupported = true
        usePreviewStream = false
      }
      throw new Error('stream unavailable')
    }
    const respEpoch = res.headers.get('X-Pocket-Use-Preview-Epoch')
    const respGen = res.headers.get('X-Pocket-Use-Preview-Generation')
    if ((respEpoch !== null && respEpoch !== String(previewEpoch)) ||
        (respGen !== null && respGen !== String(previewGeneration))) {
      throw new Error('stream epoch mismatch')
    }
    const reader = res.body.getReader()
    let buf = new Uint8Array(65536)
    let len = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (previewStreamJob !== job || job.closed) { await reader.cancel().catch(() => {}); return }
      if (done) break
      if (!value || !value.byteLength) continue
      if (len + value.byteLength > buf.byteLength) {
        let cap = buf.byteLength
        while (cap < len + value.byteLength) cap *= 2
        if (cap > 16 * 1024 * 1024) throw new Error('stream buffer limit')
        const grown = new Uint8Array(cap)
        grown.set(buf.subarray(0, len), 0)
        buf = grown
      }
      buf.set(value, len)
      len += value.byteLength
      let offset = 0
      let latestFrame = null
      for (;;) {
        const hdrEnd = findSequence(buf, len, HEADER_END_SEQ, offset)
        if (hdrEnd < 0) break
        const hdrText = streamHeaderDecoder.decode(buf.subarray(offset, hdrEnd))
        const match = /content-length:\s*(\d+)/i.exec(hdrText)
        if (!match) throw new Error('missing content-length')
        const bodyLen = Number(match[1])
        if (!Number.isSafeInteger(bodyLen) || bodyLen < 1 || bodyLen > 8 * 1024 * 1024) throw new Error('invalid frame length')
        const bodyStart = hdrEnd + 4
        const frameEnd = bodyStart + bodyLen
        if (frameEnd > len) break
        latestFrame = buf.slice(bodyStart, frameEnd)
        offset = frameEnd + (frameEnd + 1 < len && buf[frameEnd] === 13 && buf[frameEnd + 1] === 10 ? 2 : 0)
      }
      if (offset > 0) {
        if (offset < len) buf.copyWithin(0, offset, len)
        len -= offset
      }
      if (latestFrame) {
        armStall()
        presentStreamFrame(job, latestFrame)
      }
    }
  } catch {
    // Handled uniformly below if this stream is still the active job.
  } finally {
    clearTimeout(stallTimer)
  }
  if (previewStreamJob !== job || job.closed) return
  previewStreamJob = undefined
  if (job.pendingUrl) { URL.revokeObjectURL(job.pendingUrl); job.pendingUrl = null }
  streamFailures++
  if (streamFailures >= 3) usePreviewStream = false
  if (streamRetryTimer === undefined) {
    streamRetryTimer = setTimeout(() => {
      streamRetryTimer = undefined
      refreshPreview()
    }, usePreviewStream ? 150 : 0)
  }
}

function refreshPreview() {
  const paused = canPauseMedia() && latest.view.privacyPaused === true
  const hideVeil = !paused || !latest.view.previewVisible
  if (privacyVeil && privacyVeil.hidden !== hideVeil) privacyVeil.hidden = hideVeil
  const available = connected && !pageHidden && !document.hidden && !previewFrame.hidden && livePreviewSession() &&
    !paused && latest.hasPreview && latest.view.previewVisible
  if (!available || previewEpoch !== latest.epoch || previewGeneration !== latest.previewGeneration) {
    const streamReset = previewEpoch !== latest.epoch || previewGeneration !== latest.previewGeneration
    if (previewEpoch !== latest.epoch) { dismissed = false; pinnedFloat = false }
    releasePreviewRequest()
    preview.removeAttribute('src')
    preview.hidden = true
    previewMessage.hidden = paused
    previewMessage.textContent = !connected ? '正在重新连接…' : streamStatusText() || '等待取景'
    updateFloatingPreview()
    previewEpoch = latest.epoch
    previewGeneration = latest.previewGeneration
    requested = -1
    streamFailures = 0
    if (streamReset && !previewStreamUnsupported && useObjectUrl && typeof TextDecoder === 'function') {
      usePreviewStream = true
    }
  }
  if (!available) return
  if (usePreviewStream) {
    if (!previewStreamJob && streamRetryTimer === undefined) {
      const job = previewStreamJob = { controller: new AbortController(), closed: false, decoding: false, pendingJpeg: null, pendingUrl: null }
      void runPreviewStream(job, 'api/preview-stream?e=' + previewEpoch + '&g=' + previewGeneration)
    }
    return
  }
  if (loading || requested >= latest.previewVersion) return
  if (inSidebar && !useObjectUrl) {
    previewMessage.hidden = false
    previewMessage.textContent = '当前侧栏无法显示本地预览。'
    return
  }
  requested = latest.previewVersion
  const path = 'api/preview?v=' + requested
  const job = loading = {}
  if (!useObjectUrl) return showPreview(job, path)
  job.controller = new AbortController()
  // Don't let one stalled GET or image decode block all future versions.
  job.timer = setTimeout(() => previewFailed(job), 2000)
  void readPreview(job, path)
}

function renderLocalStream(ls, available) {
  if (!streamCard) return
  const visible = available && !!ls
  streamCard.hidden = !visible
  if (!visible) return
  const on = ls.enabled === true
  if (streamBadge) {
    streamBadge.textContent = on
      ? '监听中 :' + ls.port + ' · 视频 ' + (ls.videoClients ?? 0) + ' / 音频 ' + (ls.audioClients ?? 0)
      : '已关闭'
    streamBadge.dataset.active = String(on)
  }
  if (streamToggle) {
    streamToggle.setAttribute('aria-pressed', String(on))
    streamToggle.textContent = on ? '关闭 127.0.0.1 流' : '开启 127.0.0.1 流'
  }
  if (streamPort && document.activeElement !== streamPort && typeof ls.port === 'number' && ls.port > 0) {
    streamPort.value = String(ls.port)
  }
  if (streamUrls) streamUrls.hidden = !on
  if (on) {
    if (byId('url-mjpeg')) byId('url-mjpeg').textContent = ls.mjpegUrl || ''
    if (byId('url-snapshot')) byId('url-snapshot').textContent = ls.snapshotUrl || ''
    if (byId('url-wav')) byId('url-wav').textContent = ls.wavUrl || ''
    if (byId('url-pcm')) byId('url-pcm').textContent = ls.pcmUrl || ''
  }
}

// SSE sends complete snapshots even when only a frame, level or angle changed.
// Keep new control fields in the comparison by excluding only the live readings.
let renderedControls
function render(state, force = false) {
  if (latest && state.revision < latest.revision) return
  const previous = latest
  latest = state
  if (previous?.epoch !== state.epoch && (previous?.view.webcam || state.view.webcam)) {
    const status = byId('webcam-status')
    status.textContent = status.title = ''
    status.dataset.pinned = '0'
    for (const name of ['pan','tilt','roll-value','zoom-value']) byId('uvc-'+name).value = ''
    uvcSlot.value = 'A'
    byId('uvc-step-size').value = '2'
  }
  const { revision, previewVersion, telemetry, diagnostics, ...panel } = state
  if (panel.view.webcamTelemetry) panel.view = {...panel.view,webcamTelemetry:undefined}
  // Attitude, current and voltage can change every frame. They must not make
  // the controls look dirty while the operator is dragging or editing a field.
  const { tracking, yawRelativeDeg, currentMa, voltageMv, limitAxes, softLimitAxes, sdTotalMb, sdPresent, ...device } = telemetry.device ?? {}
  const controls = JSON.stringify([panel, device, tracking?.active, connected, deviceCtrlBusy, rateDragging])
  renderReadings(telemetry, force ? undefined : previous?.telemetry)
  if (!force && controls === renderedControls) {
    renderWebcamTelemetry()
    if (previewVersion !== previous.previewVersion) refreshPreview()
    if (tracking?.active && ['centerX', 'centerY', 'width', 'height'].some(key =>
      tracking[key] !== previous.telemetry.device?.tracking?.[key])) renderTrackingOverlay()
    if (diagnostics?.revision !== previous.diagnostics?.revision ||
        (diagDrawer?.open && !diagPending && diagnostics && diagnostics.revision !== diagLoadedRevision)) {
      renderDiagnosticsMeta(diagnostics)
    }
    return
  }
  renderedControls = controls
  const nextGimbalNotice = state.view.gimbalNotice || ''
  if (nextGimbalNotice && nextGimbalNotice !== lastGimbalNotice) {
    setCtrlStatus(nextGimbalNotice, true)
  }
  lastGimbalNotice = nextGimbalNotice
  const scope = byId('session-scope')
  if (scope) {
    const showScope = Boolean(state.sessionScope) && (state.handedOff === true || state.sessionScope === 'bound')
    scope.hidden = !showScope
    scope.textContent = showScope
      ? (state.sessionScope === 'shared'
          ? '同一宿主的各会话可取景和控制设备。'
          : '仅绑定会话可通过工具取景和控制设备。') +
        (state.handedOff ? '当前只接管面板，模型、对话和主动观察画面仍归原会话。' : '')
      : ''
  }
  const view = state.view
  const paused = canPauseMedia() && view.privacyPaused === true
  main.dataset.collapsed = String(!view.previewVisible)
  main.dataset.privacyPaused = String(paused)
  byId('collapse').textContent = view.previewVisible ? '收起' : '展开'
  byId('collapse').setAttribute('aria-expanded', String(view.previewVisible))
  const isWebcam = Boolean(view.webcam)
  const bleTelemetry = isWebcam && access.webcamTelemetry && view.webcamTelemetry
  const pillBle = byId('pill-ble'), pillSta = byId('pill-sta')
  if (pillSta) pillSta.hidden = isWebcam
  if (pillBle) pillBle.hidden = isWebcam && !bleTelemetry
  for (const id of ['ble', 'rtmp', 'sta', 'dsh', 'model']) {
    const el = byId(id)
    if (!el) continue
    if (id === 'ble' && bleTelemetry) {
      el.textContent = bleTelemetry.state === 'live' ? '遥测' : bleTelemetry.state === 'waiting' ? '等待' : '中断'
    } else {
      el.textContent = (id === 'rtmp' && streamStatusText()) || statusText[view[id]] || '未知'
    }
  }
  for (const pill of document.querySelectorAll('[data-pill]') || []) {
    const key = pill.dataset?.pill
    const val = view[key]
    if (!pill.dataset) continue
    if (key === 'rtmp') pill.dataset.state = paused || ['unconfirmed','interrupted'].includes(view.streamOutcome) ? 'warn'
      : livePreviewSession() ? 'live' : val === 'listening' ? 'warn' : 'off'
    else if (key === 'ble' && bleTelemetry) pill.dataset.state = bleTelemetry.state === 'live' ? 'ok' : 'warn'
    else if (key === 'model') pill.dataset.state = val === 'available' || val === 'image' ? 'ok' : val === 'unavailable' ? 'warn' : 'off'
    else pill.dataset.state = val === 'connected' ? 'ok' : 'off'
  }
  if (!wiredSession() && !view.webcam && latest.interactive && view.profile !== previousProfile && byId('resolution').value !== view.profile) {
    byId('resolution').value = view.profile
    selectQuality(view.profile)
  }
  previousProfile = view.profile
  renderConnection(state)
  refreshPreview()
  permissions()
}

function modelLabel(profile) {
  return profile ? profile.displayName + (profile.verified ? '' : ' · 实验性，待实机验证') : ''
}
function renderCandidateList(candidates, scanGen, stillScanning = false, profiles = {}) {
  const group = byId('candidates')
  if (!group) return
  const telemetry = wantsTelemetry()
  if (isWebcamMode() && !telemetry) return
  if (telemetry) {
    candidates = candidates.filter(({id})=>profiles[id]?.id==='pocket3' && profiles[id]?.verified===true)
    if (scanGen !== scannedGeneration || !candidates.some(c=>c.id === telemetryChoice)) telemetryChoice = undefined
    selected = telemetryChoice
  } else if (!candidates.some(c => c.id === selected)) selected = candidates.length === 1 ? candidates[0].id : undefined
  scannedGeneration = scanGen
  group.replaceChildren()
  for (const { name, id, rssi } of candidates) {
    const label = document.createElement('label'), radio = document.createElement('input')
    const title = document.createElement('strong'), description = document.createElement('small')
    label.className = 'candidate'; radio.type = 'radio'; radio.name = 'camera-choice'
    radio.checked = selected === id
    radio.addEventListener('change', () => {
      if (!radio.checked || scanGen !== scannedGeneration || !!telemetry !== !!wantsTelemetry()) return
      selected = id
      if (telemetry) telemetryChoice = id
      permissions()
    })
    title.textContent = name || 'Pocket'
    description.textContent = [modelLabel(profiles[id]), rssi === null ? '' : rssi + ' dBm', id].filter(Boolean).join(' · ')
    label.append(radio, title, description); group.append(label)
  }
  const statusEl = byId('scan-result')
  if (!statusEl) return
  if (telemetry) {
    statusEl.hidden = false
    statusEl.textContent = candidates.length ? '请确认所选设备与 USB 相机为同一台。'
      : stillScanning ? '正在扫描 Pocket 3…' : '未发现 Pocket 3，可关闭蓝牙遥测继续 USB 取景。'
  } else if (stillScanning) {
    statusEl.hidden = false
    statusEl.textContent = candidates.length
      ? `已发现 ${candidates.length} 台候选相机，请确认设备后配对`
      : '正在扫描…'
  } else {
    statusEl.hidden = false
    statusEl.textContent = candidates.length
      ? (candidates.length === 1 ? '已选中候选相机' : '请选择要连接的相机')
      : '未发现相机，请确认相机已开机并靠近本机'
  }
}

const cameraSelects = {
  shutterSpeed: 'ctrl-shutter', iso: 'ctrl-iso', isoMax: 'ctrl-iso-max',
  exposureMode: 'ctrl-exposure-mode', ev: 'ctrl-ev', whiteBalance: 'ctrl-wb',
}
const paramLabels = {
  shutterSpeed:'快门', iso:'ISO', isoMax:'ISO 上限', aeLock:'AE 锁', productShowcase:'产品展示',
  exposureMode:'曝光模式', ev:'EV', whiteBalance:'白平衡', zoom:'变焦', focusMode:'对焦', antiFlicker:'抗频闪',
}
const initialSelectValues = new Map([...Object.values(cameraSelects), 'ctrl-follow-speed'].map(id => [id, byId(id)?.value]))
let confirmedFollowSpeed = initialSelectValues.get('ctrl-follow-speed')
const EV_STEPS = [-3, -2, -1.3, -1, -0.7, -0.3, 0, 0.3, 0.7, 1, 1.3, 2, 3]
function formatEvLabel(v) {
  if (!Number.isFinite(v)) return '0.0'
  return (v > 0 ? '+' : '') + v.toFixed(1)
}
function syncEvSlider(evRaw) {
  const slider = byId('ctrl-ev-slider'), out = byId('ctrl-ev-value')
  const val = Number(evRaw)
  if (!Number.isFinite(val)) return
  let bestIdx = 6, bestDiff = Infinity
  for (let i = 0; i < EV_STEPS.length; i++) {
    const diff = Math.abs(EV_STEPS[i] - val)
    if (diff < bestDiff) { bestDiff = diff; bestIdx = i }
  }
  if (slider) slider.value = String(bestIdx)
  if (out) out.textContent = formatEvLabel(EV_STEPS[bestIdx])
}
function syncWbSlider(wbRaw) {
  const slider = byId('ctrl-wb-slider'), out = byId('ctrl-wb-value'), autoBtn = byId('ctrl-wb-auto')
  const isAuto = wbRaw === 'auto' || wbRaw == null || wbRaw === ''
  const kelvin = !isAuto && Number.isFinite(Number(wbRaw)) ? Math.max(2000, Math.min(10000, Math.round(Number(wbRaw)))) : null
  if (slider && kelvin !== null) slider.value = String(kelvin)
  if (out) out.textContent = kelvin !== null ? kelvin + 'K' : '自动'
  if (autoBtn) autoBtn.setAttribute('aria-pressed', String(kelvin === null))
}
function renderParameters(params = {}) {
  for (const [key, id] of Object.entries(cameraSelects)) {
    const field = byId(id)
    if (!field) continue
    const value = key === 'ev' && Number.isFinite(params.ev)
      ? String(Math.round(params.ev * 10) / 10)
      : String(params[key] ?? initialSelectValues.get(id) ?? '')
    if (key === 'ev') syncEvSlider(value)
    if (key === 'whiteBalance') syncWbSlider(value)
    if (field.value === value) continue
    if (params[key] != null && field.options && !Array.from(field.options).some(o => o.value === value)) {
      const option = document.createElement('option')
      option.value = value
      option.textContent = value
      field.append(option)
    }
    field.value = value
  }
  for (const [key, button] of [['aeLock', btnAeLock], ['productShowcase', btnShowcase]]) {
    if (!button) continue
    const pressed = params[key] === true
    button.classList?.toggle('saved', pressed)
    button.setAttribute('aria-pressed', String(pressed))
  }
  for (const button of document.querySelectorAll('button[data-dev-scope="camera"]')) {
    const value = params[button.dataset.devKey]
    button.setAttribute('aria-pressed', String(value != null && String(value) === button.dataset.devVal))
  }
  const summary = byId('camera-sync-state')
  if (summary) {
    const synced = new Set(params.hardwareSyncedKeys || [])
    const labels = Object.keys(paramLabels).filter(key => params[key] != null)
    const read = labels.filter(key => synced.has(key)).map(key => paramLabels[key])
    const cached = labels.filter(key => !synced.has(key)).map(key => paramLabels[key])
    const parts = [
      read.length ? '机身已读 ' + read.join('、') : '',
      cached.length ? '仅写入确认 ' + cached.join('、') : '',
    ].filter(Boolean)
    summary.hidden = parts.length === 0
    summary.textContent = parts.join(' · ')
  }
}

function renderWifiHelp(currentHidden = false) {
  byId('wifi-picker-row').hidden = !access.wifiPicker
  byId('wifi-lookup-row').hidden = !canLookupWifi()
  byId('auto-switch-row').hidden = !canSwitchWifi()
  byId('ap-mode-hint').textContent = (canSwitchWifi()
    ? '若未授权自动切换或切换失败，请手动连接相机热点。'
    : '请先在宿主设备的系统设置中手动连接相机热点，再返回面板配对。') +
    '直连相机可预览画面和控制云台，无 Mic 音频。'
  if (inSidebar) {
    wifiHint.textContent = (access.wifiPicker ? '点「已知 Wi-Fi」加载本机记录。' : '') + (canLookupWifi()
      ? '加密网络可使用已保存的密码，或勾选下方的系统授权。'
      : '手动输入密码请使用独立本机控制台。')
    return
  }
  wifiHint.textContent = latest.audience === 'paired'
    ? '配对面板仅支持手动输入 Wi-Fi 名称和密码，不会读取宿主保存的网络。'
    : [
        access.wifiPicker
          ? (currentHidden
              ? '未能从系统设置读取当前使用的网络名称，请从列表选择或手动输入。\n列表仅显示已保存的网络，可手动输入 Wi-Fi 名称和密码。'
              : '可从列表中选择已知 Wi-Fi。\n列表仅显示已保存的网络，可手动输入 Wi-Fi 名称和密码。')
          : '可手动输入 Wi-Fi 名称和密码。',
        canLookupWifi() && (currentHidden
          ? '勾选读取密码后，在点击「配对并起播」时将会向系统申请读取当前连接的网络信息。'
          : '勾选读取密码后，在点击「配对并起播」时向系统申请当前使用的网络信息。'),
      ].filter(Boolean).join('')
}

function updateAccess(state) {
  const caps = state.connection.capabilities
  const ready = state.connection.available === true && caps?.bridgeReady === true &&
    (state.audience === 'main' || state.audience === 'paired')
  const local = ready && state.audience === 'main'
  const cameraAp = ready && caps.cameraAp === true
  const next = {
    ready, local, cameraAp, usbRndis:local && caps.usbRndis === true, usbWebcam:local && caps.usbWebcam === true,
    webcamTelemetry:local && caps.usbWebcam === true && caps.webcamTelemetry === true,
    wifiAutoSwitch: local && cameraAp && caps.wifiAutoSwitch === true,
    wifiPicker: local && caps.wifiPicker === true,
    wifiLookup: local && caps.wifiLookup === true,
    wifiStore: local && caps.wifiStore === true,
    debugAccess: state.audience === 'main' && caps?.debugAccess === true,
  }
  if (Object.keys(next).every(key => next[key] === access[key])) return
  if (access.ready && (!ready || access.local !== local)) {
    byId('ssid').value = wifiPassword.value = byId('local-address').value = ''
    byId('private-interfaces').replaceChildren()
    userEditedSsid = false
  } else if (!next.wifiStore && !userEditedSsid && byId('ssid').value === savedWifiMeta?.ssid) {
    byId('ssid').value = ''
  }
  if (!next.webcamTelemetry && webcamTelemetry.checked) {
    webcamTelemetry.checked = false
    clearTelemetrySelection()
  }
  access = next
  lookupBlocked = switchBlocked = wifiLoaded = wifiPending = false
  savedWifiHydrated = false
  wifiSelect.replaceChildren(...(wifiPrompt ? [wifiPrompt] : []))
  wifiSelect.value = ''
  byId('wifi-security-warning').hidden = true
  byId('webcam-option').hidden = byId('webcam-option').disabled = !access.usbWebcam
  byId('usb-mode-option').hidden = byId('usb-mode-option').disabled = !access.usbRndis
  byId('ap-mode-option').hidden = byId('ap-mode-option').disabled = !cameraAp
  renderWifiHelp()
  if (ready) void loadInterfaces()
  if (access.wifiPicker && !inSidebar) void loadWifiNetworks()
}

function renderRelease(state) {
  const {version, buildId} = state.release || {}
  const visible = (state.audience === 'main' || state.audience === 'debug') &&
    typeof version === 'string' && !!version && typeof buildId === 'string' && /^[a-f0-9]{20}$/i.test(buildId)
  const label = byId('release-version')
  label.hidden = !visible
  label.textContent = visible
    ? 'PocketUse ' + version.replace(/^(\d+\.\d+)\.0$/, '$1') + ' · 构建 ' + buildId
    : ''
}

// An inferred address belongs only to this stream. Keep any manually entered pin intact.
function renderPublisher(address = '') {
  if (!publisherInput.value.trim() || publisherInput.value === autoPublisher) {
    publisherInput.value = autoPublisher = address
  } else autoPublisher = ''
  publisherStatus.hidden = !address
  publisherStatus.textContent = address ? '本次自动识别的推流 IPv4 为 ' + address : ''
}
publisherInput.addEventListener('input', () => { autoPublisher = '' })

function renderReadings({dbfs, attitude, device}, previous) {
  if (dbfs !== previous?.dbfs) {
    byId('camera-level').value = dbfs ?? -96
    const output = byId('level-value')
    const text = dbfs === null ? '— dBFS' : dbfs.toFixed(1) + ' dBFS'
    if (output.textContent !== text) output.textContent = text
  }
  const before = previous?.attitude
  const webcam = latest?.view?.webcam
  const webcamTelem = webcam && !latest?.view?.privacyPaused && latest?.view?.webcamTelemetry?.state === 'live'
    ? latest.view.webcamTelemetry : null
  const webcamPos = webcam && !latest?.view?.privacyPaused ? latest?.view?.webcamState?.position : null
  for (const axis of ['yaw', 'pitch', 'roll']) {
    let value = attitude?.[axis + 'Deg']
    if (value == null && webcam) {
      if (webcamTelem && Number.isFinite(webcamTelem[axis + 'Deg'])) value = webcamTelem[axis + 'Deg']
      else if (webcamPos) {
        const key = axis === 'yaw' ? 'pan' : axis === 'pitch' ? 'tilt' : 'roll'
        if (Number.isFinite(webcamPos[key])) value = webcamPos[key]
      }
    }
    const output = byId(axis), text = value == null ? '—' : value.toFixed(1) + '°'
    if (output.textContent !== text) output.textContent = text
  }
  const blocked = attitude?.blocked === true
  if (!previous || blocked !== (before?.blocked === true)) {
    const pill = byId('alarm-blocked')
    if (pill) pill.hidden = !blocked
    const el = byId('blocked')
    if (el) {
      el.textContent = blocked ? '触发' : '正常'
      if (el.dataset) el.dataset.alarm = String(blocked)
    }
  }
  const hardLimit = attitude?.limit === true
  const softAxes = Array.isArray(device?.softLimitAxes) ? device.softLimitAxes : []
  const softLimit = !hardLimit && softAxes.length > 0
  const prevHard = before?.limit === true
  const prevSoftAxes = Array.isArray(previous?.device?.softLimitAxes) ? previous.device.softLimitAxes : []
  const prevSoft = !prevHard && prevSoftAxes.length > 0
  const limitKey = hardLimit ? 'hard' : softLimit ? 'soft:' + softAxes.join(',') : 'none'
  const prevLimitKey = prevHard ? 'hard' : prevSoft ? 'soft:' + prevSoftAxes.join(',') : 'none'
  if (!previous || limitKey !== prevLimitKey) {
    const pill = byId('alarm-limit')
    const el = byId('limit')
    if (hardLimit) {
      if (pill) {
        pill.hidden = false
        if (pill.dataset) pill.dataset.soft = 'false'
        pill.title = '云台已转到机械行程尽头：向反方向转动或点击「回中」即可恢复'
      }
      if (el) {
        el.textContent = '触发'
        if (el.dataset) el.dataset.alarm = 'true'
      }
    } else if (softLimit) {
      const axisText = softAxes.map(a => a === 'yaw' ? '水平' : a === 'pitch' ? '俯仰' : '横滚').join('/')
      if (pill) {
        pill.hidden = false
        if (pill.dataset) pill.dataset.soft = 'true'
        pill.title = '云台已到固件软限位边界（' + axisText + '）：向反方向转动或点击「回中」即可离开'
      }
      if (el) {
        el.textContent = '软边界'
        if (el.dataset) el.dataset.alarm = 'false'
      }
    } else {
      if (pill) {
        pill.hidden = true
        if (pill.dataset) pill.dataset.soft = 'false'
      }
      if (el) {
        el.textContent = '正常'
        if (el.dataset) el.dataset.alarm = 'false'
      }
    }
  }
}

function renderConnection(state) {
  const { stage, generation, scanGeneration, error, candidates: liveCandidates } = state.connection
  if (webcamTelemetry.checked && stage !== previousStage && ['connected','stopping','error'].includes(stage)) {
    webcamTelemetry.checked = false
    clearTelemetrySelection()
  }
  if (scanRequest && generation > scanRequest.generation && (inactive(stage) || stage === 'connecting')) scanRequest.waiting = false
  if (scannedGeneration !== undefined && scanGeneration > scannedGeneration) {
    selected = undefined; scannedGeneration = undefined
    byId('candidates').replaceChildren()
    const sr = byId('scan-result')
    if (sr) { sr.hidden = false; sr.textContent = '扫描已更新，请重新选择相机。' }
  }
  if (stage === 'scanning' && Array.isArray(liveCandidates) && liveCandidates.length) {
    renderCandidateList(liveCandidates, scanGeneration, true, state.connection.candidateProfiles)
  }
  // SSE can confirm completion even when the original POST response was lost.
  if (submitPending && generation > submitPending.generation && (inactive(stage) || stage === 'connected')) submitPending = false
  if (reconnectPending && generation > reconnectPending.generation && (inactive(stage) || stage === 'connected')) reconnectPending = false
  updateAccess(state)
  const {capabilities} = state.connection
  const setupRequired = (state.audience === 'main' || state.audience === 'paired') &&
    (!!capabilities || state.connection.available) && capabilities?.bridgeReady !== true
  const setup = byId('bridge-setup')
  setup.hidden = !setupRequired
  const setupHint = state.audience === 'main' && capabilities?.setupHint
  setup.textContent = setupRequired ? setupHint || '硬件桥尚未就绪，请在宿主设备上检查插件配置。' : ''
  byId('connection-form').hidden = !access.ready
  wizard.hidden = !access.ready && !setupRequired
  byId('wifi-save-warning').hidden = !access.local || !state.wifiSaveWarning
  byId('wifi-restore-warning').hidden = !access.local || !state.wifiRestoreWarning
  renderPublisher(connected && access.ready && !inactive(stage) && stage !== 'stopping' ? state.connection.detectedPublisher : '')
  byId('stream-stop').hidden = !access.ready
  if (shownFailure && generation > shownFailure.generation) {
    shownFailure = undefined; wizardNotice.textContent = ''
  }
  if (setupRequired) byId('connection-progress').textContent = '硬件桥未就绪'
  else if (error) showFailure(error, generation)
  else if (!shownFailure) byId('connection-progress').textContent = wiredSession() ? 'USB 有线控制已连接'
    : isWebcamMode() && ['connecting','starting','waiting'].includes(stage) ? '正在等待 USB 相机送出所选媒体…'
    : isUsbMode() && ['connecting','starting'].includes(stage) ? '正在验证有线相机…' : stages[stage] || stages.error
  if (stage !== previousStage) {
    if (stage === 'connected') { wizard.open = false; wifiPassword.value = '' }
    else if (inactive(stage) || stage === 'pairing') wizard.open = true
    previousStage = stage
  }
  renderLocalStream(state.localStream, access.local)
  renderSavedWifi(state.savedWifi)
  reconnectProfile = access.local && access.wifiStore && state.reconnectProfile ? state.reconnectProfile : null
  const model = modelLabel(state.connection.deviceProfile) || (state.view.webcam ? 'USB Webcam' : '')
  byId('device-model').hidden = !model
  byId('device-model').textContent = model
  const canRecover = access.local && typeof state.autoRecover === 'boolean'
  byId('auto-recover-row').hidden = !canRecover
  autoRecover.checked = canRecover && state.autoRecover
  autoRecover.disabled = !connected || !canRecover
  const recovery = access.local && state.recovery
  recoveryRow.hidden = !recovery
  if (recovery) {
    const phase = recovery.stage === 'sta_control' ? '恢复云台控制，视频继续接收' : '重连已保存的相机'
    const pending = recovery.nextRetryAtMs ? '等待重试' : '正在尝试'
    byId('recovery-progress').textContent = phase + ' · ' + pending + ' ' + recovery.attempt + '/' + recovery.maxAttempts
  }
  if (reconnectBanner) {
    const noticeText = access.local && typeof state.reconnectNotice === 'string' ? state.reconnectNotice : ''
    reconnectBanner.hidden = !noticeText
    if (reconnectBanner.textContent !== noticeText) reconnectBanner.textContent = noticeText
  }
  if (quickReconnect && reconnectProfile) {
    const ssidSuffix = savedWifiMeta && !savedWifiMeta.legacy && savedWifiMeta.ssid ? ` · ${savedWifiMeta.ssid}` : ''
    const label = `一键重连（${reconnectProfile.deviceName} · ${reconnectProfile.resolution}）`
    if (quickReconnect.textContent !== label) quickReconnect.textContent = label
    quickReconnect.title = `仅 STA 受控重连上次保存的 ${reconnectProfile.deviceName}${ssidSuffix}（不切换本机网络；连接新设备或切换新 Wi-Fi 请在下方重新输入）`
  }
  renderDebugAccess(state.debugAccess)
  renderRelease(state)
  renderDiagnosticsMeta(state.diagnostics)
  if (byId('clear-diagnostics')) byId('clear-diagnostics').hidden = state.audience !== 'main'
  const dev = state.telemetry.device
  const webcam = state.view.webcam
  const webcamTelem = webcam && !state.view.privacyPaused && state.view.webcamTelemetry?.state === 'live'
    ? state.view.webcamTelemetry : null
  const batEl = byId('battery'), tempEl = byId('temperature'), modeEl = byId('gimbal-mode'), camEl = byId('camera-state')
  const batChip = byId('battery-chip'), tempChip = byId('temperature-chip')
  const sdChip = byId('sd-chip'), sdFreeEl = byId('sd-free')
  if (batEl) {
    const pct = dev && typeof dev.batteryPercent === 'number' ? dev.batteryPercent
      : webcamTelem && Number.isFinite(webcamTelem.batteryPercent) ? webcamTelem.batteryPercent : null
    const hasPct = pct !== null
    const charging = dev?.batteryCharging === true || (dev?.batteryPercent == null && webcamTelem?.charging === true)
    batEl.textContent = hasPct ? (charging ? '⚡ ' + pct + '%' : pct + '%') : '—'
    batEl.dataset.charging = String(charging)
    batEl.dataset.alarm = String(hasPct && pct <= 15 && !charging)
    if (batChip) {
      batChip.hidden = Boolean(webcam) && !hasPct
      const parts = []
      if (hasPct) parts.push(charging ? `充电中 (${pct}%)` : `电池供电 (${pct}%)`)
      if (typeof dev?.voltageMv === 'number') parts.push((dev.voltageMv / 1000).toFixed(2) + ' V')
      if (typeof dev?.currentMa === 'number') parts.push((dev.currentMa > 0 ? '+' : '') + dev.currentMa + ' mA')
      if (webcamTelem && dev?.batteryPercent == null) parts.push('蓝牙只读遥测')
      batChip.title = parts.length ? '相机电池：' + parts.join(' · ') : '相机当前电池剩余电量与充电状态（≤15% 且未充电时标红提醒）'
    }
  }
  if (tempEl) {
    const hasTemp = dev && typeof dev.temperatureC === 'number'
    tempEl.textContent = hasTemp ? dev.temperatureC.toFixed(1) + '°C' : '—'
    tempEl.dataset.alarm = String(dev?.overheat === true)
    if (tempChip) tempChip.hidden = Boolean(webcam) && !hasTemp
  }
  if (modeEl) {
    modeEl.textContent = webcam
      ? (webcam.controls.length ? 'USB · UVC' : 'USB · 仅取景')
      : (dev?.gimbalMode ? (gimbalModeText[dev.gimbalMode] || dev.gimbalMode) : '—')
  }
  if (dev?.gimbalMode) {
    for (const btn of document.querySelectorAll('button[data-dev-scope="gimbal"][data-dev-key="mode"]') || []) {
      const val = btn.dataset?.devVal
      const match = val === dev.gimbalMode || (dev.gimbalMode === 'follow' && val === 'tilt_locked' && btn.getAttribute('aria-pressed') === 'true')
      if (val === dev.gimbalMode) btn.setAttribute('aria-pressed', 'true')
      else if (!match) btn.setAttribute('aria-pressed', 'false')
    }
  }
  if (camEl) {
    if (webcam) {
      const shortEdge = Math.min(webcam.width, webcam.height)
      const resLabel = shortEdge === 2160 ? '4K' : shortEdge + 'p'
      camEl.textContent = `${resLabel} · ${webcam.fps}fps` + (webcam.audio ? ' · 机身麦' : '')
      camEl.dataset.alarm = 'false'
    } else {
      const mode = dev?.playback ? '回放中' : (captureModeText[dev?.captureMode] || dev?.captureMode)
      const sdRecording = dev?.recording === true ? 'SD 卡录制中' : dev?.recording === false ? 'SD 卡未录制' : ''
      camEl.textContent = [mode, sdRecording].filter(Boolean).join(' · ') || '—'
      camEl.dataset.alarm = String(dev?.recording === true)
    }
  }
  if (sdChip && sdFreeEl) {
    const hasSd = typeof dev?.sdFreeMb === 'number'
    sdChip.hidden = !hasSd
    if (hasSd) sdFreeEl.textContent = (dev.sdFreeMb / 1024).toFixed(1) + 'G'
  }
  if (!deviceCtrlBusy) renderParameters(dev?.cameraParams ?? {})
  const ctrlStatus = byId(latest?.view?.webcam ? 'webcam-status' : 'device-ctrl-status')
  if (ctrlStatus && !deviceCtrlBusy && ctrlStatus.dataset?.pinned !== '1') {
    setCtrlStatus(latest?.interactive ? '已就绪' : '待连接', false)
  }
  if (!connected || !latest?.interactive) {
    lastSyncedParamsEpoch = null
    confirmedFollowSpeed = initialSelectValues.get('ctrl-follow-speed')
    if (byId('ctrl-follow-speed')) byId('ctrl-follow-speed').value = confirmedFollowSpeed
  }
  if (connected && latest?.interactive && !latest.view?.webcam) {
    const needRateSync = lastSyncedRateEpoch !== latest.epoch
    const needCurveSync = lastSyncedCurveEpoch !== latest.epoch
    if (needRateSync || needCurveSync) {
      const patch = {}
      const labels = []
      if (needRateSync) {
        if (desiredRateDps !== RATE_DEFAULT) {
          patch.rotationSpeedDegPerSec = desiredRateDps
          labels.push(`云台转速 ${desiredRateDps}°/s`)
        } else if (typeof dev?.rotationSpeedDegPerSec === 'number') {
          desiredRateDps = clampRate(dev.rotationSpeedDegPerSec)
          renderRateControls(desiredRateDps)
        }
      }
      if (needCurveSync) {
        if (desiredCurve !== 'progressive') {
          patch.steerCurve = desiredCurve
          labels.push('曲线 ' + desiredCurve)
        } else if (dev?.steerCurve === 'linear' || dev?.steerCurve === 'progressive') {
          desiredCurve = dev.steerCurve
          renderCurveControls(desiredCurve)
        }
      }
      if (Object.keys(patch).length > 0) {
        if (!deviceCtrlBusy) {
          lastSyncedRateEpoch = latest.epoch
          lastSyncedCurveEpoch = latest.epoch
          void sendDeviceControl({ scope: 'gimbal', ...patch }, labels.join(' · '))
        }
      } else {
        lastSyncedRateEpoch = latest.epoch
        lastSyncedCurveEpoch = latest.epoch
      }
    } else {
      if (!rateDragging && !deviceCtrlBusy && typeof dev?.rotationSpeedDegPerSec === 'number') {
        desiredRateDps = clampRate(dev.rotationSpeedDegPerSec)
        renderRateControls(desiredRateDps)
      }
      if (!deviceCtrlBusy && (dev?.steerCurve === 'linear' || dev?.steerCurve === 'progressive')) {
        desiredCurve = dev.steerCurve
        renderCurveControls(desiredCurve)
      }
    }
  } else {
    lastSyncedRateEpoch = null
    lastSyncedCurveEpoch = null
  }
  renderTrackingOverlay()
}

function previewImageBounds() {
  if (!previewFrame?.getBoundingClientRect || !preview || preview.hidden) return null
  const rect = previewFrame.getBoundingClientRect()
  if (!rect || rect.width <= 0 || rect.height <= 0) return null
  const nw = preview.naturalWidth || rect.width, nh = preview.naturalHeight || rect.height
  const scale = Math.min(rect.width / nw, rect.height / nh)
  const w = nw * scale, h = nh * scale
  return { frameRect: rect, left: (rect.width - w) / 2, top: (rect.height - h) / 2, width: w, height: h }
}

function placeBoxEl(el, bounds, cx, cy, w, h) {
  if (!el || !bounds) return
  const left = bounds.left + Math.max(0, cx - w / 2) * bounds.width
  const top = bounds.top + Math.max(0, cy - h / 2) * bounds.height
  const width = Math.min(1, w) * bounds.width
  const height = Math.min(1, h) * bounds.height
  el.style.left = left.toFixed(1) + 'px'
  el.style.top = top.toFixed(1) + 'px'
  el.style.width = Math.max(8, width).toFixed(1) + 'px'
  el.style.height = Math.max(8, height).toFixed(1) + 'px'
}

function renderTrackingOverlay() {
  if (!trackOverlay || !trackBoxLive) return
  const trk = latest?.telemetry?.device?.tracking
  const hasLive = !!(trk?.active && trk.width > 0.005 && trk.height > 0.005 && latest?.hasPreview && latest?.view?.previewVisible !== false)
  const hasDraft = !!(trackDrag && trackBoxDraft && !trackBoxDraft.hidden)
  trackOverlay.hidden = !hasLive && !hasDraft
  if (!hasLive) {
    trackBoxLive.hidden = true
    return
  }
  const bounds = previewImageBounds()
  if (!bounds) { trackBoxLive.hidden = true; return }
  placeBoxEl(trackBoxLive, bounds, trk.centerX, trk.centerY, trk.width, trk.height)
  trackBoxLive.hidden = false
}

async function copyText(text) {
  if (!text) return false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* fallback below */ }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch { return false }
}

streamToggle?.addEventListener('click', async () => {
  if (localStreamBusy || streamToggle.disabled || !access.local) return
  const nextEnabled = !(latest?.localStream?.enabled === true)
  const portValue = Number(streamPort?.value || 14444)
  if (nextEnabled && (!Number.isInteger(portValue) || portValue < 1024 || portValue > 65535)) {
    if (streamStatus) streamStatus.textContent = '端口需为 1024–65535 的整数。'
    return
  }
  localStreamBusy = true
  permissions()
  try {
    const reply = await localPost('local-stream', nextEnabled ? { enabled: true, port: portValue } : { enabled: false })
    const updated = await reply.json()
    renderLocalStream(updated, access.local)
    if (streamStatus) {
      streamStatus.textContent = updated.enabled
        ? '已开启本机 127.0.0.1:' + updated.port + ' 只读流输出（停播或关闭开关将立即断流）。'
        : '已关闭本机 127.0.0.1 流输出并断开所有拉流客户端。'
    }
  } catch (reply) {
    let msg = '本机音视频流切换失败。'
    try { const body = await reply.json(); if (typeof body?.message === 'string') msg = body.message } catch {}
    if (streamStatus) streamStatus.textContent = msg
  } finally {
    localStreamBusy = false
    permissions()
    void syncState()
  }
})

function renderSavedWifi(meta) {
  savedWifiMeta = access.wifiStore && meta && typeof meta.ssid === 'string' && (meta.ssid || meta.legacy) ? meta : null
  byId('saved-wifi-row').hidden = !access.wifiStore
  const status = byId('saved-wifi-status')
  status.hidden = !access.wifiStore || savedWifiMeta?.legacy === true
  status.textContent = status.hidden
    ? ''
    : inSidebar ? '仅在本机保存最近一次使用的网络。'
    : '仅保留最近一次使用的网络信息。\n更新插件后，系统可能会重新请求密码授权。输入密码并点击「始终允许」，或者清除现存 Wi-Fi 密码并重新输入即可。'
  if (byId('legacy-wifi-note')) byId('legacy-wifi-note').hidden = !savedWifiMeta?.legacy
  if (savedWifiMeta?.legacy) {
    if (rememberWifi) rememberWifi.checked = false
    return
  }
  if (savedWifiMeta && !savedWifiHydrated) {
    savedWifiHydrated = true
    const ssidInput = byId('ssid')
    if (ssidInput && !userEditedSsid && !ssidInput.value) {
      ssidInput.value = savedWifiMeta.ssid
      if (wifiSelect && [...(wifiSelect.options || [])].some(opt => opt.value === savedWifiMeta.ssid)) {
        wifiSelect.value = savedWifiMeta.ssid
      }
    }
  }
}

clearSavedWifi?.addEventListener('click', async () => {
  if (clearSavedWifi.disabled || !access.wifiStore || savedWifiBusy || !savedWifiMeta) return
  const storedName = savedWifiMeta.ssid
  savedWifiBusy = true
  permissions()
  try {
    await localPost('saved-wifi', { action: 'clear' })
    if (!userEditedSsid && byId('ssid').value === storedName) {
      byId('ssid').value = wifiSelect.value = ''
    }
    renderSavedWifi(null)
    if (rememberWifi) rememberWifi.checked = false
    wizardNotice.textContent = '已清除保存的 Wi-Fi 信息。'
  } catch {
    wizardNotice.textContent = '清除已保存 Wi-Fi 失败，请重试。'
  } finally {
    savedWifiBusy = false
    permissions()
    void syncState()
  }
})

function formatExpiryClock(iso) {
  if (typeof iso !== 'string') return ''
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ''
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function renderDebugAccess(info) {
  const show = !!(access.debugAccess && info)
  if (debugAccessRow) {
    debugAccessRow.hidden = !show
    if (debugAccessRow.dataset) debugAccessRow.dataset.active = String(show && info.enabled === true)
  }
  if (debugAccessBadge) debugAccessBadge.hidden = !(show && info.enabled === true)
  if (!show) {
    if (debugAccessToggle) debugAccessToggle.checked = false
    return
  }
  if (debugAccessToggle && !debugAccessBusy) debugAccessToggle.checked = info.enabled === true
  if (debugAccessStatus) {
    if (info.enabled === true) {
      const until = formatExpiryClock(info.expiresAt)
      debugAccessStatus.textContent = until
        ? `已开启本机 0600 临时租约（有效至 ${until}，关闭开关或面板立即撤销）。`
        : '已开启本机 0600 临时租约（关闭开关或面板立即撤销）。'
    } else {
      debugAccessStatus.textContent = '仅本机 0600 临时租约，关闭开关或面板立即撤销。'
    }
  }
}

debugAccessToggle?.addEventListener('change', async () => {
  if (!access.debugAccess || debugAccessToggle.disabled || debugAccessBusy) return
  const nextEnabled = !!debugAccessToggle.checked
  debugAccessBusy = true
  permissions()
  try {
    const reply = await localPost('debug-access', { enabled: nextEnabled })
    const updated = await reply.json()
    renderDebugAccess(updated)
  } catch (reply) {
    debugAccessToggle.checked = !nextEnabled
    let msg = '本机调试开关切换失败。'
    try { const body = await reply.json(); if (typeof body?.message === 'string') msg = body.message } catch {}
    if (debugAccessStatus) debugAccessStatus.textContent = msg
  } finally {
    debugAccessBusy = false
    permissions()
    void syncState()
  }
})

function formatRuntimeBadge(runtime) {
  if (!runtime) return ''
  const parts = []
  if (runtime.version) parts.push('v' + runtime.version)
  if (runtime.pid) parts.push('PID ' + runtime.pid)
  const started = typeof runtime.startedAt === 'string' && /T(\d{2}:\d{2})/.exec(runtime.startedAt)?.[1]
  if (started) parts.push('启动 ' + started)
  if (runtime.helperReady === false) parts.push('助手缺失')
  return parts.join(' · ')
}

function renderDiagnosticsMeta(meta) {
  if (!diagDrawer) return
  diagDrawer.hidden = !meta || (latest.audience !== 'main' && latest.audience !== 'debug')
  if (diagDrawer.hidden) return
  runtimeBadge.textContent = formatRuntimeBadge(meta.runtime)
  diagCount.textContent = (meta.count ?? 0) + ' 条'
  if (diagDrawer.open && meta.revision !== diagLoadedRevision && !diagPending) void loadDiagnostics()
}

let diagGeneration = 0
async function loadDiagnostics() {
  if (diagPending || (latest?.audience !== 'main' && latest?.audience !== 'debug')) return null
  const ticket = diagGeneration
  diagPending = true
  try {
    const reply = await fetch('api/diagnostics', { cache: 'no-store', credentials: 'same-origin' })
    if (!reply.ok) return null
    const data = await reply.json()
    if (ticket !== diagGeneration) return null
    diagLoadedRevision = data.revision ?? -1
    diagText = typeof data.text === 'string' ? data.text : ''
    if (diagLog) {
      diagLog.textContent = diagText || '暂无诊断事件。'
      diagLog.scrollTop = diagLog.scrollHeight
    }
    if (runtimeBadge && data.runtime) runtimeBadge.textContent = formatRuntimeBadge(data.runtime)
    if (diagCount) diagCount.textContent = (data.count ?? 0) + ' 条'
    return diagText
  } catch { return null }
  finally { diagPending = false }
}

if (diagDrawer) {
  diagDrawer.addEventListener('toggle', () => {
    if (diagDrawer.open) void loadDiagnostics()
  })
}
byId('copy-diagnostics')?.addEventListener('click', async () => {
  const text = (await loadDiagnostics()) ?? diagText
  if (!text) { diagStatus.textContent = '暂无可复制的日志。'; return }
  const copied = await copyText(text)
  diagStatus.textContent = copied ? '已复制脱敏日志。' : '当前环境无法自动复制，请手动全选下方日志。'
})
byId('clear-diagnostics')?.addEventListener('click', async () => {
  if (latest?.audience !== 'main') return
  try {
    await localPost('diagnostics/clear', {})
    diagGeneration++
    diagText = ''
    if (diagLog) diagLog.textContent = '暂无诊断事件。'
    diagLoadedRevision = -1
    diagStatus.textContent = '已清空。'
    if (diagDrawer?.open) void loadDiagnostics()
    void syncState()
  } catch { diagStatus.textContent = '清空失败。' }
})

async function loadInterfaces() {
  if (!access.ready || isWebcamMode()) return
  const owner = access
  try {
    const reply = await fetch('api/interfaces', { cache: 'no-store' })
    if (!reply.ok) throw Error()
    const all = await reply.json()
    if (access !== owner || isWebcamMode()) return
    const wired = all.filter(r => r.usbRndis === true)
    usbAddresses = new Set(wired.map(row => row.address))
    const rows = isUsbMode() ? wired : all
    const list = byId('private-interfaces')
    list.replaceChildren()
    for (const { name, address } of rows) {
      const option = document.createElement('option')
      option.value = address; option.label = name + ' · ' + address; list.append(option)
    }
    const localInput = byId('local-address')
    if (rows.length && (!localInput.value || !rows.some(r => r.address === localInput.value))) localInput.value = rows[0].address
    if (!rows.length && !shownFailure) wizardNotice.textContent = isUsbMode() ? '请检查接线和相机文件传输模式。' : '未找到私有 IPv4，请输入本机接收地址。'
    permissions()
  } catch { if (access === owner && !shownFailure) wizardNotice.textContent = '网卡列表暂不可用，请输入本机接收地址。' }
}

async function loadWifiNetworks(refresh = false) {
  if (!access.wifiPicker) return
  if (wifiPending || wifiLoaded && !refresh) return
  const owner = access
  wifiPending = true
  try {
    const reply = await fetch('api/wifi-networks', { cache: 'no-store', credentials: 'same-origin' })
    if (!reply.ok) return
    const rows = await reply.json()
    if (owner !== access) return
    const previous = wifiSelect.value
    wifiSelect.replaceChildren(...(wifiPrompt ? [wifiPrompt] : []))
    for (const { ssid, current } of rows) {
      const option = document.createElement('option')
      option.value = ssid
      option.textContent = current ? ssid + '（当前连接）' : ssid
      wifiSelect.append(option)
    }
    const wantedSsid = previous || byId('ssid')?.value || ''
    wifiSelect.value = rows.some(row => row.ssid === wantedSsid) ? wantedSsid : ''
    // The optional picker can narrow existing privileges, never grant new ones.
    lookupBlocked ||= reply.headers.get('X-Pocket-Use-Keychain-Available') === '0'
    switchBlocked ||= reply.headers.get('X-Pocket-Use-Auto-Wifi-Available') === '0'
    renderWifiHelp(reply.headers.get('X-Pocket-Use-Wifi-Current-Hidden') === '1')
    byId('wifi-security-warning').hidden = reply.headers.get('X-Pocket-Use-Wifi-Security') !== 'wpa3'
    wifiLoaded = true
    permissions()
  } catch { /* Manual entry and the last successful picker stay available. */ }
  finally { if (owner === access) wifiPending = false }
}
wifiSelect.addEventListener('focus', () => loadWifiNetworks(true))
wifiSelect.addEventListener('change', () => {
  if (!access.wifiPicker || wifiSelect.disabled) return
  const name = wifiSelect.value
  if (name) {
    userEditedSsid = true
    byId('ssid').value = name
    permissions()
    if (!inSidebar && !useKeychain.checked && !usingSavedWifi()) wifiPassword.focus()
  } else byId('ssid').focus()
})
byId('ssid').addEventListener('input', () => { userEditedSsid = true; wifiSelect.value = ''; permissions() })
wifiPassword.addEventListener('input', permissions)
useKeychain.addEventListener('change', permissions)
rememberWifi?.addEventListener('change', permissions)
byId('usb-refresh').addEventListener('click', () => { void loadInterfaces() })
byId('local-address').addEventListener('input', permissions)
networkMode?.addEventListener('change', () => {
  if (webcamTelemetry.checked || isWebcamMode()) clearTelemetrySelection()
  webcamTelemetry.checked = false
  if (isWebcamMode() && !shownFailure) wizardNotice.textContent = ''
  permissions()
  void loadInterfaces()
})
webcamTelemetry.addEventListener('change', () => {
  clearTelemetrySelection()
  permissions()
})
autoSwitchWifi?.addEventListener('change', permissions)

function postJson(route, payload, signal) {
  return fetch('api/' + route, {
    method: 'POST', cache: 'no-store', credentials: 'same-origin',
    ...(signal ? { signal } : {}),
    headers: { 'Content-Type': 'application/json', 'X-Pocket-Use-Action': '1' },
    body: JSON.stringify(payload),
  })
}

async function localPost(route, payload) {
  const reply = await postJson(route, payload, AbortSignal.timeout(240000))
  if (!reply.ok) throw reply
  return reply
}

async function syncState() {
  try {
    const reply = await fetch('api/state', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
    if (reply.ok) render(await reply.json(), true)
  } catch { /* The next SSE snapshot also restores the controls. */ }
}

async function readFailure(reply) {
  if (reply?.headers?.get('Content-Type') !== 'application/json') return
  try {
    const fault = await reply.json()
    if (typeof fault?.message === 'string' && typeof fault.code === 'string' && typeof fault.stage === 'string') return fault
  } catch { /* The SSE snapshot also carries the failure. */ }
}

byId('scan').addEventListener('click', async () => {
  if (byId('scan').disabled) return
  const ticket = { generation: latest.connection.generation, waiting: true }
  scanRequest = ticket; selected = undefined; scannedGeneration = undefined; telemetryChoice = undefined
  if (!isWebcamMode()) void loadWifiNetworks()
  const group = byId('candidates')
  group.replaceChildren()
  wizardNotice.textContent = ''
  const srStart = byId('scan-result')
  if (srStart) { srStart.hidden = false; srStart.textContent = '正在扫描…' }
  permissions()
  const requestGeneration = ticket.generation
  try {
    const reply = await localPost('scan', { generation: requestGeneration })
    const { candidates, scanGeneration, candidateProfiles } = await reply.json()
    if (scanRequest !== ticket || latest.connection.scanGeneration > scanGeneration) return
    renderCandidateList(candidates, scanGeneration, false, candidateProfiles)
  } catch (reply) {
    const error = await readFailure(reply)
    if (scanRequest !== ticket || reply?.status === 409 || latest.connection.generation > requestGeneration + 1) return
    if (error) showFailure(error, requestGeneration + 1)
    const srErr = byId('scan-result')
    if (srErr) { srErr.hidden = false; srErr.textContent = error ? '扫描未完成。' : '扫描未完成，请检查助手和蓝牙权限后重试。' }
  }
  finally { if (scanRequest === ticket) scanRequest = undefined; permissions(); void syncState() }
})

byId('connection-form').addEventListener('submit', async event => {
  event.preventDefault()
  if (byId('pair').disabled) return
  const webcam = isWebcamMode(), usb = isUsbMode() || webcam
  if (wantsTelemetry() && (!telemetryChoice || telemetryChoice !== selected ||
      scannedGeneration !== latest.connection.scanGeneration)) return
  const ssid = byId('ssid'), ap = isApMode(), apAuto = ap && canSwitchWifi() && autoSwitchWifi.checked
  const publisher = publisherInput.value === autoPublisher ? '' : publisherInput.value.trim()
  // Keep the locally entered name for a manual retry if the lookup is declined.
  const keychainSsid = !ap && !usb && canLookupWifi() && useKeychain.checked ? ssid.value : undefined
  const delay = byId('maximum-delay').value
  const requestGeneration = latest.connection.generation
  const useSaved = usingSavedWifi()
  const remember = access.wifiStore && !ap && !usb && !rememberWifi.disabled && rememberWifi.checked
  const resolutionVal = byId('resolution').value
  const fpsRaw = byId('stream-fps')?.value
  const adaptiveOn = !usb && !ap && bitrateAdaptiveMode
  const bitrateRaw = bitrate?.value
  const fpsVal = fpsRaw === '25' || fpsRaw === '30' ? Number(fpsRaw) : undefined
  const bitrateVal = bitrateRaw && Number.isInteger(Number(bitrateRaw)) ? Number(bitrateRaw) : undefined
  const copy2SdOn = !ap && !!byId('stream-copy2sd')?.checked
  const fields = webcam ? {
    generation:requestGeneration,networkMode:'usb_webcam',
    ...(wantsTelemetry() ? {webcamDeviceId:telemetryChoice} : {}),
    resolution:byId('webcam-resolution').value,fps:Number(byId('webcam-fps').value),
    webcamAudio:byId('webcam-audio').checked === true,
  } : usb ? {
    generation: requestGeneration, localAddress: byId('local-address').value.trim(), networkMode: 'usb_rndis',
  } : {
    generation: requestGeneration, scanGeneration: scannedGeneration, deviceId: selected,
    localAddress: apAuto ? '' : byId('local-address').value.trim(),
    ...(ap ? { networkMode: 'ap', autoSwitchWifi: apAuto } : {}),
    ssid: ap ? '' : ssid.value, password: inSidebar || ap || keychainSsid !== undefined || useSaved ? '' : wifiPassword.value,
    ...(keychainSsid !== undefined ? { useKeychainPassword: true } : {}),
    ...(!ap && useSaved ? { useSavedWifi: true } : {}),
    ...(!ap && remember ? { rememberWifi: true } : {}),
    resolution: resolutionVal,
    ...(!ap && bitrateVal !== undefined ? { bitrateKbps: bitrateVal } : {}),
    ...(!ap && fpsVal !== undefined ? { fps: fpsVal } : {}),
    ...(adaptiveOn ? { bitrateAdaptive: true } : {}),
    ...(copy2SdOn ? { copy2Sd: true } : {}),
    controlRoute: byId('control-route').value,
    requireNewPairing: byId('require-new-pairing').checked,
    ...(publisher ? { publisher } : {}), ...(delay ? { maximumDelayMs: Number(delay) } : {}),
  }
  const attempt = { generation: requestGeneration }
  submitPending = attempt; wizardNotice.textContent = ''
  permissions()
  try {
    const request = localPost('connect', fields)
    fields.ssid = ''; fields.password = ''
    await request
    wifiPassword.value = ''
    if (rememberWifi) rememberWifi.checked = false
  } catch (reply) {
    if (reply?.status === 409 || submitPending !== attempt) return
    const generation = reply?.status === 400 ? requestGeneration : requestGeneration + 1
    const error = await readFailure(reply)
    if (submitPending !== attempt || latest.connection.generation > generation || latest.connection.stage === 'stopping' || latest.connection.stage === 'connected') return
    if (keychainSsid !== undefined && error?.code === 'WIFI_KEYCHAIN_UNAVAILABLE') ssid.value = keychainSsid
    if (error) showFailure(error, generation)
    else if (!shownFailure) wizardNotice.textContent = '控制台未收到启动结果，请检查本机面板连接。'
  }
  finally { if (submitPending === attempt) submitPending = false; permissions(); void syncState() }
})

autoRecover.addEventListener('change', async () => {
  autoRecover.disabled = true
  try { await localPost('auto-recover', { enabled: autoRecover.checked }) }
  catch { notice.textContent = '未能更新自动重连设置。' }
  finally { void syncState() }
})
byId('recovery-cancel').addEventListener('click', async () => {
  if (!latest?.recovery) return
  try { await localPost('stop', {}) }
  catch { notice.textContent = '停止未确认，请检查相机。' }
  finally { void syncState() }
})
quickReconnect?.addEventListener('click', async () => {
  if (quickReconnect.disabled || !latest?.connection) return
  const requestGeneration = latest.connection.generation
  const attempt = { generation: requestGeneration }
  reconnectPending = attempt
  wizardNotice.textContent = ''
  permissions()
  try {
    await localPost('reconnect', { generation: requestGeneration })
  } catch (reply) {
    if (reply?.status === 409 || reconnectPending !== attempt) return
    const generation = reply?.status === 400 ? requestGeneration : requestGeneration + 1
    const error = await readFailure(reply)
    if (reconnectPending !== attempt || latest.connection.generation > generation || latest.connection.stage === 'stopping' || latest.connection.stage === 'connected') return
    if (error) showFailure(error, generation)
    else if (!shownFailure) wizardNotice.textContent = '控制台未收到重连结果，请检查本机面板连接。'
  } finally {
    if (reconnectPending === attempt) reconnectPending = false
    permissions()
    void syncState()
  }
})

byId('stream-stop').addEventListener('click', async () => {
  if (byId('stream-stop').disabled) return
  const label = byId('stream-stop').textContent
  endUvcHold()
  endSteering(false)
  endJoystick(false)
  try { await localPost('stop', {}); notice.textContent = '' }
  catch { notice.textContent = label + '未确认，请检查机身。' }
  finally { void syncState() }
})

// Page-local ordering only. Different loopback connections can deliver an older
// move after its release, even when the browser has already aborted that fetch.
const steerPage = Math.random().toString(36).slice(2, 14) || '0'
let steerSerial = 0
function steerOrder() { return [steerPage, ++steerSerial] }
async function send(action) {
  if (!latest) return
  if (action === 'emergencyStop') { endSteering(false); endJoystick(false); endUvcHold() }
  try {
    const result = await postJson('action', {
      action, epoch: latest.epoch,
      ...(action.startsWith('steer') ? { steerOrder: steerOrder() } : {}),
    })
    if (!result.ok) throw new Error()
    if (action === 'emergencyStop') notice.textContent = '已请求紧急停止，请确认云台和机身状态。'
  } catch {
    notice.textContent = action === 'emergencyStop' ? '紧急停止未确认，请检查机身。' : '操作未确认，请检查会话状态。'
  }
  finally { if (action === 'emergencyStop') void syncState() }
}

let steering = null, suppressClickUntil = 0
let joystick = null
function sendJoystickVector(epoch, x, y, signal) {
  return postJson('device-control', { epoch, scope: 'gimbal', joystick: { x, y }, steerOrder: steerOrder() }, signal)
}
function cancelJoystickInput(session) {
  clearTimeout(session.pending)
  session.pending = undefined
  session.inFlight?.abort()
  session.inFlight = undefined
}
function updateJoystickInput(session) {
  if (joystick !== session || !connected || !latest?.interactive || session.epoch !== latest.epoch) return
  if (session.mag < 0.1 || session.inFlight) return
  const now = performance.now()
  const changed = session.x !== session.lastX || session.y !== session.lastY
  const reverse = session.x * session.lastX + session.y * session.lastY < 0
  // Send initial movement and reversals promptly. During a drag retain only
  // the newest unsent vector, including the final move between two ticks.
  const interval = !changed ? 200 : reverse ? 8 : 32
  const wait = session.sentMotion ? session.lastSentAt + interval - now : 0
  clearTimeout(session.pending)
  session.pending = undefined
  if (wait > 0) {
    session.pending = setTimeout(() => updateJoystickInput(session), Math.ceil(wait))
    return
  }
  const request = new AbortController()
  session.inFlight = request
  session.lastX = session.x
  session.lastY = session.y
  session.sentMotion = session.needsRelease = true
  session.lastSentAt = now
  const deadline = setTimeout(() => request.abort(), 350)
  const fail = (message = '', notifyServer = true) => {
    if (joystick !== session || session.inFlight !== request) return
    endJoystick(notifyServer)
    setCtrlStatus(message || '摇杆操作未确认，请检查相机状态。', true)
  }
  void sendJoystickVector(session.epoch, session.x, session.y, request.signal).then(async reply => {
    clearTimeout(deadline)
    if (joystick !== session || session.inFlight !== request) return
    if (!reply.ok || request.signal.aborted) {
      let msg = ''
      if (!reply.ok && typeof reply.json === 'function') {
        try {
          const body = await reply.json()
          if (typeof body?.message === 'string' && body.message.trim()) msg = body.message.trim()
        } catch {}
      }
      fail(msg, reply.ok)
      return
    }
    session.inFlight = undefined
    updateJoystickInput(session)
  }, () => fail('', true)).finally(() => clearTimeout(deadline))
}
function updateJoystickThumb(dx, dy, mag) {
  if (joystickThumb?.style) joystickThumb.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`
  if (joystickReadout) {
    joystickReadout.textContent = mag > 0.08
      ? `转向 ${Math.round(mag * 100)}% (${desiredCurve === 'progressive' ? '渐进' : '线性'})`
      : '拖拽转向 · 外圈微调'
  }
}
function endJoystick(notifyServer = true) {
  if (!joystick) return
  const current = joystick
  joystick = null
  cancelJoystickInput(current)
  if (joystickPad?.dataset) joystickPad.dataset.dragging = 'false'
  updateJoystickThumb(0, 0, 0)
  if (notifyServer && current.needsRelease && current.epoch === latest?.epoch) {
    void send('steerStop')
  }
}
function computeJoystickFromEvent(event, pad = joystickPad) {
  const rect = pad?.getBoundingClientRect?.()
  if (!rect || rect.width <= 0 || rect.height <= 0) return { dx: 0, dy: 0, x: 0, y: 0, mag: 0 }
  const cx = rect.left + rect.width / 2
  const cy = rect.top + rect.height / 2
  const maxR = Math.max(24, Math.min(rect.width, rect.height) / 2 - 20)
  let dx = event.clientX - cx
  let dy = event.clientY - cy
  const dist = Math.hypot(dx, dy)
  if (dist > maxR) { dx = (dx / dist) * maxR; dy = (dy / dist) * maxR }
  const nx = Math.round((dx / maxR) * 100) / 100
  const ny = Math.round((-dy / maxR) * 100) / 100 // up is +y
  const mag = Math.min(1, Math.hypot(nx, ny))
  return { dx, dy, x: nx, y: ny, mag }
}
joystickPad?.addEventListener('pointerdown', event => {
  if ((event.button !== 0 && event.pointerType === 'mouse') || !connected || !latest?.interactive || latest.view.webcam) return
  event.preventDefault()
  endSteering(true)
  if (joystick) return
  try { joystickPad.setPointerCapture?.(event.pointerId) } catch {}
  if (joystickPad.dataset) joystickPad.dataset.dragging = 'true'
  const vec = computeJoystickFromEvent(event)
  const session = {
    pointerId: event.pointerId, x: vec.x, y: vec.y, mag: vec.mag,
    epoch: latest.epoch, lastX: 0, lastY: 0, lastSentAt: 0, sentMotion: false, needsRelease: false,
  }
  joystick = session
  updateJoystickThumb(vec.dx, vec.dy, vec.mag)
  updateJoystickInput(session)
})
joystickPad?.addEventListener('pointermove', event => {
  if (!joystick || event.pointerId !== joystick.pointerId) return
  event.preventDefault()
  const vec = computeJoystickFromEvent(event)
  joystick.x = vec.x; joystick.y = vec.y; joystick.mag = vec.mag
  updateJoystickThumb(vec.dx, vec.dy, vec.mag)
  if (vec.mag < 0.1) {
    if (joystick.sentMotion) {
      cancelJoystickInput(joystick)
      joystick.sentMotion = false
      void sendJoystickVector(joystick.epoch, 0, 0).catch(() => {})
    }
  } else updateJoystickInput(joystick)
})
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  joystickPad?.addEventListener(ev, event => {
    if (joystick && (event.pointerId === undefined || event.pointerId === joystick.pointerId)) endJoystick(true)
  })
}

function endSteering(notifyServer = true) {
  if (!steering) return
  const current = steering
  steering = null
  clearTimeout(current.holdTimer)
  clearInterval(current.keepalive)
  current.button.classList?.remove('steering')
  if (current.active) {
    suppressClickUntil = performance.now() + 400
    if (notifyServer) void send('steerStop')
  }
}

main.addEventListener('pointerdown', event => {
  if (event.button !== 0 && event.pointerType === 'mouse') return
  const button = event.target?.closest?.('button[data-steer]')
  if (!button || button.disabled) return
  endSteering(true)
  const steerAction = button.dataset.steer
  try { button.setPointerCapture?.(event.pointerId) } catch { /* synthetic events may not have an active pointer */ }
  const session = {
    button, pointerId: event.pointerId, active: false, holdTimer: 0, keepalive: 0,
  }
  steering = session
  session.holdTimer = setTimeout(() => {
    if (steering !== session || button.disabled) return
    session.active = true
    button.classList?.add('steering')
    setCtrlStatus('正在连续转向…（松手请求制动）', true)
    void send(steerAction)
    session.keepalive = setInterval(() => {
      if (steering !== session || button.disabled) { endSteering(true); return }
      void send(steerAction)
    }, 200)
  }, 180)
})

for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  main.addEventListener(ev, event => {
    if (steering && (event.pointerId === undefined || event.pointerId === steering.pointerId)) endSteering(true)
    if (joystick && (event.pointerId === undefined || event.pointerId === joystick.pointerId)) endJoystick(true)
  })
}
if (typeof window !== 'undefined') window.addEventListener?.('blur', () => { endSteering(true); endJoystick(true); endUvcHold() })
document.addEventListener?.('visibilitychange', () => {
  if (document.hidden) { endSteering(true); endJoystick(true); endUvcHold() }
  if (latest) refreshPreview()
  permissions()
})

// A UVC drag issues bounded absolute targets derived from fresh device reads.
// Releasing cancels future steps only. Never retry an uncertain in-flight write.
function endUvcHold() {
  const hold = uvcHold
  if (!hold) return
  uvcHold = undefined
  clearTimeout(hold.timer)
  clearTimeout(hold.deadline)
  hold.target.classList?.remove('steering')
  uvcStick.dataset.dragging = 'false'
  const thumb = byId('uvc-thumb')
  if (thumb.style) thumb.style.transform = 'translate(0,0)'
  renderWebcam(latest?.view.webcam)
}
async function sendUvcStep(hold) {
  if (hold !== uvcHold || hold.busy) return
  if (!uvcEnabled() || latest.epoch !== hold.epoch || performance.now() >= hold.until) return endUvcHold()
  const {pan,tilt} = hold
  if (!pan && !tilt) return
  hold.busy = true
  const matched = await sendDeviceControl({scope:'webcam',input:{axis:'step',pan,tilt}},'步进')
  if (hold !== uvcHold) return
  if (!matched || ++hold.count >= 8) return endUvcHold()
  hold.timer = setTimeout(() => {
    hold.busy = false
    void sendUvcStep(hold)
  },hold.count === 1 ? 400 : 200)
}
function formatUvcStepReadout(pan, tilt) {
  const parts = []
  if (pan) parts.push(`水平 ${pan > 0 ? '+' : ''}${pan}°`)
  if (tilt) parts.push(`俯仰 ${tilt > 0 ? '+' : ''}${tilt}°`)
  return parts.length ? `步进中 · ${parts.join(' · ')}` : '拖拽步进 · 外圈微调 · 滑块快速定位'
}
function moveUvcStick(event) {
  const hold = uvcHold
  if (hold?.target !== uvcStick || event.pointerId !== hold.pointerId) return
  const {dx,dy,x,y,mag} = computeJoystickFromEvent(event, uvcStick)
  const thumb = byId('uvc-thumb')
  if (thumb.style) thumb.style.transform = `translate(${dx}px,${dy}px)`
  const delta = v => mag < 0.25 ? 0 : Math.sign(v) * Math.round(Math.abs(v) * hold.step)
  hold.pan = delta(x)
  hold.tilt = delta(y)
  const uvcReadout = byId('uvc-readout')
  if (uvcReadout) uvcReadout.textContent = formatUvcStepReadout(hold.pan, hold.tilt)
  return sendUvcStep(hold)
}
function beginUvcHold(event, target, x, y) {
  if (event.button !== 0 || event.isPrimary === false || !uvcEnabled() || deviceCtrlBusy || uvcHold ||
      !latest.view.webcam.readback || !latest.view.webcam.controls.includes('panTilt')) return
  const step = Number(byId('uvc-step-size').value)
  if (!Number.isInteger(step) || step < 1 || step > 5) return
  try { target.setPointerCapture(event.pointerId) } catch { return }
  event.preventDefault()
  const hold = uvcHold = {
    target, pointerId:event.pointerId, epoch:latest.epoch, generation:latest.previewGeneration,
    step, count:0, pan:x*step, tilt:y*step,
    deadline:setTimeout(endUvcHold,4000), until:performance.now()+4000,
  }
  const uvcReadout = byId('uvc-readout')
  if (uvcReadout && target !== uvcStick) uvcReadout.textContent = formatUvcStepReadout(hold.pan, hold.tilt)
  if (target === uvcStick) {
    uvcStick.dataset.dragging = 'true'
    renderWebcam(latest.view.webcam)
    return moveUvcStick(event)
  }
  target.classList?.add('steering')
  return sendUvcStep(hold)
}
for (const [id,x,y] of [...uvcDirections,['uvc-joystick',0,0]]) {
  const target = byId(id)
  target.addEventListener('pointerdown',event=>beginUvcHold(event,target,x,y))
  for (const type of ['pointerup','pointercancel','lostpointercapture']) {
    target.addEventListener(type,event=>{
      if (uvcHold?.target===target && uvcHold.pointerId===event.pointerId) endUvcHold()
    })
  }
  if (target === uvcStick) continue
  target.addEventListener('keydown',event=>{ if (event.repeat) event.preventDefault() })
  target.addEventListener('click',event=>{
    // Pointer presses already issued one step. Keyboard activation moves once.
    if (event.detail || target.disabled || uvcHold) return
    const step = Number(byId('uvc-step-size').value)
    return sendDeviceControl({scope:'webcam',input:{axis:'step',pan:x*step,tilt:y*step}},'步进')
  })
}
uvcStick.addEventListener('pointermove', moveUvcStick)
uvcSlot.addEventListener('change',()=>renderWebcam(latest?.view.webcam))
byId('uvc-step-size').addEventListener('change',()=>renderWebcam(latest?.view.webcam))
for (const [id, step] of uvcStepButtons) {
  byId(id)?.addEventListener('click',()=>{
    if (byId(id).disabled) return
    byId('uvc-step-size').value = String(step)
    renderWebcam(latest?.view.webcam)
  })
}
byId('uvc-flip')?.addEventListener('click',()=>{
  if (byId('uvc-flip').disabled) return
  const pos = latest?.view?.webcamState?.position
  const pan = Number.isFinite(pos?.pan) && pos.pan >= 90 ? 0 : 180
  const tilt = Number.isFinite(pos?.tilt) ? Math.max(-90, Math.min(90, Math.round(pos.tilt))) : 0
  return sendDeviceControl({scope:'webcam',input:{axis:'panTilt',pan,tilt}}, pan === 180 ? '180° 自拍翻转' : '180° 前朝翻转')
})
byId('uvc-roll-zero')?.addEventListener('click',()=>{
  if (byId('uvc-roll-zero').disabled) return
  return sendDeviceControl({scope:'webcam',input:{axis:'roll',value:0}},'横滚归零')
})
for (const [id, val] of uvcZoomPresets) {
  byId(id)?.addEventListener('click',()=>{
    if (byId(id).disabled) return
    return sendDeviceControl({scope:'webcam',input:{axis:'zoom',value:val}}, `变焦 ${(val / 100).toFixed(val % 100 === 0 ? 0 : 1)}×`)
  })
}
for (const [id, val] of uvcRollPresets) {
  byId(id)?.addEventListener('click',()=>{
    if (byId(id).disabled) return
    return sendDeviceControl({scope:'webcam',input:{axis:'roll',value:val}}, `横滚 ${val}°`)
  })
}
for (const slot of uvcPresetSlots) {
  byId('uvc-preset-btn-' + slot)?.addEventListener('click',()=>{
    const btn = byId('uvc-preset-btn-' + slot)
    if (!btn || btn.disabled) return
    uvcSlot.value = slot
    return sendDeviceControl({scope:'webcam',input:{axis:'preset',action:'goto',slot}}, '机位 ' + slot)
  })
}
byId('uvc-preset-quick-save')?.addEventListener('click',()=>{
  const btn = byId('uvc-preset-quick-save')
  if (!btn || btn.disabled) return
  const presets = latest?.view?.webcamState?.presets || {}
  const nextSlot = uvcPresetSlots.find(s => !presets[s])
  if (!nextSlot) return
  uvcSlot.value = nextSlot
  return sendDeviceControl({scope:'webcam',input:{axis:'preset',action:'save',slot:nextSlot}}, '保存机位 ' + nextSlot)
})
byId('preset-quick-save')?.addEventListener('click',()=>{
  const btn = byId('preset-quick-save')
  if (!btn || btn.disabled) return
  const saved = new Set(latest?.telemetry?.device?.presets || [])
  const nextSlot = uvcPresetSlots.find(s => !saved.has(s))
  if (!nextSlot) return
  if (presetSlot) presetSlot.value = nextSlot
  return sendDeviceControl({scope:'gimbal',preset:{action:'save',slot:nextSlot}}, '保存机位 ' + nextSlot)
})
function bindUvcSlider(id, kind, readoutId, fmt, commit) {
  const slider = byId(id)
  if (!slider) return
  slider.addEventListener('input',()=>{
    uvcSliderDragging = kind
    const out = byId(readoutId)
    if (out) out.textContent = fmt(Number(slider.value))
  })
  slider.addEventListener('change',()=>{
    uvcSliderDragging = null
    if (slider.disabled) return
    const v = Math.round(Number(slider.value))
    if (!Number.isInteger(v)) return
    return commit(v)
  })
}
bindUvcSlider('uvc-pan-slider', 'pan', 'uvc-pan-readout', v => Math.round(v) + '°', pan => {
  const pos = latest?.view?.webcamState?.position
  const tilt = Number.isFinite(pos?.tilt) ? Math.max(-90, Math.min(90, Math.round(pos.tilt))) : Math.round(Number(byId('uvc-tilt-slider')?.value) || 0)
  return sendDeviceControl({scope:'webcam',input:{axis:'panTilt',pan,tilt}}, `水平 ${pan}°`)
})
bindUvcSlider('uvc-tilt-slider', 'tilt', 'uvc-tilt-readout', v => Math.round(v) + '°', tilt => {
  const pos = latest?.view?.webcamState?.position
  const pan = Number.isFinite(pos?.pan) ? Math.max(-35, Math.min(215, Math.round(pos.pan))) : Math.round(Number(byId('uvc-pan-slider')?.value) || 0)
  return sendDeviceControl({scope:'webcam',input:{axis:'panTilt',pan,tilt}}, `俯仰 ${tilt}°`)
})
bindUvcSlider('uvc-zoom-slider', 'zoom', 'uvc-zoom-readout', v => (v / 100).toFixed(2) + '×', value =>
  sendDeviceControl({scope:'webcam',input:{axis:'zoom',value}}, `变焦 ${(value / 100).toFixed(2)}×`))
bindUvcSlider('uvc-roll-slider', 'roll', 'uvc-roll-readout', v => Math.round(v) + '°', value =>
  sendDeviceControl({scope:'webcam',input:{axis:'roll',value}}, `横滚 ${value}°`))
for (const [id,input] of [
  ['uvc-read',{axis:'read'}],
  ['uvc-center',{axis:'panTilt',pan:0,tilt:0}],
  ['uvc-zoom-reset',{axis:'zoom',value:100}],
]) {
  byId(id).addEventListener('click',()=>{
    if (!byId(id).disabled) return sendDeviceControl({scope:'webcam',input},'USB 控制')
  })
}
for (const action of ['save','goto','clear']) {
  const button = byId('uvc-preset-'+action)
  button.addEventListener('click',()=>{
    if (button.disabled) return
    const input = {axis:'preset',action,slot:uvcSlot.value}
    return sendDeviceControl({scope:'webcam',input},'机位 '+input.slot)
  })
}

for (const axis of ['panTilt','roll','zoom']) {
  byId('set-'+axis).addEventListener('click', () => {
    if (byId('set-'+axis).disabled) return
    const values = axis==='panTilt' ? ['pan','tilt'] : [axis+'-value']
    const fields = values.map(name=>byId('uvc-'+name))
    if (fields.some(field=>!field.value.trim() || !Number.isInteger(Number(field.value)) || field.checkValidity?.()===false)) {
      setCtrlStatus('请输入范围内的整数')
      return
    }
    const [first,second] = fields.map(field=>Number(field.value))
    const input = axis==='panTilt' ? {axis,pan:first,tilt:second} : {axis,value:first}
    return sendDeviceControl({scope:'webcam',input},'USB 目标')
  })
}

async function sendDeviceControl(payload, summaryLabel) {
  if (latest?.view?.webcam && !['privacy','webcam'].includes(payload.scope)) return
  if (payload.scope === 'webcam' && !uvcEnabled()) return
  const privacy = payload.scope === 'privacy'
  const brake = payload.action === 'stop_gimbal'
  const ordinary = !brake && !privacy
  if (!latest || (ordinary && deviceCtrlBusy) || (privacy && privacyBusy)) return
  const ticket = ++controlSequence, epoch = latest.epoch
  if (ordinary) deviceCtrlBusy = true
  if (privacy) privacyBusy = true
  setCtrlStatus('发送中…', true)
  permissions()
  try {
    const reply = await localPost('device-control', { epoch, ...payload, ...(brake ? {steerOrder:steerOrder()} : {}) })
    const body = await reply.json()
    if (latest.epoch !== epoch) return
    const status = body?.status ?? {}
    if (payload.scope === 'camera' && status.cameraParams) renderParameters(status.cameraParams)
    if (payload.speed) confirmedFollowSpeed = payload.speed
    if (payload.mode) {
      for (const button of document.querySelectorAll('button[data-dev-scope="gimbal"][data-dev-key="mode"]')) {
        button.setAttribute('aria-pressed', String(button.dataset.devVal === payload.mode))
      }
    }
    if (typeof status.rotationSpeedDegPerSec === 'number' && !rateDragging) {
      desiredRateDps = clampRate(status.rotationSpeedDegPerSec)
      renderRateControls(desiredRateDps)
    }
    if (status.steerCurve) {
      desiredCurve = status.steerCurve
      renderCurveControls(desiredCurve)
    }
    if (ticket !== controlSequence) return
    const applied = Array.isArray(body?.applied) ? body.applied : []
    const missed = applied.find(item => item.startsWith('sync_failed='))
    if (brake) {
      const state = applied.find(item => item.startsWith('brake='))?.slice(6)
      const label = {acked:'制动指令已确认', sent:'制动指令已发送', rejected:'机身拒绝制动', unconfirmed:'制动未确认'}[state]
      setCtrlStatus((label || (applied.includes('gimbal=idle') ? '暂无运行中的动作' : '已请求刹停')) + '，请核对机身', true)
    } else if (payload.scope==='webcam') {
      const notes = Array.isArray(body.notes) ? body.notes.join(' ') : ''
      const fallback = payload.input.action === 'clear' ? '已清除机位 ' + payload.input.slot : '驱动已接收，请核对画面'
      setCtrlStatus(notes || fallback, true)
    } else if (missed) {
      const failed = missed.slice('sync_failed='.length).split(',').map(k => paramLabels[k] || '音频参数')
      setCtrlStatus('部分读取失败 ' + failed.join('、'), true)
    } else if (payload.syncParams) {
      setCtrlStatus('已读取机身参数', true)
    } else {
      setCtrlStatus('已应用 ' + (applied.join(', ') || summaryLabel), true)
    }
    if (notice.textContent && !trackArmed) notice.textContent = ''
    if (payload.scope==='webcam') return body.webcamMatch === true
  } catch (reply) {
    let msg = '设备控制未获相机确认。'
    try { const body = await reply.json(); if (typeof body?.message === 'string') msg = body.message } catch {}
    if (latest.epoch !== epoch) return
    const dev = latest.telemetry?.device
    if (payload.scope === 'camera') {
      if (payload.syncParams) lastSyncedParamsEpoch = null
      const cached = {...dev?.cameraParams}
      if (payload.syncParams) {
        for (const key of cached.hardwareSyncedKeys ?? []) delete cached[key]
        delete cached.hardwareSyncedKeys
      }
      renderParameters(cached)
    }
    if (payload.speed && byId('ctrl-follow-speed')) byId('ctrl-follow-speed').value = confirmedFollowSpeed
    if (payload.steerCurve) renderCurveControls(desiredCurve = dev?.steerCurve || 'progressive')
    if (payload.rotationSpeedDegPerSec) renderRateControls(desiredRateDps = dev?.rotationSpeedDegPerSec || RATE_DEFAULT)
    if (ticket !== controlSequence) return
    setCtrlStatus(payload.syncParams ? '读取失败' : '未确认', true)
    notice.textContent = msg
  } finally {
    if (ordinary) deviceCtrlBusy = false
    if (privacy) { privacyBusy = false; void syncState() }
    permissions()
  }
}

byId('ctrl-exposure-mode')?.addEventListener('change', event => {
  void sendDeviceControl({ scope: 'camera', exposureMode: event.target.value }, '曝光模式')
})
byId('ctrl-shutter')?.addEventListener('change', event => {
  void sendDeviceControl({ scope: 'camera', shutterSpeed: event.target.value }, '快门 ' + event.target.value)
})
byId('ctrl-ev')?.addEventListener('change', event => {
  syncEvSlider(event.target.value)
  void sendDeviceControl({ scope: 'camera', ev: Number(event.target.value) }, 'EV 补偿')
})
byId('ctrl-ev-slider')?.addEventListener('input', event => {
  const v = EV_STEPS[Number(event.target.value)] ?? 0
  const out = byId('ctrl-ev-value')
  if (out) out.textContent = formatEvLabel(v)
})
byId('ctrl-ev-slider')?.addEventListener('change', event => {
  const slider = byId('ctrl-ev-slider')
  if (!slider || slider.disabled) return
  const v = EV_STEPS[Number(event.target.value)] ?? 0
  if (byId('ctrl-ev')) byId('ctrl-ev').value = String(v)
  syncEvSlider(v)
  void sendDeviceControl({ scope: 'camera', ev: v }, 'EV ' + formatEvLabel(v))
})
byId('ctrl-ev-reset')?.addEventListener('click', () => {
  if (byId('ctrl-ev-reset')?.disabled) return
  if (byId('ctrl-ev')) byId('ctrl-ev').value = '0'
  syncEvSlider(0)
  void sendDeviceControl({ scope: 'camera', ev: 0 }, 'EV 0.0')
})
byId('ctrl-iso')?.addEventListener('change', event => {
  const raw = event.target.value
  void sendDeviceControl({ scope: 'camera', iso: raw === 'auto' ? 'auto' : Number(raw) }, 'ISO')
})
byId('ctrl-iso-max')?.addEventListener('change', event => {
  void sendDeviceControl({ scope: 'camera', isoMax: Number(event.target.value) }, 'ISO 上限')
})
byId('ctrl-wb')?.addEventListener('change', event => {
  const raw = event.target.value
  syncWbSlider(raw)
  void sendDeviceControl({ scope: 'camera', whiteBalance: raw === 'auto' ? 'auto' : Number(raw) }, '白平衡')
})
byId('ctrl-wb-slider')?.addEventListener('input', event => {
  const k = Math.max(2000, Math.min(10000, Math.round(Number(event.target.value))))
  const out = byId('ctrl-wb-value')
  if (out && Number.isFinite(k)) out.textContent = k + 'K'
  byId('ctrl-wb-auto')?.setAttribute('aria-pressed', 'false')
})
byId('ctrl-wb-slider')?.addEventListener('change', event => {
  const slider = byId('ctrl-wb-slider')
  if (!slider || slider.disabled) return
  const k = Math.max(2000, Math.min(10000, Math.round(Number(event.target.value))))
  if (!Number.isFinite(k)) return
  syncWbSlider(k)
  void sendDeviceControl({ scope: 'camera', whiteBalance: k }, `白平衡 ${k}K`)
})
byId('ctrl-wb-auto')?.addEventListener('click', () => {
  if (byId('ctrl-wb-auto')?.disabled) return
  if (byId('ctrl-wb')) byId('ctrl-wb').value = 'auto'
  syncWbSlider('auto')
  void sendDeviceControl({ scope: 'camera', whiteBalance: 'auto' }, '自动白平衡')
})

// Unified desktop keyboard shortcuts when focused on preview frame or idle background.
const WIRELESS_ZOOM_STEPS = [1, 1.5, 2, 3, 4]
document.addEventListener?.('keydown', event => {
  if (!connected || !latest?.interactive || deviceCtrlBusy || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
  const tag = event.target?.tagName?.toUpperCase?.() || ''
  if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(tag) || event.target?.isContentEditable) return
  const webcam = latest.view?.webcam
  if (webcam) {
    if (!uvcEnabled() || uvcHold) return
    const step = Number(byId('uvc-step-size')?.value) || 2
    const dirMap = { ArrowUp: [0, step], ArrowDown: [0, -step], ArrowRight: [step, 0], ArrowLeft: [-step, 0] }
    if (dirMap[event.key] && webcam.readback && webcam.controls.includes('panTilt')) {
      event.preventDefault()
      const [pan, tilt] = dirMap[event.key]
      void sendDeviceControl({ scope: 'webcam', input: { axis: 'step', pan, tilt } }, '键盘步进')
    } else if (event.key === '0' && webcam.controls.includes('panTilt')) {
      event.preventDefault()
      void sendDeviceControl({ scope: 'webcam', input: { axis: 'panTilt', pan: 0, tilt: 0 } }, '回中')
    } else if ((event.key === '+' || event.key === '=' || event.key === '-') && webcam.controls.includes('zoom')) {
      event.preventDefault()
      const cur = Number.isFinite(latest.view?.webcamState?.position?.zoom) ? latest.view.webcamState.position.zoom : 100
      const delta = event.key === '-' ? -50 : 50
      const next = Math.max(100, Math.min(400, Math.round((cur + delta) / 10) * 10))
      if (next !== cur) void sendDeviceControl({ scope: 'webcam', input: { axis: 'zoom', value: next } }, `变焦 ${(next / 100).toFixed(1)}×`)
    }
    return
  }
  const nudgeMap = { ArrowUp: 'nudgeUp', ArrowDown: 'nudgeDown', ArrowLeft: 'nudgeLeft', ArrowRight: 'nudgeRight' }
  if (nudgeMap[event.key]) {
    event.preventDefault()
    void sendAction(nudgeMap[event.key])
  } else if (event.key === '0') {
    event.preventDefault()
    void sendAction('center')
  } else if (event.key === ' ' && document.activeElement === previewFrame) {
    event.preventDefault()
    endSteering(false); endJoystick(false)
    void sendDeviceControl({ scope: 'gimbal', action: 'stop_gimbal' }, '云台刹停')
  } else if (event.key === '+' || event.key === '=' || event.key === '-') {
    event.preventDefault()
    const cur = Number(latest.telemetry?.device?.cameraParams?.zoom) || 1
    let idx = WIRELESS_ZOOM_STEPS.findIndex(z => z >= cur - 0.05)
    if (idx < 0) idx = 0
    const nextIdx = Math.max(0, Math.min(WIRELESS_ZOOM_STEPS.length - 1, idx + (event.key === '-' ? -1 : 1)))
    if (WIRELESS_ZOOM_STEPS[nextIdx] !== cur) {
      void sendDeviceControl({ scope: 'camera', zoom: WIRELESS_ZOOM_STEPS[nextIdx] }, `变焦 ${WIRELESS_ZOOM_STEPS[nextIdx]}×`)
    }
  }
})
byId('resolution').addEventListener('change', event => selectQuality(event.target.value))
byId('ctrl-follow-speed')?.addEventListener('change', event => {
  void sendDeviceControl({ scope: 'gimbal', speed: event.target.value }, '跟随速度')
})
btnShowcase?.addEventListener('click', () => {
  if (btnShowcase.disabled) return
  const next = btnShowcase.getAttribute('aria-pressed') !== 'true'
  void sendDeviceControl({ scope: 'camera', productShowcase: next }, next ? '产品展示 开' : '产品展示 关')
})
btnAeLock?.addEventListener('click', () => {
  if (btnAeLock.disabled) return
  const next = btnAeLock.getAttribute('aria-pressed') !== 'true'
  void sendDeviceControl({ scope: 'camera', aeLock: next }, next ? 'AE 锁定' : 'AE 解锁')
})
cameraSyncBtn?.addEventListener('click', () => {
  if (cameraSyncBtn.disabled) return
  lastSyncedParamsEpoch = latest?.epoch ?? null
  void sendDeviceControl({ scope: 'camera', syncParams: true }, '从机身读取')
})
cameraAdvanced?.addEventListener('toggle', () => {
  if (cameraAdvanced.open && connected && latest?.interactive && !deviceCtrlBusy && lastSyncedParamsEpoch !== latest.epoch) {
    lastSyncedParamsEpoch = latest.epoch
    void sendDeviceControl({ scope: 'camera', syncParams: true }, '从机身读取')
  }
})
presetSlot?.addEventListener('change', controlPermissions)
presetPatrol?.addEventListener('click', () => {
  if (presetPatrol.disabled) return
  const slots = (latest?.telemetry?.device?.presets || []).filter(s => /^[A-F]$/.test(s))
  if (slots.length < 2) return
  void sendDeviceControl({ scope: 'gimbal', path: { presets: slots, dwellMs: 600, loops: 1 } }, '机位巡航 ' + slots.join('→'))
})

function applyRateSelection(rawValue) {
  desiredRateDps = clampRate(rawValue)
  renderRateControls(desiredRateDps, true)
  if (connected && latest?.interactive) {
    lastSyncedRateEpoch = latest.epoch
    void sendDeviceControl({ scope: 'gimbal', rotationSpeedDegPerSec: desiredRateDps }, `云台转速 ${desiredRateDps}°/s`)
  } else {
    setCtrlStatus(`已预设转速 ${desiredRateDps}°/s（连接后生效）`, true)
  }
}
gimbalRateSlider?.addEventListener('input', event => {
  rateDragging = true
  desiredRateDps = clampRate(event.target?.value ?? gimbalRateSlider.value)
  renderRateControls(desiredRateDps)
})
gimbalRateSlider?.addEventListener('change', event => {
  rateDragging = false
  applyRateSelection(event.target?.value ?? gimbalRateSlider.value)
})

function applyCurveSelection(nextCurve) {
  if (nextCurve !== 'linear' && nextCurve !== 'progressive') return
  desiredCurve = nextCurve
  renderCurveControls(desiredCurve)
  const label = desiredCurve === 'progressive' ? '渐进曲线' : '线性曲线'
  if (connected && latest?.interactive) {
    lastSyncedCurveEpoch = latest.epoch
    void sendDeviceControl({ scope: 'gimbal', steerCurve: desiredCurve }, label)
  } else {
    setCtrlStatus(`已预设${label}（连接后生效）`, true)
  }
}
function togglePrivacy(forcePaused) {
  if (!connected || !latest?.interactive || !canPauseMedia() || privacyBusy) return
  const currentPaused = latest?.view?.privacyPaused === true
  const nextPaused = typeof forcePaused === 'boolean' ? forcePaused : !currentPaused
  if (!nextPaused && latest.audience === 'debug') return
  if (nextPaused) { endSteering(true); endJoystick(true); endUvcHold() }
  void sendDeviceControl({ scope: 'privacy', paused: nextPaused }, nextPaused ? '隐私暂停' : '恢复音视频')
}
privacyToggle?.addEventListener('click', () => togglePrivacy())
privacyResumeBtn?.addEventListener('click', () => togglePrivacy(false))
gimbalBrake?.addEventListener('click', () => {
  endSteering(false)
  endJoystick(false)
  void sendDeviceControl({ scope: 'gimbal', action: 'stop_gimbal' }, '云台刹停')
})

trackToggle?.addEventListener('click', () => {
  if (trackToggle.disabled) return
  trackArmed = !trackArmed
  if (trackArmed && (scrolledPast || pinnedFloat || previewSurface?.dataset?.floating === 'true')) returnToPreview(true)
  trackDrag = null
  if (previewFrame?.dataset) previewFrame.dataset.trackArmed = String(trackArmed)
  if (trackBoxDraft) trackBoxDraft.hidden = true
  renderTrackingOverlay()
  permissions()
  notice.textContent = trackArmed ? '请在取景画面上拖拽框选或点击目标，触发相机原生智能跟随。' : ''
})

trackStop?.addEventListener('click', () => {
  if (trackStop.disabled) return
  void sendDeviceControl({ scope: 'tracking', action: 'stop' }, '取消智能跟随')
})

function pointerToNorm(event, bounds) {
  const x = (event.clientX - bounds.frameRect.left - bounds.left) / bounds.width
  const y = (event.clientY - bounds.frameRect.top - bounds.top) / bounds.height
  return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) }
}

previewFrame?.addEventListener('pointerdown', event => {
  if (!trackArmed || event.button !== 0 || deviceCtrlBusy || previewSurface.dataset.floating === 'true') return
  const bounds = previewImageBounds()
  if (!bounds) return
  event.preventDefault()
  const start = pointerToNorm(event, bounds)
  trackDrag = { pointerId: event.pointerId, bounds, start, end: start }
  try { previewFrame.setPointerCapture?.(event.pointerId) } catch {}
  if (trackOverlay) trackOverlay.hidden = false
  if (trackBoxDraft) {
    placeBoxEl(trackBoxDraft, bounds, start.x, start.y, 0.02, 0.02)
    trackBoxDraft.hidden = false
  }
})

previewFrame?.addEventListener('pointermove', event => {
  if (!trackDrag || event.pointerId !== trackDrag.pointerId) return
  event.preventDefault()
  trackDrag.end = pointerToNorm(event, trackDrag.bounds)
  const cx = (trackDrag.start.x + trackDrag.end.x) / 2
  const cy = (trackDrag.start.y + trackDrag.end.y) / 2
  const w = Math.max(0.02, Math.abs(trackDrag.end.x - trackDrag.start.x))
  const h = Math.max(0.02, Math.abs(trackDrag.end.y - trackDrag.start.y))
  if (trackBoxDraft) placeBoxEl(trackBoxDraft, trackDrag.bounds, cx, cy, w, h)
})

function finishTrackDrag(commit) {
  const drag = trackDrag
  if (!drag) return
  trackDrag = null
  if (trackBoxDraft) trackBoxDraft.hidden = true
  trackArmed = false
  if (previewFrame?.dataset) previewFrame.dataset.trackArmed = 'false'
  renderTrackingOverlay()
  permissions()
  if (!commit) return
  let w = Math.abs(drag.end.x - drag.start.x)
  let h = Math.abs(drag.end.y - drag.start.y)
  let cx = (drag.start.x + drag.end.x) / 2
  let cy = (drag.start.y + drag.end.y) / 2
  // Single click/tap creates a balanced 0.18x0.24 subject box centered at the clicked point.
  if (w < 0.03 && h < 0.03) {
    w = 0.18; h = 0.24
    cx = Math.min(1 - w / 2, Math.max(w / 2, drag.start.x))
    cy = Math.min(1 - h / 2, Math.max(h / 2, drag.start.y))
  } else {
    w = Math.min(1, Math.max(0.04, w))
    h = Math.min(1, Math.max(0.04, h))
  }
  const r4 = v => Math.round(v * 10000) / 10000
  void sendDeviceControl({
    scope: 'tracking', action: 'start',
    centerX: r4(cx), centerY: r4(cy), width: r4(w), height: r4(h),
  }, '智能跟随')
}

previewFrame?.addEventListener('pointerup', event => {
  if (!trackDrag || event.pointerId !== trackDrag.pointerId) return
  trackDrag.end = pointerToNorm(event, trackDrag.bounds)
  finishTrackDrag(true)
})
previewFrame?.addEventListener('pointercancel', () => finishTrackDrag(false))
if (typeof window !== 'undefined') window.addEventListener?.('resize', renderTrackingOverlay)

main.addEventListener('click', async event => {
  const curveBtn = event.target?.closest?.('button[data-steer-curve]')
  if (curveBtn && !curveBtn.disabled) {
    applyCurveSelection(curveBtn.dataset.steerCurve)
    return
  }
  const copyBtn = event.target?.closest?.('button[data-copy]')
  if (copyBtn) {
    const target = byId(copyBtn.dataset.copy)
    const value = target?.textContent?.trim() || ''
    if (!value) return
    const ok = await copyText(value)
    if (streamStatus) streamStatus.textContent = ok ? '已复制：' + value : '复制失败，请手动选中复制。'
    return
  }
  const rateBtn = event.target?.closest?.('button[data-rate-preset]')
  if (rateBtn && !rateBtn.disabled) {
    applyRateSelection(rateBtn.dataset.ratePreset)
    return
  }
  const presetBtn = event.target?.closest?.('button[data-preset-action]')
  if (presetBtn && !presetBtn.disabled) {
    const action = presetBtn.dataset.presetAction, slot = presetBtn.dataset.presetSlot || presetSlot?.value
    const label = action === 'save' ? presetLabel?.value?.trim() : ''
    if (label && [...label].length > 32) { notice.textContent = '机位名称最长 32 个字符。'; return }
    void sendDeviceControl({ scope: 'gimbal', preset: { action, slot, ...(label ? { label } : {}) } }, `机位 ${slot}`)
    return
  }
  const devBtn = event.target?.closest?.('button[data-dev-scope]')
  if (devBtn && !devBtn.disabled) {
    const scope = devBtn.dataset.devScope, key = devBtn.dataset.devKey, rawVal = devBtn.dataset.devVal
    let value = rawVal
    if (key === 'zoom') value = Number(rawVal)
    else if (['medTele', 'productShowcase', 'aeLock'].includes(key)) value = rawVal === 'true'
    void sendDeviceControl({ scope, [key]: value }, `${key}=${rawVal}`)
    return
  }
  const button = event.target?.closest?.('button[data-action]')
  if (button && !button.disabled) {
    if (button.dataset.steer && performance.now() < suppressClickUntil) return
    void send(button.dataset.action)
  }
})

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', () => { endUvcHold(); pageHidden = true; if (latest) refreshPreview() })
  window.addEventListener('pageshow', () => { pageHidden = false; if (latest) refreshPreview(); permissions() })
  window.addEventListener('message', ev => {
    if (inSidebar || !ev?.data || ev.data.type !== 'pocket-use:nativePreview') return
    try {
      const originHost = ev.origin ? new URL(ev.origin).hostname : ''
      if (originHost && originHost !== '127.0.0.1' && originHost !== 'localhost') return
    } catch { return }
    previewFrame.hidden = ev.data.active === true
    if (latest) refreshPreview()
  })
}

renderRateControls(desiredRateDps, true)
renderCurveControls(desiredCurve)
permissions()
const stream = new EventSource('api/events')
stream.addEventListener('view', event => {
  const reconnect = !connected
  if (reconnect) notice.textContent = ''
  connected = true
  render(JSON.parse(event.data), reconnect)
})
stream.onerror = () => {
  endSteering(true)
  endJoystick(true)
  connected = false
  if (latest) refreshPreview()
  renderPublisher()
  permissions()
  notice.textContent = '正在重新连接控制台面板…'
}
