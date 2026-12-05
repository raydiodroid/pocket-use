# Windows 本地平台桥

Windows 官方桌面 DSH 导入同一 tgz。仓库提供 WinRT GATT C++ helper、Python 标准库媒体与 WinMM 默认端点音频工作者，媒体解码使用本机已有的 FFmpeg。它们通过两个匿名管道子进程运行，插件和 iOS 均无第三方 npm 或桌面 .node 依赖。需要 Windows 10/11、已启用 C++/WinRT 头文件的 Windows SDK 和 C++17 编译器、已有 Python 3.10+ 与支持 FLV/H.264/AAC/MJPEG/Matroska 的 FFmpeg。源码包解压后保持 desktop/windows 和 tools 的相对位置。

在现有 VS x64 Native Tools 命令提示符下，从源码包根目录构建。将产物和 Python 脚本置于操作员控制的固定位置，保留应用自身的系统权限策略。

~~~bat
cl /nologo /std:c++17 /EHsc /utf-8 /W4 desktop\windows\ble.cpp /Fe:OpenPocketBLE.exe windowsapp.lib
~~~

在已启动的官方 DSH 宿主设置页接入下列回调。paths 包含 python、worker、ble、ffmpeg 四个本机绝对路径，worker 指向 desktop/windows/worker.py。用户点击选择按钮后获取四秒的广播候选，选定设备与同一私网上的发布者，再另行确认起播。宿主离开前台或释放会话时取消 lifetimeSignal，关闭面板和设备；系统电源/温度监控可由宿主接入生命周期事件。

~~~js
import {listWindowsPocketCameras, launchWindowsBridge} from 'dsh-openpocket'

const candidates = await listWindowsPocketCameras(paths.ble, {enable:true}, pickerSignal)
// 设置页从 candidates 选出 selected.id，并核对本地地址和相机 STA 租约。
const device = await launchWindowsBridge({
  enable:true, deviceId:selected.id, localAddress, publisher, maximumDelayMs
}, paths, lifetimeSignal)
ctx.provide('openpocketPlatform', {...platformServices, bridge:device.bridge})
~~~

WinRT 订阅 FFF4 和支持通知的 FFF5，并使用系统通知时间与 QPC 传递姿态。RTMP 单一发布者由实际 TCP 对端匹配，STA UDP 仅连接该地址的 9004 端口。系统音频经 WinMM 共享默认端点，无法识别的路由按外放处理；耳机自动打断与系统热状态仍需对应宿主提供可靠反馈并在该系统验收。Windows 的合成媒体与私管道契约经离线测试，WinRT 目标编译、真实系统端点和桌面 DSH 联调需在 Windows 上执行。已有单位内受控 broker 也可通过 createDesktopBridge 提供相同接口。
