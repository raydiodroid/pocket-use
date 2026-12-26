# dsh-openpocket

让同一个 DeepSeek Harness（DSH）主会话零依赖接入 DJI Osmo Pocket 3 的实时画面、48 kHz 机身麦、三轴云台、相机参数与机身原生 ActiveTrack 6.0 智能跟随。包以纯 TypeScript 编写并分发预构建 ESM，运行依赖为零。加载 Cordis 补丁后仅注册服务与工具，只有经操作者显式启动并授权后才连接设备。

本包采用 [Apache-2.0](LICENSE) 许可证。

## 核对版本与构建号

当前源码对应 **0.1.0 本地候选版**。版本号来自 [package.json](package.json)。仓库保留 `private: true`，本地打包不会发布到 npm。此前的相机实测与合成媒体验证都有各自的适用范围，本次构建仍需分平台验收。

本机工作台和获授权的调试页会显示版本与 20 位十六进制构建号。诊断文本中的 `build`、模块导出的 `buildId` 和随发行件生成的 `release.json` 应一致。宿主可从 `dsh-openpocket/release` 导入 `version` 和 `buildId`。构建号取自插件交付内容的 SHA-256 摘要，原生桥源码包需分别核对完整校验值。

## Mac 控制台与安装

在 OpenPocket 仓库根目录运行 `sh bridges/apple/macos/build-mac-helper.sh --build-only` 编译 Apple 原生助手（默认路径 `~/.local/share/openpocket/bin/openpocket-mac`）。在官方 Mac DSH 的插件管理页导入核验过的 `dsh-openpocket-0.1.0.tgz` 并启用。

源码用户先在当前目录执行 `node build.mjs`。普通 MCP 模式的 `pocket_console` 链接在本次服务期间可重复使用，请勿分享。

在对话中输入 `/pocket`，或在原生右侧栏 Guide 点击 **OpenPocket** 卡片启动面板；关闭标签或 `/pocket close` 自动释放会话。也可直接运行 `node bin/openpocket-console.mjs` 启动独立本机控制台，或运行 `node bin/openpocket-mcp.mjs` 启动零依赖标准 stdio MCP Server（向 Antigravity / Codex / Claude Code / Cursor 暴露 15 个相机工具及 `pocket_console`，共 16 个工具）。完整仓库中的操作说明见 `docs/platforms/macos.md`。安装包不含 Mac 助手和仓库文档。

## Codex 桌面对话侧栏

在完整仓库根目录运行 `node scripts/install.mjs --target codex`，或为本包的 `openpocket-mcp` 添加 `--codex-sidebar`。重启支持 MCP Apps 的 Codex 桌面端，在对话右侧面板打开 **OpenPocket**。侧栏复用同一进程的会话和相机工具。此模式下 `pocket_console` 返回面板入口，额外的 `pocket_panel_request` 仅供应用调用。没有本机 HTTP 监听或调试地址。

顶部可选择 USB 或无线模式。侧栏通过最新 JPEG 显示预览，切到后台会暂停刷新。手输 Wi-Fi 密码请用独立控制台。使用结束后点击断开，宿主发出关闭通知时也会释放由该面板启动的连接。

## Windows 桌面 DSH

导入同一 tgz 后，用 `/pocket` 或 Guide 卡片打开侧栏。若尚未安装原生桥，解压 `WindowsOpenPocketBridge-0.1.0-src.zip`，在解压目录运行 `bridges\windows\build-win-helper.cmd`。插件会自动查找 `openpocket-win.exe`，自定义位置可通过 `helperPath` 指定。沿用旧版 Python 和 FFmpeg 桥时，按源码包中的 `bridges/windows/README.md` 配置 `windowsPaths`。缺少关键桥文件时仍可打开面板，扫描和连接保持关闭。

插件与 Windows 桥须配套更新。无线推流使用 STA 模式，单文件原生助手另提供 USB 有线控制和 Webcam 实时取景两种模式。本机可选择已保存的 Wi-Fi 名称，也可手填。首次需要手动输入密码，插件不会读取 Windows 保存的 WLAN 密码。勾选「记住此次 Wi-Fi」后，起播成功时保存到 Windows 凭据管理器。点击「清除已保存的 Wi-Fi」即可移除该记录。相机推流 IPv4 留空时工作台自动校验并回填本次推流来源，也可手填固定地址。

