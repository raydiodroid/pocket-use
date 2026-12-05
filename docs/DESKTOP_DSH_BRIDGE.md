# 官方桌面 DSH 的本地与远程硬件桥

在官方 DSH 的本地插件加载流程导入 dsh-openpocket 的 tgz。宿主 Node 使用 ESM 包提供的五原语适配，用户界面复用同一网页面板。平台后端只处理受限 I/O。插件运行时只用标准 JS 和 Node 内置模块。

## macOS 本地

在官方 Mac DSH 中启用插件后，从当前对话发送 `/pocket` 即可打开连接向导。项目也提供一条命令启动独立面板。下面的可编程接入用于自行管理宿主的场景。[Mac GUI 操作步骤](MAC_GUI_QUICKSTART.md)

仓库包含可编译的 Apple 原生后端。其 CoreBluetooth、Network、VideoToolbox、AudioToolbox、AVAudioEngine 与 iOS 源码共用；桌面入口只负责继承的私有管道。在仓库根目录用已有 Swift 工具链构建。以下目标适用于 Apple Silicon，Intel 构建机应将目标改为 x86_64-apple-macos14。

~~~sh
swiftc -swift-version 5 -target arm64-apple-macos14 -warnings-as-errors \
  ios/FishPocketOpenPocketBridge/*.swift desktop/apple/main.swift \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist \
  -Xlinker desktop/apple/Info.plist -o /tmp/openpocket-mac
/tmp/openpocket-mac
~~~

无参数只输出离线说明。实际分发时将 helper 放在安装方管理、不可被非授权用户替换的固定位置，按该组织的 macOS 签名策略签名。蓝牙、局域网与可选麦克风权限由系统管理。启动示例中的 executable、deviceId、localAddress 来自用户确认。首选已有路由器，接收端和相机处于同一私网。publisher 是操作者核对的相机 STA IPv4。maximumDelayMs 是本轮现场标定的保守上界，未知时省略。

~~~js
import { launchDesktopBridge } from 'dsh-openpocket'

const device = await launchDesktopBridge(executable, {
  enable: true, deviceId, localAddress, publisher, maximumDelayMs
}, lifetimeSignal)
ctx.provide('openpocketPlatform', { ...platformServices, bridge: device.bridge })
~~~

桌面 RTMP 由包内的 Node 接收器在选定地址监听。它核对 TCP 实际两端的地址，预填相机 IP 时只接纳该发布者，留空时锁定本场首个私网发布者，逐块等待私管道解码应答；Swift 共用 Fish Pocket 的 RTMP/FLV 解析、系统解码和同一单调时钟。STA 控制须等同一发布者完成 publish。向导中未预填地址时，还要在面板核对并确认实际发布者。maximumDelayMs 包括实测最坏链路延迟和额外抖动余量。未知时可预览，转后取帧继续等待可靠下界。

若需使用 Gate 0 BLE 匿名管道，将另一个绝对可执行路径传为 selection.gateBleExecutable。下面构建持久管道版本，默认 Gate 0 单次试验工具仍按原手册构建。两个编译入口在同一源文件，持久模式调用上面的共用 Apple BLE 核心。两条 helper 路径均在启动前检查其常规文件属性和执行权限。

~~~sh
stage=$(mktemp -d)
cp tools/hg212_gate0_ble.swift "$stage/main.swift"
swiftc -swift-version 5 -target arm64-apple-macos14 -warnings-as-errors -D OPENPOCKET_DSH_BLE_PIPE \
  ios/FishPocketOpenPocketBridge/*.swift "$stage/main.swift" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker desktop/apple/Info.plist \
  -o "$stage/openpocket-gate-ble"
~~~

SCAN 只枚举候选，CONNECT 要求已选 UUID、FFF0 服务、FFF4/FFF5 特征及 FFF4 通知就绪。FFF5 通知按设备支持情况启用。ARM 写 FFF4 并在收到 GATT 回执后返回 ARMED。WRITE 校验完整帧后按 GATT 写入长度分片，WRITTEN 仅表示本机写入完成。相机端执行结果由匹配的 DUML 回包确认，FRAME 携 FFF4/FFF5、端侧取样时刻和完整帧。DISCONNECT 释放连接。取消挂起写会撤销当前管道。

随后在选定的主会话执行 ctx.openpocket.start，并按需显式开启 loopback 网页面板。退出先 await ctx.openpocket.stop()，再 await device.close()，以便在 BLE 仍在线时申请独立停播。在本机验证过真实 JS → 已编译 Swift 私有管道的认证与关闭，以及合成音视频的系统解码。相机 GATT、声卡和系统授权弹窗留待现场。

## Windows 本地

Windows 官方桌面 DSH 使用同一插件。用户从设置页选择相机，由 launchWindowsBridge 启动本机 WinRT GATT、WinMM 和 FFmpeg/RTMP 工作者。仓库现已提供源码；Windows 目标编译、真实设备、可识别耳机路由及系统热状态仍需对应平台验收。[Windows 构建、选机与接入](../desktop/windows/README.md)

## 传输与时间

每次操作员确认对应一次 epoch。固定本地通道用 UTF-8 NDJSON，远程通道每条 WSS 文本消息传一个有界包络。二进制字段为有上限的 base64。私管道的第一个 auth 消息携带一次会话的令牌；ready 返回 epoch、原生单调时间 atMs 和绝对有效期 expires。call 带 v=1、此 epoch、递增且不复用的 id、method、args 和 expires。reply 按 id 关联。event 带 epoch、递增 seq、atMs、name、data、expires。cancel 指向原 id。超时、关闭、重复或换代使旧写请求失效。双方墙钟需足够接近以判断期限；姿态、媒体和实际出声的先后使用同一端侧单调时钟。

方法名与数据形状见[适配器](../dsh-openpocket/src/desktop-bridge.ts)。重点包括 ble.connect/arm/write、rtmp.listen、sta.open/send、audio.begin/chunk/end、mic.open/close、display.update 与终止本代的 stop。音频按块背压；显示状态合并；原生源采集时间未知时 captureEarliestMs 为 null。设备姿态回调保留端侧接收时间。服务端的命令校验与 TLS 传输入口分别见[白名单](../dsh-openpocket/src/edge-policy.ts)与[HTTPS 升级适配](../dsh-openpocket/native/tls-websocket.mjs)。

## 可选 WSS

默认不监听。端侧部署者提供现有 HTTPS Server、受信任证书、固定升级路径、本地选择与宿主凭据引用。两端 resolveCredential(credentialRef) 从宿主取当前的 Authorization Bearer 值。为每次成功认证分配一个全新的、已经授权给该相机的 Edge。下面 makeFreshEdge 应同步领取预先准备的端侧服务；可通过 edgeFromNativePort(lease.nativePort) 将本地原生连接交给它。每个 Edge 独占设备控制权，连接断开后即释放。被其他会话占用时拒绝新连接。

~~~js
import { mountRemoteBridge, connectRemoteBridge } from 'dsh-openpocket'

const unmount = await mountRemoteBridge(httpsServer, '/openpocket', {
  enable: true, deviceId, localAddress, credentialRef, resolveCredential, maximumDelayMs
}, makeFreshEdge)

const remote = await connectRemoteBridge(secureEndpoint, {
  enable: true, deviceId, localAddress, credentialRef, resolveCredential
}, lifetimeSignal)
~~~

远端将 remote.bridge 注册为 openpocketPlatform.bridge，完成时 await remote.close()；端侧卸载时调用 unmount()。端点使用 wss，无 URL 凭据或参数。客户端验证服务器证书，端侧在已建立的 TLS 内验证 token；连接代、请求号、期限与心跳用于识别断连、超时和重放。终止请求优先中止在途工作；线路上已发送的字节和已执行的电机动作无法收回。跨机延迟过高时，适配器会丢弃过期姿态，设备不会基于陈旧反馈继续转头。


WSS v1 使用 version、epoch、requestId、primitive、method、deadline。call 的 method 如 ble.connect、sta.open、audio.chunk；primitive 分别为 ble、rtmp、audioOut。reply/cancel 按 requestId 匹配，事件另带 seq、端侧 atMs 与 data。认证前 epoch 为 null，非请求包的 requestId 为 0。每个 UTF-8 消息上限 2 MiB。相机持有端在未标定时清除帧携带的采集下界，已标定则采用原生证据与端侧延迟上界中更保守者。测试可显式启用 loopbackTest，已有 HTTP 测试监听器与客户端均限 127.0.0.1 或 ::1。

Windows 宿主可使用 createWindowsHostBridge 注入 winrtGatt、localRtmp、wasapi 和 display，以及同一个 QPC 时钟、事件订阅和释放回调。WASAPI 绑定接收 audio.begin/chunk/end/stop 和 mic.open/close，按真实呈现时间回报 playback 和路由。缺失绑定时请求返回 unavailable。随源码提供的独立 Windows worker 使用 WinMM 默认端点；官方 DSH 的 WASAPI 绑定需宿主提供。
