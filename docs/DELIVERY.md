# OpenPocket 交付与现场验收

OpenPocket 提供 Pocket 3 设备插件、Apple 原生桥（macOS + iOS）和 Windows 原生桥三件本地源码发行物。当前 **0.1.0** 为本地候选版，各平台实测状态见[当前状态](STATUS.md)。

## 从源码构建交付物

在仓库根目录使用已有的 Node.js 22.13+、npm 和 Python 3（支持 tar 数据提取过滤器，推荐 3.12+）运行：

```sh
(cd dsh-openpocket && node build.mjs)
python3 -B scripts/package_openpocket.py ./outputs/release
```

脚本会离线重建 ESM、核对归档白名单、许可证、敏感信息特征与解包后的文档链接、验证插件入口导入，并输出三件产物与清单：

- **`dsh-openpocket-0.1.0.tgz`**：跨平台 DSH / MCP 插件（TS 源码、预构建 ESM、原生适配层、Web 工作台与 Cordis 补丁）。详见 [macOS 快速上手](platforms/macos.md) 与 [插件说明](../dsh-openpocket/README.md)。
- **`AppleOpenPocketBridge-0.1.0-src.zip`**：共享 Apple Swift 桥接核心（`bridges/apple/`）、macOS 助手入口与构建脚本（`bridges/apple/macos/`）、iOS 静态 N-API 绑定、权限片段与 [iOS 集成指南](platforms/ios.md)。
- **`WindowsOpenPocketBridge-0.1.0-src.zip`** 包含 C++17 原生助手源码、`build-win-helper.cmd`、旧版 Python/FFmpeg 桥及 [Windows 桥说明](../bridges/windows/README.md)。

三件制品均附 Apache-2.0 许可证。Android 接入契约见 [Android 桥接契约](platforms/android.md)。

## 复现与校验

[package.json](../dsh-openpocket/package.json) 的 `version` 是唯一版本源。[build.mjs](../dsh-openpocket/build.mjs) 按文件名排序纳入所有随包文件（跳过生成的 `lib/release.js` 本身），取 SHA-256 前 20 位十六进制作为 `buildId`，与 Git、文件时间戳和构建路径无关。

| 核对对象 | 方法 |
|---|---|
| 安装的插件 | 本机工作台「脱敏诊断日志与调试」显示版本和 20 位构建号；从 `dsh-openpocket/release` 导入的 `version`、`buildId` 须与 `release.json` 一致。 |
| 两份原生桥源码 | ZIP 根目录的 `VERSION` 须与插件版本相同；分别核对 ZIP 的完整 SHA-256。 |
| 本地归档 | `release.json` 列出三件产物的 `name`、`bytes` 与 `sha256`；`SHA256SUMS` 覆盖三份包和 `release.json`。 |

复现校验（新目录二次构建并逐字节比对清单；GNU 工具可将 `shasum -a 256` 换为 `sha256sum`）：

```sh
(cd outputs/release && shasum -a 256 -c SHA256SUMS)
python3 -B scripts/package_openpocket.py ./outputs/rebuild
(cd outputs/rebuild && shasum -a 256 -c SHA256SUMS)
cmp outputs/release/SHA256SUMS outputs/rebuild/SHA256SUMS
```

[package_openpocket.py](../scripts/package_openpocket.py) 写入前会校验同名目标，内容相同可重复执行，发现差异则拒绝覆盖。

## 本地准备 npm 包

如需同时打包预编译助手，请将两个 macOS 架构的 `openpocket-mac` 分别放在 `dist/binaries/darwin-arm64/` 和 `dist/binaries/darwin-x64/`，将 `openpocket-win.exe` 放在 `dist/binaries/win32-x64/`，再运行以下命令。

```sh
node scripts/prepare_npm_release.mjs --binaries dist/binaries --out dist/npm --pack
```

脚本仅在本地生成主包、三个平台子包和 `tarballs/SHA256SUMS`。输出目录必须为空或尚未创建，重复打包时可用 `--out` 指定新目录。仓库中的插件仍保留 `private: true`。

## 升级与隐私检查

