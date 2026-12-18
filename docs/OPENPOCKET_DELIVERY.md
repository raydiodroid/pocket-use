# OpenPocket 交付与现场验收

OpenPocket 提供 Pocket 3 设备插件、原生桥接源码和 macOS 本机控制台。当前 **1.0.0** 为本地候选版，尚未正式发布。项目已有 HG212 / PP-101、固件 `01.07.05.01` 的 macOS 实测记录。本次交付仍须按平台验收，既有证据见[平台状态](STATUS.md)。

## 从源码构建交付物

在仓库根目录使用已有的 Node.js 22.13+、npm 和支持 tar 数据提取过滤器的 Python 3（推荐 3.12+）执行以下命令。输出目录可自行选择。脚本会离线重建 ESM，在隔离目录导入两个 USB 工具和传输模块，检查归档白名单、许可、常见敏感信息特征及解包后的文档链接，导入插件入口，并打印各文件的 SHA-256。构建过程保留 `private: true`，不会安装或发布插件。

```sh
(cd dsh-openpocket && node build.mjs)
python3 -B tools/package_openpocket.py ./outputs/release
```

- **`dsh-openpocket-1.0.0.tgz`** 供 DSH 导入，含 TypeScript 源码、预构建 ESM、原生适配层、本机网页控制台和 Cordis 补丁。12 个 AI 工具覆盖状态、取景、云台、相机参数、跟随与隐私暂停。运行时由宿主连接硬件桥。使用官方 DSH 或单独启动控制台的步骤见 [Mac 快速上手](MAC_GUI_QUICKSTART.md)。工具清单及宿主接口见[插件说明](../dsh-openpocket/README.md)。
- **`FishPocketOpenPocketBridge-1.0.0-src.zip`** 含 Apple 桥接源码、静态 N-API 绑定、应用权限片段和集成说明。iOS 需将桥接链接到 Fish Pocket，并在获授权的设备上签名和侧载。[iOS 集成](IOS_FISH_POCKET_INTEGRATION.md)
- **`WindowsOpenPocketBridge-1.0.0-src.zip`** 含 WinRT GATT helper、Windows 音频和 RTMP 工作者及接收工具源码。Windows 端编译和设备验收需要 Windows SDK 和相应硬件。[桌面接入](DESKTOP_DSH_BRIDGE.md)

三件制品均附 Apache-2.0 许可证。Android 当前提供 [DSH Go 桥接契约](ANDROID_DSH_GO_BRIDGE.md)。语音联动通过宿主接口或事件接入，Live2D 通话由独立项目 `dsh-live2dcall` 交付。

## 复现与校验

[package.json](../dsh-openpocket/package.json) 的 `version` 是唯一版本源。版本变更只需修改该字段，然后重建并同步示例文件名。[构建脚本](../dsh-openpocket/build.mjs) 将插件版本与构建号写入忽略跟踪的 `lib/release.js`。TS 源码、生成的 JS、适配层、工作台及随包文档都参与计算。脚本按相对文件名排序，依次纳入名称、字节长度和内容，跳过生成的 `lib/release.js` 本身，取 SHA-256 前 20 个十六进制字符作为 `buildId`。它不取决于 Git、文件修改时间、绝对路径或构建机名称。

| 核对对象 | 方法 |
|---|---|
| 安装的插件 | 本机工作台「脱敏诊断日志与调试」显示版本和构建号。面板将 `1.0.0` 简写成 `1.0`。从 `dsh-openpocket/release` 导入的 `version`、`buildId` 应与 `release.json` 一致。 |
| 两份原生桥源码 | ZIP 根目录的 `VERSION` 应与插件版本相同。仅修改原生桥源码时，插件构建号可以保持不变。分别核对 ZIP 的完整摘要。 |
| 本地归档 | `release.json` 的 `artifacts` 逐件列出 `name`、`bytes` 与 `sha256`。`SHA256SUMS` 覆盖三份包和 `release.json`。校验清单本身应来自可信渠道。 |

仓库通过 `.gitattributes` 统一文本换行符为 LF。请保留相同的输入文件字节、编译工具和压缩工具版本，在新目录再构建一次。以下示例在 macOS 上核验两套文件并比对清单。使用 GNU 工具时可将 `shasum -a 256` 换成 `sha256sum`。

```sh
(cd outputs/release && shasum -a 256 -c SHA256SUMS)
python3 -B tools/package_openpocket.py ./outputs/rebuild
(cd outputs/rebuild && shasum -a 256 -c SHA256SUMS)
cmp outputs/release/SHA256SUMS outputs/rebuild/SHA256SUMS
```

