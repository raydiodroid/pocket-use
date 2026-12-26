# OpenPocket 架构与宿主契约

OpenPocket 以跨平台纯 TypeScript / ESM 插件 [`dsh-openpocket`](../dsh-openpocket/README.md) 为核心（运行时零第三方依赖、零桌面 `.node` 扩展），让一个持续的 DeepSeek Harness（DSH）主会话或标准 stdio MCP 客户端独立接入 DJI Osmo Pocket 3 的画面、48 kHz 机身麦、三轴云台、相机控参与 ActiveTrack 6.0，底层由薄原生硬件桥（Apple Swift / Windows C++17 / WinRT / Media Foundation / Android 契约）处理受限 OS I/O。当前平台验收状态见[当前状态](STATUS.md)。

## 职责边界与装配

- **Pocket 3**：提供现场音视频、云台运动、姿态与状态遥测（`04/05`、`0D/02`、`02/80`、`02/DC`、`02/89`）及白名单相机控制；不包含机身自定义屏显或扬声器下行（见[硬件边界报告](research/USB_AND_DISPLAY_BOUNDARY.md)）。
- **原生硬件桥（`bridges/`）**：仅处理 BLE GATT、本地 RTMP/AP 媒体接收与解码、USB Webcam 采集与受限控制、STA UDP:9004 单播控制、本机音频输入输出、系统钥匙串/凭据存储与网络接口查询。
- **跨平台插件（`dsh-openpocket/`）**：负责 DUML 编解码与命令白名单、配对/起停播与受控 STA 重连状态机、云台安全限位与转稳校验、16×9 亮度差分、多路语音管线、15 个 AI 工具、MCP Server、Web 工作台及隐私暂停。
- **DSH 宿主与生态**：持有会话、人格、长期记忆、模型路由与外部工具。

`dsh-openpocket/package.json` 声明 ESM 入口与 `dsh.bundle.patch`。`cordis.patch.yml` 用 `insert` 加载模块，`apply(ctx)` 通过 `ctx.tools.register` 注册 15 个工具。默认 `sessionScope: shared` 向同宿主多个会话共享设备（设为 `bound` 时仅限绑定主会话）。版本来自 `package.json`，`buildId` 由 `build.mjs` 根据交付内容稳定计算并写入 `lib/release.js`。

## 插件分层（无环单向依赖）

`dsh-openpocket/src/` 按自底向上分层，静态与类型依赖均无环；所有操作系统相关代码隔离在 `dsh-openpocket/native/`，由 `capabilities.test.mjs` 强制校验。

