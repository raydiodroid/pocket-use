# OpenPocket 当前状态

更新于 2026-12-12

## 发布候选版本的离线变更

本轮修复了动作取消后的数据包重发、故障与停播期间的媒体隔离、恢复时间边界、跨会话恢复权限以及巡航时的控制按钮。回中只核对姿态。界面保留相机参数回读及部分失败结果。Mac 自动切网仅用 CoreWLAN，反向桥要求调用者先核验设备身份。Apple 本机凭据保存改用系统钥匙串。相关验证使用合成数据与本机回环，以下既有实测记录不代表该版本已通过设备验收。

## 1. 已验证核心能力（Pocket 3 固件 `01.07.05.01` + macOS DSH）

- **独立无线起停播**：BLE 扫描（非阻塞即时展示候选设备）、`07/45` 配对、`02/E1` 进/退直播、`07/47` 入网、`08/78` RTMP 推流配置（支持 `480p / 720p / 1080p`、`25 / 30 fps`、`1000–20000 kbps`、自适应码率与 `copy2SD` 边推边录卡；已修复 `MediaDecoder` RTMP 1080p 解码尺寸上限，控制台默认 `720p · 30 fps · 3000 kbps`）、`02/8E` 起停播；支持 AP 直连模式。
- **双轨实时媒体**：本机 Swift VideoToolbox 解码 H.264 视频与 48 kHz 机身麦 AAC/PCM；可选开启 `127.0.0.1` 只读 MJPEG / Snapshot / WAV / PCM 输出。
- **STA UDP:9004 双向控制与实测怪癖修复**：
  - 支持相对角度（`04/14` 单帧放开至 ±45°/±30°/±30°，`pocket_move_gimbal` 放开至相对 yaw ±240° / pitch ±120° / roll ±45° 并自动分段、支持绝对角目标 `yawRel [-235,58]` / `pitch [-70,120]` / `roll [-45,45]` 与 `04/0C` 定时速度扫拍，5–90°/s 带安全刻度滑条、0.2 s 最小保护步长）、一体式三栏对称云台操控盘、渐进/线性响应曲线、**自适应动态步频（消除摇杆拖转卡顿）**、显式云台刹停（不断流）、多点航迹巡航（支持 `yawRel [-235,58]` / `pitch [-70,120]` / `roll ±45°`）、单轴回中（`pitch_only`/`yaw_only`/`roll_only`），以及独立「手柄跟随速度（`04/50`）」与结构化限位轴诊断（`limitAxes` / `gimbalLimits`）。
  - **锁定模式 Yaw 符号继承修复**：实机验证 Pocket 3 `01.07.05.01` 切入 `lock`（`04/4C 00 08`）时不重置内部 `04/14` Yaw 符号寄存器，而是沿用前一个非锁定模式（`follow/tilt_locked → lock` 反向、`fpv → lock` 正向）；现通过 `04/05` 持续记录 `lastNonLockGimbalMode`，4 种模式下左右/上下控制方向全部一致且无多余模式切换抖动。
  - 直播态已逐项实机验证生效的相机控制包括数码变焦（`02/B8` 修复为 20 mm 等效焦距 `0.1 mm` 单位 `200..800` 对应 1.0×–4.0×）、对焦模式（`02/24`）、产品展示（`02/8E` PID `003B`）、AE 锁（`02/68`）、曝光模式（`02/1E`）、手动快门（`02/28`）、ISO（`02/2A`）、ISO 上限（`02/8E` PID `000F`）、EV（`02/2E`）、白平衡（`02/2C`）、抗频闪（`02/46`）与只读参数回读同步（`02/2B`、`02/69`、`02/8E` GET、`02/A0`）；`02/FF` 2× 中焦、`02/42` HLG/D-Log M、`02/4A` 倒计时经实测在直播态被机身固件拒绝（`0xe3`/`0xdf`），仅保留于非直播态工具接口而从主相机面板移除。
