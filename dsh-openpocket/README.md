# dsh-openpocket

让同一个 DSH 主会话使用 Pocket 3 的镜头、机身麦与云台。包使用纯 TS 编写并分发预构建 ESM，运行依赖为零。加载 Cordis 补丁后可直接查询离线状态。操作者选定会话、设备和平台桥并显式启动后，四个模型工具、主动观察和语音才获得设备连接。

## Mac 控制台

在 OpenPocket 仓库根目录运行 `./tools/openpocket-mac-gui.sh --build-only` 编译 Apple helper。默认位置为 `~/.local/share/openpocket/bin/openpocket-mac`。在官方 Mac DSH 的插件管理页安装本地 tgz，启用后在目标对话输入 `/pocket`，或在原生右侧栏 Guide 点击 OpenPocket 卡片并启动控制台。关闭该标签或执行 `/pocket close` 会释放会话。也可在解包后的插件根目录运行 `node bin/openpocket-console.mjs`，打开终端打印的本机网址。两种入口都在点击扫描后才开始发现设备。完整操作见项目仓库的 docs/MAC_GUI_QUICKSTART.md。

## 离线构建与检查

在本目录使用本机已有 Node.js 22.13+ 和 TypeScript 编译器。设备协议向量用仓库上一级 tools 里的 Python 参考实现生成，测试只传递合成数据。

```sh
node build.mjs
node --test test/*.test.mjs
tsc -p tsconfig.json
```

构建递归处理 src，包括 providers 子目录。包入口为 lib/index.js，随包分发 cordis.patch.yml 和 web/。Cordis 通过 package.json 的 dsh.bundle.patch 加载插件；正常加载仅注册服务与 pocket_look、pocket_move_gimbal、pocket_recenter、pocket_status。

## 自定义宿主接入

1. 宿主提供 ctx.tools、ctx.attachments、DSH 主会话服务，并注入 ctx.openpocketPlatform。平台服务提供 bridge 的 ble、rtmp、audioOut、display、lifecycle 五原语，以及 acceptsImages(sessionId) 和 resolveCredential(ref)。可选 modelLink 上报实际模型链路，composeMontage 供多帧工具生成带时戳 JPEG，readImage 供面板解析宿主卡片。
2. 插件配置可选择 controlRoute（ble 或 sta）、input（camera_mic、user_mic、both）、profile（480p 或 720p）。speech 配置 baseUrl、credentialRef、sttModel、ttsModel、voice，可选 outputRateHz；宿主也可注入 speechProvider。vision 配置独立的 baseUrl、credentialRef 和 model，只有纯文本主模型走该接口。sttMode 默认 segment，按 VAD 段提交已知长度的 WAV。显式选 stream 时，在 VAD 采集期间发送分块 multipart WAV，封口后以 SSE 最终转写交付 DSH。该端点须支持未知长度的流式 WAV 和 transcript.text.done；TTS 始终边收边播。各服务商可用接口以其端点支持情况为准。
主动观察的 watchOptions 可配置 threshold、cooldownMs 与 maxPerMinute。近期画面按变化阈值选取；有宿主拼图服务时返回拼图，其他图像宿主收到按 PTS 标记的多张附件。

3. 通过宿主界面选择主会话和相机，热点信息只在此次调用的内存中传递。start 接收的 receiver 是接收机的私网 IPv4。起播应答之后需在本代看到 JPEG 与机身 PCM。已由宿主确认两轨的同一场直播可使用 attach。确认选项由用户操作产生，插件默认加载时不会启动。

下例展示宿主操作回调，传入值均来自当次用户选择。切换 A/B 布局不会触发第二次 start。

```js
import { listenPocketPanel } from 'dsh-openpocket'

async function startSelected(ctx, selection, consent, signal) {
  return ctx.openpocket.start({ ...selection, ...consent, signal })
  // selection 含 sessionId、deviceId、receiver、ssid、password 与可选 resolution
  // consent 含本次操作的 execute 与 confirmRisk
}

async function openWebPanel(ctx) {
  return listenPocketPanel(ctx.openpocket.panel, { enable: true })
}

// 使用完毕后由宿主分别 await ctx.openpocket.stop() 与 await listener.close()。
```

网页面板也可嵌入现有宿主路由，入口为 ctx.openpocket.panel.handle(request)。loopback 模式仅监听 127.0.0.1，返回临时私有 URL，由本地 WebView 使用。形态 A 默认显示表情/图片与字幕，形态 B 复用同一媒体及主会话。档位选择在下一次起播生效。失联后重新激活会建立新一代连接，旧动作不会重试。

## 平台交付

纯 JS/TS 包的[工具入口](src/index.ts)、[平台适配](src/desktop-bridge.ts)和[端侧白名单](src/edge-policy.ts)随包分发。安装后的代码入口为 lib/index.js。完整仓库的统一入口为 docs/OPENPOCKET_DELIVERY.md；Gate 0 命令位于 docs/GATE0_RUNBOOK.md。

macOS 用 launchDesktopBridge 连接 Apple helper。Windows 用 listWindowsPocketCameras 和 launchWindowsBridge 连接 WinRT、本机媒体与系统音频工作者，准备步骤随 Windows 平台源码包分发。Fish Pocket 从 Swift/C 静态绑定领取 socketpair。Android 适配契约见仓库 docs/ANDROID_DSH_GO_BRIDGE.md。可选 WSS 仅在明确启用和认证后接受设备操作。


桌面入口提供 macOS Node RTMP 接收器和可选的 gateBleExecutable 私管道。远程入口 RemoteBridgeServer / RemoteBridgeClient 接受 credentialRef 与宿主 resolveCredential，端侧 maximumDelayMs 取实测延迟上界加抖动。未标定时转后采集时间下界为 null。子模块 dsh-openpocket/desktop-bridge 和 dsh-openpocket/remote-bridge 可按需载入。完整仓库的 docs/DESKTOP_DSH_BRIDGE.md 包含可执行文件构建、选机和协议示例。