[打包脚本](../tools/package_openpocket.py) 会在写入前核对所有同名目标，内容相同可重复执行，发现差异会停止并要求更换目录。仅需插件时，可从 `dsh-openpocket/` 执行 `npm pack --offline`，自行选用空目录接收 tgz。单独调用 npm 不生成两份清单，也不提供打包脚本的冲突保护。

## 升级和隐私检查

- 插件和原生桥按同次构建交付。macOS 和 iOS 重编 Swift 桥，Windows 同步解压新的工作进程与接收器。旧 Apple 桥会拒绝部分速度，旧 Windows 进程缺少媒体接收时刻。
- 从干净源码先构建 `lib/`，离线运行 `node dsh-openpocket/bin/openpocket-mcp.mjs --help` 并检查类型与文档。归档解压后在根目录另跑 `python3 -B tools/check_openpocket_docs.py --tree .`。

- Wi-Fi 凭据默认只用于本次连接。若显示旧文件记录，清除后重新输入。用户勾选「记住此次 Wi-Fi」且成功起播后，Apple 端保存到系统钥匙串，Windows 保存到凭据管理器。Windows 的网络列表只取名称和当前连接状态，不读取系统 WLAN 密码。工作台在推流地址留空时自动识别并校验本次来源，也可以手填固定地址。反向桥接的接收方还需提供与当前连接绑定的 `authenticatePeer`。
- `tools/hg212_livestream.py` 移除了命令行中的 `--rtmp`、`--ssid` 和 `--password`。授权执行时以隐藏输入读取推流地址，需配网时加 `--wifi`。自动化只通过受保护的管道向 `--credentials-stdin` 提供短 JSON 对象，字段为 `rtmp`、`ssid` 和 `password`。不要把秘密拼到命令或写进脚本。离线计划和状态输出均遮盖配置、推流地址与原报文。USB 实机传输另需 PyUSB 和 libusb。
- 暂停会清空缓存，并取消正在处理的图片和语音。宿主应在 `saveImage(input, {signal})` 中响应取消。已持久化的附件及已经交给外部服务的数据无法撤回。原生视图应接入 `onClear` 或清帧通知，移除最后一帧。未标定延迟时只能依据桥接接收时间过滤积压媒体，无法证明物理采集时刻。
- 验收时加入丢包后刹停、巡航中暂停、断开期间零帧、恢复时旧音视频拒收、热点恢复和跨会话恢复权限。分别记录动作取消、制动应答与实际停转。共享面板的主动观察和模型仍由原会话处理。

## 复测 macOS 宿主

解压候选 tgz 到空目录，设置 `UNPACKED_PACKAGE` 为其中 `package` 目录的绝对路径。先用 `sh tools/openpocket-mac-gui.sh --build-only` 构建助手，可通过 `OPENPOCKET_HELPER` 指定临时输出路径。以下命令在仓库根目录执行。

```sh
APP="/Applications/DeepSeek Harness.app/Contents"
H=$(mktemp -d /private/tmp/openpocket-dsh.XXXXXXXX) || exit 1
env -i HOME="$H" TMPDIR="$H" PATH=/usr/bin:/bin ELECTRON_RUN_AS_NODE=1 \
  "$APP/MacOS/DeepSeek Harness" --expose-internals "$PWD/tools/test_desktop_dsh.cjs" \
  "$APP/Resources/app.asar/dsh" "$UNPACKED_PACKAGE" \
  "${OPENPOCKET_HELPER:-$HOME/.local/share/openpocket/bin/openpocket-mac}"
```

此测试使用官方 Electron 内置的 Node 和 Cordis 服务，要求支持 `node:module.registerHooks`。测试隔离存储与网络副作用，以内存请求和模拟 DOM 核对侧栏、版本、构建号、工具注册与释放。仅检查助手文件可执行性。验证真实 Apple 解码时，另在完成插件构建后运行以下合成流。

```sh
python3 -B tools/gate0_swift_fixture.py | node tools/test_desktop_media.mjs \
  "${OPENPOCKET_HELPER:-$HOME/.local/share/openpocket/bin/openpocket-mac}"
```

## 复测面板响应与码率

使用现有 Chromium 浏览器、Node 和 FFmpeg。以下脚本用全新临时浏览器配置，运行本机回环面板及模拟控制器。输入为 640×360、30 fps 合成 JPEG 与连续姿态读数。它统计图像加载事件和反向输入到模拟控制器应答的时长，不能测量实际电机到屏幕的延迟。对比时用相同的脚本依次指向两个解压目录。计时后还会检查小窗的滚动、关闭、恢复、隐私暂停和停播状态。旧包没有小窗时跳过这些检查。

