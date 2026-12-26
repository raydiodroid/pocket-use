![PocketUse](docs/assets/hero.png)

<div align="center">

# PocketUse

**面向 Pocket 云台相机（Osmo Pocket 3 等）的无线具身感知与控制层（DeepSeek Harness / MCP 插件）。**

[![GitHub Release](https://img.shields.io/github/v/release/raydiodroid/pocket-use?include_prereleases&style=flat-square&label=release&color=4D6BFE)](https://github.com/raydiodroid/pocket-use/releases)
[![Downloads](https://img.shields.io/github/downloads/raydiodroid/pocket-use/total?style=flat-square&label=downloads&color=0ea5e9)](https://github.com/raydiodroid/pocket-use/releases)
[![License](https://img.shields.io/github/license/raydiodroid/pocket-use?style=flat-square&color=10b981)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.13-339933?style=flat-square&logo=node.js&logoColor=white)](docs/INSTALL.md)
[![GitHub Stars](https://img.shields.io/github/stars/raydiodroid/pocket-use?style=flat-square)](https://github.com/raydiodroid/pocket-use/stargazers)

**简体中文** · [English](README_EN.md)

</div>

---

## 核心能力

- **AI 相机感知与控制**：面向 DeepSeek Harness 及各类 MCP 客户端提供实时视觉、机身音频与设备控制工具，使 AI 能够自主完成场景观察、视角调整与拍摄调度。
- **覆盖绝大部分机身原生控制功能**：无线接管 DJI Osmo Pocket 3 的三轴云台运动（连续转向、精确定位、回中、180° 翻转、多点巡航与即时制动）、机身原生 ActiveTrack 6.0 目标跟踪，以及直播态变焦、对焦、曝光、白平衡与同步录卡。
- **本机 Web 控制台与隐私边界**：内置本机控制台，提供实时预览、360° 云台摇杆操控、工作模式切换与一键隐私暂停，可在 AI 自动控制与人工操控之间即时切换。
- **本机只读音视频流**：支持按需输出本机只读音视频流，便于接入录屏、推流或外部视觉处理流程。

## 安装

支持 **macOS** 与 **Windows**（需 `Node.js 22.13+`；源码构建时 macOS 需 `Swift CLI`，Windows 仅需 VS C++17 `cl.exe`，无需 Python 或 FFmpeg）。

```sh
git clone https://github.com/raydiodroid/pocket-use.git
cd pocket-use
node scripts/install.mjs --target auto
```

指定目标宿主（`dsh` / `antigravity` / `codex` / `claude-code` / `claude-desktop` / `cursor` / `gemini`）：

```sh
node scripts/install.mjs --target dsh
node scripts/install.mjs --target antigravity,codex
```

> 完整配置（DSH 桌面导入、Windows `windowsPaths`、各客户端 CLI / JSON / TOML 配置）见 [docs/INSTALL.md](docs/INSTALL.md)。

## 使用

1. **启动控制面板**：
   - **DeepSeek Harness**：重启 DSH，在对话中输入 `/pocket` 或打开右侧栏 **PocketUse** 卡片。
   - 在 **Codex 桌面端**重启后，从对话右侧面板选择 **PocketUse**。连接模式位于顶部，USB Webcam 默认无需扫描。详见 [Codex 侧栏配置](docs/INSTALL.md#codex-对话侧栏)。
   - 在 **Antigravity** 中打开 PocketUse 侧栏。使用 Claude、Cursor 等普通 MCP 客户端时，调用 `pocket_console`，在浏览器打开返回的本机地址。
   - **独立本机控制台（macOS / Windows）**：执行 `node dsh-pocket-use/bin/pocket-use-console.mjs`，在浏览器中打开终端输出的地址。
2. **无线连接**时，开启 Pocket 3，点击「扫描附近设备」，选择相机及网络，再点击「配对并起播」。首次配对需在机身确认。Codex 侧栏支持已保存的 Wi-Fi 或系统授权读取，需手输密码时请用独立本机控制台。
3. **预览与控制**：起播后实时画面自动呈现在取景窗中；随后可通过对话调用 AI 工具读取画面、驱动云台、启停 ActiveTrack 6.0 目标跟踪或调节光学参数，亦可在控制台使用摇杆人工介入或触发「隐私暂停」。

工作台可将 A–F 六个机位命名并保存在本机，断开后仍能按名称回位或巡航。STA 模式会在视频持续时尝试恢复控制链路。整场自动重连需在本机明确开启，仅适用于同一台相机和同一已保存网络。

**USB 实时取景（实验性）** 用数据线接入一台 Pocket 3，在机身上选「网络摄像头 / Webcam」，再在本机工作台选择「USB 实时取景 (Webcam)」。默认 720p、30 fps、无声。macOS 已用实机验证本机预览、同机麦克风和 AI 取图。新版 macOS 助手还可勾选「蓝牙只读遥测」，扫描并选中同一台 Pocket 3 后查看姿态与电量。控制仍走 USB。此模式不向外部平台推流。驱动支持时可读回位置、用摇杆步进、回中、调横滚和变焦，也可保存本次连接的六个水平与俯仰机位。详见[使用方法](dsh-pocket-use/README.md#usb-实时取景-webcam)。

如只需控制和读取照片，可用数据线连接相机，选择「文件传输」并在本机向导刷新网卡。检测到匹配网段后可选择「USB 有线直连 (RNDIS)」。该模式没有实时预览。需要查看卡内照片时可调用 `pocket_fetch_media`，隐私暂停会中止读取。Pocket 4 系列识别、HEVC、USB 与读卡的实机验证进度见[当前状态](docs/STATUS.md)。

## 系统架构

![PocketUse 系统架构](docs/assets/architecture.zh.png)

PocketUse 将 Pocket 3 的无线协议封装为标准化的 AI 工具、本机 Web 控制台与只读音视频流，内部采用两层无环架构：

- **原生硬件桥层（`bridges/`）**：薄 OS 适配层——macOS 使用单文件 Swift 助手（CoreBluetooth / VideoToolbox / AudioToolbox / Keychain），Windows 使用单文件原生 C++17 助手（WinRT / Media Foundation / WIC / Winsock2 / WinMM）——负责蓝牙配对、局域网实时音视频解码、无线控制通道与音频设备管理。
- **零依赖纯 ESM 核心（`dsh-pocket-use/`）**：纯 TypeScript 预构建 ESM，第三方 npm 运行时依赖为 `0`。统一封装协议编解码与安全白名单、云台运动标定与限位保护、画面变化检测、AI 工具集、标准 MCP Server 与本机 Web 控制台。
- **隐私与凭据边界**：隐私暂停立即清空并阻断向宿主、AI 与本机流的音视频分发；单条 Wi-Fi 凭据按需保存于系统钥匙串或 Windows 凭据管理器，不进入网页响应与诊断日志。

### 仓库结构

```text
pocket-use/
├── dsh-pocket-use/   # 零依赖核心插件（纯 TS / 预构建 ESM / 15 工具 / MCP Server / Web 控制台）
├── bridges/          # 平台原生硬件桥：apple/（macOS Swift）· windows/（WinRT + Media Foundation C++17）
├── scripts/          # 跨平台安装（install.mjs）、离线打包（package_pocket_use.py）与文档校验
├── tools/            # DJI 协议参考实现与离线 CLI（DUML / UDP Datalink / RNDIS / Livestream）
├── tests/            # Python 单测、Swift 冒烟、宿主联测（harness/）与性能基准（bench/）
└── docs/             # 架构设计、平台指南、实机状态、交付验收与协议参考
```

## 文档

- **安装与平台**：[完整安装指南](docs/INSTALL.md) · [macOS](docs/platforms/macos.md) · [Windows](bridges/windows/README.md)
- **核心与工具**：[15 个 AI 工具说明](dsh-pocket-use/README.md) · [详细架构与五原语契约](docs/ARCHITECTURE.md) · [平台状态](docs/STATUS.md) · [打包与交付](docs/DELIVERY.md)
- **协议参考**：[DUML 命令表](docs/research/DUML_COMMAND_TABLE.md) · [USB 与机身屏显调研](docs/research/USB_AND_DISPLAY_BOUNDARY.md)
- **移动端适配（暂未接入/真机测试）**：[iOS 集成文档](docs/platforms/ios.md)（共享源码已通过编译检查）· [Android 桥接契约](docs/platforms/android.md)（仅协议规范，未实现原生端）

## 离线验证

```sh
python3 -B tools/duml.py
python3 -B -m unittest discover -s tests -v
(cd dsh-pocket-use && node build.mjs && node --test test/*.test.mjs)
python3 -B scripts/check_pocket_use_docs.py
```

## License

[Apache-2.0](LICENSE)