| 层次 | 模块 | 职责 |
|---|---|---|
| 入口与工具面 | [index.ts](../dsh-openpocket/src/index.ts)、[agent-tools.ts](../dsh-openpocket/src/agent-tools.ts)、[mcp.ts](../dsh-openpocket/src/mcp.ts)、[types.ts](../dsh-openpocket/src/types.ts) | Cordis 插件入口与公开导出、15 个 AI 工具 schema 与系统提示词、零依赖 stdio MCP Server、共享领域类型。 |
| 宿主与会话 | [host.ts](../dsh-openpocket/src/host.ts)、[cordis-session.ts](../dsh-openpocket/src/cordis-session.ts)、[runtime.ts](../dsh-openpocket/src/runtime.ts)、[pocket-session.ts](../dsh-openpocket/src/pocket-session.ts) | `ctx.openpocket` 宿主服务、DSH 主会话唤醒与静默回收、媒体/语音/主动观察装配、设备会话与云台运动控制引擎。 |
| 协议与感知 | [duml.ts](../dsh-openpocket/src/duml.ts)、[commands.ts](../dsh-openpocket/src/commands.ts)、[telemetry.ts](../dsh-openpocket/src/telemetry.ts)、[gimbal.ts](../dsh-openpocket/src/gimbal.ts)、[datalink.ts](../dsh-openpocket/src/datalink.ts)、[livestream.ts](../dsh-openpocket/src/livestream.ts)、[stream-config.ts](../dsh-openpocket/src/stream-config.ts)、[observation.ts](../dsh-openpocket/src/observation.ts)、[vision.ts](../dsh-openpocket/src/vision.ts)、[speech.ts](../dsh-openpocket/src/speech.ts) | DUML 编解码与白名单注册表、遥测与参数回读解析、云台数学与限位证人、STA Datalink、BLE 起停播状态机、纯推流配置校验、16×9 差分、选帧与多路语音管线。 |
| 控制台与工作台 | [pocket-command.ts](../dsh-openpocket/src/pocket-command.ts)、[console.ts](../dsh-openpocket/src/console.ts)、[sidebar-rpc.ts](../dsh-openpocket/src/sidebar-rpc.ts)、[client.ts](../dsh-openpocket/src/client.ts)、[ui-server.ts](../dsh-openpocket/src/ui-server.ts)、[panel-types.ts](../dsh-openpocket/src/panel-types.ts)、[panel-project.ts](../dsh-openpocket/src/panel-project.ts)、[panel-validate.ts](../dsh-openpocket/src/panel-validate.ts)、[capabilities.ts](../dsh-openpocket/src/capabilities.ts) | `/pocket` 命令与 DSH 侧栏中继、统一发现/连接/清理控制器、HTTP/SSE/MJPEG 工作台服务、字段投影、参数校验与按能力/身份鉴权。 |
| 硬件端口与桥接 | [bridge.ts](../dsh-openpocket/src/bridge.ts)、[webcam.ts](../dsh-openpocket/src/webcam.ts)、[platform.ts](../dsh-openpocket/src/platform.ts)、[platform-config.ts](../dsh-openpocket/src/platform-config.ts)、[native-port.ts](../dsh-openpocket/src/native-port.ts)、[native-wire.ts](../dsh-openpocket/src/native-wire.ts)、[edge-policy.ts](../dsh-openpocket/src/edge-policy.ts)、[desktop-bridge.ts](../dsh-openpocket/src/desktop-bridge.ts)、[remote-bridge.ts](../dsh-openpocket/src/remote-bridge.ts) | 五原语端口契约、OS 适配器选择、原生线协议与二进制编解码、端侧命令白名单、本地/嵌入/WSS 桥接封装。 |
| 本机 OS 适配 | `native/apple-*.mjs`、`native/windows.mjs`、`native/{binary-resolver,interfaces,local-streams,panel-assets,photo,preset-store,saved-wifi-store,sd-media-ftp,tls-websocket,webcam}.mjs` | 动态加载的 Apple/Windows 进程管理、私有管道、局域网接口、只读回环流、系统凭据与 TLS WebSocket。 |

控制台由 `ConsoleIO` 提供网卡、机位存储、只读 FTP 与照片缩放。工具只在已验证的会话内获得读卡能力，配对侧栏不能授予它。STA 的 L1 只替换失效控制通道，保持视频接收。L2 必须先释放原会话，再按显式授权检查 Wi-Fi 和设备标识。两级恢复均不重放云台动作。

## 五个硬件原语

所有订阅接口必须支持退订；每次重连生成新的 `epoch`；同一代内姿态、帧抵达、系统出声和用户操作使用同一宿主单调时钟（ms），禁止跨代执行旧请求。完整类型见 [bridge.ts](../dsh-openpocket/src/bridge.ts)。

