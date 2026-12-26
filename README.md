![PocketUse](docs/assets/hero.png)

<div align="center">

# PocketUse

**让 AI 助手直接连接并操控 Pocket 云台相机（如 Osmo Pocket 3）的本机插件与 MCP 服务。**

安装后，你常用的 AI（DeepSeek Harness、Codex、Antigravity、Claude、Cursor、Gemini CLI 等）可以在对话中直接读取相机的实时画面与机身麦克风收音，并自主控制三轴云台转动、目标跟随、变焦对焦和机身录卡；同时提供本机控制面板，方便你随时手动摇杆接管或一键暂停画面。

[![GitHub Release](https://img.shields.io/github/v/release/raydiodroid/pocket-use?include_prereleases&style=flat-square&label=release&color=4D6BFE)](https://github.com/raydiodroid/pocket-use/releases) [![Downloads](https://img.shields.io/github/downloads/raydiodroid/pocket-use/total?style=flat-square&label=downloads&color=0ea5e9)](https://github.com/raydiodroid/pocket-use/releases) [![License](https://img.shields.io/github/license/raydiodroid/pocket-use?style=flat-square&color=10b981)](LICENSE) [![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-339933?style=flat-square&logo=node.js&logoColor=white)](docs/INSTALL.md) [![GitHub Stars](https://img.shields.io/github/stars/raydiodroid/pocket-use?style=flat-square)](https://github.com/raydiodroid/pocket-use/stargazers)

**简体中文** · [English](README_EN.md)

</div>

---

## 🎯 适用场景与核心亮点

- 👀 **让 AI 看见真实桌面与周围环境**：无需反复拍照上传，AI 可在对话中直接抓拍现场画面、比对前后变化并结合机身收音，适用于实物问答、桌面硬件排障、白板笔记识别与现场展示协助。
- 🕹️ **自动运镜、多机位巡检与智能跟拍**：AI 可驱动云台 360° 转向、精确定位、180° 自拍翻转、按 A–F 预设机位自动巡航，或调用机身原生 ActiveTrack 6.0 在你走动讲解、录制视频时全程自动锁定跟随。
- 💻 **跨系统与主流 AI 客户端即插即用**：原生支持 **macOS** 与 **Windows**（内置单文件原生硬件桥，免安装 Python 与 FFmpeg，零第三方 npm 运行时依赖）；一行命令即可接入 DeepSeek Harness、Codex、Antigravity、Claude Code / Desktop、Cursor 与 Gemini CLI。
- 🛡️ **人机随时切换与本地隐私可控**：内置右侧栏与浏览器本机遥控台，你可随时拖动虚拟摇杆人工接管；点击「隐私暂停」立即清空缓存并切断向 AI 输出的画面与声音，Wi-Fi 密码仅按需保存在系统钥匙串或 Windows 凭据管理器中。

## 🚀 快速安装

环境要求：**macOS** 或 **Windows**，已安装 `Node.js 22.13+`（源码构建时 macOS 需 `Swift CLI`，Windows 需 VS C++17 `cl.exe`）。

```sh
git clone https://github.com/raydiodroid/pocket-use.git
cd pocket-use
node scripts/install.mjs --target auto
```

也可指定要接入的目标客户端（`dsh` / `antigravity` / `codex` / `claude-code` / `claude-desktop` / `cursor` / `gemini`）：

```sh
node scripts/install.mjs --target dsh
node scripts/install.mjs --target antigravity,codex
```

安装完成后打开面板的方式：

- **DeepSeek Harness**：重启应用，在对话输入 `/pocket`，或点击右侧栏 **PocketUse** 卡片。
- **Codex 桌面端**：重启应用，从对话右侧面板选择 **PocketUse**（详见 [Codex 侧栏配置](docs/INSTALL.md#codex-对话侧栏)）。
- **Antigravity**：直接在右侧栏打开 **PocketUse** 面板。
- **Claude / Cursor 等标准 MCP 客户端**：在对话中让 AI 调用 `pocket_console`，用浏览器打开返回的本机地址。
- **独立浏览器控制台**：终端运行 `node dsh-pocket-use/bin/pocket-use-console.mjs`，在浏览器打开输出的地址。

> 完整平台说明与手动 CLI / JSON / TOML 配置见 [docs/INSTALL.md](docs/INSTALL.md)。

## 🔗 连接相机方式

- 📶 **无线连接（主力推荐 · 全功能）**：开启 Pocket 3，点击「扫描附近设备」，选择相机与 Wi-Fi 网络后点击「配对并起播」（首次配对在机身屏幕点确认）。支持实时画面、机身麦克风、三轴云台、ActiveTrack 6.0 跟随及 A–F 六机位保存。（Codex 侧栏支持已保存或系统授权读取的 Wi-Fi，首次手动输密码请用独立控制台；断流自动重连需在本机主动开启，仅限同一台相机与同一已保存网络。）
- 🎥 **USB 实时取景（Webcam · 实验性 · 免配对即插即看）**：用数据线连接一台 Pocket 3，机身选择「网络摄像头 / Webcam」，在面板顶部选择「USB 实时取景 (Webcam)」（默认 720p、30 fps、无声，不向外部推流）。macOS 已实机验证预览、机身麦与 AI 取图，可勾选「蓝牙只读遥测」查看姿态与电量，驱动支持时可用摇杆步进、回中、变焦与保存本次连接的六个机位。详见 [Webcam 说明](dsh-pocket-use/README.md#usb-实时取景-webcam)。
- 🔌 **USB 有线直连（RNDIS · 有线控制与读卡）**：数据线连接相机后在机身选「文件传输」，在面板刷新网卡并选择「USB 有线直连 (RNDIS)」。该模式无实时预览，用于有线操控云台及调用 `pocket_fetch_media` 读取卡内照片。各模式与新机型验证进度见 [当前状态](docs/STATUS.md)。

## 🎛️ 控制台界面与按钮说明

面板从上到下分为五个功能区，既可配合 AI 对话实时观察状态，也可单独作为桌面无线遥控器使用：

1. **顶栏与链路状态灯**
   - `BLE`：蓝牙控制链路状态，负责设备扫描、配对确认、Wi-Fi 入网与推流启停。
   - `RTMP`（或 `USB`）：实时视频画面与机身麦克风音频传输状态。
   - `STA`：局域网 `UDP:9004` 低延迟双向控制链路状态，负责云台运动、姿态遥测、光学参数与智能跟随。
2. **连接向导**（连接成功后自动折叠为「已连接」条，点击可再次展开）
   - `扫描附近设备`：通过蓝牙搜索周围开机的相机候选列表。
   - `连接模式`：在无线热点/路由器（STA）、相机热点直连（AP）、USB 实时取景（Webcam）与 USB 有线直连（RNDIS）之间切换。
   - `Wi-Fi 与画质设置`：选择或填写网络，支持勾选「记住此次 Wi-Fi」或「清除已保存的 Wi-Fi」；可设推流分辨率（`480p / 720p / 1080p`）、帧率（`25 / 30 fps`）与目标码率（`自适应` 或 `1–6 Mbps`）。
   - `高级选项`：可切换控制通道、调整延迟上界（默认 `600 ms`）、勾选「推流同时录卡 (copy2SD)」、「强制首次配对」及「断流后自动重连」。
   - `一键重连上次相机` / `配对并起播`：免密快速重连上次绑定的单台相机，或发起新连接。
3. **实时取景窗与遥测栏**
   - **顶部状态标签**：实时显示机身 **电量**（含充电与低电提示）、**温度**、当前 **云台模式**、**机身状态**（直播 / 录卡）与 **SD 卡剩余容量**。
   - `小窗` / `收起`：「小窗」将画面固定为右上角悬浮画中画（向下滚动离开主画面时也会自动浮出，支持拖拽移动与点击返回）；「收起」可折叠预览区域节省空间，不断开推流。
   - **底部姿态与音量条**：实时显示云台 `Yaw / Pitch / Roll` 三轴角度、电机 **堵转 / 限位** 预警，以及机身麦克风 `Mic` 实时电平（dBFS）。
4. **云台操控与相机参数工作台**
   - **左侧快捷动作**：`回中`（回到正前方初始角度）、`180° 翻转`（前朝拍摄与朝内自拍一键切换）、`停止云台`（立即中断当前转动或机位巡航并原地悬停，图传不断开）。
   - **中心一体式操控盘**：按住中心虚拟摇杆拖拽可 360° 无级转向（松手自动请求制动）；点按外圈 `↑ ↓ ← →` 每次精确微调 `5°`，长按连续转向。
   - **右侧云台模式**：`跟随`（水平与俯仰跟随手柄，横滚保持水平）、`俯仰锁`（仅水平跟随，俯仰锁定水平）、`FPV`（三轴全部跟随手柄动态倾斜）、`锁定`（镜头锁定固定空间朝向，不随手柄摆动）。
   - **转速与响应曲线**：拖动滑块或点击 `30° 慢 / 60° 中 / 90° 快 / 120° 极速` 设定云台远程转速；`手柄跟随:慢/中/快` 独立调节手持机身时的物理跟随速度；`渐进 / 线性` 切换柔和起步加速或恒速响应曲线。
   - **机位（A–F 预设与巡航）**：可将当前视角命名保存至 `A–F` 六个本机槽位，点击槽位一键回位；保存两个及以上机位后点击 `巡航` 可按顺序自动往返巡视。
   - **变焦**：直播态直接切换 `1× / 1.5× / 2× / 3× / 4×`（等效 20–80mm）。
   - **高级参数**：展开后自动同步机身当前设置，支持切换 **对焦**（`AF-C` 连续追焦 / `AF-S` 单次对焦）、`产品展示`（近景优先对焦）、`AE 锁`（锁定曝光亮度）、**曝光模式**（自动 `AE` / 手动 `M`）、**EV 补偿**、**白平衡**（自动 / `3200K–7500K`）、**ISO 与 ISO 上限**、**快门速度**、**抗频闪**（自动 / `50 Hz` / `60 Hz`）以及 `从机身读取`。
5. **底部快捷与安全控制栏**
   - `紧急停播`（红色按钮）：最高优先级安全开关，立即撤销所有控制指令、请求云台制动并断开推流。
   - `框选跟随` / `取消跟随`：点「框选跟随」后在取景画面上点击或拖拽框选目标，触发机身 ActiveTrack 6.0 智能锁定跟随（画面出现绿色 `跟随中` 框）；跟拍时点「取消跟随」立即停止跟踪。
   - `隐私暂停`：保持设备连接不断开，但立即清空并暂停向 AI 与宿主面板输出一切画面和声音（不影响机身 SD 卡独立录制）。
   - `停止直播`：正常结束相机推流并释放本次连接。

## 🤖 AI Agent 工具速查

供 AI Agent 与开发者快速检索可用能力（MCP 模式下共暴露 16 个标准工具，详细参数见 [工具手册](dsh-pocket-use/README.md)）：

- **视觉观察与读卡**：`pocket_look`（抓拍当前画面）、`pocket_compare_frames`（前后画面变化比对）、`pocket_zoom`（画面局部裁剪放大）、`pocket_fetch_media`（按需读取 SD 卡照片）
- **云台运动与机位**：`pocket_move_gimbal`（按方向或角度转动）、`pocket_recenter`（回中 / 180° 自拍翻转）、`pocket_gimbal_path`（多点轨迹与巡航）、`pocket_gimbal_settings`（切换模式、转速与 A–F 预设）、`pocket_stop_gimbal`（紧急制动）
- **跟随与光学控制**：`pocket_track_subject`（框选启停 ActiveTrack 6.0 跟随）、`pocket_camera_control`（变焦、对焦、产品展示、AE 锁、曝光、白平衡、ISO、快门与录卡）
- **会话、连接与安全**：`pocket_console`（打开本机控制台）、`pocket_status`（查询电量、温度、姿态与链路状态）、`pocket_reconnect`（已绑定单台相机免密 STA 重连）、`pocket_privacy_pause`（启停隐私暂停）、`pocket_diagnostics`（读取脱敏诊断信息）

## 🏗️ 系统架构

![PocketUse 系统架构](docs/assets/architecture.zh.png)

PocketUse 采用两层无环架构，兼顾跨平台零配置体验与严格的安全隐私边界：

- **多平台单文件原生硬件桥（`bridges/`）**：macOS 使用原生 Swift 助手（CoreBluetooth / VideoToolbox / AudioToolbox / Keychain），Windows 使用原生 C++17 助手（WinRT / Media Foundation / WIC / Winsock2 / WinMM），无需外部运行时即可完成蓝牙配对、硬件音视频解码与无线/有线控制通信。
- **零依赖纯 ESM 核心（`dsh-pocket-use/`）**：纯 TypeScript 编写并预构建为标准 ESM，第三方 npm 运行时依赖为 `0`，统一实现协议白名单校验、云台运动标定与限位保护、画面变化检测、AI 工具集、标准 MCP Server 与本机 Web 控制台。
- **本地凭据与隐私隔离**：隐私暂停在入口处直接清空并阻断音视频分发；单条 Wi-Fi 凭据仅按需存于系统钥匙串或 Windows 凭据管理器，绝不进入网页响应与诊断日志。

### 仓库结构

```text
pocket-use/
├── dsh-pocket-use/   # 零依赖核心插件（纯 TS / 预构建 ESM / AI 工具集 / MCP Server / Web 控制台）
├── bridges/          # 平台原生硬件桥：apple/（macOS Swift）· windows/（WinRT + Media Foundation C++17）
├── scripts/          # 跨平台安装（install.mjs）、离线打包（package_pocket_use.py）与文档校验
├── tools/            # 协议参考实现与离线 CLI（DUML / UDP Datalink / RNDIS / Livestream）
├── tests/            # Python 单测、Swift 冒烟、宿主联测（harness/）与性能基准（bench/）
└── docs/             # 架构设计、平台指南、实机状态、交付验收与协议参考
```

## 📚 文档

- **安装与平台**：[完整安装指南](docs/INSTALL.md) · [macOS](docs/platforms/macos.md) · [Windows](bridges/windows/README.md)
- **核心与工具**：[AI 工具详细说明](dsh-pocket-use/README.md) · [详细架构与五原语契约](docs/ARCHITECTURE.md) · [平台状态](docs/STATUS.md) · [打包与交付](docs/DELIVERY.md)
- **协议参考**：[DUML 命令表](docs/research/DUML_COMMAND_TABLE.md) · [USB 与机身屏显调研](docs/research/USB_AND_DISPLAY_BOUNDARY.md)
- **移动端适配（暂未接入/真机测试）**：[iOS 集成文档](docs/platforms/ios.md)（共享源码已通过编译检查）· [Android 桥接契约](docs/platforms/android.md)（仅协议规范，未实现原生端）

## 🧪 离线验证 <a id="离线验证"></a>

```sh
python3 -B tools/duml.py
python3 -B -m unittest discover -s tests -v
(cd dsh-pocket-use && node build.mjs && node --test test/*.test.mjs)
python3 -B scripts/check_pocket_use_docs.py
```

## License

[Apache-2.0](LICENSE)
