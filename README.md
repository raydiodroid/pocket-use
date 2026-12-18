# OpenPocket

> 简体中文 | [English](README_EN.md)
>
> **Apache-2.0** · **零第三方运行时依赖（Pure TS / ESM）** · **DJI Osmo Pocket 3（HG212 / PP-101）** · **DeepSeek Harness 插件与原生硬件桥**

**1.0.0 本地候选版**。此版本尚未正式发布，各平台仍需用候选包进行现场验收。历史实测和本次离线检查的范围见[当前状态](docs/STATUS.md)。

OpenPocket 让 **DJI Osmo Pocket 3** 成为 **DeepSeek Harness（DSH）**、**MCP 客户端（Antigravity / Codex / Claude Code / Cursor）** 或独立本机控制台的具身相机：无需依赖 DJI Mimo，直接通过蓝牙与局域网接入 Pocket 3 的实时画面、48 kHz 机身内置麦克风、三轴云台、直播态相机参数与机身原生 ActiveTrack 6.0 智能跟随。

核心插件 [`dsh-openpocket`](dsh-openpocket/README.md) 采用纯 TypeScript / 预构建 ESM 实现，运行时零外部依赖；底层由薄原生硬件桥接（Apple Swift / Windows）处理 BLE、RTMP 解码、UDP:9004 双向控制与音频设备。Live2D 通话由独立项目 `dsh-live2dcall` 维护。

---

## 系统架构

```mermaid
flowchart LR
  P3["DJI Osmo Pocket 3 (HG212)<br/>BLE GATT · RTMP 480p-1080p + 48kHz Mic · STA UDP:9004"]
  Bridge["原生硬件桥接<br/>macOS / iOS Swift · Windows WinRT/FFmpeg · Android 契约"]
  Plugin["dsh-openpocket (纯 TS / ESM · 零运行时依赖)<br/>DUML 白名单 · 状态机 · 16×9 差分 · 12 AI 工具 · MCP Server · Web 工作台"]
  Host["AI 宿主<br/>DeepSeek Harness 插件 / 标准 stdio MCP (openpocket-mcp)"]
  Ext["扩展消费端<br/>外部 SpeechProvider / 桌面宠物 / 127.0.0.1 只读流"]

  P3 <-->|"BLE 配对与起停播 / STA 控制 / RTMP 音视频"| Bridge
  Bridge <-->|"五原语私有通道 (NDJSON / socketpair / WSS)"| Plugin
  Plugin <--> Host
  Plugin --> Ext
```

各端使用同一份插件处理 DSH 会话、连接流程、控制指令、工具与隐私暂停。平台适配器负责选用本机桥、网络接口、系统凭据和音视频设备。工作台与服务端依据适配器提供的能力和访问身份决定哪些操作可用。例如 Windows 使用 STA，Mac 还可选择相机 AP 和经授权的自动切网。详见[架构与宿主契约](docs/ARCHITECTURE.md)。

---

## 核心能力