1. **`ble`**：`scan` 仅提供候选，`connect` 仅连操作者所选设备；订阅 `FFF4` 与支持通知的 `FFF5`，按通道重组分片；起播时显式 `armNotifications`；`writeFFF5` 仅接收白名单校验过的帧并检查取消与长度。
2. **`rtmp`**：`listen` 在指定私有 IPv4/1935 就绪后返回，发布者上线后上报 `streaming`；输出低频 JPEG、16×9 亮度网格、PTS、到达时间、保守最早采集下界，以及带 `camera_mic` 标签的 48 kHz PCM（拥塞丢旧帧，音频保序报缺口）。可选 `openStaControl` 提供同发布者的 UDP:9004 单播，TS 侧完成 Datalink 握手与 `PP-101` 型号校验。
   可选的 `ap.open(signal, peer)` 提供直连 UDP 9004。相机热点固定使用 `192.168.2.1`，USB 文件传输固定使用 `192.168.42.2`。USB 文件传输仅建立控制链路，状态中的 `rtmp` 保持 `stopped`。
   桌面 `ConsoleIO.openWebcam` 是独立的采集入口。只有本机面板能启动。助手通过私有标准管道传输经校验的配置、JPEG、亮度网格和可选机身麦 PCM。原生桥在恢复时检查采集时间，插件按代号隔离样本。隐私暂停立即撤销所有媒体接收端，恢复必须等助手确认。会话按 `webcam` 是否存在识别实时画面，`rtmp` 保持 `stopped`。控制仅接受已报告的 UVC 绝对目标。基础取景不创建 BLE、UDP 或 FTP 连接。

   插件为采集子进程设置 `OPENPOCKET_WEBCAM_READBACK=1` 才请求扩展握手，旧客户端仍收到原格式。`readback=true` 表示助手支持同机 UVC 查询。原生管道的 `read` 逐轴读取，只返回已声明轴的完整结果，水平和俯仰为角秒，横滚为度，变焦为百分比。插件将位置转换为角度供本机会话展示。步进和会话机位都在插件内解析成单个绝对目标，硬件写入串行执行。读回失败或不匹配时长按停止追加，不自动重发。调整期间清除取图与比较缓存，保留工作台预览。

   可选的 `webcamTelemetry` 仅限本机。用户须从本次扫描中选出一台 Pocket 3。独立的 macOS 助手只允许连接所选设备和断开，不接受应用层写入、配对、配网或媒体指令。[通知接收器](../dsh-openpocket/src/webcam-ble.ts)与[遥测处理](../dsh-openpocket/src/webcam-telemetry.ts)独立于直播命令会话。分别重组 FFF4 和 FFF5 的 DUML 帧，按序检查姿态。连续三次航向与负水平、俯仰与 USB 读回的偏差均不超过 2° 时，仅向本机视图提供读数。相近姿态不能证明唯一身份。遥测不进入命令应答、运动判定或自动控制。隐私暂停和会话结束时释放连接，恢复时等待新读回。
3. **`audioOut`**：`play` 流式写入单声道 PCM S16LE，回报实际出声/停声时刻与输出路由，保护窗依赖设备实际播放事件；`stop` 清空当前与排队输出。
4. **`display`**：`update` 推送 `ViewState` 快照，`onAction` 返回用户操作；实时预览与低频模型取帧独立消费。
5. **`lifecycle`**：`now` 提供 `epoch` 与单调时间；上报前后台、链路、热状态、内存压力、媒体缺口与音频路由；`openUserMic` 仅在显式选择时采集 `user_mic`。断链/后台/过热时撤销本代动作与播音，恢复须新建 `epoch`。

**平台实现**：
- **macOS**：[bridges/apple/](../bridges/apple/) + [bridges/apple/macos/](../bridges/apple/macos/) 编译 `openpocket-mac`，通过私有管道连接 CoreBluetooth、VideoToolbox、AudioToolbox、钥匙串与 CoreWLAN（AP 自动切网退出时尝试恢复原网）。
- **iOS**：Fish Pocket 内嵌 [bridges/apple/](../bridges/apple/) + 静态 N-API 绑定，使用私有 socketpair；详见 [iOS 集成指南](platforms/ios.md)。
- **Windows**：自包含在 [bridges/windows/](../bridges/windows/)，默认使用单个 `openpocket-win.exe`（WinRT GATT、Media Foundation、WIC、Winsock2 和 WinMM），兼容旧版 Python/FFmpeg 桥。支持 STA 模式，可选保存单条凭据到 Windows 凭据管理器。详见 [Windows 桥说明](../bridges/windows/README.md)。自定义宿主还可通过 `createWindowsHostBridge` 注入 `winrtGatt`/`localRtmp`/`wasapi`。
- **Android**：DSH Go 复用同一 ESM 与 `createDesktopBridge` / `connectEmbeddedBridge`，见 [Android 桥接契约](platforms/android.md)。

## 原生管道与可选 WSS 远程桥

