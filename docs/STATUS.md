# OpenPocket 当前状态

更新日期：2026-12-06

## 1. 已验证核心能力（Pocket 3 固件 `01.07.05.01` + macOS DSH）

- **独立无线起停播**：BLE 扫描（非阻塞即时展示候选设备）、`07/45` 配对、`02/E1` 进/退直播、`07/47` 入网、`08/78` RTMP 推流配置（支持 `480p / 720p / 1080p`、`25 / 30 fps`、`1000–6000 kbps`，控制台默认 `720p · 30 fps · 3000 kbps`）、`02/8E` 起停播；支持跨平台「记住此次 Wi-Fi」（`0600` AES-256-GCM 存于本机插件数据目录）及 AP 直连模式。
- **双轨实时媒体**：本机 Swift VideoToolbox 解码 H.264 视频与 48 kHz 机身麦 AAC/PCM；可选开启 `127.0.0.1` 只读 MJPEG / Snapshot / WAV / PCM 输出。
- **STA UDP:9004 双向控制与实测怪癖修复**：
  - 支持相对角度（5–90°/s 带 CSP 安全刻度滑条、0.2 s 最小保护步长）、一体式三栏对称云台操控盘（左：回中/180° 翻转/刹停；中：360° 摇杆 + 外圈点按/长按；右：跟随/俯仰锁/FPV/锁定）、渐进/线性响应曲线、**自适应动态步频（按单步时长 55% 自调度，起手加速/反向立即收紧定时，消除摇杆拖转卡顿）**、显式云台刹停（不断流）、多点航迹巡航（`A→B→C` / 自定义航点）、独立标注的「手柄跟随速度（`04/50`）」。
  - **锁定模式 Yaw 符号继承修复**：实机验证 Pocket 3 `01.07.05.01` 切入 `lock`（`04/4C 00 08`）时不重置内部 `04/14` Yaw 符号寄存器，而是沿用前一个非锁定模式（`follow/tilt_locked → lock` 反向、`fpv → lock` 正向）；现通过 `04/05` 持续记录 `lastNonLockGimbalMode`，4 种模式下左右/上下控制方向全部一致且无多余模式切换抖动。
  - 直播态已逐项实机验证生效的相机控制包括数码变焦（`02/B8` 修复为 20 mm 等效焦距 `0.1 mm` 单位 `200..800` 对应 1.0×–4.0×）、对焦模式（`02/24`）、产品展示（`02/8E` PID `003B`）、AE 锁（`02/68`）、曝光模式（`02/1E`）、手动快门（`02/28`）、ISO（`02/2A`）、ISO 上限（`02/8E` PID `000F`）、EV（`02/2E`）、白平衡（`02/2C`）、抗频闪（`02/46`）与只读参数回读同步（`02/2B`、`02/69`、`02/8E` GET、`02/A0`）；`02/FF` 2× 中焦、`02/42` HLG/D-Log M、`02/4A` 倒计时经实测在直播态被机身固件拒绝（`0xe3`/`0xdf`），仅保留于非直播态工具接口而从主相机面板移除。
- **机身原生 ActiveTrack 6.0 智能跟随**：已在 RTMP 直播态真机实测通过 `02/A5` 状态查询、`02/A6` 框选目标锁定、云台自动追踪居中与 `02/89` 实时追踪框回传，且直播全程不中断；同步修复了 `02/A6` 21 字节全 0 取消跟随载荷与 STA 发送失败序列号回滚防护。
- **DSH AI 工具集（12 个）**：`pocket_status`、`pocket_look`、`pocket_zoom`、`pocket_compare_frames`（零均值曝光补偿 `16×9` 轻量变化检测，不吐原图省 VLM Token）、`pocket_privacy_pause`（不断连软隐私暂停/秒级恢复）、`pocket_move_gimbal`、`pocket_stop_gimbal`（显式云台刹停，不断流）、`pocket_gimbal_path`（多点平滑巡航航迹）、`pocket_recenter`、`pocket_gimbal_settings`（含 `steer_curve` 与 4 模式语义说明）、`pocket_camera_control`（标注直播态生效与拒绝项）、`pocket_track_subject`。
- **DSH 原生统一工作台界面**：对齐 DeepSeek Harness 风格，极简顶栏（仅 `BLE / RTMP / STA` 带悬停说明）、单列折叠提示连接向导（主界面直选分辨率/帧率/码率）、拆分展示「状态」与「SD 剩余容量」胶囊、按需告警的堵转/限位徽章、`Mic` 电平、三栏对称云台操控盘 + 默认折叠的高级相机参数（展开自动回读机身真实参数）、统一去重的状态反馈胶囊、全控件中文悬停说明，以及置底的本机音视频流、调试诊断区与底部固定快捷安全栏（急停 / 框选跟随 / 隐私暂停 / 断开停播）。
- **音频接口边界**：按设计不内置语音识别逻辑，保留 `SpeechProvider` 注入接口、`openpocket/audio-input` 事件与本机只读 `/audio/wav`、`/audio/pcm` 流接口。
- **本机调试安全开关**：默认关闭，显式勾选后以 `0600` 权限生成 30 分钟自动撤销的回环调试租约。

## 2. 跨平台交付状态

- **macOS（DSH 桌面插件 + `openpocket-mac`）**：主开发与真机验证平台，完整可用。
- **iOS（Fish Pocket 侧载桥接）**：共享 `ios/FishPocketOpenPocketBridge/` 核心源码与离线自测，真机侧载验收见 [iOS 集成文档](IOS_FISH_POCKET_INTEGRATION.md)。
- **Windows**：`desktop/windows/` 源码桥接与离线单元测试就绪，待 Windows 实机验收。
- **Android（DSH Go）**：桥接规范见 [Android 桥接说明](ANDROID_DSH_GO_BRIDGE.md) 与 [集成指南](ANDROID_DSH_GO_INTEGRATION.md)。

## 3. 历史记录说明

早期的固件分析、USB/ADB/RNDIS 探测、SD 卡回放实验等发散研究文档与脚本已整理归档至本机 `.gitignore` 忽略目录 `archive/`，不随核心仓库分发。
