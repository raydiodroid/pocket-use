# OpenPocket 当前状态

更新于 2026-12-21

## 0.1.0 本地候选版

当前版本尚未正式发布。插件和两份原生桥源码包均可在本地离线构建。版本号统一取自 [package.json](../dsh-openpocket/package.json)；核对同版本的不同构建时，插件看 `release.json` 中的 `buildId`，原生桥看各自 ZIP 的完整 SHA-256。构建与复现步骤见[交付与现场验收](DELIVERY.md#复现与校验)。

**升级范围**：插件与原生桥须配套更新。控制会话握手时自动校验 Apple 规则（`motionPolicy: 2`）与 Windows 媒体接口（`--private-media-v2`），版本不匹配会直接提示更新。

## 各平台状态

| 平台 | 硬件桥源码 | 已实测验证 | 待现场复验 |
|---|---|---|---|
| **macOS** | [bridges/apple/](../bridges/apple/) + [macos/](../bridges/apple/macos/) | `HG212 / 01.07.05.01` 独立起停播、双轨音视频、STA 云台/相机控参、ActiveTrack 6.0、AP 直连、官方 DSH 隔离冒烟、Chrome 面板 30 fps 基准 | 最新候选版重编助手连机冒烟（含软边界与 120°/s 档） |
| **Windows** | [bridges/windows/](../bridges/windows/) | 旧版 Python/FFmpeg 桥在 Windows x64 + 真实 Pocket 3（`01.07.05.01`）5 GHz STA `480p/720p/1080p`（含竖屏）、1–6 Mbps 逐档满帧、弱网自愈、`04/0C` 1:1 标定转速、`0D/02` 充电遥测、ActiveTrack 停推清框、真实 BLE RSSI、`openpocket-mcp` 出图与日常 DSH 部署 | 新版 C++17 助手编译与全链路实机复验、软边界提示、120°/s 极速手感、机身麦人耳音频核验、跨小时持续收流 |
| **iOS** | [bridges/apple/](../bridges/apple/) + [platforms/ios.md](platforms/ios.md) | 共享 Swift 源码离线自测、`expectedPeer == nil` 自动锁源与 iOS SDK 类型检查 | 真机签名侧载、个人热点 + 蜂窝并发与 20 分钟热基线 |
| **Android** | [platforms/android.md](platforms/android.md) | 纯 ESM 插件适配与桥接契约就绪 | Kotlin/Java 宿主侧实现与真机验收 |
| **远程网页 / WSS** | `remote-bridge.ts` + `/sidebar/openpocket` | 离线单测覆盖认证、配对隔离、反向桥 `authenticatePeer` | 户外手机端到端验收 |

## 真机实测标定基线（Pocket 3 `HG212 / 01.07.05.01`）

- **端到端媒体延迟**（2026-12-16，Windows + 5 GHz STA，RSSI `-41 dBm`，300 帧实测 `31.6–31.7 fps`）：
  - `720p · 30 fps · 3 Mbps`：停稳视觉延迟至 TCP 收包中位 `104 ms` / 最大 `112 ms`（至解码送达 `127 / 159 ms`）；FFmpeg 解码 `p50 35.8 ms` / `p95 146.9 ms` / 突发最大 `468 ms`。
  - `1080p · 30 fps · 4 Mbps`：停稳视觉延迟至 TCP 收包中位 `125 ms` / 最大 `180 ms`（至解码送达 `165 / 244 ms`）；FFmpeg 解码 `p50 48.4 ms` / `p95 227.1 ms` / 突发最大 `547 ms`。
  - 据此在连接向导「高级选项」默认预填保守延迟上界 **`600 ms`**；API 省略 `maximumDelayMs` 时仍严格执行未标定拒动契约。
- **`04/0C` 云台角速度线性标定**：实测 `raw 250..3000` 全区间严格线性（`21.6` 协议单位 / `1.0°/s`，`10/30/60/90°/s` 复验实测 `9.8 / 30.3 / 61.5 / 93.2°/s` 零断连），`120°/s` 对应 `raw 2592`，保留固定常数无运行时漂移。
- **STA 码率实测上限**：`480p`（1–1.5 Mbps）、`720p`（2–6 Mbps）、`1080p`（4–6 Mbps，含竖屏 1080p）可稳跑满帧；`8 Mbps` 及以上在 5 GHz 链路（上限约 `10.5 Mbps`）开始掉帧。面板预设精简为「自适应」+ `1 / 1.5 / 2 / 3 / 4 / 6 Mbps`（底层 API 兼容 `1000–20000 kbps`）。
- **直播态相机控制与固件怪癖**：
  - 纯 RTMP 直播态实测生效：变焦 `1.0–4.0×`（`02/B8` 按 20 mm 等效 `0.1 mm` 编码 `200..800`）、对焦、产品展示、AE 锁、曝光（AE/M + 手动快门/ISO）、EV、ISO 上限、白平衡、抗频闪、只读回读与录卡；`lock` 模式自动追踪 `lastNonLockGimbalMode` 补偿 Yaw 符号继承怪癖。
  - ActiveTrack 6.0 锁定期间机身互斥项（返回 `0xe3`）：`exposure_mode="manual"`、`focus_mode="single"`、`product_showcase=true`；机身取消跟随采用停推 `02/89` 方式，由 600 ms 看门狗自动清框。
  - 仅非直播态支持：`photo`（直播报 `0xd9`）、`med_tele`、`hlg/dlog_m`、`photo_countdown`、`photo_ratio`。

## 硬件控制面与屏显边界

2026-12-07 对实机 `2ca3:0020`（USB IF4 + RNDIS）与 `2ca3:0023`（USB Webcam）的只读核验确认：未越狱零售固件不存在自定义屏幕 OSD/GUI 注入入口或隐藏调试 Shell，所有表情、卡片、字幕与交互界面统一收敛于宿主侧（详见 [USB 与机身屏显边界实测](research/USB_AND_DISPLAY_BOUNDARY.md)）。早期的固件逆向与探针脚本隔离在 `.gitignore` 忽略目录 `archive/` 中。