## 离线构建与测试

以下命令仅供完整仓库的 `dsh-openpocket/` 目录使用，需要 Node.js 22.13+。安装包已包含编译好的 ESM，可直接导入，无需运行构建脚本。

```sh
node build.mjs
node --test test/*.test.mjs
```

包入口为 `lib/index.js`，随包分发 `cordis.patch.yml`、`web/` 与 `native/`。

在完整仓库根目录运行 `python3 -B scripts/package_openpocket.py ./outputs/release`，可离线重建插件和两份原生桥源码包。脚本同时生成 `release.json` 与 `SHA256SUMS`，遇到同名不同内容会停止。单独打包插件可在本目录执行 `npm pack --offline`，请自行选用空输出目录避免覆盖。

## 预览和码率

桌面工作台通过 `/api/preview-stream` 持续 MJPEG 流按视频源的 25 或 30 fps 实时更新预览，背压时只保留最新待发画面；若经外网代理发生缓冲停顿，会自动回退至 `/api/preview` 单帧获取。向下滚动到主画面大部分离开视野时，同一画面会自动移至右上角悬浮小窗（竖屏流自动适配竖向比例），支持拖拽移动位置，也可在取景栏点击「小窗」手动固定。点击小窗返回取景，点 × 可关闭本次小窗。

拖动摇杆与方向键长按直接发送连续 `04/0C` 速度指令（经 Pocket 3 实机线性标定为 `21.6` 协议单位每 `1°/s`，`30 / 60 / 90 / 120°/s` 与真实物理转速 1:1 对齐，默认 `60°/s`；75 ms 稳态保活、35 ms 变速、0 ms 即时反向，STA 同步撤销未确认旧槽位重试），结合机身约 500 ms 固件自动停稳看门狗，松手、回到中心或点「停止云台」立即请求零速制动，图传继续。顶部电量实时区分充电状态（`⚡ xx%`）；机身端取消 ActiveTrack 跟随后，工作台在 `02/89` 停推后自动同步清除绿框。「隐私暂停」立即关闭预览流并暂停向 DSH、AI 和本机流提供音视频，机身仍可录卡。「停止直播」按正常流程停播并断开。「紧急停播」先撤销控制指令再请求制动及停播。若显示「停播未确认」，请检查机身直播状态。

在 STA 模式下，码率菜单的第一项为「自适应」，固定目标精简为 6 档真机实测可稳跑满帧的档位（`1 / 1.5 / 2 / 3 / 4 / 6 Mbps`）。切换分辨率时，480p、720p 和 1080p 的工作台建议值分别为 `1.5`、`3` 和 `4 Mbps`，默认 `720p · 30 fps · 3 Mbps`。底层协议 API 仍支持程序指定 `1000–20000 kbps`，但 5 GHz STA 真机实测吞吐上限约 `10.5 Mbps`、`8 Mbps` 及以上可能掉帧，因此不再在界面菜单暴露。AP 直连时工作台不发送 RTMP 码率、帧率和录卡选项。

### 机型与视频格式

候选列表和状态区分 Pocket 3、Pocket 4、Pocket 4 Pro 和未知机型。后三种均为实验性。名称只用于识别候选，蓝牙连接仍需明确选择并核对 GATT，UDP 控制仍需通过 `PP-101` 身份校验。桌面原生助手支持 AVC、FLV HEVC（12）和 Enhanced RTMP `hvc1`。HEVC 依赖可用的系统解码器。若提示 `RTMP_HEVC_UNAVAILABLE`，可使用 H.264 源。

### USB 有线直连 (RNDIS)

