# dsh-openpocket

让同一个 DeepSeek Harness（DSH）主会话零依赖接入 DJI Osmo Pocket 3 的实时画面、48 kHz 机身麦、三轴云台、相机参数与机身原生 ActiveTrack 6.0 智能跟随。包以纯 TypeScript 编写并分发预构建 ESM，运行依赖为零。加载 Cordis 补丁后仅注册服务与工具，只有经操作者显式启动并授权后才连接设备。

本包采用 [Apache-2.0](LICENSE) 许可证。

## 核对版本与构建号

当前源码对应 **0.1.0 本地候选版**。版本号来自 [package.json](package.json)。仓库保留 `private: true`，本地打包不会发布到 npm。此前的相机实测与合成媒体验证都有各自的适用范围，本次构建仍需分平台验收。

本机工作台和获授权的调试页会显示版本与 20 位十六进制构建号。诊断文本中的 `build`、模块导出的 `buildId` 和随发行件生成的 `release.json` 应一致。宿主可从 `dsh-openpocket/release` 导入 `version` 和 `buildId`。构建号取自插件交付内容的 SHA-256 摘要，原生桥源码包需分别核对完整校验值。

## Mac 控制台与安装

在 OpenPocket 仓库根目录运行 `sh bridges/apple/macos/build-mac-helper.sh --build-only` 编译 Apple 原生助手（默认路径 `~/.local/share/openpocket/bin/openpocket-mac`）。在官方 Mac DSH 的插件管理页导入核验过的 `dsh-openpocket-0.1.0.tgz` 并启用。

源码用户先在当前目录执行 `node build.mjs`。MCP 的 `pocket_console` 链接在本次服务期间可重复使用，请勿分享。

在对话中输入 `/pocket`，或在原生右侧栏 Guide 点击 **OpenPocket** 卡片启动面板；关闭标签或 `/pocket close` 自动释放会话。也可直接运行 `node bin/openpocket-console.mjs` 启动独立本机控制台，或运行 `node bin/openpocket-mcp.mjs` 启动零依赖标准 stdio MCP Server（向 Antigravity / Codex / Claude Code / Cursor 暴露全部 14 个 `pocket_*` 工具与 `pocket_console`）。完整仓库中的操作说明见 `docs/platforms/macos.md`。安装包不含 Mac 助手和仓库文档。

## Windows 桌面 DSH

导入同一 tgz 后，用 `/pocket` 或 Guide 卡片打开侧栏。若尚未安装原生桥，解压 `WindowsOpenPocketBridge-0.1.0-src.zip`，在解压目录运行 `bridges\windows\build-win-helper.cmd`。插件会自动查找 `openpocket-win.exe`，自定义位置可通过 `helperPath` 指定。沿用旧版 Python 和 FFmpeg 桥时，按源码包中的 `bridges/windows/README.md` 配置 `windowsPaths`。缺少关键桥文件时仍可打开面板，扫描和连接保持关闭。

插件与 Windows 桥须配套更新。Windows 使用 STA 模式。本机可选择已保存的 Wi-Fi 名称，也可手填。首次需要手动输入密码，插件不会读取 Windows 保存的 WLAN 密码。勾选「记住此次 Wi-Fi」后，起播成功时保存到 Windows 凭据管理器。点击「清除已保存的 Wi-Fi」即可移除该记录。相机推流 IPv4 留空时工作台自动校验并回填本次推流来源，也可手填固定地址。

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

## 注册的 14 个 AI 工具

`pocket_status.canConfirmPostMotionFrame` 为 `false` 时，`pocket_move_gimbal` 会在移动前拒绝请求。手动控制与预览仍可用。需要移动后取景或主动观察时，请标定接收延迟上界并重新连接。

| 工具名 | 能力说明 |
|---|---|
| `pocket_status` | 读取链路状态（BLE/RTMP/STA）、电量、温度、SD 剩余容量、云台姿态/模式、`limitAxes`/`gimbalLimits`、预设机位、智能跟随、隐私暂停、只读主动观察状态（`watching`）与连接阶段/最近错误。 |
| `pocket_reconnect` | 受控 STA 重连上次成功连接的单台 Pocket 3（复用系统凭据库已保存的单条 Wi-Fi，严禁 AP 切网，触发时在面板显示状态提示条且不泄露 URL）。新设备或新 Wi-Fi 需在面板重新输入。 |
| `pocket_diagnostics` | 只读查看尾部脱敏运行诊断日志（阶段、错误码、耗时与各链路事件），未连接时同样可用。 |
| `pocket_look` | 获取最新清晰帧（`stable`）或近期变化序列（`recent`）。 |
| `pocket_zoom` | 对最新画面的归一化 ROI 局部放大裁剪，便于读清文字与细节。 |
| `pocket_compare_frames` | 曝光补偿 `16×9` 亮度网格变化检测，只返回纯 JSON 变化指标与热点 ROI（不吐原图，大幅节省 VLM Token）。 |
| `pocket_privacy_pause` | 暂停或恢复向宿主、AI 和本机流提供画面与麦克风音频。机身 SD 卡录制由相机独立控制。 |
| `pocket_move_gimbal` | 三轴相对转角（yaw ±240° / pitch ±120° / roll ±45°，自动分段）、绝对角度目标或 `04/0C` 定时速度扫拍（5–120°/s），转稳取帧并在触限时返回明确轴向诊断。 |
| `pocket_stop_gimbal` | 立即刹停当前云台转动（可选同时取消 ActiveTrack），不断直播流。 |
| `pocket_gimbal_path` | 按已存 A/B/C 机位或自定义航点（含 `roll_deg`）执行多点平滑巡航。 |
| `pocket_recenter` | `center` 全轴回中、`selfie` 180° 翻转、`pitch_and_yaw` 或单轴复位（`pitch_only`/`yaw_only`/`roll_only`）。 |
| `pocket_gimbal_settings` | 切换 4 种云台模式（`follow`/`tilt_locked`/`fpv`/`lock`）、手柄跟随速度（`speed`）、远程转速（5–120°/s）、渐进/线性曲线及 A/B/C 机位读写。 |
| `pocket_camera_control` | 调节或只读回读相机参数。**纯 RTMP 直播态实测生效**：变焦 `1.0–4.0×`（20–80mm 等效焦距）、对焦（AF-C/AF-S）、产品展示、曝光（AE/M + 手动快门/ISO）、EV、ISO 上限、AE 锁、白平衡、抗频闪、`sync_params=true`、录卡（`record_start`/`record_stop`）。**ActiveTrack 6.0 锁定期间互斥（报 `0xe3`，先停跟随即可用）**：`exposure_mode="manual"`、`focus_mode="single"`、`product_showcase=true`。**仅非直播态支持**：`action="photo"`（直播报 `0xd9`）、`med_tele`、`hlg/dlog_m`、`photo_countdown`、`photo_ratio`。 |
| `pocket_track_subject` | 控制机身原生 ActiveTrack 6.0 目标锁定（`start`）、取消（`stop`）与状态查询（`status`）。 |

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
