# OpenPocket

OpenPocket 是一个面向 **DJI Osmo Pocket 3（HG212）** 的跨平台具身相机控制与音视频接入项目，核心为零依赖 TypeScript/ESM 插件 `dsh-openpocket` 与原生硬件桥接（Apple Swift / Windows），让 DeepSeek Harness（DSH）或本机控制台直接接入 Pocket 3 的实时画面、机身内置麦克风、三轴云台、相机参数与机身原生 ActiveTrack 6.0 智能跟随。

- [产品目标与验收标准](docs/GOALS.md)
- [当前进展与实机验证状态](docs/STATUS.md)
- [Mac 图形控制台快速上手](docs/MAC_GUI_QUICKSTART.md)
- [插件与协议架构](docs/DSH_OPENPOCKET_ARCHITECTURE.md)
- [桌面 DSH 桥接说明](docs/DESKTOP_DSH_BRIDGE.md)
- [iOS Fish Pocket 集成](docs/IOS_FISH_POCKET_INTEGRATION.md)
- [Android DSH Go 桥接](docs/ANDROID_DSH_GO_BRIDGE.md)
- [DUML 命令表](docs/DUML_COMMAND_TABLE.md)

---

## 核心能力

- **无线连接与起停播**：支持 BLE 配对 + STA Wi-Fi RTMP 推流（480p / 720p，实时视频 + 48 kHz 机身麦），以及相机自带热点 AP 直连模式（UDP:9004 原生 H.264 实时画面）。
- **安全云台控制（STA UDP:9004）**：相对转角（5–90°/s 连续调速与 4 档预设、0.2 s 最小保护步长）、长按连续转向、一键回中/180° 自拍翻转、Follow/FPV/Lock 模式切换与 A/B/C 预设机位；实时监测 `04/05` 堵转与限位。
- **机身原生智能跟随（ActiveTrack 6.0）**：支持在取景窗拖拽框选或通过 `pocket_track_subject` 下发 `02/A6` 目标框、`02/A5` 状态轮询与 `02/89` 实时追踪框回传（已在 Pocket 3 `01.07.05.01` 直播态实测验证）。
- **相机参数与画面工具**：数码变焦（1.0–4.0x）、2x 中焦、曝光/EV/ISO、白平衡、色彩配置、拍照/录卡、以及 8 个语义化 DSH AI 工具（`pocket_status`、`pocket_look`、`pocket_zoom`、`pocket_move_gimbal`、`pocket_recenter`、`pocket_gimbal_settings`、`pocket_camera_control`、`pocket_track_subject`）。
- **本机只读音视频流与外部音频接口**：可选在 `127.0.0.1` 暴露只读 `/video/mjpeg`、`/snapshot.jpg`、`/audio/wav`、`/audio/pcm`，并通过 `SpeechProvider` 与 `openpocket/audio-input` 事件留出音频处理接口（不内置语音识别逻辑）。
- **安全边界**：所有写入经 TS 与原生桥接双层白名单校验；Wi-Fi 凭据可选择加密存入本机 macOS 登录钥匙串（明文不落盘、不回传网页、不写入诊断日志）；本机调试接入默认关闭且带 30 分钟自动撤销租约。

---

## 快速启动（macOS）

```sh
sh tools/openpocket-mac-gui.sh
```

脚本会编译 Apple 原生助手 `openpocket-mac`、构建 `dsh-openpocket` 并启动本机回环控制台（`127.0.0.1` 随机端口与 64 位随机前缀）。详见 [Mac 图形控制台快速上手](docs/MAC_GUI_QUICKSTART.md)。

---

## 目录结构

- `dsh-openpocket/`：跨平台零依赖 DSH 插件（TypeScript 源码、构建产物、本机 Web 控制台、音视频流桥接及 Node 单测）。
- `ios/FishPocketOpenPocketBridge/`：Apple 原生 Swift 桥接核心（CoreBluetooth、RTMP/H.264/AAC VideoToolbox 解码、UDP:9004 STA/AP、音频及自测，macOS 与 iOS 共用）。
- `desktop/`：macOS 助手入口（`desktop/apple/`）与 Windows 原生桥接（`desktop/windows/`）。
- `tools/`：核心协议编解码（`duml.py`、`udp_datalink.py`、`hg212_livestream.py`、`openpocket_ctrl.py`）、Mac 启动脚本与源码打包/文档校验工具。
- `tests/`：核心协议与 Windows 桥离线单元测试。
- `docs/`：核心架构、平台集成与使用文档。

> 早期硬件逆向、固件分析与探针脚本已隔离在本地 `.gitignore` 忽略目录 `archive/`，不包含在公开代码库中。

---

## 离线验证

无需连接相机、不读写 SD 卡、不修改网络设置：

```sh
python3 -B tools/duml.py
python3 -B -m unittest discover -s tests -v
cd dsh-openpocket && node build.mjs && node --test test/*.test.mjs
python3 -B tools/check_openpocket_docs.py
```

Apple 原生桥接离线自测（macOS）：

```sh
swiftc -swift-version 5 -target "$(uname -m)-apple-macos14" -warnings-as-errors \
  -D OPENPOCKET_SELF_TEST ios/FishPocketOpenPocketBridge/*.swift -o /tmp/openpocket-selftest
/tmp/openpocket-selftest --self-test
```
