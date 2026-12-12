# dsh-openpocket

让同一个 DeepSeek Harness（DSH）主会话零依赖接入 DJI Osmo Pocket 3 的实时画面、48 kHz 机身麦、三轴云台、相机参数与机身原生 ActiveTrack 6.0 智能跟随。包以纯 TypeScript 编写并分发预构建 ESM，运行依赖为零。加载 Cordis 补丁后仅注册服务与工具，只有经操作者显式启动并授权后才连接设备。

本包采用 [Apache-2.0](LICENSE) 许可证。

## Mac 控制台与安装

在 OpenPocket 仓库根目录运行 `sh tools/openpocket-mac-gui.sh --build-only` 编译 Apple 原生助手（默认路径 `~/.local/share/openpocket/bin/openpocket-mac`）。在本目录执行 `npm pack` 生成 `.tgz` 后，在官方 Mac DSH 的插件管理页安装并启用。

在对话中输入 `/pocket`，或在原生右侧栏 Guide 点击 **OpenPocket** 卡片启动面板；关闭标签或 `/pocket close` 自动释放会话。也可直接运行 `node bin/openpocket-console.mjs` 启动独立本机控制台。完整仓库中的操作说明见 `docs/MAC_GUI_QUICKSTART.md`。安装包不含 Mac 助手和仓库文档。

## 离线构建与测试

以下命令仅供完整仓库的 `dsh-openpocket/` 目录使用，需要 Node.js 22.13+。安装包已包含编译好的 ESM，可直接导入，无需运行构建脚本。

```sh
node build.mjs
node --test test/*.test.mjs
```

包入口为 `lib/index.js`，随包分发 `cordis.patch.yml`、`web/` 与 `native/`。

## 注册的 12 个 AI 工具

| 工具名 | 能力说明 |
|---|---|
| `pocket_status` | 读取链路状态（BLE/RTMP/STA）、电量、温度、SD 剩余容量、云台姿态/模式、`limitAxes`/`gimbalLimits`、预设机位、智能跟随与隐私暂停状态。 |
| `pocket_look` | 获取最新清晰帧（`stable`）或近期变化序列（`recent`）。 |
| `pocket_zoom` | 对最新画面的归一化 ROI 局部放大裁剪，便于读清文字与细节。 |
| `pocket_compare_frames` | 曝光补偿 `16×9` 亮度网格变化检测，只返回纯 JSON 变化指标与热点 ROI（不吐原图，大幅节省 VLM Token）。 |
| `pocket_privacy_pause` | 暂停或恢复向宿主、AI 和本机流提供画面与麦克风音频。机身 SD 卡录制由相机独立控制。 |
| `pocket_move_gimbal` | 三轴相对转角（yaw ±240° / pitch ±120° / roll ±45°，自动分段）、绝对角度目标或 `04/0C` 定时速度扫拍（5–90°/s），转稳取帧并在触限时返回明确轴向诊断。 |
| `pocket_stop_gimbal` | 立即刹停当前云台转动（可选同时取消 ActiveTrack），不断直播流。 |
| `pocket_gimbal_path` | 按已存 A/B/C 机位或自定义航点（含 `roll_deg`）执行多点平滑巡航。 |
| `pocket_recenter` | `center` 全轴回中、`selfie` 180° 翻转、`pitch_and_yaw` 或单轴复位（`pitch_only`/`yaw_only`/`roll_only`）。 |
| `pocket_gimbal_settings` | 切换 4 种云台模式（`follow`/`tilt_locked`/`fpv`/`lock`）、手柄跟随速度（`speed`）、远程转速（5–90°/s）、渐进/线性曲线及 A/B/C 机位读写。 |
| `pocket_camera_control` | 调节或只读回读相机参数。**纯 RTMP 直播态实测生效**：变焦 `1.0–4.0×`（20–80mm 等效焦距）、对焦（AF-C/AF-S）、产品展示、曝光（AE/M + 手动快门/ISO）、EV、ISO 上限、AE 锁、白平衡、抗频闪、`sync_params=true`、录卡（`record_start`/`record_stop`）。**ActiveTrack 6.0 锁定期间互斥（报 `0xe3`，先停跟随即可用）**：`exposure_mode="manual"`、`focus_mode="single"`、`product_showcase=true`。**仅非直播态支持**：`action="photo"`（直播报 `0xd9`）、`med_tele`、`hlg/dlog_m`、`photo_countdown`、`photo_ratio`。 |
| `pocket_track_subject` | 控制机身原生 ActiveTrack 6.0 目标锁定（`start`）、取消（`stop`）与状态查询（`status`）。 |

## 自定义宿主接入

1. 宿主提供 `ctx.tools`、`ctx.attachments`、DSH 主会话服务并注入 `ctx.openpocketPlatform`（包含 `ble`、`rtmp`、`audioOut`、`display`、`lifecycle` 五原语及 `acceptsImages`、`resolveCredential`）。
2. 插件配置支持 `controlRoute`（`sta` 或 `ble`）、`input`（`camera_mic` / `user_mic` / `both`）、`profile`（`480p` / `720p` / `1080p`，可选 `fps: 25 | 30`、`bitrateKbps: 1000..20000`）。音频处理不内置语音识别逻辑，通过 `SpeechProvider` 与 `openpocket/audio-input` 事件留出接口。
3. 单次连接凭据默认只在内存中使用。macOS 与 iOS 用户可勾选「记住此次 Wi-Fi」将网络名称和密码保存到系统钥匙串。若检测到旧版文件，请先清除旧记录并重新输入。没有系统存储能力时不会改用文件保存。
4. 未注入语音提供方也可以使用 `start` 和 `attach`。如需转写或播报，可在运行中调用 `setSpeechProvider`。宿主可在 `saveImage(input, {signal})` 中响应取消并中止尚未完成的附件写入。
5. 默认 Cordis 补丁允许共享相机。面板转交后，原会话仍接收主动观察。工具只可恢复本会话发起的暂停，人工暂停要由操作者在面板恢复。

```js
import { listenPocketPanel } from 'dsh-openpocket'

async function startSelected(ctx, selection, consent, signal) {
  return ctx.openpocket.start({ ...selection, ...consent, signal })
  // selection 含 sessionId、deviceId、receiver、ssid、password 与可选 resolution/fps/bitrateKbps
  // consent 含本次操作的 execute 与 confirmRisk
}

async function openWebPanel(ctx) {
  return listenPocketPanel(ctx.openpocket.panel, { enable: true })
}
```

## 平台交付

- 核心入口：[src/index.ts](src/index.ts)、[src/tools.ts](src/tools.ts)、[src/desktop-bridge.ts](src/desktop-bridge.ts)、[src/edge-policy.ts](src/edge-policy.ts)。
- 桌面端：`macOS` 通过 `launchDesktopBridge` 连接 Apple Swift 助手；`Windows` 通过 `listWindowsPocketCameras` / `launchWindowsBridge` 对接 WinRT 与 WASAPI。
- 移动端：iOS Fish Pocket 共享 `ios/FishPocketOpenPocketBridge/` 核心；Android 适配契约见仓库 `docs/ANDROID_DSH_GO_BRIDGE.md`。
- 完整仓库索引见 `docs/OPENPOCKET_DELIVERY.md`。