每次操作员确认对应一次 `epoch`。本地固定通道采用 UTF-8 NDJSON，远程通道每条 WSS 文本消息传有界包络（单条上限 2 MiB，二进制字段有上限 Base64）。握手与消息定义在 [native-port.ts](../dsh-openpocket/src/native-port.ts) 与 [native-wire.ts](../dsh-openpocket/src/native-wire.ts)：

- **认证与时钟窗口**：首包 `auth` 携带会话令牌；`ready` 返回 `epoch`、端侧单调时间 `atMs`、绝对有效期 `expires`（Apple 控制通道还核验 `motionPolicy: 2`）；`clockProbe` 通过一次无硬件副作用的 `ping`/`pong` 收敛单调时钟因果上下界。
- **调用、取消与白名单**：`call` 带递增不复用 `id`/`method`/`args`/`expires`，`reply`/`cancel` 按 `id` 匹配；`stop` 同步中止在途操作并关闭本代。服务端先经 [edge-policy.ts](../dsh-openpocket/src/edge-policy.ts) 白名单校验，Swift 侧在 Apple 桥中独立复核。
- **可选 WSS 部署**：默认不监听。端侧通过 `mountRemoteBridge(httpsServer, path, selection, acquireEdge)` 挂载到已有 HTTPS Server，客户端用 `connectRemoteBridge(wssUrl, selection, signal)` 连接，两端经 `resolveCredential(credentialRef)` 取 Bearer 令牌，每个 `Edge` 独占设备并在断开后释放。反向连入时 `acceptRemoteBridge` 要求 `authenticatePeer(wire, deviceId, signal)` 验证客户端证书或一次性配对证明后才读取凭据。未标定延迟时清除帧采集下界。
- **配对侧栏**：通过 `remoteWebUiPairing` 鉴权；配对端可操作相机，但无权读取系统 Wi-Fi、管理本机只读流、签发调试租约或切网。

## 设备会话、主动观察与语音边界

- **起停播与运动安全**：BLE 起播按 `07/45` 配对、`07/46` 审批、`02/E1` 进直播、`07/47` 入网、`08/78` 推流配置、`02/8E` 起播推进，并在同 `epoch` 同时收到新 JPEG 与机身 PCM 后挂载工具；停播先禁写、关闭宿主媒体分发再发 `02/8E` 与 `02/E1`。DUML 严格按白名单编解码（详见[命令表](research/DUML_COMMAND_TABLE.md)）；`pocket_move_gimbal` 执行并发单写者、限位双层保护、延迟上界校验与转稳取帧。
- **主动观察与静默回收**：[observation.ts](../dsh-openpocket/src/observation.ts) 计算 `16×9` 零均值亮度差分（默认阈值 `0.12`、冷却 `4 s`、每分钟上限 `6` 次、单次唤醒最多自主转头 `3` 次），云台运动期间屏蔽整幅变化并在转稳后重设基线；模型返回 `NO_OP` 时由 [cordis-session.ts](../dsh-openpocket/src/cordis-session.ts) 在 DSH 中折叠为 tombstone，不新建可见回复。纯文本主模型可配置独立 VL endpoint 转述新帧。
- **多路语音与外放回声保护**：插件不内置 STT/TTS，通过 `ctx.openpocket` 与 `openpocket/audio-input` / `openpocket/audio-output` 事件对接外部服务，并提供可选的 [OpenAI 兼容适配](../dsh-openpocket/src/providers/openai-compat.ts)。`camera_mic` 与 `user_mic` 独立 VAD/排队；外放启用「实际播音时长 + 实测 RTMP 往返延迟及抖动」保护窗与文本自回声过滤，耳机路由支持自然打断。
- **工作台与隐私**：[web/index.html](../dsh-openpocket/web/index.html) 经 [ui-server.ts](../dsh-openpocket/src/ui-server.ts) 提供持续 MJPEG `/api/preview-stream` 与 SSE 状态同步。隐私暂停立即丢弃排队媒体并断开预览流（不影响机身 SD 卡录卡）；工具仅可恢复同会话发起的暂停，手动暂停须在面板恢复。本机调试入口默认关闭，开启后签发 `0600` 权限、30 分钟自动撤销的回环租约。
