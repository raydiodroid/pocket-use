# Windows 本地平台桥

Windows 提供**单文件纯原生 C++17 硬件桥**（`openpocket-win.exe`），仅调用 Windows 10/11 系统自带 API，**无需安装 Python、无需安装 FFmpeg、无 GPL 第三方依赖**：

| 能力 | Windows 系统原生 API |
|---|---|
| BLE 扫描与 GATT 控制 | C++/WinRT `Windows.Devices.Bluetooth`（`windowsapp.lib`） |
| HEVC 实时解码 | Media Foundation 使用 `MFTEnumEx` 查找系统或硬件解码器。不可用时返回 `RTMP_HEVC_UNAVAILABLE`。 |
| H.264 / AAC 实时解码 | Media Foundation（`CLSID_CMSH264DecoderMFT` + `CLSID_CMSAACDecMFT`） |
| JPEG 编码、局部裁剪（ROI）和照片缩放 | Windows Imaging Component（`windowscodecs.lib`） |
| RTMP v3 收流与 STA UDP:9004 | Winsock2（`ws2_32.lib`）+ `BCryptGenRandom` |
| USB Webcam | Media Foundation 视频、同设备容器 WASAPI 机身麦、按驱动能力开放的 UVC 控制 |
| 系统音频播放与麦克风采集 | WinMM 动态加载（`winmm.dll`） |
| 已保存 Wi-Fi 列表 | WLAN API 动态加载（`wlanapi.dll`，零明文密码请求） |
| 单条 Wi-Fi 凭据保存 | Windows 凭据管理器（`advapi32.dll` `CredReadW` / `CredWriteW`） |

所有 Windows 桥源码自包含在 `bridges/windows/` 目录中（原生 C++17 源码位于 `bridges/windows/native/`；旧版 Python + FFmpeg + `ble.cpp` 四组件脚本保留以兼容旧配置）。

## 从源码构建单文件 `openpocket-win.exe`

需要 Windows 10/11（x64）与 Visual Studio C++17 构建工具（含 Windows SDK 与 C++/WinRT 头文件）。在仓库根目录执行：

~~~bat
bridges\windows\build-win-helper.cmd
~~~

默认输出到 `%LOCALAPPDATA%\OpenPocket\bin\openpocket-win.exe`（也可传入自定义绝对输出路径作为参数），DSH 插件、MCP Server 与独立控制台会自动发现该文件，无需任何额外配置。

也可通过一键脚本同时完成 ESM 构建、原生桥编译与宿主注册：

~~~bat
node scripts/install.mjs --target auto
~~~

## Windows 桌面 DSH / MCP 使用说明

单文件 `openpocket-win.exe` 与插件同样通过私有匿名管道子进程通信（控制指令优先、相机音频有序排队、视频预览仅保留最新帧并按 30 Hz 上限节流，隐私恢复按首次 TCP 收到媒体包的 QPC 时刻过滤积压）。

- **自动发现顺序**：npm 预编译平台子包（`optionalDependencies`） → `%LOCALAPPDATA%\OpenPocket\bin\openpocket-win.exe`。
- **手动覆盖路径**：可在插件配置或 CLI 中通过 `helperPath` / `--helper` 指定本机盘符的绝对 `.exe` 路径（例如 `C:/OpenPocket/bin/openpocket-win.exe`）。
- **兼容旧版四路径配置**：如仍使用旧版 Python + FFmpeg 桥，可继续使用 `windowsPaths`（`python` / `worker` / `ble` / `ffmpeg`），并按以下方式单独编译 `OpenPocketBLE.exe`：

~~~bat
cl /nologo /std:c++17 /EHsc /utf-8 /W4 bridges\windows\ble.cpp /Fe:OpenPocketBLE.exe windowsapp.lib
~~~

### 有线控制与读卡

单文件原生助手提供独立的 USB Webcam 模式。使用一台 `2ca3:0023`，在本机面板选择视频规格和可选机身麦。助手不会选择默认相机或默认麦克风。若驱动未开放手动操作，只提供取景。运行 `openpocket-win.exe --self-test-webcam` 可离线检查参数、控制范围和合成图片，无需连接设备。

单文件原生助手可在 USB 文件传输模式下使用现有 RNDIS 网卡。选择本机 `192.168.42.x` 接口后，控制仅连接 `192.168.42.2:9004`，不启动 BLE 进程或 RTMP 监听。通过身份核验后，插件可按需连接同一主机的只读 FTP 服务，照片通过内存管道交给 WIC。该模式没有实时预览。Pocket 4 系列、HEVC、USB、只读媒体和新助手的完整编译与真机联调仍待验证。

### 无线控制台连接流程

1. 本机面板可选择 Windows 已保存的 Wi-Fi 名称，当前连接优先显示。若没有 WLAN 适配器、系统不允许读取或列表为空，可手填名称。有线连接的电脑也可通过同一路由器收流。首次手填密码，默认仅用于本次连接。配对侧栏无法读取本机网络列表或保存的凭据。
2. 选择电脑的接收 IPv4。相机推流 IPv4 默认留空。工作台会拒绝起播前连入的推流，收到起播回执后的音视频后，自动核对并回填本次 TCP 连接的来源。断流、取消或启动失败时清除自动地址。已知相机地址也可在高级选项中指定，其他来源会被拒绝。
3. 在密码框下勾选「记住 Wi-Fi 密码」，起播成功后会在当前用户的 Windows 凭据管理器中保存一条 OpenPocket 专用记录。再次连接同一网络时可留空密码。勾选后输入新密码会替换旧记录。点击「清除已保存的密码」可移除记录，不影响系统 WLAN 配置。
4. 工作台固定使用 Pocket 3 机身麦。DSH 宿主可通过 `setInputMode` 独立选流。本机不会自动切换网络、请求 WLAN 配置中的密码或签发调试租约。

## 自定义宿主

自行提供平台服务的宿主可将单文件 `openpocket-win.exe` 绝对路径（或旧版 `windowsPaths` 对象）直接传入 `listWindowsPocketCameras` 与 `launchWindowsBridge`：

~~~js
import {listWindowsPocketCameras, launchWindowsBridge} from 'dsh-openpocket'

const helperExe = 'C:/OpenPocket/bin/openpocket-win.exe'
const candidates = await listWindowsPocketCameras(helperExe, {enable:true}, pickerSignal)
const device = await launchWindowsBridge({
  enable:true, deviceId:selected.id, localAddress, publisher, maximumDelayMs
}, helperExe, lifetimeSignal)
ctx.provide('openpocketPlatform', {...platformServices, bridge:device.bridge})
~~~

WinRT 订阅 FFF4 和支持通知的 FFF5，并使用系统通知时间与 QPC 传递姿态。RTMP 单一发布者由实际 TCP 对端匹配，STA UDP 仅连接该地址的 9004 端口。系统音频经 WinMM 共享默认端点，无法识别的路由按外放处理。
