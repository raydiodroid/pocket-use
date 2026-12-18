# 将 OpenPocket 接入单个 Fish Pocket App

将[原生源码](../ios/FishPocketOpenPocketBridge/)与插件安装包接入宿主。Apple 共享代码在 macOS 上进行离线自测和 iPhoneOS SDK 类型检查。签名、真实应用链接、热点收流与真机验证需在具备对应条件的设备上完成，并另行取得授权。

当前 **1.0.0 本地候选版** 配套使用 `FishPocketOpenPocketBridge-1.0.0-src.zip` 和 `dsh-openpocket-1.0.0.tgz`。先在发行件目录运行 `shasum -a 256 -c SHA256SUMS`，核对两包与 `release.json`。解压后，源码包根目录的 `VERSION` 应与清单的 `version` 相同。插件的 `buildId` 只标记插件内容，原生源码以 ZIP 的完整 SHA-256 为准。

DSH 会话、工具、起停播流程与隐私规则由共用插件处理。iOS 侧负责静态绑定、蓝牙与媒体收发、音频路由、原生取景、钥匙串和前后台生命周期。宿主负责展示系统授权、接收用户操作并释放所选设备。

Apple 本机控制通道在 `ready` 消息中声明 `motionPolicy=2`。该版使用每 °/s 对应 21.6 个协议单位的速度换算，速度向量和角度动作的上限均为 120°/s。插件与 Swift 分别校验。缺少该字段或版本不符时，插件关闭该通道并提示更新。单独的扫描通道仍可用。

## 1. 加入 app target

