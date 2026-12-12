const byId = id => document.getElementById(id)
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
let selected, scannedGeneration, previousStage, shownFailure, interfacesRequested = false, scanRequest, submitPending
let localStreamBusy = false, deviceCtrlBusy = false, debugAccessBusy = false, savedWifiBusy = false
let privacyBusy = false, controlSequence = 0, confirmingPublisher = false
let savedWifiMeta = null, savedWifiHydrated = false, userEditedSsid = false
let isIosHost = false, keychainAvailable = true, autoWifiAvailable = true
const RATE_MIN = 5, RATE_MAX = 90, RATE_DEFAULT = 30
let desiredRateDps = RATE_DEFAULT, rateDragging = false, lastSyncedRateEpoch = null
let desiredCurve = 'progressive', lastSyncedCurveEpoch = null
let lastSyncedParamsEpoch = null, lastGimbalNotice = ''
let trackArmed = false, trackDrag = null
const gimbalRateSlider = byId('gimbal-rate-slider'), gimbalRateValue = byId('gimbal-rate-value')
const previewFrame = byId('preview-frame'), trackToggle = byId('track-toggle'), trackStop = byId('track-stop')
const trackOverlay = byId('track-overlay'), trackBoxLive = byId('track-box-live'), trackBoxDraft = byId('track-box-draft')
const privacyToggle = byId('privacy-toggle')
const privacyVeil = byId('privacy-veil'), privacyResumeBtn = byId('privacy-resume-btn')
const gimbalBrake = byId('gimbal-brake'), cameraAdvanced = byId('camera-advanced'), micSource = byId('mic-source')
const presetPatrol = byId('preset-patrol'), cameraSyncBtn = byId('camera-sync-params')
const btnAeLock = byId('btn-ae-lock'), btnShowcase = byId('btn-showcase')
const joystickPad = byId('gimbal-joystick'), joystickThumb = byId('joystick-thumb'), joystickReadout = byId('joystick-readout')
function setCtrlStatus(text, pin = true) {
  const el = byId('device-ctrl-status')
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
const autoSwitchWifi = byId('auto-switch-wifi'), confirmPublisher = byId('confirm-publisher')
const wifiSelect = byId('wifi-select'), wifiPrompt = wifiSelect.firstElementChild
const wifiHint = byId('wifi-hint'), defaultWifiHint = wifiHint.textContent
const wifiPassword = byId('wifi-password'), useKeychain = byId('use-keychain-password')
const rememberWifi = byId('remember-wifi'), clearSavedWifi = byId('clear-saved-wifi')
const usingSavedWifi = () => !isApMode() && !useKeychain.checked && !!savedWifiMeta && !savedWifiMeta.legacy &&
  byId('ssid')?.value === savedWifiMeta.ssid && wifiPassword?.value === ''
const diagDrawer = byId('diagnostics'), diagLog = byId('diagnostics-log'), diagCount = byId('diagnostics-count')
const runtimeBadge = byId('runtime-badge'), diagStatus = byId('diagnostics-status')
const debugAccessRow = byId('debug-access-row'), debugAccessToggle = byId('debug-access-toggle')
const debugAccessBadge = byId('debug-access-badge'), debugAccessStatus = byId('debug-access-status')
const streamCard = byId('local-stream-card'), streamBadge = byId('local-stream-badge')
const streamPort = byId('local-stream-port'), streamToggle = byId('local-stream-toggle')
const streamUrls = byId('local-stream-urls'), streamStatus = byId('local-stream-status')
let wifiLoaded = false, wifiPending = false, diagLoadedRevision = -1, diagPending = false, diagText = ''
const isApMode = () => networkMode?.value === 'ap'

const stages = {
  idle: '准备连接', scanning: '正在扫描附近 Pocket 3…', keychain: '请在系统弹窗中授权读取 Wi-Fi 密码…',
  'ap-prepare': '正在通过蓝牙读取 Pocket 3 热点信息…', 'wifi-switch': '正在自动切换 Mac Wi-Fi 至相机热点…',
  connecting: '正在连接蓝牙…', arming: '正在启用 FFF4 通知通道…', 'pair-request': '正在唤醒相机并申请配对…',
  entering: '正在进入直播模式…', starting: '正在发送起播指令…', pairing: '请在 Pocket 3 屏幕上点确认配对',
  wifi: '正在写入热点凭据…', rtmp: '正在配置 RTMP…', waiting: '等待相机画面与机身麦音频…',
  connected: '已连接', stopping: '正在断开停播…', error: '操作未确认，请检查机身状态',
}
const inactive = step => ['idle', 'error'].includes(step)
const failureStages = {
  form: '连接表单', startup: '启动', helper: '本机助手', scan: '蓝牙扫描', bluetooth: '系统蓝牙',
  'wifi-keychain': '钥匙串授权', 'wifi-saved': '已保存 Wi-Fi', 'ap-prepare': '读取相机热点', 'wifi-switch': '切换本机 Wi-Fi',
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

function permissions() {
  for (const button of document.querySelectorAll('[data-action]')) {
    const localView = button.dataset.action === 'togglePreview'
    button.disabled = !latest || (button.dataset.action === 'emergencyStop'
      ? !(latest.interactive || latest.connection?.available && latest.connection.stage !== 'idle')
      : !connected || !localView && !latest.interactive)
  }
  if (steering && (!connected || !latest?.interactive)) endSteering(false)
  if (joystick && (!connected || !latest?.interactive)) endJoystick(false)
  const connection = latest?.connection
  const scanPending = !!scanRequest?.waiting || connection?.stage === 'scanning'
  const canConnectDuringScan = connection?.stage === 'scanning' && !!selected && scannedGeneration === connection?.scanGeneration
  const mayConfigure = connected && connection?.available && (inactive(connection.stage) || canConnectDuringScan)
  const fieldsLocked = !mayConfigure || !!submitPending
  byId('scan').disabled = !connected || !connection?.available || !inactive(connection.stage) || scanPending || !!submitPending
  byId('pair').disabled = fieldsLocked || !selected || scannedGeneration !== connection?.scanGeneration
  for (const field of wizard.querySelectorAll('input,select')) field.disabled = fieldsLocked
  const ap = isApMode()
  const apAuto = ap && !!autoSwitchWifi?.checked
  if (staWifiFields) staWifiFields.hidden = ap
  if (apModeFields) apModeFields.hidden = !ap
  const ssidField = byId('ssid')
  if (ssidField) {
    if (ap) ssidField.removeAttribute('required')
    else ssidField.setAttribute('required', '')
  }
  const localAddrField = byId('local-address')
  if (localAddrField) {
    if (apAuto) {
      localAddrField.removeAttribute('required')
      localAddrField.disabled = true
      localAddrField.placeholder = '切换相机热点后自动获取 192.168.2.x'
    } else {
      localAddrField.setAttribute('required', '')
      localAddrField.placeholder = '选择或输入私有 IPv4'
    }
  }
  if (confirmPublisher) confirmPublisher.disabled = !connected || !connection?.pendingPublisher || confirmingPublisher
  const controlRouteField = byId('control-route')
  if (controlRouteField && ap) {
    controlRouteField.value = 'sta'
    controlRouteField.disabled = true
  }
  const adaptiveEl = byId('stream-bitrate-adaptive')
  const copy2SdEl = byId('stream-copy2sd')
  if (adaptiveEl) { if (ap) adaptiveEl.checked = false; adaptiveEl.disabled = fieldsLocked || ap }
  if (copy2SdEl) { if (ap) copy2SdEl.checked = false; copy2SdEl.disabled = fieldsLocked || ap }
  if (ap || !keychainAvailable) { useKeychain.checked = false; if (ap) wifiPassword.value = '' }
  useKeychain.disabled = fieldsLocked || ap || !keychainAvailable
  const keychainRow = useKeychain?.closest?.('label')
  if (keychainRow) keychainRow.hidden = !keychainAvailable
  const apAutoRow = autoSwitchWifi?.closest?.('label')
  if (apAutoRow) apAutoRow.hidden = !autoWifiAvailable
  if (!autoWifiAvailable && autoSwitchWifi) autoSwitchWifi.checked = false
  if (rememberWifi) rememberWifi.disabled = fieldsLocked || ap || latest?.audience === 'paired' || savedWifiMeta?.legacy === true
  if (clearSavedWifi) clearSavedWifi.disabled = fieldsLocked || ap || savedWifiBusy || !savedWifiMeta
  wifiPassword.disabled = fieldsLocked || ap || useKeychain.checked
  wifiPassword.placeholder = useKeychain.checked
    ? '将在起播时弹出 macOS 钥匙串授权'
    : usingSavedWifi()
      ? (savedWifiMeta.hasPassword ? '已加密保存（留空直接使用，输入新密码可覆盖）' : '已保存开放网络（留空直接使用）')
      : ''
  if (useKeychain.checked) wifiPassword.value = ''
  byId('stream-stop').disabled = !connection?.available || ['idle', 'stopping'].includes(connection.stage)
  if (streamToggle) streamToggle.disabled = !connected || !connection?.available || localStreamBusy
  if (streamPort) streamPort.disabled = !connected || !connection?.available || localStreamBusy || latest?.localStream?.enabled === true
  if (debugAccessToggle) debugAccessToggle.disabled = !connected || !connection?.available || debugAccessBusy
  const canInterrupt = connected && !!latest?.interactive
  const canDevCtrl = canInterrupt && !deviceCtrlBusy
  const savedPresets = new Set(latest?.telemetry?.device?.presets || [])
  for (const el of document.querySelectorAll('button[data-dev-scope], button[data-preset-action], #camera-controls button, #camera-controls select, #ctrl-follow-speed') || []) {
    if (el.dataset?.presetAction === 'goto') {
      const has = savedPresets.has(el.dataset.presetSlot)
      el.disabled = !canDevCtrl || !has
      el.classList?.toggle('saved', has)
    } else {
      el.disabled = !canDevCtrl
    }
  }
  const devCtrlBox = byId('camera-controls')
  if (devCtrlBox) {
    for (const el of devCtrlBox.querySelectorAll?.('button,select') || []) {
      el.disabled = !canDevCtrl
    }
  }
  if (gimbalBrake) gimbalBrake.disabled = !canInterrupt
  if (presetPatrol) presetPatrol.disabled = !canDevCtrl || savedPresets.size < 2
  if (cameraSyncBtn) cameraSyncBtn.disabled = !canDevCtrl
  if (btnShowcase) btnShowcase.disabled = !canDevCtrl
  if (btnAeLock) btnAeLock.disabled = !canDevCtrl
  if (micSource) micSource.disabled = !canDevCtrl || latest?.audience === 'debug'
  if (byId('ctrl-follow-speed')) byId('ctrl-follow-speed').disabled = !canDevCtrl
  if (joystickPad?.dataset) joystickPad.dataset.disabled = String(!connected || !latest?.interactive)
  const paused = latest?.view?.privacyPaused === true
  const canResume = canInterrupt && !privacyBusy && latest?.audience !== 'debug'
  if (privacyToggle) {
    privacyToggle.disabled = paused ? !canResume : !canInterrupt || privacyBusy
    privacyToggle.setAttribute('aria-pressed', String(paused))
    privacyToggle.textContent = paused ? '恢复宿主音视频' : '宿主隐私暂停'
  }
  if (privacyResumeBtn) privacyResumeBtn.disabled = !canResume
  const rateBar = byId('gimbal-speed-bar')
  if (rateBar) {
    const lockRate = connected && !!latest?.interactive && deviceCtrlBusy
    if (gimbalRateSlider) gimbalRateSlider.disabled = lockRate
    for (const btn of rateBar.querySelectorAll?.('button[data-rate-preset], button[data-steer-curve]') || []) btn.disabled = lockRate
  }
  const canTrack = connected && !!latest?.interactive && !paused && !!latest?.hasPreview && latest?.view?.previewVisible !== false && !deviceCtrlBusy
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

// Only one preview request is outstanding. A slow WebView skips superseded frames.
const preview = byId('preview')
let loading = false, requested = -1, previewEpoch = -1
function refreshPreview() {
  const paused = latest.view?.privacyPaused === true
  if (privacyVeil) privacyVeil.hidden = !paused || !latest.view.previewVisible
  const available = !paused && latest.hasPreview && latest.view.previewVisible
  if (!available || previewEpoch !== latest.epoch) {
    preview.onload = preview.onerror = null
    preview.removeAttribute('src')
    preview.hidden = true
    byId('preview-message').hidden = paused
    previewEpoch = latest.epoch
    requested = -1
    loading = false
  }
  if (!available || loading || requested === latest.previewVersion) return
  requested = latest.previewVersion
  loading = true
  preview.onload = () => {
    loading = false
    preview.hidden = false
    byId('preview-message').hidden = true
    renderTrackingOverlay()
    refreshPreview()
  }
  preview.onerror = () => {
    loading = false
    preview.hidden = true
    byId('preview-message').hidden = false
    refreshPreview()
  }
  preview.src = 'api/preview?v=' + requested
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

function render(state) {
  if (latest && state.revision < latest.revision) return
  const nextGimbalNotice = state.view.gimbalNotice || ''
  if (nextGimbalNotice && nextGimbalNotice !== lastGimbalNotice) {
    setCtrlStatus(nextGimbalNotice, true)
  }
  lastGimbalNotice = nextGimbalNotice
  latest = state
  const scope = byId('session-scope')
  if (scope) {
    scope.hidden = !state.sessionScope
    scope.textContent = (state.sessionScope === 'shared'
      ? '同一宿主的各会话可取景和控制设备。'
      : '仅绑定会话可通过工具取景和控制设备。') +
      (state.handedOff ? '当前只接管面板，模型、对话和主动观察画面仍归原会话。' : '')
  }
  const view = state.view
  const paused = view.privacyPaused === true
  main.dataset.collapsed = String(!view.previewVisible)
  main.dataset.privacyPaused = String(paused)
  byId('collapse').textContent = view.previewVisible ? '收起' : '展开'
  byId('collapse').setAttribute('aria-expanded', String(view.previewVisible))
  for (const id of ['ble', 'rtmp', 'sta', 'dsh', 'model']) {
    const el = byId(id)
    if (el) el.textContent = statusText[view[id]] || '未知'
  }
  for (const pill of document.querySelectorAll('[data-pill]') || []) {
    const key = pill.dataset?.pill
    const val = view[key]
    if (!pill.dataset) continue
    if (key === 'rtmp') pill.dataset.state = paused ? 'warn' : val === 'streaming' ? 'live' : val === 'listening' ? 'warn' : 'off'
    else if (key === 'model') pill.dataset.state = val === 'available' || val === 'image' ? 'ok' : val === 'unavailable' ? 'warn' : 'off'
    else pill.dataset.state = val === 'connected' ? 'ok' : 'off'
  }
  if (latest.interactive && view.profile !== previousProfile) byId('resolution').value = view.profile
  if (micSource && typeof view.inputMode === 'string') {
    const micMissing = ['user_mic','both'].includes(view.inputMode) &&
      Array.isArray(view.activeInputs) && !view.activeInputs.includes('user_mic')
    micSource.value = micMissing ? '' : view.inputMode
    if (byId('mic-retry')) byId('mic-retry').hidden = !micMissing || !state.interactive
  }
  previousProfile = view.profile
  renderConnection(state)
  refreshPreview()
  permissions()
}

function renderCandidateList(candidates, scanGen, stillScanning = false) {
  const group = byId('candidates')
  if (!group) return
  scannedGeneration = scanGen
  if (!selected && candidates.length === 1) selected = candidates[0].id
  else if (selected && !candidates.some(c => c.id === selected)) selected = candidates.length === 1 ? candidates[0].id : undefined
  group.replaceChildren()
  for (const { name, id, rssi } of candidates) {
    const label = document.createElement('label'), radio = document.createElement('input')
    const title = document.createElement('strong'), description = document.createElement('small')
    label.className = 'candidate'; radio.type = 'radio'; radio.name = 'camera-choice'
    radio.checked = selected === id
    radio.addEventListener('change', () => { if (radio.checked) { selected = id; permissions() } })
    title.textContent = name || 'Pocket 3'
    description.textContent = (rssi === null ? '信号未知' : rssi + ' dBm') + ' · ' + id
    label.append(radio, title, description); group.append(label)
  }
  const statusEl = byId('scan-result')
  if (!statusEl) return
  if (stillScanning) {
    statusEl.textContent = candidates.length
      ? `已发现 ${candidates.length} 台 Pocket 3（后台继续扫描中，可直接点「配对并起播」）。`
      : '正在扫描…'
  } else {
    statusEl.textContent = candidates.length
      ? (candidates.length === 1 ? '已自动选中 Pocket 3，可直接点「配对并起播」。' : '点选要连接的相机。')
      : '未发现相机。请确认 Pocket 3 已开机并靠近 Mac，再次扫描。'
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
function renderParameters(params = {}) {
  for (const [key, id] of Object.entries(cameraSelects)) {
    const field = byId(id)
    if (!field) continue
    const value = String(params[key] ?? initialSelectValues.get(id) ?? '')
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
    summary.textContent = [
      read.length ? '机身已读 ' + read.join('、') : '暂无机身回读值。',
      cached.length ? '仅写入确认，未经本次回读 ' + cached.join('、') : '',
    ].filter(Boolean).join(' · ')
  }
}

function renderConnection(state) {
  const { available, stage, generation, scanGeneration, error, candidates: liveCandidates } = state.connection
  if (scanRequest && generation > scanRequest.generation && (inactive(stage) || stage === 'connecting')) scanRequest.waiting = false
  if (scannedGeneration !== undefined && scanGeneration > scannedGeneration) {
    selected = undefined; scannedGeneration = undefined
    byId('candidates').replaceChildren()
    byId('scan-result').textContent = '扫描已更新，请重新选择相机。'
  }
  if (stage === 'scanning' && Array.isArray(liveCandidates) && liveCandidates.length) {
    renderCandidateList(liveCandidates, scanGeneration, true)
  }
  // SSE can confirm completion even when the original POST response was lost.
  if (submitPending && generation > submitPending.generation && (inactive(stage) || stage === 'connected')) submitPending = false
  wizard.hidden = !available
  if (byId('wifi-save-warning')) byId('wifi-save-warning').hidden = !state.wifiSaveWarning
  if (byId('wifi-restore-warning')) byId('wifi-restore-warning').hidden = !state.wifiRestoreWarning
  const publisher = state.connection.pendingPublisher
  if (byId('publisher-check')) byId('publisher-check').hidden = !publisher
  if (byId('publisher-address')) byId('publisher-address').textContent = publisher || ''
  byId('stream-stop').hidden = !available
  if (shownFailure && generation > shownFailure.generation) {
    shownFailure = undefined; wizardNotice.textContent = ''
  }
  if (error) showFailure(error, generation)
  else if (!shownFailure) byId('connection-progress').textContent = stages[stage] || stages.error
  if (available && !interfacesRequested) {
    interfacesRequested = true
    void loadInterfaces()
    if (state.audience === 'paired') {
      keychainAvailable = autoWifiAvailable = false
      wifiSelect.closest?.('label')?.setAttribute('hidden', '')
      byId('saved-wifi-row')?.setAttribute('hidden', '')
      wifiHint.textContent = '配对面板仅支持手动输入。需让宿主保存或读取密码时，请在本机控制台操作。'
      byId('ap-mode-hint').textContent = '请先在宿主系统手动连接相机热点，再返回此处配对。'
    } else void loadWifiNetworks()
  }
  if (stage !== previousStage) {
    if (stage === 'connected') { wizard.open = false; wifiPassword.value = '' }
    else if (inactive(stage) || stage === 'pairing') wizard.open = true
    previousStage = stage
  }
  if (publisher) wizard.open = true
  renderLocalStream(state.localStream, available)
  renderSavedWifi(state.savedWifi, available)
  renderDebugAccess(state.debugAccess, available)
  renderDiagnosticsMeta(state.diagnostics, available || state.audience === 'debug')
  if (byId('clear-diagnostics')) byId('clear-diagnostics').hidden = state.audience === 'debug'
  const telemetry = state.telemetry, level = telemetry.dbfs, pose = telemetry.attitude
  byId('camera-level').value = level ?? -96
  byId('level-value').textContent = level === null ? '— dBFS' : level.toFixed(1) + ' dBFS'
  for (const axis of ['yaw', 'pitch', 'roll']) byId(axis).textContent = pose ? pose[axis + 'Deg'].toFixed(1) + '°' : '—'
  for (const key of ['blocked', 'limit']) {
    const triggered = pose?.[key] === true
    const pill = byId('alarm-' + key)
    if (pill) pill.hidden = !triggered
    const el = byId(key)
    if (el) {
      el.textContent = triggered ? '触发' : '正常'
      el.dataset.alarm = String(triggered)
    }
  }
  const dev = telemetry.device
  const batEl = byId('battery'), tempEl = byId('temperature'), modeEl = byId('gimbal-mode'), camEl = byId('camera-state')
  const sdChip = byId('sd-chip'), sdFreeEl = byId('sd-free')
  if (batEl) {
    batEl.textContent = dev && typeof dev.batteryPercent === 'number' ? dev.batteryPercent + '%' : '—'
    batEl.dataset.alarm = String(typeof dev?.batteryPercent === 'number' && dev.batteryPercent <= 15)
  }
  if (tempEl) {
    tempEl.textContent = dev && typeof dev.temperatureC === 'number' ? dev.temperatureC.toFixed(1) + '°C' : '—'
    tempEl.dataset.alarm = String(dev?.overheat === true)
  }
  if (modeEl) modeEl.textContent = dev?.gimbalMode ? (gimbalModeText[dev.gimbalMode] || dev.gimbalMode) : '—'
  if (dev?.gimbalMode) {
    for (const btn of document.querySelectorAll('button[data-dev-scope="gimbal"][data-dev-key="mode"]') || []) {
      const val = btn.dataset?.devVal
      const match = val === dev.gimbalMode || (dev.gimbalMode === 'follow' && val === 'tilt_locked' && btn.getAttribute('aria-pressed') === 'true')
      if (val === dev.gimbalMode) btn.setAttribute('aria-pressed', 'true')
      else if (!match) btn.setAttribute('aria-pressed', 'false')
    }
  }
  if (camEl) {
    const mode = dev?.playback ? '回放中' : (captureModeText[dev?.captureMode] || dev?.captureMode)
    const sdRecording = dev?.recording === true ? 'SD 卡录制中' : dev?.recording === false ? 'SD 卡未录制' : ''
    camEl.textContent = [mode, sdRecording].filter(Boolean).join(' · ') || '—'
    camEl.dataset.alarm = String(dev?.recording === true)
  }
  if (sdChip && sdFreeEl) {
    const hasSd = typeof dev?.sdFreeMb === 'number'
    sdChip.hidden = !hasSd
    if (hasSd) sdFreeEl.textContent = (dev.sdFreeMb / 1024).toFixed(1) + 'G'
  }
  if (!deviceCtrlBusy) renderParameters(dev?.cameraParams ?? {})
  const ctrlStatus = byId('device-ctrl-status')
  if (ctrlStatus && !deviceCtrlBusy && ctrlStatus.dataset?.pinned !== '1') {
    setCtrlStatus(latest?.interactive ? '已就绪' : '待连接', false)
  }
  if (!connected || !latest?.interactive) {
    lastSyncedParamsEpoch = null
    confirmedFollowSpeed = initialSelectValues.get('ctrl-follow-speed')
    if (byId('ctrl-follow-speed')) byId('ctrl-follow-speed').value = confirmedFollowSpeed
  }
  if (connected && latest?.interactive) {
    if (lastSyncedRateEpoch !== latest.epoch) {
      lastSyncedRateEpoch = latest.epoch
      if (desiredRateDps !== RATE_DEFAULT && !deviceCtrlBusy) {
        void sendDeviceControl({ scope: 'gimbal', rotationSpeedDegPerSec: desiredRateDps }, `云台转速 ${desiredRateDps}°/s`)
      } else if (typeof dev?.rotationSpeedDegPerSec === 'number') {
        desiredRateDps = clampRate(dev.rotationSpeedDegPerSec)
        renderRateControls(desiredRateDps)
      }
    } else if (!rateDragging && !deviceCtrlBusy && typeof dev?.rotationSpeedDegPerSec === 'number') {
      desiredRateDps = clampRate(dev.rotationSpeedDegPerSec)
      renderRateControls(desiredRateDps)
    }
    if (lastSyncedCurveEpoch !== latest.epoch) {
      lastSyncedCurveEpoch = latest.epoch
      if (desiredCurve !== 'progressive' && !deviceCtrlBusy) {
        void sendDeviceControl({ scope: 'gimbal', steerCurve: desiredCurve }, '曲线 ' + desiredCurve)
      } else if (dev?.steerCurve === 'linear' || dev?.steerCurve === 'progressive') {
        desiredCurve = dev.steerCurve
        renderCurveControls(desiredCurve)
      }
    } else if (!deviceCtrlBusy && (dev?.steerCurve === 'linear' || dev?.steerCurve === 'progressive')) {
      desiredCurve = dev.steerCurve
      renderCurveControls(desiredCurve)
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
  if (localStreamBusy) return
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
    renderLocalStream(updated, true)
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

function renderSavedWifi(meta, available) {
  savedWifiMeta = available && meta && typeof meta.ssid === 'string' && (meta.ssid || meta.legacy) ? meta : null
  if (clearSavedWifi) clearSavedWifi.hidden = !savedWifiMeta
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
  if (savedWifiBusy || !savedWifiMeta) return
  savedWifiBusy = true
  permissions()
  try {
    await localPost('saved-wifi', { action: 'clear' })
    savedWifiMeta = null
    if (rememberWifi) rememberWifi.checked = false
    if (clearSavedWifi) clearSavedWifi.hidden = true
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

function renderDebugAccess(info, available) {
  const show = !!(available && info)
  if (debugAccessRow) {
    debugAccessRow.hidden = !show
    if (debugAccessRow.dataset) debugAccessRow.dataset.active = String(show && info.enabled === true)
  }
  if (debugAccessBadge) debugAccessBadge.hidden = !(show && info.enabled === true)
  if (!show) return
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
  if (debugAccessBusy) return
  const nextEnabled = !!debugAccessToggle.checked
  debugAccessBusy = true
  permissions()
  try {
    const reply = await localPost('debug-access', { enabled: nextEnabled })
    const updated = await reply.json()
    renderDebugAccess(updated, true)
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

function renderDiagnosticsMeta(meta, available) {
  if (!diagDrawer) return
  diagDrawer.hidden = !available || !meta
  if (!available || !meta) return
  runtimeBadge.textContent = formatRuntimeBadge(meta.runtime)
  diagCount.textContent = (meta.count ?? 0) + ' 条'
  if (diagDrawer.open && meta.revision !== diagLoadedRevision && !diagPending) void loadDiagnostics()
}

let diagGeneration = 0
async function loadDiagnostics() {
  if (diagPending) return null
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
  try {
    const reply = await fetch('api/interfaces', { cache: 'no-store' })
    if (!reply.ok) throw Error()
    const rows = await reply.json()
    const list = byId('private-interfaces')
    list.replaceChildren()
    for (const { name, address } of rows) {
      const option = document.createElement('option')
      option.value = address; option.label = name + ' · ' + address; list.append(option)
    }
    const localInput = byId('local-address')
    if (rows.length && (!localInput.value || !rows.some(r => r.address === localInput.value))) localInput.value = rows[0].address
    if (!rows.length && !shownFailure) wizardNotice.textContent = '未找到私有 IPv4，请输入本机接收地址。'
  } catch { if (!shownFailure) wizardNotice.textContent = '网卡列表暂不可用，请输入本机接收地址。' }
}

async function loadWifiNetworks(refresh = false) {
  if (latest?.audience === 'paired' || latest?.audience === 'debug') return
  if (wifiPending || wifiLoaded && !refresh) return
  wifiPending = true
  try {
    const reply = await fetch('api/wifi-networks', { cache: 'no-store', credentials: 'same-origin' })
    if (!reply.ok) return
    const rows = await reply.json()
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
    const platformHdr = reply.headers.get('X-OpenPocket-Platform') || ''
    isIosHost = platformHdr === 'ios'
    keychainAvailable = reply.headers.get('X-OpenPocket-Keychain-Available') !== '0' && !isIosHost
    autoWifiAvailable = reply.headers.get('X-OpenPocket-Auto-Wifi-Available') !== '0' && !isIosHost
    const wifiSelectRow = wifiSelect?.closest?.('label')
    if (wifiSelectRow) wifiSelectRow.hidden = isIosHost && rows.length === 0
    const iosNote = byId('ios-hotspot-note')
    if (iosNote) iosNote.hidden = !isIosHost
    if (isIosHost) {
      const ssidEl = byId('ssid')
      if (ssidEl) ssidEl.placeholder = '输入本机个人热点或路由器名称'
      const hotspotAction = byId('iphone-hotspot-action')
      if (hotspotAction) hotspotAction.textContent = '使用本机个人热点时，请在「设置 → 个人热点」开启「允许其他人加入」与「最大兼容性」，先切到该页亮屏触发广播，再返回点击「配对并起播」。'
    }
    if (!autoWifiAvailable) {
      const apHint = byId('ap-mode-hint')
      if (apHint) apHint.textContent = '请先在系统「设置 → 无线局域网」手动连上 Pocket 3 热点，再返回点击「配对并起播」（纯视频无 Mic）。'
    }
    wifiHint.textContent = isIosHost
      ? 'iOS 需首次手动输入个人热点名称与密码。仅勾选「记住此次 Wi-Fi」后才保存到系统钥匙串。'
      : reply.headers.get('X-OpenPocket-Wifi-Current-Hidden') === '1'
        ? 'macOS 未提供当前网络名称（可能已隐藏或尚未连接）。列表仅显示已保存的网络，请核对热点名称的拼写和空格，也可手填。' + defaultWifiHint
        : defaultWifiHint
    byId('wifi-security-warning').hidden = reply.headers.get('X-OpenPocket-Wifi-Security') !== 'wpa3'
    wifiLoaded = true
    permissions()
  } catch { /* Manual entry and the last successful picker stay available. */ }
  finally { wifiPending = false }
}
wifiSelect.addEventListener('focus', () => loadWifiNetworks(true))
wifiSelect.addEventListener('change', () => {
  const name = wifiSelect.value
  if (name) {
    userEditedSsid = true
    byId('ssid').value = name
    permissions()
    if (!useKeychain.checked && !usingSavedWifi()) wifiPassword.focus()
  } else byId('ssid').focus()
})
byId('ssid').addEventListener('input', () => { userEditedSsid = true; wifiSelect.value = ''; permissions() })
wifiPassword.addEventListener('input', permissions)
useKeychain.addEventListener('change', permissions)
rememberWifi?.addEventListener('change', permissions)
networkMode?.addEventListener('change', () => {
  permissions()
  void loadInterfaces()
})
autoSwitchWifi?.addEventListener('change', permissions)

async function localPost(route, payload) {
  const reply = await fetch('api/' + route, {
    method: 'POST', cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(240000),
    headers: { 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' }, body: JSON.stringify(payload),
  })
  if (!reply.ok) throw reply
  return reply
}

async function syncState() {
  try {
    const reply = await fetch('api/state', { cache: 'no-store', signal: AbortSignal.timeout(5000) })
    if (reply.ok) render(await reply.json())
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
  scanRequest = ticket; selected = undefined; scannedGeneration = undefined
  void loadWifiNetworks()
  const group = byId('candidates')
  group.replaceChildren()
  wizardNotice.textContent = ''
  byId('scan-result').textContent = '正在扫描…'
  permissions()
  const requestGeneration = ticket.generation
  try {
    const reply = await localPost('scan', { generation: requestGeneration })
    const { candidates, scanGeneration } = await reply.json()
    if (scanRequest !== ticket || latest.connection.scanGeneration > scanGeneration) return
    renderCandidateList(candidates, scanGeneration, false)
  } catch (reply) {
    const error = await readFailure(reply)
    if (scanRequest !== ticket || reply?.status === 409 || latest.connection.generation > requestGeneration + 1) return
    if (error) showFailure(error, requestGeneration + 1)
    byId('scan-result').textContent = error ? '扫描未完成。' : '扫描未完成，请检查助手和蓝牙权限后重试。'
  }
  finally { if (scanRequest === ticket) scanRequest = undefined; permissions(); void syncState() }
})

byId('connection-form').addEventListener('submit', async event => {
  event.preventDefault()
  if (byId('pair').disabled) return
  const ssid = byId('ssid'), publisher = byId('publisher').value.trim(), ap = isApMode(), apAuto = ap && !!autoSwitchWifi?.checked
  // Keep the locally entered name for a manual retry if macOS declines this lookup.
  const keychainSsid = !ap && useKeychain.checked ? ssid.value : undefined
  const delay = byId('maximum-delay').value
  const requestGeneration = latest.connection.generation
  const useSaved = usingSavedWifi()
  const remember = !ap && !!rememberWifi?.checked
  const resolutionVal = byId('resolution').value
  const fpsRaw = byId('stream-fps')?.value
  const bitrateRaw = byId('stream-bitrate')?.value
  const fpsVal = fpsRaw === '25' || fpsRaw === '30' ? Number(fpsRaw) : undefined
  const bitrateVal = bitrateRaw && Number.isInteger(Number(bitrateRaw)) ? Number(bitrateRaw) : undefined
  const adaptiveOn = !ap && !!byId('stream-bitrate-adaptive')?.checked
  const copy2SdOn = !ap && !!byId('stream-copy2sd')?.checked
  const fields = {
    generation: requestGeneration, scanGeneration: scannedGeneration, deviceId: selected,
    localAddress: apAuto ? '' : byId('local-address').value.trim(),
    ...(ap ? { networkMode: 'ap', autoSwitchWifi: apAuto } : {}),
    ssid: ap ? '' : ssid.value, password: ap || useKeychain.checked || useSaved ? '' : wifiPassword.value,
    ...(!ap && useKeychain.checked ? { useKeychainPassword: true } : {}),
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

confirmPublisher?.addEventListener('click', async () => {
  const { pendingPublisher: address, generation } = latest?.connection || {}
  if (!address || confirmingPublisher || !connected) return
  confirmingPublisher = true
  permissions()
  try { await localPost('confirm-publisher', {address, generation}) }
  catch { wizardNotice.textContent = '推流来源确认失败，请重新核对。' }
  finally { confirmingPublisher = false; permissions(); void syncState() }
})

byId('stream-stop').addEventListener('click', async () => {
  if (byId('stream-stop').disabled) return
  try { await localPost('stop', {}); notice.textContent = '停播流程已结束，请核对机身直播状态。' }
  catch { notice.textContent = '断开停播未确认，请检查机身。' }
  finally { void syncState() }
})

async function send(action) {
  if (!latest) return
  try {
    const result = await fetch('api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
      body: JSON.stringify({ action, epoch: latest.epoch }),
    })
    if (!result.ok) throw new Error()
    if (action === 'emergencyStop') notice.textContent = '已提交急停，请确认机身状态。'
  } catch {
    notice.textContent = action === 'emergencyStop' ? '急停未确认，请检查机身。' : '操作未确认，请检查会话状态。'
  }
  finally { if (action === 'emergencyStop') void syncState() }
}

let steering = null, suppressClickUntil = 0
let joystick = null
function sendJoystickVector(x, y) {
  if (!latest) return
  void fetch('api/device-control', {
    method: 'POST', cache: 'no-store', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-OpenPocket-Action': '1' },
    body: JSON.stringify({ epoch: latest.epoch, scope: 'gimbal', joystick: { x, y } }),
  }).catch(() => {})
}
function updateJoystickThumb(dx, dy, mag) {
  if (joystickThumb?.style) joystickThumb.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`
  if (joystickReadout) {
    joystickReadout.textContent = mag > 0.08
      ? `转向 ${Math.round(mag * 100)}% (${desiredCurve === 'progressive' ? '渐进' : '线性'})`
      : '中心拖拽转向 · 外圈点按微调 / 长按连转'
  }
}
function endJoystick(notifyServer = true) {
  if (!joystick) return
  const current = joystick
  joystick = null
  clearInterval(current.keepalive)
  if (joystickPad?.dataset) joystickPad.dataset.dragging = 'false'
  updateJoystickThumb(0, 0, 0)
  if (notifyServer && current.sentMotion) {
    sendJoystickVector(0, 0)
    void send('steerStop')
  }
}
function computeJoystickFromEvent(event) {
  const rect = joystickPad?.getBoundingClientRect?.()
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
  if ((event.button !== 0 && event.pointerType === 'mouse') || !connected || !latest?.interactive) return
  event.preventDefault()
  endSteering(true)
  endJoystick(false)
  try { joystickPad.setPointerCapture?.(event.pointerId) } catch {}
  if (joystickPad.dataset) joystickPad.dataset.dragging = 'true'
  const vec = computeJoystickFromEvent(event)
  const session = {
    pointerId: event.pointerId, x: vec.x, y: vec.y, mag: vec.mag,
    lastSentAt: 0, sentMotion: false, keepalive: 0,
  }
  joystick = session
  updateJoystickThumb(vec.dx, vec.dy, vec.mag)
  if (vec.mag >= 0.1) {
    session.sentMotion = true
    session.lastSentAt = performance.now()
    sendJoystickVector(vec.x, vec.y)
  }
  session.keepalive = setInterval(() => {
    if (joystick !== session || !connected || !latest?.interactive) { endJoystick(true); return }
    if (session.mag >= 0.1) {
      session.sentMotion = true
      sendJoystickVector(session.x, session.y)
    }
  }, 200)
})
joystickPad?.addEventListener('pointermove', event => {
  if (!joystick || event.pointerId !== joystick.pointerId) return
  event.preventDefault()
  const vec = computeJoystickFromEvent(event)
  joystick.x = vec.x; joystick.y = vec.y; joystick.mag = vec.mag
  updateJoystickThumb(vec.dx, vec.dy, vec.mag)
  const now = performance.now()
  if (vec.mag < 0.1) {
    if (joystick.sentMotion) {
      joystick.sentMotion = false
      joystick.lastSentAt = now
      sendJoystickVector(0, 0)
    }
  } else if (now - joystick.lastSentAt >= 100) {
    joystick.sentMotion = true
    joystick.lastSentAt = now
    sendJoystickVector(vec.x, vec.y)
  }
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
    setCtrlStatus('正在连续转向…（松开即停）', true)
    void send(steerAction)
    session.keepalive = setInterval(() => {
      if (steering !== session || button.disabled) { endSteering(true); return }
      void send(steerAction)
    }, 200)
  }, 180)
})

for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  main.addEventListener(ev, () => { endSteering(true); endJoystick(true) })
}
if (typeof window !== 'undefined') window.addEventListener?.('blur', () => { endSteering(true); endJoystick(true) })
document.addEventListener?.('visibilitychange', () => {
  if (document.hidden) { endSteering(true); endJoystick(true) }
})

async function sendDeviceControl(payload, summaryLabel) {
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
    const reply = await localPost('device-control', { epoch, ...payload })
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
    } else if (missed) {
      const failed = missed.slice('sync_failed='.length).split(',').map(k => paramLabels[k] || '音频参数')
      setCtrlStatus('部分读取失败 ' + failed.join('、'), true)
    } else if (payload.syncParams) {
      setCtrlStatus('已读取机身参数', true)
    } else {
      setCtrlStatus('已应用 ' + (applied.join(', ') || summaryLabel), true)
    }
    if (notice.textContent && !trackArmed) notice.textContent = ''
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
  void sendDeviceControl({ scope: 'camera', ev: Number(event.target.value) }, 'EV 补偿')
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
  void sendDeviceControl({ scope: 'camera', whiteBalance: raw === 'auto' ? 'auto' : Number(raw) }, '白平衡')
})
byId('ctrl-anti-flicker')?.addEventListener('change', event => {
  void sendDeviceControl({ scope: 'camera', antiFlicker: event.target.value }, '抗频闪')
})
byId('ctrl-color')?.addEventListener('change', event => {
  void sendDeviceControl({ scope: 'camera', color: event.target.value }, '色彩配置')
})
byId('ctrl-countdown')?.addEventListener('change', event => {
  void sendDeviceControl({ scope: 'camera', photoCountdown: Number(event.target.value) }, '拍照倒计时')
})
byId('resolution')?.addEventListener('change', event => {
  const res = event.target?.value
  const br = byId('stream-bitrate')
  if (!br) return
  if (res === '480p') br.value = '1500'
  else if (res === '720p') br.value = '3000'
  else if (res === '1080p') br.value = '4000'
})
byId('ctrl-follow-speed')?.addEventListener('change', event => {
  void sendDeviceControl({ scope: 'gimbal', speed: event.target.value }, '跟随速度')
})
micSource?.addEventListener('change', event => {
  const val = event.target?.value
  if (!['camera_mic', 'user_mic', 'both'].includes(val)) return
  const action = val === 'user_mic' ? 'inputUser' : val === 'both' ? 'inputBoth' : 'inputCamera'
  const label = val === 'user_mic' ? '本机/耳机麦' : val === 'both' ? '双路并行' : 'Pocket 3 麦'
  setCtrlStatus('请求切换至' + label, false)
  void send(action).finally(syncState)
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
presetPatrol?.addEventListener('click', () => {
  if (presetPatrol.disabled) return
  const slots = (latest?.telemetry?.device?.presets || []).filter(s => ['A', 'B', 'C'].includes(s))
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
  if (!connected || !latest?.interactive || privacyBusy) return
  const currentPaused = latest?.view?.privacyPaused === true
  const nextPaused = typeof forcePaused === 'boolean' ? forcePaused : !currentPaused
  if (!nextPaused && latest.audience === 'debug') return
  if (nextPaused) { endSteering(false); endJoystick(false) }
  void sendDeviceControl({ scope: 'privacy', paused: nextPaused }, nextPaused ? '宿主隐私暂停' : '恢复宿主音视频')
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
  trackDrag = null
  if (previewFrame?.dataset) previewFrame.dataset.trackArmed = String(trackArmed)
  if (trackBoxDraft) trackBoxDraft.hidden = true
  renderTrackingOverlay()
  permissions()
  notice.textContent = trackArmed ? '请在取景画面上拖拽框选或点击目标，触发 Pocket 3 原生智能跟随。' : ''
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
  if (!trackArmed || event.button !== 0 || deviceCtrlBusy) return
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
    const action = presetBtn.dataset.presetAction, slot = presetBtn.dataset.presetSlot
    void sendDeviceControl({ scope: 'gimbal', preset: { action, slot } }, `机位 ${slot}`)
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
  window.addEventListener('message', ev => {
    if (!ev?.data || ev.data.type !== 'openpocket:nativePreview') return
    try {
      const originHost = ev.origin ? new URL(ev.origin).hostname : ''
      if (originHost && originHost !== '127.0.0.1' && originHost !== 'localhost') return
    } catch { return }
    const frameEl = byId('preview-frame')
    if (frameEl) frameEl.hidden = ev.data.active === true
  })
}

renderRateControls(desiredRateDps, true)
renderCurveControls(desiredCurve)
permissions()
const stream = new EventSource('api/events')
stream.addEventListener('view', event => {
  if (!connected) notice.textContent = ''
  connected = true
  render(JSON.parse(event.data))
})
stream.onerror = () => {
  connected = false
  permissions()
  notice.textContent = '正在重新连接控制台面板…'
}
