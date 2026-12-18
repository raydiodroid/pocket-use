# dsh-openpocket 插件与宿主契约

一个持续的 DSH 主会话使用 Pocket 3 的镜头、机身麦和云台。用户开启观察后，视野变化可以独立唤醒该会话、转头取一张有时间证据的新图，再由同一会话决定是否开口。人格、记忆、模型选择和会话归 DSH。iOS 方案将 DSH 与插件嵌入侧载的 Fish Pocket，桌面和移动端复用同一份 ESM。当前 1.0.0 为本地候选版，平台实现与现场验证进度见[当前状态](STATUS.md)。完整产品目标见[定案](GOALS.md)。

## 装配与责任

`dsh-openpocket/package.json` 声明 ESM 入口和 `dsh.bundle.patch`。`cordis.patch.yml` 用 `insert` 加载模块，`apply(ctx)` 通过 `ctx.tools.register` 注册 12 个工具。未挂载设备会话时，状态工具给出离线、未知字段为 null。发行配置 `sessionScope: shared` 向同一宿主的多个会话共享设备；配置为 `bound` 时，仅绑定的主会话可以使用。断开或卸载会撤销该连接代。使用宿主传入的 `exec.signal` 贯穿取帧、动作、等待和模型调用。

[host.ts](../dsh-openpocket/src/host.ts) 提供 Cordis 服务 `ctx.openpocket`。平台注入 `ctx.openpocketPlatform`（硬件桥、模型图像能力、凭据解析、可选拼图和图片读取）。`start` 在指定主会话上连接所选设备，先监听本地 RTMP，再执行 BLE 起播。收到起播应答后，须在同一个 epoch 同时见到新 JPEG 和机身 PCM 才挂载工具。`attach` 供已经独立确认双轨的宿主移交现有连接。两个入口都需要 `execute` 与 `confirmRisk`。单宿主一次绑定一个主会话。默认音源为 camera_mic，主动观察由操作者开启。`stop` 先取消本地工作，再尝试确认设备停播并释放链路。

