# OpenPocket 当前状态

更新于 2026-12-16

## 1.0.0 本地候选版

当前版本尚未正式发布。插件、原生桥和两份校验清单均可在本地生成。版本号统一来自 [package.json](../dsh-openpocket/package.json)，本机工作台与诊断信息显示插件构建号。核对同版本的不同构建时，插件看 `release.json` 中的 `buildId`，原生桥看各自 ZIP 的完整 SHA-256。步骤见[复现与校验](OPENPOCKET_DELIVERY.md#复现与校验)。

DSH 启动、工作台、连接与断开流程已移入共用模块。本机桥、网络、凭据与音视频设备由平台适配器提供，面板和服务端按能力限制操作。旧的 Mac 入口保留兼容转接。职责划分见[插件与宿主契约](DSH_OPENPOCKET_ARCHITECTURE.md#共用流程与平台适配)。

### 12 月 16 日候选版修复、端到端实测延迟与升级范围

本轮涉及云台停止与位置确认（含开环多段移动相对容差修复）、隐私暂停、会话切换、MCP 退出、真实 DSH `cordis.patch.yml` 顶层列表解析与 Windows 持续收流。请同时更新插件和对应平台桥。Apple 需要重新编译，Windows 需完整替换桥源码包及其接收器（`desktop/windows/*.py` 与 `tools/gate0_rtmp_wire.py`）。新版插件在控制会话握手时检查 Apple 云台规则（`motionPolicy: 2`）和 Windows 媒体接口版本（`--private-media-v2`），不匹配时提示更新。

**真机端到端延迟实测（2026-12-16，Windows B550 + Pocket 3 `01.07.05.01`，5 GHz STA，RSSI `-41 dBm`）**：
使用本轮新版 Windows 桥（`win_media.py` `sourceAtMs` 建链收帧时间戳 + QPC 统一时基），对 `720p · 30 fps · 3 Mbps`（300 帧，实测 `31.6 fps`）与 `1080p · 30 fps · 4 Mbps`（299 帧，实测 `31.7 fps`）各执行 4 次往返 `±20° @ 90°/s` 云台阶跃（实测位移 `20.0–20.1°`，`lumaGrid` 静止噪声 `max 0.30`、运动峰值 `13.28–15.26`），同步验证了真实 `cordis.patch.yml` 自动解析：
- **720p · 30 fps · 3 Mbps**：起动视觉延迟至 TCP 收包 `sourceAtMs` 中位 `34 ms` / 最大 `48 ms`（至解码送达 `91 / 110 ms`）；停稳视觉延迟至 TCP 收包中位 `104 ms` / 最大 `112 ms`（至解码送达 `127 / 159 ms`）；FFmpeg 解码耗时 `p50 35.8 ms` / `p95 146.9 ms` / 突发最大 `468 ms`。
- **1080p · 30 fps · 4 Mbps**：起动视觉延迟至 TCP 收包中位 `53 ms` / 最大 `105 ms`（至解码送达 `78 / 137 ms`）；停稳视觉延迟至 TCP 收包中位 `125 ms` / 最大 `180 ms`（至解码送达 `165 / 244 ms`）；FFmpeg 解码耗时 `p50 48.4 ms` / `p95 227.1 ms` / 突发最大 `547 ms`。
- 据此在连接向导「高级选项」中为 `实测延迟上界（ms）` 预填保守实测值 **`600 ms`**（覆盖 1080p 稳态解码落稳 `> 2.4×` 余量及解码突发峰值；后端 API 省略 `maximumDelayMs` 时仍保持严格未标定拒动契约）。

其余本轮硬件行为（停止效果、暂停恢复、Apple 重编桥实机复验与 Windows 跨小时直播）仍需按[现场验收](OPENPOCKET_DELIVERY.md#验收顺序)复核。

### 12 月 15 日真机定位、连续速度转向、竖屏 1080p 与实时流修复（构建 `b871cd7e63ce3056aa25`）

已在 Windows x64（B550）对接真实 Pocket 3（固件 `01.07.05.01`、5 GHz STA 竖屏）完成端到端排查、修复与实机复验：

- **修复 Windows 竖屏 1080p 无法出图**：`win_media.py` 的 `-max_pixels` 由 `2073600` 放宽至 `2359296`（覆盖竖屏 `1080×1920` H.264 宏块对齐后的 `1088×1920`），`-probesize` 增至 `524288`，7 档实机 `1080p` 全部正常出图。
- **消除预览严重块状压缩与卡顿放大**：`win_media.py` 补全 MJPEG `-q:v 4`（真机实测 `blockAvg` 由 `30.7` 降至 `3.0–3.1`）、最长边等比 `720 px`（竖屏 `406×720`）、`select` 容差 `0.25` 与 RTMP `TCP_NODELAY`；面板新增原生持续 MJPEG 流 `/api/preview-stream`（背压丢旧帧、隐私暂停/停播立即断流并返回 `404`），将稳态 SSE 从 30 Hz 降至 ~7–8 Hz，真机 `720p` 静止 `30.5 fps` / 连续转向 `31.1 fps`，`1080p` 竖屏 `29.5 fps`。
- **手动摇杆与方向键长按切换为 `04/0C` 连续速度流**：实机验证 Pocket 3 `04/0C` 连续更新（60–80 ms）零 `0xD7 BUSY`、内置约 500 ms 固件自动停稳看门狗，5 种工作模式 Yaw/Pitch 符号矩阵与现有规则一致；结合实机约 `0.45×` 速度比例做 `1.8×` 补偿（仍严守 `[5, 90]°/s` 边界），实现 0 ms 即时反向与 0.0° 刹停残余。
- **逐档码率与弱网自适应真机实测**：`480p`（1–1.5 Mbps）、`720p`（2–6 Mbps）、`1080p`（4–6 Mbps，含 `25/30 fps`）均可稳跑满帧；`1080p ≥ 8 Mbps` 在当前 5 GHz 链路下实测上限约 `10.5 Mbps` 并出现机身掉帧（8/12/20 Mbps 分别实测 `26.5 / 24.6 / 15.0 fps`）；自适应模式在 5 s `1.5 Mbps` TCP 背压下先缓冲、满缓冲后主动丢帧，解除背压 1 s 内恢复目标码率与 30 fps。面板码率菜单据此精简为「自适应」+ `1 / 1.5 / 2 / 3 / 4 / 6 Mbps` 共 7 项（API 仍兼容 `1000–20000 kbps`）。
- **云台限位/软边界完整修复与全栈架构审计加固（构建 `2f432bb2020420663dfc`；基于真机预标定常数 `21.6`）**：
  - **修复 3 处限位上报缺陷并完善 `04/0C` 软边界提示**：修复 `runtime.ts` `manualJoystick` 缺失 `onEnd` 故障回调与同步抛出未发布 `gimbalNotice`、`panel.mjs` 丢弃摇杆非 2xx JSON 错误信息并用 `steerStop` 覆盖提示、以及 `gimbal.ts` `normalizeYawTravel` 跨过 `-180°` 到右限位 `-235°`（原始 `+125°`）的回绕判定错误（死区切分点 `+110°`，完整保留 `[-250°, +110°]`）；新增 `softLimitAxes` 端到端软边界遥测与松手保持锁存（端点 `1.5°` 边带或外侧区 `yaw ≥ +40° / ≤ -215°`、`pitch ≥ +55° / ≤ -45°` 堵停 `350 ms` 触发琥珀色 `#alarm-limit[data-soft="true"]`「限位 软边界」徽章与温和退回提示，松手不被「已请求停止云台」覆盖，反向推动、回中或退离 `≥ 2°` 即自动清除）。
  - **保留真机预标定常数 `21.6`（无运行时漂移）**：实测 `raw 250..3000` 全区间严格线性（`raw 2500 → 115.4°/s`、`raw 3000 → 141.9°/s`，`120°/s` 对应 `raw 2592` 落点约 `120°/s`，`10/30/60/90°/s` 实测误差仅 1–3.6%），移除运行期被动在线 EMA 校准以保持响应稳定可预测。
  - **全栈架构审计 20 项 P0/P1/P2 缺陷闭环修复**：修复多段 `move` 漏重试 `0xD7 BUSY` 与零位移假成功、`MotionWitness` 逐轴初始限位跟踪及 `center` 俯仰校验 / `selfie` `-100°→0°` 回弹、`host.ts`/`runtime.ts` 启动中途异常泄漏 `existingSta`、STA 断链在 BLE 在线时改走优雅停播、`datalink.ts` 身份握手丢包重传与 `peer` 序号防回绕、`desktop-bridge.ts` 异步 BLE 掉线同步复位 `connected`、`ui-server.ts` SSE/MJPEG 客户端断开异常防护、`panel.mjs` `/api/preview-stream` 隐私暂停后恢复直连流、连接前转速+曲线合并同步、置顶小窗点「框选跟随」自动复位及多指 `pointerId` 隔离、`mcp.ts`/`openpocket-mcp.mjs` 异常断管取消与 YAML 引号注释解析、`windows.mjs` BLE 进程崩溃隔离不断图传，以及 `win_media.py`（关闭 `SIO_UDP_CONNRESET`、`close()` 回收 `ffmpeg.exe`）、`worker.py`（队列满回 `ok=False`）与 `win_audio.py`（释放 `cv` 锁后再 `emit`/`release` 消除死锁）。
  - **离线验证与双端记录（构建 `2f432bb2020420663dfc`）**：Node `365/365`、Python `123/123`、`tools/duml.py`、文档链接校验与三件包 `SHA256SUMS` 全部通过；macOS Chrome 面板基准通过（`30 fps / p95GapMs 35.2 / turnP50Ms 1.8 / stopP95Ms 3.0 / errors 0`），macOS 日常 DSH 已同步至 `1.0.0-2f432bb2020420663dfc`（B550 当前仍为前序无破坏性差异构建 `9095bd3451447a37f53e` 及已更新的 3 个 Windows 桥 `.py` 脚本，如需可随时同步）。本轮变更待实机 Pocket 3 复测软边界提示与 `120°/s` 极速手感。
- **1:1 实机 `04/0C` 标定（`5–120°/s`、`30/60/90/120` 四档、默认 `60°/s`）、ActiveTrack 机身取消同步与零依赖 MCP Server（构建 `4980faa0b2d3d77e6233`）**：
  - **实机标定 `04/0C` 线性转速（1:1 物理角速度）**：在真实 Pocket 3（`HG212 / 01.07.05.01`）逐档采样 `raw 250..3000`（横摇实测 `11.8 ~ 141.9°/s`，其中 `2000/2250/2500/3000` 实测 `92.3 / 102.0 / 115.4 / 141.9°/s` 均 `0000` 应答与刹停）与 `±1000`（俯仰实测 `47.0 ~ 47.1°/s`），全区间严格线性且比例稳定在 **`21.6` 协议单位 / `1.0°/s`**。现将 `buildCommand(gimbalVelocity)` 校准为整数精确截断 `trunc(round(dps*10)*216/100)`，双层白名单 `edge-policy.ts` 上限对齐 `120°/s`（`04/0C` `2592`、`04/14` `120°/s`），预设刻度采用 30° 一档（`30° 慢 / 60° 中(默认) / 90° 快 / 120° 极速`）。前序同标定系数构建 `4b44d30ae592c3c1ebfc` 实机复验 4 档直线摇杆全部 `brake=acked` 且零断连：**`10°/s → 9.8°/s`、`30°/s → 30.3°/s`、`60°/s → 61.5°/s`、`90°/s → 93.2°/s`**。
  - **修复机身取消 ActiveTrack 绿框卡死**：实机抓包确认 Pocket 3 在 ActiveTrack 锁定期间按 ~30 Hz 推送 `02/89`，取消时**不发取消帧而是直接停推**（且停播后约 11 ms 仍可能抵达 1 包在途帧）。现于 `tools.ts` 新增 `600 ms` 停推看门狗（机身取消后约 0.6 s 自动清框并隐藏「取消跟随」）+ `200 ms` 停止后防重入窗口 + `< 23 B` 短包立即清框，已通过单元测试与 B550 实机启停复验（`after0Active: false`、`after450Active: false`）。
  - **新增零依赖标准 stdio MCP Server（`openpocket-mcp`）**：新增 `src/mcp.ts` 与 `bin/openpocket-mcp.mjs`（零第三方 npm 依赖），向 Antigravity / Codex / Claude Code / Cursor 暴露全部 12 个 `pocket_*` 工具（`pocket_look`/`pocket_zoom`/`pocket_move_gimbal` 自动转为标准 MCP `image/jpeg` Base64 内容块）及本机控制台入口 `pocket_console`，支持 `notifications/cancelled` 实时中断、内置具身操作 `instructions` 与 Windows 自动只读复用 `cordis.patch.yml` 的 `windowsPaths`。已在 B550 实机通过零配置启动与 `pocket_look` 真实返回 `38,470 B` JPEG 图像块验收。
  - **双端同步与验证（构建 `4980faa0b2d3d77e6233`）**：Node `357/357`、Python `121/121`、`tools/duml.py`、文档链接校验与三件包 `SHA256SUMS` 全部通过；macOS Chrome 基准（`30.0 fps / turnP50 2.0 ms / stopP95 3.3 ms / errors 0`）通过；macOS 与 Windows B550 日常 DSH 均已同步至 `1.0.0-4980faa0b2d3d77e6233`。
- **60°/s 断连根因修复、电量充电检测与可拖拽小窗（前序构建 `6eb069e14d48d3fc3f0e`）**：
  - 修复 `04/0C` 速度回复长度误判：B550 真机日志实证 Pocket 3 `01.07.05.01` 对 `04/0C` 返回 **2 字节 `[status, 0x00]`**（非 `04/14` 的 1 字节），`tools.ts` 现兼容 `04/0C` 的 1/2 字节 ACK（仍拒非零第 2 字节），消除 `manualSteer` 与 `sendBrake` 误判 `malformed`。
  - 修复 Windows 桥取消在途 `sta.send` 误杀整条连接：`native/windows.mjs` 不再因单次 `sta.send` 的 `AbortSignal` 取消而调用 `close()`，与 macOS 行为一致并由 `datalink.ts` 统一追踪取消槽位。
  - 实机捕获 Pocket 3 充电态 `0D/02` 完整 34 字节报文（`voltageMv=4057 mV`、`currentMa=+2252 mA` 充电为正 / 电池供电为负），新增 `batteryCharging` 端到端遥测与顶部 `⚡ xx%` 充电绿标（充电时抑制低电量红警，悬停显示电压与电流）。
  - 面板电平标签「机身麦」改为 `Mic`；悬浮小窗新增鼠标/触控拖拽定位（`6 px` 区分点击与拖拽、视口边界钳制、缩放自动回钳、点击回位重置）。
- **双端宿主同步与验收（构建 `6eb069e14d48d3fc3f0e`）**：Node `351/351`、Python `121/121`、`tools/duml.py` 与文档链接校验全部通过；macOS 与 Windows B550 日常 DSH 均已同步至 `1.0.0-6eb069e14d48d3fc3f0e` 并正常重启（B550 复用已以 VS 2022 `/W4` 零警告编译的 `OpenPocketBLE.exe`，已实机扫描确认 `OsmoPocket3-06D4` 返回真实 RSSI `-36 ~ -40 dBm`）。双端 Chrome 面板基准均通过（macOS `30.0 fps / turnP50 1.7 ms / stopP95 2.8 ms`；Windows `30.0 fps / turnP50 1.8 ms / stopP95 2.4 ms`，均 `errors: 0`、`previewChecks: passed`）。前序同日 B550 已通过官方 Windows DSH `0.3.0-rc.2` / Electron `44.11.5` 隔离冒烟、Windows 管道卡顿压测（`videoLate: 0`、`189/189` PCM 无损）及 Session 1 真实 Windows WLAN / 凭据管理器读取。开机实机待现场确认：修复后的 `60°/90°/s` 连续推杆手感、机身麦真实人耳音频验收，以及 macOS 最新构建连机冒烟。

### 12 月 15 日连续转向、松手制动和取景小窗（前序构建 `6245572386e4749e3289`）

候选构建 `6245572386e4749e3289` 在两端共用摇杆调度。原策略将转向拆成有明确终点的 `04/14` 相对角度动作。每步按 100 ms 为单位向上取整，在预计用时的 55% 处更新下一步，并将间隔限制在 110–320 ms。这个比例和上下限由项目选定。这样在持续推杆时动作可以衔接，在输入中断时也限制了最后一步的运动量。

当前低速动作缩短了单步距离，仍保留低速 500 ms、较高速度 200 ms 的最短指令时长。持续推杆时，上一步已写完并收到匹配的成功应答、偏转幅度至少 20% 且方向变化达到 135° 时，最早在上次发令后 110 ms 转向。忙碌或缺失应答时沿用常规节奏。STA 反向时撤销旧方向重发。过中心立即撤销待发动作，在 50 ms 内可接续新方向。实际松手、超出中心等待时间或 550 ms 无输入时请求一次零速度制动。机身应答无法证明电机已停稳。

同一模拟时钟下用上版和本版解包代码对照，默认渐进曲线、30°/s、满幅、模拟成功应答，首包后 40 ms 反向时从输入到下一个反向报文的等待为 280 → 70 ms，首包后 180 ms 反向时为 140 → 1 ms。另用内存 STA 对端检验丢包、补序、过期应答和制动顺序。这些数字没有计入机身运动、无线传输或显示时间。

Windows 适配器只合并已落后超过一帧的积压 JPEG。Windows 实机匿名管道交错对比两次，每轮输入 120 张 50,000 字节的模拟视频帧、189 包 PCM，模拟 6 次 120 ms 的接收阻塞。每轮过时画面交付数从 6 降至 1，另 5 张被合并。音频均完整。正常无阻塞时新旧版每轮均收到全部 120 帧。事件循环被阻塞期间控制回执仍可能延迟。

面板将「隐私暂停」与实际停播结果分开。滚动时右上角小窗复用同一图像，隐私暂停、停播、折叠或失去面板连接时清除图像。两端 Chrome 的合成流已验证小窗、返回、临时关闭、暂停、恢复与停播，Windows 同时覆盖窄窗口。官方 DSH 隔离测试覆盖 12 个工具、侧栏和合成媒体。真实相机和 DSH 内嵌窗口的端到端延迟仍待现场验收。

### 码率依据

1–20 Mbps 是插件校验范围，11 档是项目预设，未找到逐档对应的 DJI 官方规格。[协议记录](../tools/hg212_livestream.py)说明目标码率和自适应开关的来源。历史真机 `08/79` 回读记录有 6 Mbps 和自适应标志，能证明当时保存的设置。未逐档测量实际输出、画质、发热或弱网自适应效果。8 Mbps 及以上标为实验性，默认仍为 720p、30 fps、固定目标 3 Mbps。

### 12 月 15 日首轮预览和摇杆响应记录

首轮预览优化的构建为 `3e54d34599dcd1add13c`。官方桌面运行时隔离测试覆盖 macOS DSH 0.3.0-rc.1 和 Windows x64 DSH 0.3.0-rc.2 的 12 个工具、侧栏打开与释放、`/pocket` 和 `/pocket close`。合成媒体分别走 Apple 原生解码与 Windows 工作进程。两次独立构建的三份发行件和校验清单逐字节相同。

此前桌面桥和面板分别限制 JPEG 刷新频率，快速变向也可能等待下一次 200 ms 保活。当前前台桌面预览按源帧率更新，最高 30 fps。压力下只保留最新待发预览，音频保持顺序。手柄首次偏转和快速反向优先发送，连续移动合并到最后一个位置，回中和松手会取消待发输入。这一版保持了原有的运动步长与调度策略。

在同一台 Windows 桌面用临时 Chromium 配置、30 fps 合成 JPEG、模拟遥测和 12 次快速反向对比 `89c292b46ab5e2494025` 与 `3e54d34599dcd1add13c`。浏览器图像加载频率由 9.2 fps 提升至约 30 fps，帧间距 P95 由 110.3 ms 降至 46.8 ms，反向输入至本机模拟控制器应答的中位数由 186.3 ms 降至 1.7 ms。更新两端桌面插件并重启后，分别核对了 86 个文件与助手路径。Windows 已安装版本复测反向应答中位数为 1.6 ms。这个测试不含真实电机、相机编码、无线网络、屏幕合成或 DSH 内嵌窗口。

在 Windows 对 1–20 Mbps 菜单的 11 个预设逐一输入 3 秒 30 fps 的合成高细节视频，每档均收到 90 帧及 142 个音频包。固定目标与自适应开关在协议中分别编码。该结果仅验证接收端处理能力和命令格式，未测相机在各码率下的画质与调节表现。

本次没有验收桌面窗口的实际渲染与操作延迟、真实相机、音频端点、系统凭据授权、在线模型或断线恢复。下方的 macOS 相机记录来自历史实测。iOS 另需签名、侧载和热点实测。Android 原生桥尚待实现。

## Windows 实机宿主验证记录

已将插件与 Windows 桥安装到 Windows x64 的桌面 DSH。使用已安装的 DSH 0.3.0-rc.1、Electron 44.11.5 与 Cordis 4.2.0 启动隔离进程，确认 12 个工具、`/pocket`、侧栏启动与回收、回环面板、WinRT 编译及空闲退出、Python 工作进程时钟、WinMM 接口和 FFmpeg 解码。已实测读取 Windows 保存的 Wi-Fi 名称和标识当前连接，未请求系统保存的明文密码。Windows Edge 测试覆盖面板下拉框的浅色与深色样式。

相机推流 IPv4 留空时，工作台自动校验并回填本次 RTMP 连接的来源，无需点击确认。断开后清除自动地址，手填地址继续保留。该流程使用模拟 TCP 对端、合成视频和 48 kHz 音频、内存会话与附件验证。未操作用户桌面窗口，未调用在线模型、真实摄像头、蓝牙扫描、录音或播放。复测入口见[交付说明](OPENPOCKET_DELIVERY.md#复测-windows-宿主)。

工作台固定使用机身麦，DSH 宿主仍可独立选择输入。Windows 本机支持勾选后将最近一次起播成功的网络保存到 Windows 凭据管理器，也可清除。保存、复用及清除流程用模拟凭据库测试。没有读取系统 WLAN 密码。

Windows 的 FFmpeg 输入使用单线程解码，限制了音视频交错缓冲时间。用相同的 4 秒合成流在 Windows 上对照，720p 和 1080p 视频从计划输入时间戳到 Python 输出的延迟中位数均由约 540 ms 降至 33 ms。音频由约 491 ms 降至 63 ms。两次输出按轨道比对一致。该数据不含相机、无线传输、页面显示及云台运动。

## 发布候选版本的离线变更

本轮修复了动作取消后的数据包重发、故障与停播期间的媒体隔离、恢复时间边界、跨会话恢复权限以及巡航时的控制按钮。回中只核对姿态。界面保留相机参数回读及部分失败结果。Mac 自动切网仅用 CoreWLAN，反向桥要求调用者先核验设备身份。Apple 本机凭据保存改用系统钥匙串。相关验证使用合成数据与本机回环，以下既有实测记录不代表该版本已通过设备验收。

## 1. 既有核心能力实测记录（Pocket 3 固件 `01.07.05.01` + macOS DSH）

- **独立无线起停播**：BLE 扫描（非阻塞即时展示候选设备）、`07/45` 配对、`02/E1` 进/退直播、`07/47` 入网、`08/78` RTMP 推流配置（插件可配置 `480p / 720p / 1080p`、`25 / 30 fps`、目标 `1000–20000 kbps`（未逐档真机验证）、自适应码率与 `copy2SD` 边推边录卡；已修复 `MediaDecoder` RTMP 1080p 解码尺寸上限，控制台默认 `720p · 30 fps · 3000 kbps`）、`02/8E` 起停播；支持 AP 直连模式。
- **双轨实时媒体**：本机 Swift VideoToolbox 解码 H.264 视频与 48 kHz 机身麦 AAC/PCM；可选开启 `127.0.0.1` 只读 MJPEG / Snapshot / WAV / PCM 输出。
- **STA UDP:9004 双向控制与实测怪癖修复**：
  - 支持相对角度（`04/14` 单帧放开至 ±45°/±30°/±30°，`pocket_move_gimbal` 放开至相对 yaw ±240° / pitch ±120° / roll ±45° 并自动分段、支持绝对角目标 `yawRel [-235,58]` / `pitch [-70,120]` / `roll [-45,45]` 与 `04/0C` 定时速度扫拍，5–120°/s 带安全刻度滑条、0.2 s 最小保护步长）、一体式三栏对称云台操控盘、渐进/线性响应曲线、**自适应动态步频（消除摇杆拖转卡顿）**、显式云台刹停（不断流）、多点航迹巡航（支持 `yawRel [-235,58]` / `pitch [-70,120]` / `roll ±45°`）、单轴回中（`pitch_only`/`yaw_only`/`roll_only`），以及独立「手柄跟随速度（`04/50`）」与结构化限位轴诊断（`limitAxes` / `gimbalLimits`）。
  - **锁定模式 Yaw 符号继承修复**：实机验证 Pocket 3 `01.07.05.01` 切入 `lock`（`04/4C 00 08`）时不重置内部 `04/14` Yaw 符号寄存器，而是沿用前一个非锁定模式（`follow/tilt_locked → lock` 反向、`fpv → lock` 正向）；现通过 `04/05` 持续记录 `lastNonLockGimbalMode`，4 种模式下左右/上下控制方向全部一致且无多余模式切换抖动。
  - 直播态已逐项实机验证生效的相机控制包括数码变焦（`02/B8` 修复为 20 mm 等效焦距 `0.1 mm` 单位 `200..800` 对应 1.0×–4.0×）、对焦模式（`02/24`）、产品展示（`02/8E` PID `003B`）、AE 锁（`02/68`）、曝光模式（`02/1E`）、手动快门（`02/28`）、ISO（`02/2A`）、ISO 上限（`02/8E` PID `000F`）、EV（`02/2E`）、白平衡（`02/2C`）、抗频闪（`02/46`）与只读参数回读同步（`02/2B`、`02/69`、`02/8E` GET、`02/A0`）；`02/FF` 2× 中焦、`02/42` HLG/D-Log M、`02/4A` 倒计时经实测在直播态被机身固件拒绝（`0xe3`/`0xdf`），仅保留于非直播态工具接口而从主相机面板移除。
- **机身原生 ActiveTrack 6.0 智能跟随**：已在 RTMP 直播态真机实测通过 `02/A5` 状态查询、`02/A6` 框选目标锁定、云台自动追踪居中与 `02/89` 实时追踪框回传，且直播全程不中断；同步修复了 `02/A6` 21 字节全 0 取消跟随载荷与 STA 发送失败序列号回滚防护。
- **DSH AI 工具集（12 个）**：`pocket_status`、`pocket_look`、`pocket_zoom`、`pocket_compare_frames`（零均值曝光补偿 `16×9` 轻量变化检测，不吐原图省 VLM Token）、`pocket_privacy_pause`（不断连软隐私暂停/秒级恢复）、`pocket_move_gimbal`、`pocket_stop_gimbal`（显式云台刹停，不断流）、`pocket_gimbal_path`（多点平滑巡航航迹）、`pocket_recenter`、`pocket_gimbal_settings`（含 `steer_curve` 与 4 模式语义说明）、`pocket_camera_control`（标注直播态生效与拒绝项）、`pocket_track_subject`。
- **DSH 原生统一工作台界面**：对齐 DeepSeek Harness 风格，极简顶栏（仅 `BLE / RTMP / STA` 带悬停说明）、单列折叠提示连接向导（主界面直选分辨率/帧率/码率）、拆分展示「状态」与「SD 剩余容量」胶囊、按需告警的堵转/限位徽章、固定的 Pocket 3 机身麦电平、三栏对称云台操控盘 + 默认折叠的高级相机参数（展开自动回读机身真实参数）、统一去重的状态反馈胶囊、全控件中文悬停说明，以及置底的本机音视频流、调试诊断区与底部固定快捷安全栏（紧急停播 / 框选跟随 / 隐私暂停 / 停止直播）。
- **跨会话共享与外部语音/宠物扩展边界**：按设计不内置语音识别或 TTS 逻辑，默认 `sessionScope: shared` 跨会话共享设备与工具状态；保留 `SpeechProvider` 注入、`ctx.openpocket` 宿主接口（`setSpeechProvider`、`notifyExternalPlayback`、`onVideoFrame`、`setInputMode`、`setWatch`）、`openpocket/audio-input` 事件及本机只读 `/audio/wav`、`/audio/pcm`（工作台输出机身麦，宿主语音输入独立选择），供外部语音服务或桌面宠物插件（如 `dsh-pet`）联动（离线单测已覆盖，待联动实测）。
- **远程网页与移动端基础**：支持 `@linxin666/dsh-remote-web-ui` 通过 `/sidebar/openpocket` 同源代理与竖屏 `Pocket 3` 浮动弹窗远程操控；户外共享 `ios/FishPocketOpenPocketBridge/PocketMedia.swift` 已支持 `expectedPeer == nil` 自动锁定首个推流端 IP，且 `remote-bridge.ts` 已新增 `acceptRemoteBridge` 反向建连（离线单测与 Swift 自测通过，待手机真机实测）。
- **本机调试安全开关**：默认关闭，显式勾选后以 `0600` 权限生成 30 分钟自动撤销的回环调试租约。

## 2. 跨平台交付状态

- **macOS（DSH 桌面插件 + `openpocket-mac` + `openpocket-mcp`）**：主开发与真机验证平台，日常 DSH 已同步至 `1.0.0-2f432bb2020420663dfc`；本轮 `1.0.0` 变更仍需连真实 Pocket 3 做一次冒烟复验。
- **iOS（Fish Pocket 侧载桥接）**：共享 `ios/FishPocketOpenPocketBridge/` 核心源码与离线自测（含 `expectedPeer == nil` 自动锁源），真机侧载验收见 [iOS 集成文档](IOS_FISH_POCKET_INTEGRATION.md)。
- **Windows**：已在真实 `HG212 / 01.07.05.01`（B550）完成 5 GHz STA 推流、竖屏 1080p、1:1 实测标定 `04/0C` 连续速度云台（`raw 250..3000` 最高 `141.9°/s`，`10/30/60/90°/s` 复验 `9.8/30.3/61.5/93.2°/s` 零断连）、逐档码率、弱网自愈、隐私暂停断流、ActiveTrack 停推清框、真实 BLE RSSI（`-36 ~ -40 dBm`）、充电态 `0D/02` 遥测与 `openpocket-mcp` 真机出图验收；日常 DSH 与 Windows 桥 Python 脚本已同步至 `1.0.0-9095bd3451447a37f53e` 并正常重启（复用已编译的 `OpenPocketBLE.exe`）。剩余开机复测项为软边界提示、`120°/s` 极速档手感与真实机身麦音频人耳核验。
- **Android（DSH Go）**：桥接规范见 [Android 桥接说明](ANDROID_DSH_GO_BRIDGE.md) 与 [集成指南](ANDROID_DSH_GO_INTEGRATION.md)。

## 3. 硬件控制面与机身屏显边界（2026-12-07 实机只读核验）

围绕“是否存在未越狱机身屏幕自定义显示入口或隐藏调试面”，已完成对实机（`HG212 / 01.07.05.01`）两条 USB 模式与导出 SD 卡日志的纯只读核验，完整实测数据见 [USB 与机身屏显边界实测](USB_AND_DISPLAY_BOUNDARY.md)：

- **机身屏显边界确认**：`2ca3:0020`（USB IF4 + RNDIS `192.168.42.2`）、`2ca3:0023`（USB Webcam）与导出日志（15 份文件均为 `LOGH` v3 封装）均**不存在**未越狱机身自定义 OSD/GUI 注入入口或隐藏交互式 Shell。
- **`ggurov/dji-goggles3-display-unit` 不适用**：实机路径存在性预言机确认 Pocket 3 不存在 `/system/bin/dji_gui_server`、`/system/etc/gui/disp_config_for_gui.json` 与 `/system/lib64/libddsc.so` 等 Goggles 3 / O3 显示组件；`08/75` 与 `53/*` 均返回 `0xE0`，类 `o3_fileio` 明文读取仅支持 `/blackbox/info/export_list.json`（`19,051 B`，`type="AC202"`、`drone_type=143`）。
- **USB Webcam（`2ca3:0023`）全描述符与 EP0 控制面**：仅暴露 `uvc,uac1` 共 5 个接口（无 HID/Vendor/CDC/ADB）；Camera Terminal（`unit_id=1`）支持 `ZOOM_ABSOLUTE`（`100..400`）、`PANTILT_ABSOLUTE`（Pan `-35°..+215°`、Tilt `-90°..+90°`）与 `ROLL_ABSOLUTE`（`-30°..+30°`）；唯一 `XU`（`unit_id=6`，对应标准 UVC H.264 XU GUID `{A29E7641-DE04-47E3-8B2B-F4341AFF003B}`）仅含 `CS=1/2` 两个 16 字节控制项。
- **架构收敛**：所有自定义表情、图文卡片与交互画面统一保留在宿主侧（DSH 控制台 / 远程网页 / Fish Pocket），相机仅负责音视频采集、云台运动与参数控制。

## 4. 历史记录说明

早期的固件分析、USB/ADB/RNDIS 探测、SD 卡回放实验等发散研究文档与脚本已整理归档至本机 `.gitignore` 忽略目录 `archive/`，不随核心仓库分发。