```sh
node tools/benchmark_panel.mjs "$UNPACKED_PACKAGE" "$CHROMIUM" "$FFMPEG"
python3 -B tools/benchmark_windows_media.py --resolution 720p --fps 30 --bitrate-kbps 3000 --stress
python3 -B tools/benchmark_windows_media.py --resolution 1080p --fps 30 --bitrate-kbps 20000 --stress --stall-ms 120
```

第二和第三条命令可在 Windows 上使用已有 Python 执行。压力模式用内存中的 RTMP 片段和匿名管道，`--stall-ms` 模拟接收端间歇停止读取。允许丢弃已过时的预览，音频包应保持完整、有序。实际编码流还包括音频和封装开销，平均速率可能偏离目标。

## 复测 Windows 宿主

可在仓库根目录运行 `python -I -B tools/benchmark_windows_media.py --baseline`，用合成的 720p、1080p 视频与 48 kHz 音频对照 FFmpeg 改动前后的解码延迟。需要现有 FFmpeg 支持 lavfi、libx264 和 AAC。脚本不访问网络或设备。

运行 `node tools/benchmark_windows_port.mjs --package <插件解压目录>`，可测量 Windows 适配器在无阻塞、每 20 帧模拟 120 ms 卡顿时的匿名管道接收延迟。使用 30 fps、每帧 50,000 字节的模拟数据和 189 包合成 PCM。视频统计只包含交付的帧，要同时查看帧数、过时帧数量及音频完整性。

完整仓库提供 `tools/test_windows_dsh.cjs`。在独立测试目录中解压插件到 `package`，解压 Windows 桥并按[Windows 构建说明](../desktop/windows/README.md)生成助手。保留 `tests/test_gate0_rtmp_wire.py` 及 `tools/gate0_swift_fixture.py` 的相对路径。在新的 PowerShell 进程中，按本机 DSH 安装位置运行下列命令。环境变量仅在当前进程生效。

~~~powershell
$app = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'
$env:ELECTRON_RUN_AS_NODE = '1'
$env:DSH_HOME = "$PWD\fixture-home"
$env:DSH_DATA_DIR = "$PWD\fixture-data"
$env:DSH_CONFIG_DIR = "$PWD\fixture-config"
$env:DSH_STATE_DIR = "$PWD\fixture-state"
$env:DSH_CACHE_DIR = "$PWD\fixture-cache"
$env:DSH_DESKTOP_NODE_EXECUTABLE = "$app\DeepSeek Harness.exe"
$env:DSH_DESKTOP_RESOURCES_PATH = "$app\resources"
& "$app\DeepSeek Harness.exe" --expose-internals .\tools\test_windows_dsh.cjs `
  "$app\resources\app.asar\dsh" "$PWD\package" (Get-Command python.exe).Source `
  (Get-Command ffmpeg.exe).Source "$PWD\OpenPocketBLE.exe" | Out-String
if ($LASTEXITCODE) { throw 'DSH smoke test failed' }
~~~

该测试在独立的官方 Cordis 服务实例中加载插件，使用内存会话和附件及真实回环 HTTP。测试进程用内存中的模拟发布者提供合成视频和音频，经 FFmpeg、Python 工作进程和 Windows 匿名管道送到 DSH，检查暂停、恢复与断流。测试不访问用户工作区、实体相机或音频端点，也不覆盖桌面窗口渲染与真实网络推流。脚本针对 DSH 0.3.0-rc.1 的 Windows 桌面分发结构。

## 验收顺序

1. 从候选版本的干净源码运行 [README 离线验证](../README.md#离线验证)，完成 Python、Node、TypeScript 与 macOS Swift 检查。核对两次构建结果，记录版本、构建号、工具版本与三份归档的摘要。
2. 在已获现场授权的 Mac 上安装同一份插件包，确认相机型号、固件和选用的分辨率。走通配对、独立起播、接收画面与机身麦、云台实际运动、紧急停播、隐私暂停、独立停播和重连。分别记录软件应答、接收端结果和机身表现。
3. iOS 在签名后的真实 App 内验收手机热点收流、蜂窝并发、延迟和至少 20 分钟的热基线。Windows 在本机验收 WinRT GATT、麦克风中断重开、暂停恢复及跨一小时持续收流。各端核对默认摇杆、停止与重试、转稳取景和切换会话。各平台分别记录结果。[产品验收条件](GOALS.md#真机验收)

离线测试使用协议替身、合成媒体及本机回环连接。真实设备运动、生产 DSH 模型回合和第三方语音服务联动由对应环境单独验收。