1. 用数据线接好相机，选择「文件传输」（`2ca3:0020`），点击本机连接向导中的「刷新网卡」。
2. 检测到 `192.168.42.0/24` 网卡后选择「USB 有线直连 (RNDIS)」，确认本机地址，点击「连接 USB 相机」。系统只检查现有网卡，不调整网络配置。
3. 完成 UDP 9004 握手后可操控云台，按需从同一相机 `192.168.42.2` 读取照片。此模式不扫描蓝牙，不读取 Wi-Fi 密码或写入重连记录，不提供实时画面、机身麦或 UVC。状态中 `networkMode` 为 `usb_rndis`，`control` 为 `sta`，`rtmp` 为 `stopped`。需要实时取景时可改用 Webcam 或无线模式。

### USB 实时取景 (Webcam)

桌面原生助手的实验功能，适用于 Pocket 3 的 `2ca3:0023` 模式。两种 USB 模式不能同时使用。切换前先在面板断开当前会话。

1. 用支持数据传输的 USB 线接入一台 Pocket 3，在相机选择「网络摄像头 / Webcam」。关闭其他占用相机的应用。
2. 在本机工作台选择「USB 实时取景 (Webcam)」，选择 720p 或 1080p、25 或 30 fps。默认 720p、30 fps、无声。需要声音时勾选机身麦。系统可能请求相机和麦克风权限。助手无法唯一匹配相机或勾选的同机麦克风时会拒绝连接。
3. 点击「开启 USB 实时取景」。收到首帧和已选的音频后才显示连接成功。采集规格与预览分辨率分开，预览 JPEG 长边为 960 像素。面板可预览，DSH 和 MCP 可调用 `pocket_look`、`pocket_zoom`、`pocket_compare_frames`。需要给本机其他应用提供画面或声音时，单独开启本机流。
4. `pocket_status` 返回 `networkMode=usb_webcam`、`rtmp=stopped` 和实际 `webcam` 规格。面板按 `webcam.controls` 显示水平与俯仰、横滚、变焦。在 `webcam.readback=true` 时，连接后自动读一次，点击刷新可更新 `webcamState.position`。读数中的 `atMs` 是上次查询的时间戳。机身手动操作后请刷新。
5. 「隐私暂停」停止向预览、AI 和本机流提供媒体，禁止控制，恢复时丢弃旧样本。暂停期间系统可能仍占用设备，断开连接才释放。拔线、持续缺帧或机身麦断流会结束会话，需手动重连。

**手动控制**　方向键点按一步，拖摇杆或按住方向键连续步进。每步先读同机当前位置，按整度取整后计算新目标，每轴 1–5°。水平和俯仰必须一起发送，所以单轴步进时另一轴也会取整。每次按住最多 4 秒、8 步。读回偏差、未确认、失焦或松手即停止追加目标，已发出的动作仍可能继续。A–F 仅保存本次连接的整度水平和俯仰，暂停时隐藏，恢复后保留，断开后清除。与直播机位相互独立。

| 操作 | 工具 | 参数示例 |
|---|---|---|
| 刷新当前值 | `pocket_gimbal_settings` | `{"webcam":{"axis":"read"}}` |
| 步进 | `pocket_gimbal_settings` | `{"webcam":{"axis":"step","pan":2,"tilt":0}}` |
| 绝对水平与俯仰 | `pocket_gimbal_settings` | `{"webcam":{"axis":"panTilt","pan":2,"tilt":-7}}` |
| 横滚 | `pocket_gimbal_settings` | `{"webcam":{"axis":"roll","value":1}}` |
| 保存、回位、清除 | `pocket_gimbal_settings` | `{"webcam":{"axis":"preset","action":"save","slot":"A"}}`，另有 `goto` 和 `clear` |
| 水平与俯仰归零 | `pocket_recenter` | `{"mode":"pitch_and_yaw"}`，`center` 同义。单独横滚归零用 `roll_only` |
| 机身变焦 | `pocket_camera_control` | `{"zoom":1.05}`，单独用 `{"sync_params":true}` 可刷新 UVC 读数 |

