# OpenPocket 交付与现场验收

OpenPocket 提供 Pocket 3 设备插件、原生桥接源码和 macOS 本机控制台。项目已有 HG212 / PP-101、固件 `01.07.05.01` 的 macOS 实测记录。各项能力与实机条件见[平台状态](STATUS.md)。

## 从源码构建交付物

在仓库根目录使用已有的 Node.js 22.13+、npm 和 Python 运行以下命令。输出目录可自行选择。脚本在隔离目录导入两个 USB 工具和传输模块，重建 ESM，检查归档清单、许可、敏感内容及解包后的文档链接，导入插件入口，并打印每件制品的 SHA-256。

```sh
python3 -B tools/package_openpocket.py ./outputs/release
```

- **`dsh-openpocket-0.0.1.tgz`** 供 DSH 导入，含 TypeScript 源码、预构建 ESM、原生适配层、本机网页控制台和 Cordis 补丁。12 个 AI 工具覆盖状态、取景、云台、相机参数、跟随与隐私暂停。运行时由宿主连接硬件桥；使用官方 DSH 或单独启动控制台的步骤见 [Mac 快速上手](MAC_GUI_QUICKSTART.md)。工具清单及宿主接口见[插件说明](../dsh-openpocket/README.md)。
- **`FishPocketOpenPocketBridge-src.zip`** 含 Apple 桥接源码、静态 N-API 绑定、应用权限片段和集成说明。iOS 需将桥接链接到 Fish Pocket，并在获授权的设备上签名和侧载。[iOS 集成](IOS_FISH_POCKET_INTEGRATION.md)
- **`WindowsOpenPocketBridge-src.zip`** 含 WinRT GATT helper、Windows 音频和 RTMP 工作者及接收工具源码。Windows 端编译和设备验收需要 Windows SDK 和相应硬件。[桌面接入](DESKTOP_DSH_BRIDGE.md)

三件制品均附 Apache-2.0 许可证。Android 当前提供 [DSH Go 桥接契约](ANDROID_DSH_GO_BRIDGE.md)。语音联动通过宿主接口或事件接入，Live2D 通话由独立项目 `dsh-live2dcall` 交付。

## 升级和隐私检查

- Mac 与 iOS 默认只在本次连接中使用 Wi-Fi 凭据。若显示旧文件记录，清除后重新输入，按需勾选保存到系统钥匙串。未预填推流地址时，使用 BLE 或 STA 控制都要先核对来源。反向桥接的接收方还需提供与当前连接绑定的 `authenticatePeer`。
- `tools/hg212_livestream.py` 移除了命令行中的 `--rtmp`、`--ssid` 和 `--password`。授权执行时以隐藏输入读取推流地址，需配网时加 `--wifi`。自动化只通过受保护的管道向 `--credentials-stdin` 提供短 JSON 对象，字段为 `rtmp`、`ssid` 和 `password`。不要把秘密拼到命令或写进脚本。离线计划和状态输出均遮盖配置、推流地址与原报文。USB 实机传输另需 PyUSB 和 libusb。
- 暂停会清空缓存，并取消正在处理的图片和语音。宿主应在 `saveImage(input, {signal})` 中响应取消。已持久化的附件及已经交给外部服务的数据无法撤回。原生视图应接入 `onClear` 或清帧通知，移除最后一帧。未标定延迟时只能依据桥接接收时间过滤积压媒体，无法证明物理采集时刻。
- 验收时加入丢包后刹停、巡航中暂停、断开期间零帧、恢复时旧音视频拒收、热点恢复和跨会话恢复权限。分别记录动作取消、制动应答与实际停转。共享面板的主动观察和模型仍由原会话处理。

## 验收顺序

1. 从候选版本的干净源码运行 [README 离线验证](../README.md#离线验证)，完成 Python、Node、TypeScript 与 macOS Swift 检查。记录候选提交、工具版本和三个制品的摘要。
2. 在已获现场授权的 Mac 上安装同一份插件包，确认相机型号、固件和选用的分辨率。走通配对、独立起播、接收画面与机身麦、云台实际运动、急停、宿主隐私暂停、独立停播和重连。分别记录软件应答、接收端结果和机身表现。
3. iOS 在签名后的真实 App 内验收手机热点收流、蜂窝并发、延迟和至少 20 分钟的热基线。Windows 在本机验收 WinRT GATT、音频设备和 DSH 集成。各平台分别记录结果。[产品验收条件](GOALS.md#真机验收)

离线测试使用协议替身、合成媒体及本机回环连接。真实设备运动、生产 DSH 模型回合和第三方语音服务联动由对应环境单独验收。
