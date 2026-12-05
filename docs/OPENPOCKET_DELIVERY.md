# OpenPocket 离线交付与现场入口

适用 HG212 / PP-101、固件 01.07.05.01。离线验收覆盖插件正常入口、设备协议、平台桥和合成媒体。用户已报告 iPhone 热点使用 WPA2 后独立起播并看到预览。两档画质的分别记录、直播态无线云台实转以及 iPhone 单机热点与热基线仍待现场验收。[当前项目目标](GOALS.md)

**在 Mac 上实测 Pocket 3**，先打开连接向导，直接点选附近相机。官方 DSH 和独立控制台共用这个入口。[Mac 图形控制台快速开始](MAC_GUI_QUICKSTART.md)

## 本地交付物

本轮三件制品位于操作机的 /tmp/openpocket-round9/release。SHA-256 与测试记录见同机 /tmp/openpocket_round9_done.md。临时目录清理后可在仓库根目录用已有 Node、npm 和 Python 执行下面的命令重新生成源包。

~~~sh
python3 -B tools/package_openpocket.py /tmp/openpocket-release
~~~

- dsh-openpocket-0.0.1.tgz 是四工具、五原语、DSH 主会话、语音/视觉与 A/B 网页面板的纯 JS/TS 插件。由宿主导入。离线状态查询可在设备授权前运行。[包入口与配置](../dsh-openpocket/README.md)
- FishPocketOpenPocketBridge-src.zip 含 Apple 桥源码、静态 N-API 绑定、权限片段、集成说明。使用同一份 tgz。单 App 在 Fish Pocket 的 app target 内完成链接。[iOS 集成、签名与侧载](IOS_FISH_POCKET_INTEGRATION.md)
- WindowsOpenPocketBridge-src.zip 含 WinRT GATT helper 源码、Windows 本地音频/RTMP 工作者和复用的接收器。macOS 可在仓库中严格编译共用 Apple 后端。各平台的准备、启动、退出及可选 WSS 入口见[桌面接入](DESKTOP_DSH_BRIDGE.md)。Android 的交付范围是 [DSH Go 契约](ANDROID_DSH_GO_BRIDGE.md)。

## 按顺序进入现场验证

1. 在 Mac 构建原生助手并运行合成自检（`openpocket-selftest --self-test`）。现场确认受测相机、档位与配对历史，使用接收端实收画面、机身旁短音和独立停播收尾，480p 与 720p 分开记录。
2. 保持一场直播，先分别确认 BLE 与已核对相机的 STA UDP 9004 姿态，再按角度、回中、自拍逐格测试，核对实际方向、转稳后的新画面、04/05 姿态和持续双轨。
3. 在具备上游 Fish Pocket checkout、完整 Xcode、iPhoneOS SDK、签名团队和设备授权的机器上完成 app 集成与开发签名。侧载同一个 IPA 后，验证手机热点收流、蜂窝模型/语音同时可用、实际延迟和至少 20 分钟热基线。[iOS 构建步骤](IOS_FISH_POCKET_INTEGRATION.md#ios-build)

在对应平台进入产品验收后，使用同一主会话核对无人提问时主动转头与开口、双路语音、外放保护及打断、停播与断线重连。外放保护窗和转后帧时间下界均采用现场标定值。[完整真机验收条件](GOALS.md#真机验收)

## 验证边界

macOS 已用真实系统编解码器处理内存合成媒体，并从插件包入口经私有管道调用编译后的 Swift 后端。iOS 共享源码在 Mac Catalyst 检查过 UIKit 分支；iPhone 目标编译、Fish Pocket 真实链接、签名和安装需要现场构建机。Windows 的 RTMP/FFmpeg 媒体路径通过合成推流，音频边界通过模拟 WinMM 驱动验证；WinRT C++ 源码需要 Windows SDK 编译，默认声卡、GATT、实际 DSH 和设备采集需在 Windows 上验收。云端 STT/TTS/VL 请求与真实 DSH 模型回合同样留待现场，离线使用内存传输和主会话替身。