也可用 `pocket_gimbal_settings` 发送 `{"webcam":{"axis":"zoom","value":105}}`。机身变焦范围为 100–400%，`pocket_zoom` 只裁剪画面。读回使用 UVC 的角度与变焦百分比，不能套用直播 DUML 坐标。控制结果中的 `webcamMatch` 表示本次查询是否与目标一致，省略时没有匹配结论。驱动接受和读回吻合都不能证明物理停稳。调整期间仍可预览，图像工具会拒绝取图、裁剪和比较，调整后需等待新帧。

基础取景无需蓝牙或 Wi-Fi，不发起 RTMP 推流，不读取存储卡。语音输入可用于识别，回复保留字幕，Webcam 助手不播放合成语音。

**可选的蓝牙只读遥测**　使用新版 macOS 助手时，可在开启取景前勾选「蓝牙只读遥测」，扫描并手动选中 USB 连接的同一台 Pocket 3。系统可能请求蓝牙权限。本机面板会在 USB 读回与连续三帧姿态相符后显示航向、俯仰、横滚、电量和充电状态。相近姿态无法唯一识别设备。若读数不匹配，请刷新 USB 读数并核对选机。隐私暂停会断开遥测，恢复时重新核对。蓝牙中断后仍可通过 USB 取景和控制。断开 USB 会话后清除本次选择。

水平正方向与蓝牙航向相反，读数不能用于确认物理停稳。Webcam 控制仍走 UVC。实测蓝牙云台运动和变焦指令均未收到应答，也未观察到相应变化。当前未开放速度制动、巡航、ActiveTrack、曝光、对焦、白平衡或拍照录卡。

**Pocket 3 实测提示**　macOS 上已验证横竖屏取景、同机麦克风和隐私暂停。切换档位后，助手等待约半秒的连续帧再报告就绪，预览可能稍后才出现。实测横滚归零时俯仰也曾归零，1° 的小幅调整可能没有读回变化，1.05× 变焦曾读回 1.04×。请以画面确认构图，勿自动重发。

### STA 断流恢复

视频仍在推送时，控制链路掉线会立刻中止动作，分别等待 0.5 秒、1.5 秒后尝试重新握手。恢复后不重放动作。若视频中断或控制重试耗尽，先结束原会话。本机面板的自动重连默认关闭，只在本次控制台运行期间生效。开启后，系统在 2、5、12 秒的退避间隔后最多尝试三次，要求能核实当前 Wi-Fi、已保存的凭据记录和同一台设备。自动重连不会切换网络或恢复录卡。隐私暂停、手动停止、紧急停止、进入后台、临界高温和直连模式均不会启动自动重连。点击「取消恢复并断开」可中止恢复。

## 注册的 15 个 AI 工具

`pocket_status.canConfirmPostMotionFrame` 为 `false` 时，`pocket_move_gimbal` 会在移动前拒绝请求。无线模式仍可手动控制和预览。需要移动后取景或主动观察时，请标定接收延迟上界并重新连接。