- **脱离 DJI Mimo 独立起停播**：完整实现 BLE 扫描（双端均支持信号强度显示）、配对（`07/45`）、进退直播（`02/E1`）、Wi-Fi 入网（`07/47`）、RTMP 配置（`08/78`）与起停播（`02/8E`）。支持 `480p / 720p / 1080p`（含竖屏 1080p）、`25 / 30 fps`、面板提供 6 档实机满帧码率预设（`1 / 1.5 / 2 / 3 / 4 / 6 Mbps`）与自适应开关，可选 `copy2SD` 边推边录卡（默认 `720p · 30 fps · 3000 kbps` + 48 kHz 机身麦），也支持相机热点 AP 直连（UDP:9004 原生 H.264 视频）。
- **低延迟持续图传与可拖拽自适应悬浮小窗**：工作台使用原生持续 MJPEG 流（`/api/preview-stream`，背压丢旧帧、支持外网代理自动回退单帧快照）按源帧率推送画面；下滑离开主画面时自动浮出右上角小窗（竖屏画面自动适配竖向比例），支持鼠标/触控自由拖拽定位，也可在取景栏点「小窗」手动固定，隐私暂停或停播立即清除。
- **三栏对称云台操控、1:1 实测转速标定与固件怪癖补偿（STA UDP:9004）**：中心 360° 虚拟摇杆与外圈长按直接驱动 `04/0C` 连续速度流（按 Pocket 3 真机 `21.6 wire units / (°/s)` 线性标定，实现 `5–120°/s` 真实 1:1 角速度、`30 / 60 / 90 / 120°/s` 四档刻度、默认 `60°/s`、0 ms 即时反向、STA 同步撤销旧槽位重试、松手零速刹停），外圈点按 5° 微调（`04/14`）；左侧快捷动作（回中 / 180° 翻转 / 不断流刹停），右侧 4 种工作模式（跟随 / 俯仰锁 / FPV / 锁定，自动追踪前态补偿 Pocket 3 `lock` 模式 Yaw 符号继承怪癖）。独立区分远程转速（`5–120°/s`，渐进 / 线性曲线）与手柄跟随速度（`04/50`），支持 A/B/C 机位预设、多点航迹巡航（`pocket_gimbal_path`）、电量充电状态（`0D/02`）与 `04/05` 实时堵转 / 机械限位诊断。
- **机身原生 ActiveTrack 6.0 智能跟随**：直播不断流下支持在工作台取景窗点击/拖拽「框选跟随」，或由 AI 调用 `pocket_track_subject` 下发 `02/A6` 目标框、`02/A5` 状态轮询与 `02/89` 实时追踪框回传（已在 Pocket 3 `01.07.05.01` RTMP 直播态实测验证），机身端手动取消跟随后界面自动同步清除追踪框。
- **直播态相机控参、省 Token 主动巡检与软隐私暂停**：常驻 `1.0×–4.0×` 数码变焦（`02/B8` 按 20 mm 等效焦距 `0.1 mm` 单位编码 `200..800`）与默认折叠、展开自动只读回读的高级参数区（对焦、产品展示、AE 锁、曝光 AE/M、EV、白平衡、ISO、ISO 上限、手动快门、抗频闪）；内置零均值曝光补偿 `16×9` 亮度网格差分（`pocket_compare_frames` 仅吐纯 JSON 热点，静止场景大幅节省 VLM Token）与保持连接的「隐私暂停」。
- **多路音频、本机只读流与跨会话生态扩展**：默认启用跨会话共享（`sessionScope: shared`），不内置 STT/TTS，通过 `ctx.openpocket` 运行时扩展（`setSpeechProvider`、`notifyExternalPlayback`、`onVideoFrame`、`setInputMode`、`setWatch`）与 `openpocket/audio-input` 事件对接外部语音服务或宠物插件；工作台固定使用 Pocket 3 机身麦，DSH 宿主可独立选择输入源。工作台可按需在 `127.0.0.1` 暴露只读 `/video/mjpeg`、`/snapshot.jpg`、`/audio/wav`、`/audio/pcm`。
- **设备写入与隐私边界**　TypeScript 校验设备指令。Apple 桥独立复核指令，Windows 适配器复用同一套规则，原生进程负责传输检查。仅在用户勾选且起播成功后，才将本次 Wi-Fi 凭据存入 Apple 钥匙串或 Windows 凭据管理器。密码不回传网页也不进诊断日志；本机调试入口默认关闭，开启后仅签发 `0600` 权限、30 分钟自动撤销的回环租约。

---

## 平台支持与验证状态

> 以下明确区分「实机验证记录」与「离线编译/单测/契约」，详见 [当前进展与实机验证状态](docs/STATUS.md) 与 [交付与现场验收](docs/DELIVERY.md)。