插件无需第三方 npm 运行时依赖或桌面 `.node` 扩展。Node.js 22.13+ 使用内置类型剥离构建，安装或侧载时加载预构建 ESM。插件的 `version` 来自 [package.json](../dsh-openpocket/package.json)。主入口和 `dsh-openpocket/release` 导出同一组 `version` 与 `buildId`。本机工作台及获授权的调试视图可读取它们，公开与配对视图不返回这组字段。插件与原生桥分别校验，详见[复现与校验](OPENPOCKET_DELIVERY.md#复现与校验)。

## 共用流程与平台适配

| 层次 | 负责的行为 |
|---|---|
| [pocket-command.ts](../dsh-openpocket/src/pocket-command.ts) | 注册 DSH 命令与侧栏路由，解析主会话能力，管理面板打开、转交和释放。 |
| [console.ts](../dsh-openpocket/src/console.ts) | 统一处理发现、选机、连接代、取消、起播成功后保存凭据、本机流暂停及断开清理。独立控制台与 DSH 侧栏使用同一流程。 |
| [host.ts](../dsh-openpocket/src/host.ts)、[runtime.ts](../dsh-openpocket/src/runtime.ts)、[pocket-session.ts](../dsh-openpocket/src/pocket-session.ts) | 绑定设备和 DSH 会话，执行隐私暂停与恢复、媒体分发、动作和观察规则。控制命令和参数校验在共用插件内实现。 |
| [platform-config.ts](../dsh-openpocket/src/platform-config.ts)、[platform.ts](../dsh-openpocket/src/platform.ts) | 校验已有的 `helperPath` 与 `windowsPaths` 配置，选择 Apple 或 Windows 接口，提供发现与启动、网络列表、凭据存储、调试租约等能力。 |
| [capabilities.ts](../dsh-openpocket/src/capabilities.ts)、[ui-server.ts](../dsh-openpocket/src/ui-server.ts) | 根据本机适配器声明、实际接口和访问身份决定可见功能，并在服务端检查请求。配对面板无权读取或保存宿主凭据、切换本机网络或开启本机调试。 |

新平台实现通过适配器接入共用流程。缺少桥接组件时仍可打开桌面面板并查看配置提示，扫描与连接保持关闭。在 Windows 上必须指定 Python、工作脚本、WinRT 助手和 FFmpeg 的本机绝对路径。

## 五个硬件原语

所有返回订阅的接口都必须支持退订。每次相机/发布源重连生成新的 epoch。同一代内姿态、帧抵达、系统实际出声和用户操作的时间采用同一宿主单调时钟（毫秒），禁止跨代执行旧请求。完整类型见[bridge.ts](../dsh-openpocket/src/bridge.ts)。

1. **ble**。scan 提供候选标识，connect 仅连接操作者选择的设备；订阅 FFF4 和支持通知的 FFF5，并保留通道标记，各自重组分片。起播会话按协议显式 armNotifications，等待 GATT 确认；writeFFF5 接收已经白名单验证的帧，并检查取消和可写长度。设备选择、订阅和真实控制分开授权。已建立直播的被动遥测探测先监听，避免重复 arming。
2. **rtmp**。listen 只在指定私有地址/端口已可接受发布时返回；发布者上线后才报告 streaming。宿主接收 H.264/AAC，实时预览由 previewId 引用，同步输出低频 JPEG、固定网格亮度、媒体 PTS、到达时刻、保守的最早采集时间，以及带 camera_mic 标签的 48 kHz PCM（或明确标注的 16 kHz 重采样）。堵塞时丢旧视频，音频按序交付并报告缺口。可选 openStaControl 提供同一发布者的 UDP:9004 单播数据报；选择该路后，TS 侧须完成 Datalink 会话、型号确认和相同的动作安全检查。插件用 controlRoute 选择 ble 或 sta。STA 必须匹配本次握手和 PP-101 型号应答；两路共用姿态、限位、转稳和转后帧检查。
3. **audioOut**。play 接受话语 ID、流式单声道 PCM S16LE、采样率和取消信号。宿主上报实际出声/停声时刻、输出路由与同一 ID；play 在播完或停止后才完成。stop 清空当前及排队输出。保护窗依赖设备实际播放事件。
4. **display**。update 接收 ViewState 快照，onAction 返回用户操作。表情、卡片和预览都使用宿主管理的资源引用。A/B 切换不重建媒体或 DSH 会话；低频模型选帧和实时预览独立消费。
5. **lifecycle**。now 给出 epoch 和单调时间；提供前后台、链路、热状态、内存压力、媒体缺口、系统音频路由。openUserMic 仅在用户选择对应模式时打开本机/耳机输入并赋予 user_mic 标签。断链、进入后台、严重过热或内存压力时撤销订阅、取消未完成回合、动作和播音；恢复须新建会话代并重新建立媒体与姿态基线。

**各平台绑定**

- macOS 通过独立 Swift 助手接入 CoreBluetooth、系统媒体框架和钥匙串。用户选择相机 AP 自动切网时，助手使用 CoreWLAN，并在退出时尝试恢复原网络。
- iOS 由 Fish Pocket 内嵌 Swift 代码提供 CoreBluetooth、热点接口本地 RTMP、系统解码和音频会话。App 负责界面、原生取景和生命周期。热点由用户手动开启。
- Windows 通过 WinRT GATT、Python 工作进程、FFmpeg 和 WinMM 接入设备。连接使用 STA。本机网络选择器只取已保存的网络名称与当前连接状态。用户主动记住的本次凭据由独立的 Windows 凭据管理器条目保存。
- Android DSH Go 已定义桥接契约。宿主还需实现 BluetoothGatt、RTMP、系统编解码、音频焦点与前台生命周期，并进行设备验收。

**可选远程模式**。桥代理仍在持有相机的端侧。建议包络包含 version、epoch、requestId、primitive、method、deadline 和有界二进制附件；应答回相同 requestId，事件带 source、seq、PTS 和单调时间。WSS 加鉴权令牌，或在已鉴权的私有覆盖网内使用加密连接；令牌由宿主管理。授权按设备、会话和动作区分，重复/过期运动请求拒绝；取消与急停走高优先级通道。断连清队列，不重放写操作。用代理端时间戳建立同代顺序，未经校准的异机接收时间无法证明转后采集。远程适配是可选部署，随身首版不要求服务器。

## 设备会话与核心工具调用

完整工具列表见[插件说明](../dsh-openpocket/README.md)。下文说明取帧、运动和状态查询的实现。

配对/开播的生产状态机依次为选定设备、订阅就绪、唤醒注册、07/45、按机身审批请求的序号回复 07/46、02/E1 进入直播、07/47 入网、08/78 配置分辨率、帧率和码率、02/8E 起播、接收双轨。停止时先禁后续动作，再执行 02/8E 停播与 02/E1 退出。对有应答的步骤检查端点、命令、序号、CRC、有效载荷和时限。唤醒与注册沿用 Gate 控制器的单向发送，无法据此判定起播。超时标为状态不确定，等待人工检查或新的明确授权。[livestream.ts](../dsh-openpocket/src/livestream.ts) 与 [datalink.ts](../dsh-openpocket/src/datalink.ts) 已接入生产包。离线测试直接调用 [Gate 0 控制器](../tools/gate_0_1.py) 和 [UDP 参考实现](../tools/udp_datalink.py) 生成逐字节向量，覆盖配对、两档起播、停播、握手、ACK 及控制数据报。采集停止、应用撤销动作、设备确认停播、电机实际制动需分别报告。

- **pocket_look** 选择稳定图或近期变化帧（最多八帧）。selectVisionFrames 按 epoch、PTS、有效年龄和采集下界筛选/去重；Services.image 由宿主组合带时间戳的拼图、登记 DSH JPEG 附件。工具返回可渲染的附件和证据时间。
- **pocket_move_gimbal** 支持三种互斥模式：① 相对三轴增量（工具包络 yaw ±240°、pitch ±120°、roll ±45°；单帧 `04/14` 硬限 ±45° yaw、±30° pitch/roll 并随 5–120°/s 自动分段，Roll 非零时 `flags=0`、为零时 `flags=4`）；② 相对手柄绝对目标角（yaw `[-235,58]`、pitch `[-70,120]`、roll `[-45,45]`）；③ 定时角速度扫拍（`04/0C`，按实机 21.6 线单位/`°/s` 1:1 标定，合成向量 ≤120°/s、200–5000 ms，结束或中断必发零速制动）。并发单写者、最短 1 秒间隔；实时核查 `04/05` 姿态、`blocked` 与分轴限位（`yawLimit`/`pitchLimit`/`rollLimit`），触限即由机身与本地双层停转并返回结构化限位轴、角度与退出指引；最终返回转稳后的实拍 JPEG。
- **pocket_recenter** 支持 `center` / `selfie` / `pitch_and_yaw` / `pitch_only` / `roll_only` / `yaw_only`，编码为 `04/4C` 的 `FE 01/09/03/04/05/06`。分别核对对应轴的终点位移、匹配应答与转稳证据后返回确认状态。
- **pocket_status** 返回 BLE/RTMP、控制路径、声源、DSH 和模型链路、`04/05` 姿态、`limitAxes`、`gimbalLimits` 及已核实的电量/温度/过热信息。姿态过期会清空，设备未知数值使用 null。`canConfirmPostMotionFrame` 指示接收器能否验证转稳后的采集时刻。堵转锁定当前动作会话；触发单轴机械限位时终止本次越界动作并返回明确限位轴诊断，同时保留反方向退出、回中与取景能力。

DUML 编解码按 v1 10 位帧长、little-endian 序号、头 CRC8 初值 0x77 和帧 CRC16 初值 0x3692 实现。白名单登记地址、命令、访问等级和类型化载荷编码；Apple 在 Swift 层独立校验，Windows 两次复用 JS 指令规则并由工作进程校验传输条件。只读查询只解析固定字段，姿态解析限于合法 04/05 推送。模型仅见语义工具。扩展变焦、拍照等命令时，须逐条在命令表定位证据、增加编码与回应匹配，明确状态/授权/限位和回归向量；未知 handler、通用空载荷探测及任意原始写入均无法从工具入口调用。[命令表](DUML_COMMAND_TABLE.md)

## 主动观察与静默回收

`observation.ts` 维护门控和最近八张变化帧；`vision.ts` 选择时间合格的附件及模型分支；`runtime.ts` 连接媒体和 DSH。固定网格平均绝对亮度差除以 255 得变化分，默认阈值 0.12，相对上个入选基线比较，慢变化可累积。第一张建立基线。云台开始动作即屏蔽整幅变化并清缓冲；转稳后只接受可证明在其后采集的帧，重新建立基线。主动观察默认冷却 4 秒、每分钟最多 6 次，可设置静默时段/预算；每次并行只容一个主动回合。参数是工程初值，可依真实视野调节。

一次唤醒绑定一个 ticket 和同代 AbortSignal。每次唤醒最多自主转向三次。机位跳转、启动跟随和每轮巡航的每个航点分别计数，超限时在下一次运动写入前拒绝。重复启动守望不重置计数，面板手动操作独立于该预算。用户停看撤销当前唤醒，急停撤销整个设备会话。宿主必须把同一个唤醒信号传入该轮工具调用，不可在回合结束后另起异步运动。给模型的图来自当前变化窗口；原生视觉模型直接附图，纯文本主模型可由配置的独立 VL endpoint 使用 DSH 凭据引用先转述，未配置则界面提示切换模型。宿主用同一份新帧附件产生 visionText，工具保留原始帧证据，向文本主模型渲染该转述和时间信息。

`Services.wake` 返回 NO_OP 或主会话已生成的可见文本流。NO_OP 由 reclaim(count) 在 DSH 中替换为一个累积 tombstone，未选择说话时不新建可见聊天、不合成语音。可见回复复用同一字幕和 TTS 输出。[Cordis 会话适配](../dsh-openpocket/src/cordis-session.ts) 使用本机 DSH 0.2.3-alpha.2 的 agent 服务与事件契约，通过 followup 注入同一主会话，按消息 ID、回合、attempt 过滤可见文本增量。静默仅替换当前回合自己占用的连续 surface 节点；中途混入用户消息则保留原会话记录。内存测试覆盖冷恢复、静默折叠与取消，真实宿主装载及持久化待平台验收。使用了 see-now 的差分思想、eye 的环缓冲和 proactive 的静默回收模式。

## 语音、声源和显示

未配置语音提供方时，宿主仍可启动或接管会话，使用取景、控制与音频输入事件。启用转写和播报需单独配置提供方。麦克风采集中断后旧回调失效，重新选择输入可重开采集。

`speech.ts` 以带标签的 PCM 作为入口。camera_mic 为 Pocket AAC 解码主验收源，user_mic 为手机/耳机独立音轨；支持单选和并行。每路独立顺序、VAD、STT 片段与取消句柄，各路转写携 source 交给同一 DSH 主会话。初始 RMS 门槛 0.018，静音尾 450 ms，最长片段 15 秒。输入发生断层就取消该路片段；单路输入积压上限 32 块，待处理回合上限 4。宿主应限定并复用 PCM 块的时长。不同声源同时听到同一人时仍保留各自来源。

`SpeechConfig` 包含 provider、credentialRef、sttModel、ttsModel、voice；configuredSpeech 将配置交给宿主注册的工厂。[内置 OpenAI 兼容适配](../dsh-openpocket/src/providers/openai-compat.ts) 按声源流式接收 16/48 kHz PCM，VAD 段结束时封装 WAV 并调用 /audio/transcriptions。该 HTTP 接口每段返回最终转写。/audio/speech 响应以 PCM 分块播放，/chat/completions 接收选中 JPEG 的 data URL。每次请求即时解析凭据引用，取消和超时覆盖响应体。服务商需分别提供所选接口和模型。语音只提交最终转写与声源，DSH 决定回复、视觉使用和工具。仅对可见回复分句、清理 Markdown 与跨块代码围栏。字幕先更新，再由单写者播放 TTS 流。Cordis 广播 openpocket/audio-input（带 source/格式/时戳的 PCM）和 openpocket/audio-output（话语 ID、实际播放阶段/路由，或 PCM 块），订阅者按授权在内存消费。

外放的保护窗从实际开始出声起，到最后实际停声加上实测 RTMP 回返延迟及抖动；保护期持续接收画音，抑制 STT。保护期后用最近已播文本的归一化匹配再过滤残余自回声；手动打断停止播音。耳机路由下 user_mic 的新语音可自然打断。宿主在启动和每次路由变化时提供实际输出路由，声卡/热点/档位变化后重测延迟。无实测参数时先完成手册中的短音标定。

以下 A/B 布局是原生宿主可选的呈现方案。默认 Web 工作台提供取景与设备控制，表情、字幕、静音和停看等功能取决于宿主接入。Live2D 由独立插件提供。

形态 A 默认大屏展示 expressionImage/cardImage 与字幕，可折叠的 previewId 小窗，底部常驻急停、静音、停看、回中；右上角手动一键切 B。B 以同一实时取景为主，叠加字幕、BLE/RTMP/DSH/模型状态、声源与方向微调。两个视图共享 ViewState、订阅和会话。静音停止输出，停看撤销主动视觉；手动微调和回中走同一运动限位。急停先在本机撤销会话、采集及播放，并在控制链仍可用时调用经过授权的宿主停播回退。实际停播欠确认需提示操作者检查机身。

## 工作台与平台接入

[网页面板](../dsh-openpocket/web/index.html) 通过 [内存路由](../dsh-openpocket/src/ui-server.ts) 复用同一份 ViewState。可由宿主挂载 Request/Response 处理器，也可显式启用 127.0.0.1 上带临时私有路径的 HTTP/SSE。普通操作带连接代号，急停立即使排队中的旧操作失效。网页取景只保留最新的待发 JPEG 快照，最高每秒 30 帧。向下滚动时同一图像可移至右上角，不新增图像请求通道。关闭会话仍会禁止媒体访问，面板另外记录停播结果，以免把清理时的访问限制显示成隐私暂停。原生宿主可显示 previewId 对应的连续取景。面板的 480p、720p、1080p 选择用于下一次起播。工作台只显示 Pocket 3 机身麦电平。DSH 宿主可独立设置语音输入。切换布局和折叠小窗均保持当前会话。

离线测试覆盖共享协议、宿主、工具、语音/VL 和网页面板。现场需依次确认独立起播、直播态云台实转与 iPhone 热点/蜂窝热基线。回声窗口默认 2000 ms 加 300 ms 抖动，仅为初始配置，现场按实测更新。用于验证转稳后采集时间的延迟上界需要单独标定。

### 桥接与发布者

[desktop-bridge.ts](../dsh-openpocket/src/desktop-bridge.ts) 处理五原语的命令、媒体事件、背压、取消和释放。姿态包携带端侧单调时间，晚到的 04/05 不会延长其有效期。RTMP 接收器绑定指定私网地址，一代仅接收一个发布者。工作台的推流 IPv4 留空时，接收器按本次连接来源校验并回填地址。指定地址时只接受该来源。开启 STA 控制还须匹配本次发布者并核验 PP-101 型号。远程模块实现 WSS 两端，端侧仅接受已认证连接的白名单操作并核对设备和接收地址，急停使待处理操作失效。[桌面与远程](DESKTOP_DSH_BRIDGE.md) · [iOS 集成](IOS_FISH_POCKET_INTEGRATION.md) · [Android 接入](ANDROID_DSH_GO_BRIDGE.md)

### 启动与异常处理

当前分发件、三个门控和各平台的验收边界见[离线交付与现场入口](OPENPOCKET_DELIVERY.md)。启动时即接管急停与生命周期事件；起播应答丢失后会在仍有控制链时尝试停播退出。近期画面按变化阈值保留，宿主缺少拼图服务时发送有时间标记的多图附件。观察预算可以在 watchOptions 中设置。每个音源的实时输入队列与待转写的完整片段独立，每源最多保留两个待转写片段。外放被打断后继续处理实际停声事件。内置 STT 可按端点选择已知长度的逐段 WAV，或在采集期间上传分块 WAV 并解析 SSE 最终转写。

### 桌面接收与端侧时钟

macOS 的 Node 接收器验证发布者与本地地址，通过私有管道复用 Apple RTMP 解码。iOS 在同 App 接收，两者共享 mach_continuous_time 的时间域、双特征分帧、16×9 亮度与有界媒体队列。拥塞时保留最新视频，各音源丢块先报缺口。可选 WSS 在相机端校准采集下界，未校准时返回 null。远程设置仅传宿主 credentialRef 和解析函数。[配置与包络](DESKTOP_DSH_BRIDGE.md) · [Apple 独立自测](IOS_FISH_POCKET_INTEGRATION.md#在本地复核-swift-源码)