| 工具名 | 能力说明 |
|---|---|
| `pocket_status` | 读取链路状态（BLE/RTMP/STA）、电量、温度、SD 剩余容量、云台姿态/模式、`limitAxes`/`gimbalLimits`、预设机位、智能跟随、隐私暂停、只读主动观察状态（`watching`）与连接阶段/最近错误。 |
| `pocket_fetch_media` | 仅按需读取已验证相机的 microSD。通过 `list` 查看最近 30 条脱敏记录，再用 `fetch_file` 与临时 `file_id`，或直接用 `fetch_latest_photo` 取图。支持 JPEG，DNG 依赖系统解码能力，MP4 仅列出。 |
| `pocket_reconnect` | 受控 STA 重连上次成功连接的单台 Pocket 3（复用系统凭据库已保存的单条 Wi-Fi，严禁 AP 切网，触发时在面板显示状态提示条且不泄露 URL）。新设备或新 Wi-Fi 需在面板重新输入。 |
| `pocket_diagnostics` | 只读查看尾部脱敏运行诊断日志（阶段、错误码、耗时与各链路事件），未连接时同样可用。 |
| `pocket_look` | 获取最新清晰帧（`stable`）或近期变化序列（`recent`）。 |
| `pocket_zoom` | 对最新画面的归一化 ROI 局部放大裁剪，便于读清文字与细节。 |
| `pocket_compare_frames` | 曝光补偿 `16×9` 亮度网格变化检测，只返回纯 JSON 变化指标与热点 ROI（不吐原图，大幅节省 VLM Token）。 |
| `pocket_privacy_pause` | 暂停或恢复向宿主、AI 和本机流提供画面与麦克风音频。机身 SD 卡录制由相机独立控制。 |
| `pocket_move_gimbal` | 三轴相对转角（yaw ±240° / pitch ±120° / roll ±45°，自动分段）、绝对角度目标或 `04/0C` 定时速度扫拍（5–120°/s），转稳取帧并在触限时返回明确轴向诊断。 |
| `pocket_stop_gimbal` | 立即刹停当前云台转动（可选同时取消 ActiveTrack），不断直播流。 |
| `pocket_gimbal_path` | 按已存 A–F 槽位、机位名称或自定义航点（含 `roll_deg`）执行多点平滑巡航。 |
| `pocket_recenter` | `center` 全轴回中、`selfie` 180° 翻转、`pitch_and_yaw` 或单轴复位（`pitch_only`/`yaw_only`/`roll_only`）。 |
| `pocket_gimbal_settings` | 切换 4 种云台模式（`follow`/`tilt_locked`/`fpv`/`lock`）、手柄跟随速度（`speed`）、远程转速（5–120°/s）、渐进/线性曲线及 A–F 机位读写。保存时指定槽位，可选唯一名称（最长 32 个字符）。回到或清除机位时，可按槽位或名称精确查找。默认控制台将角度和名称保存到本机 `gimbal-presets.json`。 |
| `pocket_camera_control` | 调节或只读回读相机参数。**纯 RTMP 直播态实测生效**：变焦 `1.0–4.0×`（20–80mm 等效焦距）、对焦（AF-C/AF-S）、产品展示、曝光（AE/M + 手动快门/ISO）、EV、ISO 上限、AE 锁、白平衡、抗频闪、`sync_params=true`、录卡（`record_start`/`record_stop`）。**ActiveTrack 6.0 锁定期间互斥（报 `0xe3`，先停跟随即可用）**：`exposure_mode="manual"`、`focus_mode="single"`、`product_showcase=true`。**仅非直播态支持**：`action="photo"`（直播报 `0xd9`）、`med_tele`、`hlg/dlog_m`、`photo_countdown`、`photo_ratio`。 |
| `pocket_track_subject` | 控制机身原生 ActiveTrack 6.0 目标锁定（`start`）、取消（`stop`）与状态查询（`status`）。 |

### microSD 照片

桌面原生桥在确认相机后按需访问同一私网主机的 FTP 服务。要求相机开放匿名只读访问，实际机型与固件支持情况待验证。单文件上限 25 MiB。大图通过独立内存管道缩放，图片附件为长边不超过 2048 像素、大小不超过 1 MiB 的 JPEG。原始文件不落地。清单中的编号限当前会话和最近一次清单使用。配对侧栏无权授予读取能力。隐私暂停会取消传输并清空编号。

### 移动与回帧的回执

`pocket_move_gimbal` 正常完成时仍返回转稳后的图像或视觉说明。若已确认过一次落稳，取景期间又出现姿态变化、离开目标范围或复位，工具返回一份不含图片的文字回执。DSH 和 MCP 均应先判断 `outcome`。MCP 的 `isError=false` 只表示工具已返回回执，不能据此说明目标保持成功。

| 字段 | 含义 |
|---|---|
| `outcome="partial"`、`code="drift"` | 取景前姿态发生变化，原本等待的帧失去有效性 |
| `movementApplied=true` | 本次收到运动指令成功应答，且首次落稳时沿请求方向的净位移超过抖动容差。不能保证当前仍停在目标 |
| `movementApplied=null` | 证据不足。例如初始位置已经处于容差内，未发出运动指令。不能推断未发生运动 |
| `atSettle` 与 `lastObserved` | 首次落稳与触发保护时的姿态。时间来自同一会话时钟，角度为度。后者并非实时读数 |
| `frameStatus="unconfirmed"`、`retryMotion=false` | 未返回已验证图像。禁止为补图直接重发移动，尤其是相对转角和速度扫拍 |