- **机身原生 ActiveTrack 6.0 智能跟随**：已在 RTMP 直播态真机实测通过 `02/A5` 状态查询、`02/A6` 框选目标锁定、云台自动追踪居中与 `02/89` 实时追踪框回传，且直播全程不中断；同步修复了 `02/A6` 21 字节全 0 取消跟随载荷与 STA 发送失败序列号回滚防护。
- **DSH AI 工具集（12 个）**：`pocket_status`、`pocket_look`、`pocket_zoom`、`pocket_compare_frames`（零均值曝光补偿 `16×9` 轻量变化检测，不吐原图省 VLM Token）、`pocket_privacy_pause`（不断连软隐私暂停/秒级恢复）、`pocket_move_gimbal`、`pocket_stop_gimbal`（显式云台刹停，不断流）、`pocket_gimbal_path`（多点平滑巡航航迹）、`pocket_recenter`、`pocket_gimbal_settings`（含 `steer_curve` 与 4 模式语义说明）、`pocket_camera_control`（标注直播态生效与拒绝项）、`pocket_track_subject`。
- **DSH 原生统一工作台界面**：对齐 DeepSeek Harness 风格，极简顶栏（仅 `BLE / RTMP / STA` 带悬停说明）、单列折叠提示连接向导（主界面直选分辨率/帧率/码率）、拆分展示「状态」与「SD 剩余容量」胶囊、按需告警的堵转/限位徽章、`Mic` 电平与实时音源切换（`Pocket 3 麦` / `本机或耳机麦` / `双路并行`）、三栏对称云台操控盘 + 默认折叠的高级相机参数（展开自动回读机身真实参数）、统一去重的状态反馈胶囊、全控件中文悬停说明，以及置底的本机音视频流、调试诊断区与底部固定快捷安全栏（急停 / 框选跟随 / 隐私暂停 / 断开停播）。
- **跨会话共享与外部语音/宠物扩展边界**：按设计不内置语音识别或 TTS 逻辑，默认 `sessionScope: shared` 跨会话共享设备与工具状态；保留 `SpeechProvider` 注入、`ctx.openpocket` 宿主接口（`setSpeechProvider`、`notifyExternalPlayback`、`onVideoFrame`、`setInputMode`、`setWatch`）、`openpocket/audio-input` 事件及本机只读 `/audio/wav`、`/audio/pcm`（支持 `?source=camera_mic|user_mic` 及格式变化自动重置），供外部语音服务或桌面宠物插件（如 `dsh-pet`）联动（离线单测已覆盖，待联动实测）。
- **远程网页与移动端基础**：支持 `@linxin666/dsh-remote-web-ui` 通过 `/sidebar/openpocket` 同源代理与竖屏 `Pocket 3` 浮动弹窗远程操控；户外共享 `ios/FishPocketOpenPocketBridge/PocketMedia.swift` 已支持 `expectedPeer == nil` 自动锁定首个推流端 IP，且 `remote-bridge.ts` 已新增 `acceptRemoteBridge` 反向建连（离线单测与 Swift 自测通过，待手机真机实测）。
- **本机调试安全开关**：默认关闭，显式勾选后以 `0600` 权限生成 30 分钟自动撤销的回环调试租约。

## 2. 跨平台交付状态

- **macOS（DSH 桌面插件 + `openpocket-mac`）**：主开发与真机验证平台，本轮变更仍需设备验收。
- **iOS（Fish Pocket 侧载桥接）**：共享 `ios/FishPocketOpenPocketBridge/` 核心源码与离线自测（含 `expectedPeer == nil` 自动锁源），真机侧载验收见 [iOS 集成文档](IOS_FISH_POCKET_INTEGRATION.md)。
- **Windows**：`desktop/windows/` 源码桥接与离线单元测试就绪，待 Windows 实机验收。
- **Android（DSH Go）**：桥接规范见 [Android 桥接说明](ANDROID_DSH_GO_BRIDGE.md) 与 [集成指南](ANDROID_DSH_GO_INTEGRATION.md)。

## 3. 硬件控制面与机身屏显边界（2026-12-07 实机只读核验）

围绕“是否存在未越狱机身屏幕自定义显示入口或隐藏调试面”，已完成对实机（`HG212 / 01.07.05.01`）两条 USB 模式与导出 SD 卡日志的纯只读核验，完整实测数据见 [USB 与机身屏显边界实测](USB_AND_DISPLAY_BOUNDARY.md)：

- **机身屏显边界确认**：`2ca3:0020`（USB IF4 + RNDIS `192.168.42.2`）、`2ca3:0023`（USB Webcam）与导出日志（15 份文件均为 `LOGH` v3 封装）均**不存在**未越狱机身自定义 OSD/GUI 注入入口或隐藏交互式 Shell。
- **`ggurov/dji-goggles3-display-unit` 不适用**：实机路径存在性预言机确认 Pocket 3 不存在 `/system/bin/dji_gui_server`、`/system/etc/gui/disp_config_for_gui.json` 与 `/system/lib64/libddsc.so` 等 Goggles 3 / O3 显示组件；`08/75` 与 `53/*` 均返回 `0xE0`，类 `o3_fileio` 明文读取仅支持 `/blackbox/info/export_list.json`（`19,051 B`，`type="AC202"`、`drone_type=143`）。
- **USB Webcam（`2ca3:0023`）全描述符与 EP0 控制面**：仅暴露 `uvc,uac1` 共 5 个接口（无 HID/Vendor/CDC/ADB）；Camera Terminal（`unit_id=1`）支持 `ZOOM_ABSOLUTE`（`100..400`）、`PANTILT_ABSOLUTE`（Pan `-35°..+215°`、Tilt `-90°..+90°`）与 `ROLL_ABSOLUTE`（`-30°..+30°`）；唯一 `XU`（`unit_id=6`，对应标准 UVC H.264 XU GUID `{A29E7641-DE04-47E3-8B2B-F4341AFF003B}`）仅含 `CS=1/2` 两个 16 字节控制项。
- **架构收敛**：所有自定义表情、图文卡片与交互画面统一保留在宿主侧（DSH 控制台 / 远程网页 / Fish Pocket），相机仅负责音视频采集、云台运动与参数控制。

## 4. 历史记录说明

早期的固件分析、USB/ADB/RNDIS 探测、SD 卡回放实验等发散研究文档与脚本已整理归档至本机 `.gitignore` 忽略目录 `archive/`，不随核心仓库分发。