先在具备上游访问权限的开发机从 imsai-sh/fish-pocket 建立自己的 Fork，记录选用的上游提交，在本地检出该提交的工作分支。按项目 MIT 许可保留 LICENSE、版权与许可声明；嵌入框架遵循各自许可证。个人侧载可使用自己的签名团队。[Fish Pocket 上游](https://github.com/imsai-sh/fish-pocket)

1. 在本地已准备的 Fish Pocket checkout 中打开实际的 Xcode workspace 或 project，将 FishPocketOpenPocketBridge 目录中所有 Swift 文件和 OpenPocketBinding.c 加入主 app target 的 Compile Sources。依赖系统 Foundation、Network、CoreBluetooth、CoreMedia、CoreVideo、VideoToolbox、AudioToolbox、AVFoundation、CoreImage、CoreText、ImageIO、Security 与 UIKit。开发基线为 Swift 5 语言模式、iOS 17+。保留 Fish Pocket 现有的 nodejs-mobile 与架构/签名设置。
2. 让 C 文件使用嵌入的 Node 24 自带的 node_api.h。向 Fish Pocket **现有、静态链接**的 Apple N-API 模块初始化函数加入以下注册。模块的实际导入名取自该 checkout 原有的 JS 调用点。注册只提供领取设备连接的函数，加载时没有扫描或监听副作用。

~~~c
#include "OpenPocketBinding.h"
/* 在现有初始化器中，env 与 exports 为原模块传入的值。 */
if (openpocket_register(env, exports) != napi_ok) return NULL;
~~~

3. 将[权限片段](../ios/FishPocketOpenPocketBridge/InfoPlist_OpenPocket_Additions.xml)的三个键合入主 target 的 Info.plist；保留现有条目。首次蓝牙连接、局域网接收以及选择本机/耳机麦时分别触发相应系统权限。该链路采用私有 socketpair 和定向 RTMP 接收，不需要额外配置公网监听或 Bonjour 浏览。
4. 通过 Fish Pocket 的本地插件导入流程或现有 DSH bundle 打包流程将已核验的 tgz 纳入同一 App。确认内嵌 Node 能从包名导入 ESM 并加载 `cordis.patch.yml`。从 `dsh-openpocket/release` 导入的 `version` 和 `buildId` 应与 `release.json` 一致。如需重建，请在完整仓库根目录用已有的 Node.js 22.13+、npm 和 Python 执行以下命令。若目录已有其他构建，请换用新目录。

~~~sh
python3 -B tools/package_openpocket.py ./outputs/release
~~~

## 2. 传递本次设备选择

在设置页添加“选择 Pocket 3”操作。按钮调用 FishPocketSelection.shared.candidates，把回调中的 name/id 候选显示给用户。每次选定只打开一代连接。receiverAddress 取手机当前热点接口实际使用的私网 IPv4。接收器启动前由操作者根据热点或路由器租约核对相机 STA 地址并传 expectedPeer。首次独立配网请先核对网络租约；随后为本次插件试验重新选择。来源不符的连接不占用本代接收器。

~~~swift
try FishPocketSelection.shared.select(
    deviceID: selectedPocketID,
    address: receiverAddress,
    expectedPeer: confirmedCameraAddress,
    maximumDelayMs: calibratedUpperBound,
    display: { state in updatePocketView(state) }
)
~~~

selectedPocketID 和地址来自设置页，updatePocketView 是应用自己的主线程显示回调。首次未标定时 calibratedUpperBound 传 nil。无人能仅凭 RTMP 到达时刻证明某张照片是在云台转稳后拍摄的；标定应覆盖编码、网络、队列及本机解码的完整延迟上界。转后的图像工具在缺少下界时会等待并最终超时。

Swift 在选择时仅保存本次选项。用户点击应用内“开启 OpenPocket”后，内嵌 Node 从静态模块领取本次连接，此时 Swift 才创建 AF_UNIX socketpair 并在内存中交付另一端的 fd 与一次性令牌。该操作应在同一进程内调用；FD 在其他进程中没有同样的含义。下面为宿主 Cordis 接入回调，apple、ctx、platformServices 与用户选择由现有宿主传入。

~~~js
import { connectEmbeddedBridge, listenPocketPanel } from 'dsh-openpocket'

async function activatePocket({ apple, ctx, platformServices, chosenSession,
                                wifi, consent, signal }) {
  const record = apple.takeOpenPocketBinding()
  if (!record) throw Error('请先在 Fish Pocket 设置中选择相机。')
  const { fd, token, deviceId, localAddress } = JSON.parse(record)
  const device = await connectEmbeddedBridge(fd, token,
    { enable: true, deviceId, localAddress }, signal)
  let listener
  try {
    ctx.provide('openpocketPlatform', { ...platformServices, bridge: device.bridge })
    await ctx.openpocket.start({ sessionId: chosenSession, deviceId, receiver: localAddress,
      ssid: wifi.ssid, password: wifi.password, ...consent, signal })
    listener = await listenPocketPanel(ctx.openpocket.panel, { enable: true })
    return { url: listener.url, async close() {
      try { await ctx.openpocket.stop() }
      finally { try { await listener.close() } finally { await device.close() } }
    } }
  } catch (error) {
    try { await ctx.openpocket.stop() } finally { await device.close() }
    throw error
  }
}
~~~

宿主在可释放的 Cordis 作用域安装 openpocketPlatform，断开时释放该作用域，再为重连提供新实例。platformServices 提供主会话图像能力、短期凭据解析和可选的语音服务，Apple 桥内置 ImageIO 时间戳拼图。宿主可接入表情图片读取与模型链路状态。consent 来自本次起播确认，包含 execute 与 confirmRisk。Wi-Fi 密码、fd 和短期令牌只在内存传递，不放入 URL、配置、命令行、调试日志或 ViewState。每次领取只成功一次。用户停止后先 await 宿主 close，再调用 FishPocketSelection.shared.release()；关闭未领取选择时也调用 release()。Node 端意外退出时，原生桥按会话标识清理本代选择，旧连接的关闭回调不会撤销重连后的选择。

### 原生取景与本机凭据

使用原生图层时，帧和清空操作必须按顺序投递到同一显示队列。请在接收端实现下面示例中的 `enqueuePreview` 和 `previewLayer`。

~~~swift
PocketNativePreviewBus.shared.attach({ buffer, pts in
    DispatchQueue.main.async { enqueuePreview(buffer, pts) }
}, onClear: {
    DispatchQueue.main.async { previewLayer.flushAndRemoveImage() }
})
~~~

暂停、隐藏、停播和切换发布者时桥会停止旧帧并通知清空。旧接口的宿主要监听 `PocketNativePreviewBus.didClearNotification` 清空已显示图像。退出时调用 `attach(nil)`。音频中断后会收到 `micInvalidated`，界面应移除失效输入并允许重选同一音源。

「记住此次 Wi-Fi」默认关闭。用户选择后由静态 Apple 绑定的 `openPocketSavedWifi` 访问设备本地钥匙串，旧版文件需手动清除后重新输入。不要将该本地接口暴露给网页或远程桥。

## 3. 前台显示和链路

- 在“设置 → 网页版”的本地 WebView 打开返回的私有 URL；如宿主已有受保护的本地路由，也可直接挂载 panel.handle。A/B 切换复用同一个端口和会话。原生控制入口可调用 FishPocketSelection.shared.action("emergencyStop")，与网页控制共用会话。
- 用户手动开启个人热点并输入热点信息。原生生命周期桥在领取会话时保存防休眠设置，在最后一代连接释放后恢复原值。后台、内存警告和热状态通过 lifecycle 上报。进入严重状态后重新启动需重新选择并确认。
- 接收端在指定地址的 TCP 1935 接受单一私网发布者，校验 RTMP v3、live/pocket 与流 ID，再交由系统解码。来源约束采用内核报告的 IP。UDP 9004 只连接该发布者，随后 TS 核验 PP-101。camera_mic 是 AAC 解码的原始声源；只有选择 user_mic 或 both 才打开本机音频输入。音频路由不明确时按外放保护。
- 先在已验证的低功耗档运行。若 TTS/画面不断但工具报“无转后新帧”，检查本代的延迟标定与 04/05 证据。若没有机身音频，优先查 RTMP 的 AAC 包及采样率；手机麦有声音不能作为机身麦验收。

<a id="ios-build"></a>

## 4. 类型检查、签名、导出与验收

有 Xcode 的构建机在当前终端通过 DEVELOPER_DIR 选择已安装的 Xcode，然后核对 xcrun --sdk iphoneos --show-sdk-path。用 xcodebuild -list -workspace 实际路径（若上游只有 project 则用 -project）确认 scheme。在 Xcode 为主 app 与嵌入组件选择现有团队、唯一 bundle identifier 和匹配的开发签名。按账户的正常配置准备可用于该设备的 provisioning profile。

~~~sh
xcodebuild -workspace "$FISH_WORKSPACE" -scheme "$FISH_SCHEME" \
  -configuration Release -destination 'generic/platform=iOS' \
  -archivePath /tmp/FishPocketOpenPocket.xcarchive archive
xcodebuild -exportArchive -archivePath /tmp/FishPocketOpenPocket.xcarchive \
  -exportPath /tmp/FishPocketOpenPocket-export -exportOptionsPlist "$FISH_EXPORT_OPTIONS"
~~~

Xcode Organizer 也可完成同一开发签名导出。导出选项使用实际团队与设备授权的开发方式。确认签名及嵌入框架有效后，通过 Xcode Devices and Simulators 安装导出的单个 IPA。此步需要设备现场授权。首次启动先验证面板的离线状态，再进行 G0.1、G0.2、G0.3，并单独记录 iPhone 的系统版本、热点/蜂窝并发、音频输入与 20 分钟热基线。逐项判据见下方现场记录。


## 在本地复核 Swift 源码

在项目根目录，以下检查不调用蓝牙、音频设备或外部服务。独立运行源码包内的自测时，在项目根目录执行以下命令；源包拆开后使用相同的相对路径。App target 使用默认编译条件。

~~~sh
swiftc -swift-version 5 -warnings-as-errors -D OPENPOCKET_SELF_TEST \
  ios/FishPocketOpenPocketBridge/*.swift -o /tmp/openpocket-apple-selftest
/tmp/openpocket-apple-selftest --self-test
swiftc -parse ios/FishPocketOpenPocketBridge/OpenPocketIOSLifecycle.swift
~~~

在完整仓库中，另一组合成用例让 Python 参考实现生成握手后的 RTMP 字节，在 Swift 内存中分片送入接收器，同时对私有 socketpair 发起认证、越权设备拒绝和关闭。

~~~sh
swiftc -swift-version 5 -target arm64-apple-macos14 -warnings-as-errors \
  ios/FishPocketOpenPocketBridge/*.swift tests/swift/BridgeSmoke.swift -o /tmp/openpocket-swift-smoke
python3 -B tools/gate0_swift_fixture.py | /tmp/openpocket-swift-smoke
python3 -B tools/gate0_swift_fixture.py | /tmp/openpocket-swift-smoke --codec
~~~

--codec 使用本机 VideoToolbox 和 AudioToolbox 验证合成黑白图和双声道 48 kHz AAC。受限环境返回 AVC -12911 时应记录系统服务不可用。在装有 Catalyst 框架的 macOS SDK 上可以进一步检查共用的 iOS 条件编译分支。

~~~sh
SDKROOT_PATH=$(xcrun --sdk macosx --show-sdk-path)
swiftc -swift-version 5 -target arm64-apple-ios17.0-macabi -sdk "$SDKROOT_PATH" \
  -F "$SDKROOT_PATH/System/iOSSupport/System/Library/Frameworks" \
  -I "$SDKROOT_PATH/System/iOSSupport/usr/include" -warnings-as-errors \
  -typecheck ios/FishPocketOpenPocketBridge/*.swift
~~~

真实 iPhone 目标仍须使用 iphoneos SDK 在实际 Fish Pocket app target 内编译并链接内嵌 Node，随后检查签名和安装。

## 现场验收记录

| 阶段 | 验证事项 | 应记录的结果 |
| --- | --- | --- |
| G0.1 | 选机、BLE 配对、独立起停播与重连 | 起停应答、机身表现、双轨到达与断开时间 |
| G0.2 | 短行程控制、运动取消、隐私暂停与恢复 | 机身姿态、实际停转、原生图层清空、用户麦中断及重开、暂停后零回调 |
| G0.3 | 前台热点和蜂窝并发、热稳定性 | 按下列四项分别记录结果、条件和失败原因 |

完成 G0.1、G0.2 后，在 iPhone 前台手动开启个人热点，选择对应接口与相机租约。在接收 JPEG 与 48 kHz 机身 PCM 的同时，从相同主会话通过蜂窝访问已配置的模型与语音服务。记录系统与固件版本、推流档、声源、首帧与短音延迟、20 分钟热状态、是否断流和重启。只记录匿名结果，不保存 Wi-Fi 凭据、真实设备标识和私人画面。

1. 分别以 480p、720p 从首次配对走到实际双轨与独立停播。相机旁发出的短音须出现在 camera_mic。
2. 在视野边缘更换物品，保持沉默。记录变化、自动转动、04/05 转稳、新图与主动回答的时间和内容。检查冷却与连转上限。
3. 同一会话连续追问，切换 A/B、机身麦、耳机麦与双路。检查播报期间的取景和机身收音、外放回声保护及按钮或耳机打断。
4. 验证限位钳制、急停、断线后旧动作失效及新代重建。前台低功耗连续运行至少 20 分钟，逐项登记观测结果。