用 `pocket_status` 核对新姿态，待稳定后按需调用 `pocket_look(view="stable")`。旧版单行错误 `New movement after settling` 也应按此流程处理。该提示本身不能证明另一条运动命令抢占了控制权。限位、堵转、过期、取消和无有效链路等仍走原错误流程。低层会话仍拒绝失效的取景结果，通过 `GimbalFault.motionReceipt` 携带运动证据。

## 自定义宿主接入

1. 宿主提供 `ctx.tools`、`ctx.attachments`、DSH 主会话服务并注入 `ctx.openpocketPlatform`（包含 `ble`、`rtmp`、`audioOut`、`display`、`lifecycle` 五原语及 `acceptsImages`、`resolveCredential`）。
2. 插件配置支持 `controlRoute`（`sta` 或 `ble`）、`input`（`camera_mic` / `user_mic` / `both`）、`profile`（`480p` / `720p` / `1080p`，可选 `fps: 25 | 30`、`bitrateKbps: 1000..20000`）。工作台和机身麦电平固定使用 Pocket 3 音频，宿主可通过 `input` 和 `setInputMode` 独立选流。音频处理不内置语音识别逻辑，通过 `SpeechProvider` 与 `openpocket/audio-input` 事件留出接口。
3. 单次连接凭据默认只在内存中使用。macOS 与 iOS 用户可勾选「记住此次 Wi-Fi」将最近一次网络名称和密码保存到系统钥匙串。macOS 上如果之前记住过 Wi-Fi、后来又更新或重编了本机连接程序，系统可能会再问一次钥匙串授权，点「始终允许」或重输一次密码保存后就不会再弹（平时正常使用和纯插件更新不会弹窗）。若检测到旧版文件，请先清除旧记录并重新输入。没有系统存储能力时不会改用文件保存。
4. 未注入语音提供方也可以使用 `start` 和 `attach`。如需转写或播报，可在运行中调用 `setSpeechProvider`。宿主可在 `saveImage(input, {signal})` 中响应取消并中止尚未完成的附件写入。
5. 默认 Cordis 补丁允许共享相机。面板转交后，原会话仍接收主动观察。工具只可恢复本会话发起的暂停，人工暂停要由操作者在面板恢复。

```js
import { listenPocketPanel } from 'dsh-openpocket'

async function startSelected(ctx, selection, consent, signal) {
  return ctx.openpocket.start({ ...selection, ...consent, signal })
  // selection 含 sessionId、deviceId、receiver、ssid、password 与可选 resolution/fps/bitrateKbps
  // consent 含本次操作的 execute 与 confirmRisk
}

async function openWebPanel(ctx) {
  return listenPocketPanel(ctx.openpocket.panel, { enable: true })
}
```

## 平台交付

- [pocket-command.ts](src/pocket-command.ts) 管理 DSH 命令和侧栏会话，[console.ts](src/console.ts) 统一执行连接、隐私控制与清理流程。[platform.ts](src/platform.ts) 选择本机桥接、网络与凭据接口，[capabilities.ts](src/capabilities.ts) 按实际可用功能和访问身份控制面板与请求权限。
- 核心入口：[src/index.ts](src/index.ts)、[src/agent-tools.ts](src/agent-tools.ts)、[src/mcp.ts](src/mcp.ts)、[src/pocket-session.ts](src/pocket-session.ts)、[src/desktop-bridge.ts](src/desktop-bridge.ts)、[src/edge-policy.ts](src/edge-policy.ts)。
- 桌面端的 `macOS` 通过 `launchDesktopBridge` 连接 Apple Swift 助手，`Windows` 通过 `listWindowsPocketCameras` / `launchWindowsBridge` 对接原生助手或旧版桥。
- 移动端：iOS Fish Pocket 共享 `bridges/apple/` 核心；Android 适配契约见仓库 `docs/platforms/android.md`。
- 完整仓库索引见 `docs/DELIVERY.md`。
