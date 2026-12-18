# Android DSH Go 接入契约

DSH Go 本机 Node 引擎加载与 iOS 和官方桌面相同的 dsh-openpocket 包。本轮提供可执行的 JS 适配器与 Android 对接契约。Android 的 Kotlin/Java 后端、签名 APK 与设备运行仍待该宿主落地。

1. 在 DSH Go 的设备设置页由用户选定相机和现有 WLAN/热点地址，确认一次设备会话。申请系统版本所需的蓝牙扫描、连接权限；本机或耳机麦仅在选为输入时请求 RECORD_AUDIO。Android 12+ 的 BLUETOOTH_SCAN/CONNECT 与老版本扫描位置权限按目标 SDK 分支处理。保持前台可见；需要前台服务时按目标 Android 版本声明实际使用的 connectedDevice/microphone 类型与权限，接受系统后台限制。热点由用户开启。
2. 以内嵌 Node 的私有 fd 或经批准的进程间通道提供 NativePort。使用 createDesktopBridge(port, selection) 即可得到五原语 HardwareBridge；名称中的 desktop 不改变接口。不同进程传 fd 用系统的描述符传递，不能复制一个整数。若用远程部署，使用带 TLS 验证、鉴权和独立租约的 WSS；固定设备和私网地址由端侧确认。每次重连换 epoch，所有事件以 SystemClock.elapsedRealtimeNanos 换算毫秒。
3. **ble** 用 BluetoothLeScanner 返回候选，BluetoothGatt 绑定用户所选设备，发现 FFF0。分别启用 FFF4 及支持 notify/indicate 的 FFF5，等待 CCCD 写回。显式 ble.arm 向 FFF4 写入 01 00，按响应确认。FFF5 单次一帧，检查长度、写模式及 GATT 状态；发回 notification 时保留 FFF4/FFF5。取消或关闭应释放 GATT，丢弃旧设备回调。
4. **rtmp** 在指定私有 IPv4 监听 TCP 1935，校验单一发布者、v3 简单握手、live/pocket、流 ID、消息大小与超时。用 MediaCodec 解码 AVC 和 AAC-LC。帧提供 JPEG、固定亮度网格、PTS、原生单调到达时间与可选的保守采集下界。机身 PCM 为 16/48 kHz、S16LE，来源 camera_mic。STA socket 仅连接同一已选发布者的 UDP 9004，由共享 TS 比对 PP-101。可用仓库的 Python 参考向量与合成媒体复核实现。
5. **audioOut** 用 AudioTrack 流式写入，按实际播放位置/耳机路由上报同一句的 start/end，停止时清掉排队内容。**lifecycle** 用 AudioRecord 独立采集 user_mic，处理音频焦点、输入/输出设备切换、退后台、内存压力、热状态、媒体缺口和断连。不同声源时间戳都来自同一单调时钟。**display** 复用 WebView 与 A/B 面板，用有界状态快照更新画面，操作带本代编号；急停先取消端侧工作。
6. 先在无设备情况下验证12 个工具的注册和离线状态、双向协议、旧动作拒绝和取消。Android 单独执行 G0.1/G0.2 与真机四项验收，记录热点与蜂窝并用时实际选网、时延、机身麦、热状态及重新连接后的 epoch。某一平台的通过记录只归属于该平台。[五原语类型](../../dsh-openpocket/src/bridge.ts)


## 127.0.0.1 本机桥

由用户在前台启用相机会话后，ForegroundService 在 127.0.0.1 绑定系统分配的端口。RTMP 的 1935 仍绑定选中的私网网卡，两者分别管理。服务为这次启动生成内存令牌，经同 App 的 Binder/JNI 交给内嵌 Node。身份交付绑定调用方 UID。端口、令牌和 fd 不经 Intent 广播、URL 或日志。服务只接受一份获准租约，首包认证有五秒期限。

可由 JNI 打开连接并把已连接 socket 的 fd 所有权移交同进程 Node。使用 connectEmbeddedBridge(fd, token, selection, signal) 复用私有逐行 JSON 握手。服务端认证后填写 v=1、epoch、atMs 与 expires；请求以同代递增 id、method、args、expires 匹配应答。时间来自 SystemClock.elapsedRealtimeNanos()/1e6。每行最多 2 MiB；每源 PCM 队列有界，丢块先报 mediaGap。Android 应同时实现 display.montage 的多帧 JPEG 合成，或用 createDesktopBridge 绑定未宣告该能力的 NativePort。

连接关闭、后台权限撤销或前台服务停止时，先取消待处理请求、断开 GATT 和 UDP、释放 MediaCodec 与 AudioTrack/AudioRecord，再撤销会话代和监听器。重新连接须重新选择，旧 id 与旧的待写命令均已失效。要连接异机 DSH，使用端侧凭据引用和 WSS 规范包络。[架构与传输协议](../ARCHITECTURE.md#原生管道与可选-wss-远程桥)
