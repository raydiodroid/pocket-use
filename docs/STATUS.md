# OpenPocket 当前状态

更新日期：2026-12-05

## 1. 已验证核心能力（Pocket 3 固件 `01.07.05.01` + macOS DSH）

- **独立无线起停播**：BLE 扫描（非阻塞即时展示候选设备）、`07/45` 配对、`02/E1` 进/退直播、`07/47` 入网、`08/78` RTMP 推流配置、`02/8E` 起停播；支持「记住此次 Wi-Fi」（加密存至 macOS 登录钥匙串，明文不落盘）及 AP 直连模式。
- **双轨实时媒体**：本机 Swift VideoToolbox 解码 H.264 视频与 48 kHz 机身麦 AAC/PCM；可选开启 `127.0.0.1` 只读 MJPEG / Snapshot / WAV / PCM 输出。
- **STA UDP:9004 双向控制**：支持相对角度（5–90°/s 连续滑条与 4 档预设、Follow 模式线序符号补偿、限位安全保护）、长按连续转向、回中/180° 翻转、云台模式/跟随速度/A·B·C 预设位，以及数码变焦、2x 中焦、曝光/EV/ISO/白平衡/色彩、拍照/录卡。
- **机身原生 ActiveTrack 6.0 智能跟随**：已在 RTMP 直播态真机实测通过 `02/A5` 状态查询、`02/A6` 框选目标锁定、云台自动追踪居中与 `02/89` 实时追踪框回传，且直播全程不中断；同步修复了 `02/A6` 21 字节全 0 取消跟随载荷与 STA 发送失败序列号回滚防护。
- **DSH AI 工具集（8 个）**：`pocket_status`、`pocket_look`、`pocket_zoom`、`pocket_move_gimbal`、`pocket_recenter`、`pocket_gimbal_settings`、`pocket_camera_control`、`pocket_track_subject`。
- **音频接口边界**：按设计不内置语音识别逻辑，保留 `SpeechProvider` 注入接口、`openpocket/audio-input` 事件与本机只读 `/audio/wav`、`/audio/pcm` 流接口。
- **本机调试安全开关**：默认关闭，显式勾选后以 `0600` 权限生成 30 分钟自动撤销的回环调试租约。

## 2. 跨平台交付状态

- **macOS（DSH 桌面插件 + `openpocket-mac`）**：主开发与真机验证平台，完整可用。
- **iOS（Fish Pocket 侧载桥接）**：共享 `ios/FishPocketOpenPocketBridge/` 核心源码与离线自测，真机侧载验收见 [iOS 集成文档](IOS_FISH_POCKET_INTEGRATION.md)。
- **Windows**：`desktop/windows/` 源码桥接与离线单元测试就绪，待 Windows 实机验收。
- **Android（DSH Go）**：桥接规范见 [Android 桥接说明](ANDROID_DSH_GO_BRIDGE.md) 与 [集成指南](ANDROID_DSH_GO_INTEGRATION.md)。

## 3. 历史记录说明

早期的固件分析、USB/ADB/RNDIS 探测、SD 卡回放实验等发散研究文档与脚本已整理归档至本机 `.gitignore` 忽略目录 `archive/`，不随核心仓库分发。