| 平台 | 运行形态 | 硬件桥实现 | 当前状态 |
|---|---|---|---|
| **macOS** | 官方桌面 DSH 插件 / 独立本机控制台 | Apple Swift（CoreBluetooth / VideoToolbox / AudioToolbox / CoreWLAN） | 主开发与真机验证平台（`HG212 / 01.07.05.01` 已验证核心链路；最新 RC 离线加固变更待实机复验） |
| **iOS** | 单 App 侧载（[`imsai-sh/fish-pocket`](https://github.com/imsai-sh/fish-pocket)） | 共享 `bridges/apple/` Swift + 静态 N-API | 共享源码、离线自测与 iOS SDK 类型检查通过（含 `expectedPeer == nil` 自动锁源），待签名侧载实机验收 |
| **Windows** | 官方桌面 DSH 插件 | [Windows 桥与配置](bridges/windows/README.md)（WinRT GATT C++ + Python/FFmpeg/WinMM worker） | 已在 Windows x64 + 真实 Pocket 3（`01.07.05.01`）完成 `480p/720p/1080p`（含竖屏）推流、逐档码率、`04/0C` 连续摇杆、`/api/preview-stream`、隐私暂停与日常 DSH 部署验收 |
| **Android** | DSH Go 宿主插件 | 复用同一份 ESM + `createDesktopBridge` / 127.0.0.1 本机桥 | JS 适配与 [Android 桥接契约](docs/platforms/android.md) 就绪，待 Kotlin/Java 宿主侧实现与实机验收 |
| **远程网页** | `@linxin666/dsh-remote-web-ui` 侧栏代理 / 可选 WSS 反向桥 | `/sidebar/openpocket` 同源代理 + `remote-bridge.ts` | 离线单测覆盖完整，户外真机端到端验收待开展 |

---

## 快速上手（macOS）

前置条件：macOS 14+、Node.js `22.13+`、Swift 命令行工具。

### 方式一：独立本机图形控制台

```sh
sh bridges/apple/macos/build-mac-helper.sh
```

脚本会编译 Apple 原生助手 `openpocket-mac`（默认输出至 `~/.local/share/openpocket/bin/openpocket-mac`）、构建 `dsh-openpocket`，并在终端打印本次服务运行期间有效的本机回环地址（`127.0.0.1` 随机端口 + 64 位十六进制随机路径）。后续可直接启动：

```sh
node dsh-openpocket/bin/openpocket-console.mjs
```

### 方式二：安装到 DeepSeek Harness（DSH）

1. 在仓库根目录仅编译原生助手：
   ```sh
   sh bridges/apple/macos/build-mac-helper.sh --build-only
   ```
2. 在仓库根目录生成本地候选包并核对摘要。
   ```sh
   python3 -B scripts/package_openpocket.py ./outputs/release
   (cd outputs/release && shasum -a 256 -c SHA256SUMS)
   ```
3. 在 DSH「设置 → 插件管理 → 添加插件 → 安装第三方插件」中导入 `outputs/release/dsh-openpocket-1.0.0.tgz` 并重启。
4. 在任意对话输入 `/pocket`，或在右侧栏 Guide 点击 **OpenPocket** 卡片开启工作台，即可让模型直接调用下方 12 个 AI 工具。

### 方式三：作为零依赖 MCP Server 接入 Antigravity / Codex / Claude Code / Cursor

从源码运行时，先在仓库根目录执行 `(cd dsh-openpocket && node build.mjs)`。发行包已包含 `lib/`，解包后可直接使用 `package/bin/openpocket-mcp.mjs`。配置文件中的路径应替换为本机入口的绝对路径。

```json
{
  "mcpServers": {
    "openpocket": {
      "command": "node",
      "args": ["/path/to/OpenPocket/dsh-openpocket/bin/openpocket-mcp.mjs"]
    }
  }
}
```

- **macOS**：自动使用已编译的 `~/.local/share/openpocket/bin/openpocket-mac`（也可用 `--helper /abs/path` 指定）。
- **Windows**　请同时升级本次插件与 Windows 桥。默认从 `~/.dsh/profiles/desktop/cordis.patch.yml` 中读取唯一可识别的 OpenPocket `windowsPaths` 配置。多个实例或自定义 YAML 结构请用 `--windows-paths /abs/path.json` 或分别指定 `--python`、`--worker`、`--ble`、`--ffmpeg`。
- 调用 `pocket_console` 可按需获取本机控制台链接，macOS 也可用 `--open`。该地址在服务运行期间可重复使用，拥有面板操作权限，请勿分享。关闭 MCP 服务后地址失效。标准输入关闭会取消设备任务，每条 JSON-RPC 消息须以换行结束。

详细连接向导、热点排查与错误码说明见 [macOS 图形控制台快速上手](docs/platforms/macos.md)。其他平台接入见 [架构与传输协议](docs/ARCHITECTURE.md)、[Windows 桥与配置](bridges/windows/README.md)、[iOS Fish Pocket 集成](docs/platforms/ios.md) 与 [Android DSH Go 桥接](docs/platforms/android.md)。

---

## 12 个 DSH AI 工具速查

| 工具 | 作用与调用建议 |
|---|---|
| `pocket_status` | 读取链路状态（BLE/RTMP/STA）、电量、温度、SD 剩余容量、云台姿态/模式、`limitAxes`/`gimbalLimits`、已存机位、跟随与隐私暂停状态（建议先调用）。 |
| `pocket_look` | 获取最新清晰帧（`stable`）或近期变化序列（`recent`）。长时守望建议先用 `pocket_compare_frames` 节省图片 Token。 |
| `pocket_zoom` | 对最新画面的归一化 ROI `[0..1]` 局部放大裁剪，用于读清远处文字、标签或细节。 |
| `pocket_compare_frames` | 零均值曝光补偿 `16×9` 亮度网格变化检测，**仅返回纯 JSON 变化指标与热点区域**、不吐原图，大幅节省 VLM Token。 |
| `pocket_privacy_pause` | 暂停向宿主、AI 和本机流交付画面与音频。工具仅能恢复同一会话发起的暂停，操作者手动暂停须在面板恢复；连接保持，机身 SD 卡录制由相机独立控制。 |
| `pocket_move_gimbal` | 支持相对转角（yaw ±240°、pitch ±120°、roll ±45°，超 45°/30° 自动分段）、相对手柄绝对角度目标（yaw `[-235,58]`、pitch `[-70,120]`、roll `[-45,45]`）及定时平滑速度扫拍（`04/0C` 1:1 实测标定 5–120°/s），转稳返回实拍图；触限时由机身与本地双层停转并上报限位轴与退出建议。 |
| `pocket_stop_gimbal` | 取消当前云台动作并尝试制动，可选同时取消 ActiveTrack；不断直播流，分别报告本地取消与制动应答。 |
| `pocket_gimbal_path` | 按已存 A/B/C 机位或自定义航点（含 `roll_deg`、`yaw_relative_deg [-235,58]`、`pitch_deg [-70,120]`）执行多点平滑巡航，可随时通过 `pocket_stop_gimbal` 中断。 |
| `pocket_recenter` | `center` 全轴回中、`selfie` 180° 双向翻转、`pitch_and_yaw`，或单轴复位（`pitch_only`/`yaw_only`/`roll_only`）。 |
| `pocket_gimbal_settings` | 切换 4 种云台模式（`follow`/`tilt_locked`/`fpv`/`lock`）、手柄跟随速度（`speed`）、远程转速（5–120°/s）、渐进/线性曲线及 A/B/C 机位读写。 |
| `pocket_camera_control` | 调节或只读回读相机参数。**纯 RTMP 直播态实测生效**：变焦 `1.0–4.0×`、对焦（AF-C/AF-S）、产品展示、曝光（AE/M + 手动快门/ISO）、EV、ISO 上限、AE 锁、白平衡、抗频闪、`sync_params=true`、录卡（`record_start`/`record_stop`）。**ActiveTrack 6.0 锁定期间互斥（固件报 `0xe3`，停跟随即可用）**：`exposure_mode="manual"`、`focus_mode="single"`、`product_showcase=true`。**仅非直播态支持**：`action="photo"`（直播报 `0xd9`）、`med_tele`、`hlg/dlog_m`、`photo_countdown`、`photo_ratio`（`16:9`/`1:1`）。 |
| `pocket_track_subject` | 机身原生 ActiveTrack 6.0 智能跟随（`start` 归一化框选锁定、`stop` 取消、`status` 查询）。 |

---

## 设计与操作边界

- **机身屏显与 USB 边界**：已在实机（`HG212 / 01.07.05.01`）完成 `2ca3:0020`（USB IF4 + RNDIS）与 `2ca3:0023`（USB Webcam）纯只读核验，确认未越狱零售固件不存在自定义屏幕 OSD/GUI 注入入口或隐藏调试 Shell。所有表情、卡片、字幕与交互界面均收敛于宿主侧（详见 [USB 与机身屏显边界实测](docs/research/USB_AND_DISPLAY_BOUNDARY.md)）。
- **推流核验与延迟上界**：相机 IPv4 留空时，工作台自动校验并回填本次推流来源。手填地址时只接受指定来源。控制台高级选项默认预填 Pocket 3 5 GHz STA 实测保守延迟上界 `600 ms`（720p 解码落稳 ≤ 159 ms、1080p ≤ 244 ms），可按实际网络调大或清空。清空或通过接口省略 `maximumDelayMs` 导致 `pocket_status.canConfirmPostMotionFrame` 为 `false` 时，仍可预览和手动控制，`pocket_move_gimbal` 会在发令前拒绝请求，手动移动后取景与主动观察也需填回实测延迟上界后重连。
- **隐私与停播顺序**：隐私暂停会立即丢弃排队媒体，停播先关闭宿主媒体分发再等待相机应答；纯回中仅核对姿态，配置独立视觉服务时仅在需要画面时调用。
- **会话作用域**：默认 `sessionScope: shared` 允许跨会话转交面板控制（原会话仍接收主动观察和模型回复）；需要严格单会话隔离时可配置 `sessionScope: bound`。
- **源码与安装包边界**：插件 `.tgz` 安装包不含仓库测试与构建脚本，请在完整仓库执行离线验证；现场验收顺序见 [交付与现场验收](docs/DELIVERY.md#验收顺序)。

---

## 文档导航与目录结构

| 文档 | 说明 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 插件分层、五原语、原生管道与 WSS 远程桥、主动观察与语音契约 |
| [docs/STATUS.md](docs/STATUS.md) | 各平台实测状态、已标定基线与待验项 |
| [docs/DELIVERY.md](docs/DELIVERY.md) | 三件源码发行物构建、复现校验、宿主离线联测与现场验收顺序 |
| [docs/platforms/macos.md](docs/platforms/macos.md) | macOS 控制台、DSH 安装、工作台操作与错误码排查 |
| [bridges/windows/README.md](bridges/windows/README.md) | Windows 原生桥编译、配置与桌面接入 |
| [docs/platforms/ios.md](docs/platforms/ios.md) | iOS Fish Pocket 单 App 侧载集成指南 |
| [docs/platforms/android.md](docs/platforms/android.md) | Android DSH Go 桥接契约 |
| [docs/research/DUML_COMMAND_TABLE.md](docs/research/DUML_COMMAND_TABLE.md) | 离线解析的 DUML 命令表与协议坐标 |
| [docs/research/USB_AND_DISPLAY_BOUNDARY.md](docs/research/USB_AND_DISPLAY_BOUNDARY.md) | USB 控制面与机身屏显边界只读实测报告 |
| [docs/MIGRATION.md](docs/MIGRATION.md) | 早期调研迁入与文件隔离说明 |

```text
OpenPocket/
├── dsh-openpocket/          # 跨平台零依赖 DSH / MCP 插件（无环分层 TS 源码、ESM、Web 工作台、Node 单测）
├── bridges/                 # 原生硬件桥接
│   ├── apple/               #   Apple 共享 Swift 核心（macOS & iOS）与 macos/ 助手入口及构建脚本
│   └── windows/             #   Windows 自包含桥（WinRT GATT C++、Python/FFmpeg/WinMM worker 与 RTMP 接收器）
├── scripts/                 # 离线打包（package_openpocket.py）与文档校验（check_openpocket_docs.py）
├── tools/                   # DJI 协议参考与离线 CLI 工具（DUML / UDP Datalink / RNDIS / Livestream）
├── tests/                   # Python 离线单测、Swift 冒烟（swift/）、宿主联测（harness/）与性能基准（bench/）
└── docs/                    # 架构、状态、交付、分平台指南（platforms/）与协议调研（research/）
```

> 早期硬件逆向、固件分析与探针脚本已隔离在 `.gitignore` 忽略目录 `archive/`，不包含在公开代码库中。

---

## 离线验证

以下命令完全离线运行，**不连接相机、不读写 SD 卡、不修改网络设置**（离线检查通过不等同于实机硬件验收）：

```sh
python3 -B tools/duml.py
python3 -B -m unittest discover -s tests -v
(cd dsh-openpocket && node build.mjs && node --test test/*.test.mjs)
python3 -B scripts/check_openpocket_docs.py
```

发布前使用本机已有的 TypeScript 编译器执行严格检查。普通构建和插件运行无需 `tsc`。

```sh
(cd dsh-openpocket && tsc --noEmit)
```

Apple 原生桥接离线自测（macOS）：

```sh
swiftc -swift-version 5 -target "$(uname -m)-apple-macos14" -warnings-as-errors \
  -D OPENPOCKET_SELF_TEST bridges/apple/*.swift -o /tmp/openpocket-selftest
/tmp/openpocket-selftest --self-test
```

用已有的 Node.js 22.13+、npm 和 Python 构建三个本地发行件。如需保留另一份同版本构建，请选用新目录。

```sh
python3 -B scripts/package_openpocket.py ./outputs/release
(cd outputs/release && shasum -a 256 -c SHA256SUMS)
```

输出包含 `dsh-openpocket-1.0.0.tgz`、`AppleOpenPocketBridge-1.0.0-src.zip`、`WindowsOpenPocketBridge-1.0.0-src.zip`、`release.json` 和 `SHA256SUMS`。版本号只取自 [package.json](dsh-openpocket/package.json)。核对本机工作台「脱敏诊断日志与调试」下的构建号与 `release.json` 中的 `buildId`，可区分同版本的不同插件内容。原生桥分别按 ZIP 的完整 SHA-256 核验。参见[复现与校验](docs/DELIVERY.md#复现与校验)。

---

## 许可证与声明

本项目采用 [Apache-2.0](LICENSE) 许可证。OpenPocket 为独立的开源社区项目，与大疆创新（DJI）无官方关联。涉及相机实机操控、网络配置与设备接入的操作请始终在自有设备与显式授权下进行。
