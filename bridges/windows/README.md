# Windows 本地平台桥

Windows 官方桌面 DSH 导入同一 tgz。仓库提供 WinRT GATT C++ helper、Python 标准库媒体与 WinMM 默认端点音频工作者，媒体解码使用本机已有的 FFmpeg。它们通过两个匿名管道子进程运行，插件和 iOS 均无第三方 npm 或桌面 .node 依赖。需要 Windows 10/11、已启用 C++/WinRT 头文件的 Windows SDK 和 C++17 编译器、已有 Python 3.10+ 与支持 FLV/H.264/AAC/MJPEG/Matroska 的 FFmpeg。所有 Windows 桥文件自包含在 `bridges/windows/` 目录中。

在现有 VS x64 Native Tools 命令提示符下，从源码包根目录构建。将产物和 Python 脚本置于操作员控制的固定位置，保留应用自身的系统权限策略。

~~~bat
cl /nologo /std:c++17 /EHsc /utf-8 /W4 bridges\windows\ble.cpp /Fe:OpenPocketBLE.exe windowsapp.lib
~~~

## Windows 桌面 DSH

Windows 工作进程根据 FLV 毫秒时间戳生成 JPEG 和 16×9 亮度网格，每秒最多 30 对。管道繁忙时替换尚未写入的旧预览，音频有序排队，控制回执优先。接收端完全停止读取时，已经开始写入的消息仍可能阻塞。连续直播保留握手、空闲和分片超时，Gate 0 实验另有一小时总时限。

请把同次构建的插件和 Windows 桥源码包一起更新（确保 `bridges/windows/` 下的 `worker.py`、`win_*.py` 与 `rtmp_receiver.py` 位于同一目录）。隐私恢复时，插件按接收端首次读到该音视频消息的时间过滤积压，已标定时还会扣除延迟上界。未标定时，仍在网络或相机中排队的媒体无法确认采集时间。旧版工作进程缺少接收时间，使用新插件连接时会在媒体助手握手阶段提示更新。

在官方 DSH 中导入插件 tgz，使用 `/pocket` 或 Guide 中的 OpenPocket 卡片打开右侧栏。`/pocket close` 释放控制台。首次打开可在未配置设备时检查面板。向导会检查下列文件及同目录 Python 模块，缺少文件时禁止扫描和连接。

把以下示例中的 `windowsPaths` 放入 `dsh-openpocket` 自身的插件配置，按本机实际路径替换。使用本机盘符的绝对路径，保留原有其他配置项。配置只能由可信操作者编辑，因为这些程序会以 DSH 当前用户的身份执行。

~~~yaml
windowsPaths:
  python: 'C:/Python312/python.exe'
  worker: 'C:/OpenPocket/bridges/windows/worker.py'
  ble: 'C:/OpenPocket/OpenPocketBLE.exe'
  ffmpeg: 'C:/Tools/ffmpeg/bin/ffmpeg.exe'
~~~

保存并重新加载插件后打开侧栏。只有点击扫描才启动蓝牙发现，每次扫描生成临时设备编号。Windows 支持热点或路由器网络。请同时更新插件和 Windows 桥，将 `win_wifi.py` 和 `win_saved_wifi.py` 保留在 `worker.py` 所在目录。

1. 本机面板可选择 Windows 已保存的 Wi-Fi 名称，当前连接优先显示。若没有 WLAN 适配器、系统不允许读取或列表为空，可手填名称。有线连接的电脑也可通过同一路由器收流。首次手填密码，默认仅用于本次连接。配对侧栏无法读取本机网络列表或保存的凭据。
2. 选择电脑的接收 IPv4。相机推流 IPv4 默认留空。工作台会拒绝起播前连入的推流，收到起播回执后的音视频后，自动核对并回填本次 TCP 连接的来源。断流、取消或启动失败时清除自动地址。已知相机地址也可在高级选项中指定，其他来源会被拒绝。
3. 在密码框下勾选「记住 Wi-Fi 密码」，起播成功后会在当前用户的 Windows 凭据管理器中保存一条 OpenPocket 专用记录。再次连接同一网络时可留空密码。勾选后输入新密码会替换旧记录。点击「清除已保存的密码」可移除记录，不影响系统 WLAN 配置。没有凭据助手的旧版桥仍可手动输入。
4. 工作台固定使用 Pocket 3 机身麦。DSH 宿主可通过 `setInputMode` 独立选流。本机不会自动切换网络、请求 WLAN 配置中的密码或签发调试租约。

## 自定义宿主

自行提供平台服务的宿主可使用以下接口。可预填已核对的 `publisher`，也可省略该字段并提供 `confirmPublisher(address, signal)`，由宿主校验当前会话和地址后返回 `true`。宿主释放会话时取消 lifetimeSignal 并关闭设备。

~~~js
import {listWindowsPocketCameras, launchWindowsBridge} from 'dsh-openpocket'

const candidates = await listWindowsPocketCameras(paths.ble, {enable:true}, pickerSignal)
// 设置页从 candidates 选出 selected.id，并核对本地地址和相机 STA 租约。
const device = await launchWindowsBridge({
  enable:true, deviceId:selected.id, localAddress, publisher, maximumDelayMs
}, paths, lifetimeSignal)
ctx.provide('openpocketPlatform', {...platformServices, bridge:device.bridge})
~~~

WinRT 订阅 FFF4 和支持通知的 FFF5，并使用系统通知时间与 QPC 传递姿态。RTMP 单一发布者由实际 TCP 对端匹配，STA UDP 仅连接该地址的 9004 端口。系统音频经 WinMM 共享默认端点，无法识别的路由按外放处理；耳机自动打断与系统热状态仍需对应宿主提供可靠反馈并在该系统验收。Windows 实机已验证 WinRT 编译、私有管道、官方 DSH 服务注册与合成音视频。物理相机、真实音频端点和桌面窗口交互需单独验收。
