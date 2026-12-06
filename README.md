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

- **无线连接与起停播**：支持 BLE 配对 + STA Wi-Fi RTMP 推流（`480p / 720p / 1080p`、`25 / 30 fps`、`1000–6000 kbps`，默认 `720p · 30 fps · 3000 kbps`，实时视频 + 48 kHz 机身麦），以及相机自带热点 AP 直连模式（UDP:9004 原生 H.264 实时画面）。
- **三栏对称云台操控（STA UDP:9004）**：中心 360° 摇杆 + 外圈点按微调（5°）/长按连转 + 自适应动态步频（渐进/线性曲线，消除低速起手加速卡顿），左侧快捷动作（回中 / 180° 翻转 / 刹停），右侧 4 模式（跟随 / 俯仰锁 / FPV / 锁定，自动补偿 `follow` 与 `follow/tilt_locked → lock` 的固件 Yaw 符号继承怪癖），独立区分「远程转速 5–90°/s」与「手柄跟随速度」，支持 A/B/C 预设机位与多点航迹巡航（`pocket_gimbal_path`）；实时监测 `04/05` 堵转与限位。
- **机身原生智能跟随（ActiveTrack 6.0）**：支持底部快捷栏一键「框选跟随」（在取景窗点击或拖拽框选）或通过 `pocket_track_subject` 下发 `02/A6` 目标框、`02/A5` 状态轮询与 `02/89` 实时追踪框回传（已在 Pocket 3 `01.07.05.01` 直播态实测验证）。
- **相机参数、低 Token 巡检与隐私暂停**：数码变焦（`02/B8` 按 20 mm 等效焦距 `0.1 mm` 单位编码 `200..800` 对应 `1.0×–4.0×`）、默认折叠的高级画质与曝光参数区（对焦 AF-C/AF-S、产品展示、AE 锁、曝光 AE/M、EV、白平衡、ISO、ISO 上限、手动快门、抗频闪、展开自动只读回读机身参数），以及 12 个语义化 DSH AI 工具。
- **本机只读音视频流与外部音频接口**：可选在 `127.0.0.1` 暴露只读 `/video/mjpeg`、`/snapshot.jpg`、`/audio/wav`、`/audio/pcm`，并通过 `SpeechProvider` 与 `openpocket/audio-input` 事件留出音频处理接口（不内置语音识别逻辑）。
- **安全边界**：所有写入经 TS 与原生桥接双层白名单校验；Wi-Fi 凭据可按需保存至本机跨端插件数据目录（`0600` AES-256-GCM 封装，不回传网页、不写入诊断日志）；本机调试接入默认关闭且带 30 分钟自动撤销租约。

---

## 12 个 DSH AI 工具速查

| 工具 | 作用与调用建议 |
|---|---|
| `pocket_status` | 读取链路状态（BLE/RTMP/STA）、电量、温度、SD 剩余容量、云台姿态/模式、已存机位、跟随与隐私暂停状态（建议先调用）。 |
| `pocket_look` | 获取最新清晰帧（`stable`）或近期变化序列（`recent`）。长时守望建议先用 `pocket_compare_frames` 省图片 Token。 |
| `pocket_zoom` | 对最新画面的归一化 ROI `[0..1]` 局部放大裁剪，用于读清远处的文字、标签或细节。 |
| `pocket_compare_frames` | 零均值曝光补偿 `16×9` 亮度网格变化检测，**仅返回纯 JSON 变化指标与热点区域**、不吐原图，大幅节省 VLM Token。 |
| `pocket_privacy_pause` | 软暂停/恢复音视频采集与本机流，不断开 BLE/RTMP/STA，恢复时零重连延迟。 |
| `pocket_move_gimbal` | 相对转向（`+yaw` 右转、`+pitch` 上抬，4 种云台模式自动统一方向），支持 5–90°/s 调速，转稳后返回最新实拍图。 |
| `pocket_stop_gimbal` | 立即刹停当前云台转动（可选同时取消 ActiveTrack），**不断直播流**。 |
| `pocket_gimbal_path` | 按已存 A/B/C 机位或自定义航点执行多点平滑巡航，可随时通过 `pocket_stop_gimbal` 中断。 |
| `pocket_recenter` | `center` 云台回中，或 `selfie` 180° 双向翻转（前朝/自拍切换）。 |
| `pocket_gimbal_settings` | 切换 4 种云台模式（`follow`/`tilt_locked`/`fpv`/`lock`）、手柄跟随速度（`speed`）、远程转速（5–90°/s）、渐进/线性曲线及 A/B/C 机位读写。 |
| `pocket_camera_control` | 调节/只读回读相机参数。**直播态实测生效**：变焦 `1.0–4.0×`、对焦、产品展示、曝光/快门/EV/ISO/ISO 上限/AE 锁、白平衡、抗频闪、`sync_params=true`、拍照/录卡。（`med_tele`、`hlg/dlog_m`、`photo_countdown` 仅非直播态支持。） |
| `pocket_track_subject` | 机身原生 ActiveTrack 6.0 智能跟随（`start` 归一化框选锁定、`stop` 取消、`status` 查询）。 |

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
