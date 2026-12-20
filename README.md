![OpenPocket](docs/assets/hero.jpg)

<div align="center">

# OpenPocket

**把 DJI Osmo Pocket 3 无线接入 AI Agent（DeepSeek Harness / MCP）或本机控制台，无需 DJI Mimo。**

**简体中文** · [English](README_EN.md)

</div>

---

## 功能

- **无线音视频**：BLE 配对入网，局域网 RTMP 实时回传最高 `1080p / 30 fps` 画面与 `48 kHz` 机身麦（可选同步录卡）
- **三轴云台控制**：STA `UDP:9004` 连续速度控制（`5–120°/s`）、指定角度转向、机位预设、多点巡航与 4 种云台模式
- **机身原生跟随**：直播不断流下框选或调用工具启用 ActiveTrack 6.0
- **直播态相机控制**：实时 `1.0×–4.0×` 变焦、对焦、产品展示、曝光、白平衡与抗频闪
- **低开销视觉与隐私**：`16×9` 画面亮度差分检测、Web 控制台、一键隐私暂停、可选 `127.0.0.1` 只读音视频流
- **零第三方运行时依赖**：核心插件为纯 TypeScript / 预构建 ESM，原生支持 macOS 与 Windows

## 安装

环境要求：`Node.js 22.13+`（macOS 需 `macOS 14+` + `Swift CLI`；Windows 需 `Python 3.10+` + `FFmpeg` + VS C++17 `cl.exe`）。

```sh
git clone https://github.com/raydiodroid/openpocket.git
cd openpocket

# 自动识别并安装到本机已有的宿主（DSH / Antigravity / Codex / Claude / Cursor / Gemini CLI）
node scripts/install.mjs --target auto
```

指定单个或多个宿主：

```sh
node scripts/install.mjs --target dsh
node scripts/install.mjs --target antigravity
node scripts/install.mjs --target codex
node scripts/install.mjs --target claude-code,cursor
```

仅启动独立本机控制台（macOS / Windows）：

```sh
node scripts/install.mjs
node dsh-openpocket/bin/openpocket-console.mjs
```

> 完整安装说明（DSH 桌面导入、Windows `windowsPaths`、各客户端 CLI / JSON / TOML 配置）见 [docs/INSTALL.md](docs/INSTALL.md)。

## 架构

![OpenPocket Architecture](docs/assets/architecture.svg)

## 文档

- **安装与平台**：[完整安装指南](docs/INSTALL.md) · [macOS](docs/platforms/macos.md) · [Windows](bridges/windows/README.md)
- **核心与工具**：[dsh-openpocket（14 个 AI 工具说明）](dsh-openpocket/README.md) · [系统架构](docs/ARCHITECTURE.md) · [平台状态](docs/STATUS.md) · [打包与交付](docs/DELIVERY.md)
- **协议研究**：[DUML 命令表](docs/research/DUML_COMMAND_TABLE.md) · [USB 与机身屏显调研](docs/research/USB_AND_DISPLAY_BOUNDARY.md) · [迁入说明](docs/MIGRATION.md)
- **移动端适配（暂未接入/真机测试）**：[iOS 集成文档](docs/platforms/ios.md)（共享 Swift/N-API 源码已通过编译检查）· [Android 桥接契约](docs/platforms/android.md)（仅协议规范，未实现原生端）

## 离线验证

```sh
python3 -B tools/duml.py
python3 -B -m unittest discover -s tests -v
(cd dsh-openpocket && node build.mjs && node --test test/*.test.mjs)
python3 -B scripts/check_openpocket_docs.py
```

## License

[Apache-2.0](LICENSE)