- 插件与原生桥须配套更新。Apple 重新编译助手或 App，Windows 从新源码运行 `bridges\windows\build-win-helper.cmd` 重新编译助手。
- 从干净源码构建 `lib/` 后，离线检查 `node dsh-openpocket/bin/openpocket-mcp.mjs --help` 及 `python3 -B scripts/check_openpocket_docs.py`；归档解压后可另跑 `--tree .`。
- Wi-Fi 凭据默认仅驻留内存；用户显式勾选「记住此次 Wi-Fi」且起播成功后，Apple 存系统钥匙串、Windows 存凭据管理器。工作台在推流地址留空时自动校验回填本次来源，也可手填固定地址。
- `tools/hg212_livestream.py` 不接受命令行明文凭据，授权执行时以隐藏输入或 `--credentials-stdin` 管道读取。
- 隐私暂停立即清空缓存并中止在途图片与语音；原生视图须响应清帧通知；未标定延迟上界时仅按桥接接收时刻过滤积压，不伪造采集下界。

## 宿主离线联测与基准

### macOS 宿主隔离冒烟与解码验证

解压候选 tgz 到空目录并设 `UNPACKED_PACKAGE` 为其 `package` 目录，先构建助手 `sh bridges/apple/macos/build-mac-helper.sh --build-only`：

```sh
APP="/Applications/DeepSeek Harness.app/Contents"
H=$(mktemp -d /private/tmp/openpocket-dsh.XXXXXXXX) || exit 1
env -i HOME="$H" TMPDIR="$H" PATH=/usr/bin:/bin ELECTRON_RUN_AS_NODE=1 \
  "$APP/MacOS/DeepSeek Harness" --expose-internals "$PWD/tests/harness/test_desktop_dsh.cjs" \
  "$APP/Resources/app.asar/dsh" "$UNPACKED_PACKAGE" \
  "${OPENPOCKET_HELPER:-$HOME/.local/share/openpocket/bin/openpocket-mac}"
```

验证真实 Apple VideoToolbox / AudioToolbox 合成流解码：

```sh
python3 -B tests/swift/swift_rtmp_fixture.py | node tests/harness/test_desktop_media.mjs \
  "${OPENPOCKET_HELPER:-$HOME/.local/share/openpocket/bin/openpocket-mac}"
```

### 面板响应与 Windows 管道基准

```sh
node tests/bench/benchmark_panel.mjs "$UNPACKED_PACKAGE" "$CHROMIUM" "$FFMPEG"
python3 -B tests/bench/benchmark_windows_media.py --baseline
python3 -B tests/bench/benchmark_windows_media.py --resolution 720p --fps 30 --bitrate-kbps 3000 --stress
python3 -B tests/bench/benchmark_windows_media.py --resolution 1080p --fps 30 --bitrate-kbps 20000 --stress --stall-ms 120
node tests/bench/benchmark_windows_port.mjs --package "$UNPACKED_PACKAGE"
```

### Windows 旧版 Python 桥宿主隔离冒烟

在独立测试目录解压插件到 `package`、解压 Windows 桥并按 [Windows 桥说明](../bridges/windows/README.md) 编译 `OpenPocketBLE.exe`，在新的 PowerShell 进程运行：

```powershell
$app = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'
$env:ELECTRON_RUN_AS_NODE = '1'
$env:DSH_HOME = "$PWD\fixture-home"
$env:DSH_DATA_DIR = "$PWD\fixture-data"
$env:DSH_CONFIG_DIR = "$PWD\fixture-config"
$env:DSH_STATE_DIR = "$PWD\fixture-state"
$env:DSH_CACHE_DIR = "$PWD\fixture-cache"
$env:DSH_DESKTOP_NODE_EXECUTABLE = "$app\DeepSeek Harness.exe"
$env:DSH_DESKTOP_RESOURCES_PATH = "$app\resources"
& "$app\DeepSeek Harness.exe" --expose-internals .\tests\harness\test_windows_dsh.cjs `
  "$app\resources\app.asar\dsh" "$PWD\package" (Get-Command python.exe).Source `
  (Get-Command ffmpeg.exe).Source "$PWD\OpenPocketBLE.exe" | Out-String
if ($LASTEXITCODE) { throw 'DSH smoke test failed' }
```

## 验收顺序

1. **离线校验**：从干净源码运行 [README 离线验证](../README.md#离线验证)（Python、Node、文档、Swift 自测与二次复现构建），记录版本、构建号与三份归档摘要。
2. **macOS 真机验收**：安装同一插件与新编助手，走通配对、独立起播、画面与机身麦、云台实转与软边界、丢包刹停、巡航暂停、紧急停播、独立停播与重连。
3. **iOS / Windows 真机验收**：iOS 在签名 App 内验证热点收流、蜂窝并发与 20 分钟热基线（见[iOS 集成指南](platforms/ios.md#现场验收记录)）；Windows 验证 WinRT GATT、麦克风重开、暂停恢复与跨小时持续收流。各端均须分别记录软件应答、接收端结果与机身表现。
