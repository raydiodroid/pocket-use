# 安装指南

PocketUse 通过纯 ESM 核心（`dsh-pocket-use`）与单文件平台原生桥（macOS `pocket-use-mac`、Windows `pocket-use-win.exe`）运行，支持以下安装方式。

## 环境要求

- **通用**：`Node.js 22.13+`
- **macOS**：`macOS 14+`（源码构建需 Xcode Command Line Tools `swiftc`）
- **Windows**：`Windows 10/11 x64`（无需 Python、无需 FFmpeg；源码构建仅需 Visual Studio C++17 Build Tools `cl.exe`）

## 一键安装脚本（macOS / Windows）

仓库内置零依赖跨平台脚本 [scripts/install.mjs](../scripts/install.mjs)，负责构建 ESM 核心、编译本机原生桥并注册到目标宿主：

```sh
git clone https://github.com/raydiodroid/pocket-use.git
cd pocket-use

# 自动检测本机已安装的宿主并完成构建与注册（加 --dry-run 可先预览）
node scripts/install.mjs --target auto
```

指定宿主（支持逗号分隔多选，例如 `--target dsh,antigravity,codex`）：

| 宿主 | 命令 | 目标配置 / 产物 |
|---|---|---|
| **DeepSeek Harness (DSH)** | `node scripts/install.mjs --target dsh` | 生成 `dsh-pocket-use-0.1.0.tgz`（有 `dsh` CLI 时自动 `add`，否则在 DSH 插件页导入） |
| **Antigravity** | `node scripts/install.mjs --target antigravity` | `~/.gemini/config/plugins/pocket-use/`（插件包：`plugin.json` + `mcp_config.json` + 侧栏 UI `sidecars/console/`） |
| **Codex (CLI / Desktop)** | `node scripts/install.mjs --target codex` | 在 `~/.codex/config.toml` 注册 stdio 服务和桌面对话侧栏 |
| **Claude Code** | `node scripts/install.mjs --target claude-code` | `~/.claude.json` |
| **Claude Desktop** | `node scripts/install.mjs --target claude-desktop` | `claude_desktop_config.json` |
| **Cursor** | `node scripts/install.mjs --target cursor` | `~/.cursor/mcp.json` |
| **Gemini CLI** | `node scripts/install.mjs --target gemini` | `~/.gemini/settings.json` |

### 平台自动处理细节

- **macOS**：编译单文件原生助手至 `~/.local/share/pocket-use/bin/pocket-use-mac`（可用 `--helper <abs-path>` 自定义）。
- **Windows**：通过 `bridges/windows/build-win-helper.cmd` 编译单文件原生助手至 `%LOCALAPPDATA%\PocketUse\bin\pocket-use-win.exe`（基于 WinRT / Media Foundation / WIC / Winsock2 / WinMM，无需 Python 与 FFmpeg；也兼容显式传入 `--python`/`--ffmpeg`/`--ble` 的旧版四路径模式）。
- **预编译二进制自动发现**：当通过 npm 多平台发布包（含平台 `optionalDependencies`）安装时，macOS 与 Windows 均自动定位内置原生二进制，无需本地编译。

## DeepSeek Harness（DSH）

### 通过 CLI 或插件市场安装

发布至 npm / DSH 插件市场后，可直接按包名一键安装（自动拉取对应平台的预编译原生二进制子包）：

```sh
dsh plugin --profile desktop add dsh-pocket-use
```

从本地源码构建并安装：

```sh
node scripts/install.mjs --target dsh
# 或手动指定本地 .tgz 归档：
dsh plugin --profile desktop add ./outputs/release/dsh-pocket-use-0.1.0.tgz
```

### 通过桌面端 UI 安装

1. 运行 `node scripts/install.mjs --target dsh`（或单独运行 `python3 -B scripts/package_pocket_use.py ./outputs/release`）生成 `.tgz`。
2. 在 DSH 中进入 **设置 → 插件管理 → 添加插件 → 安装第三方插件**，导入 `outputs/release/dsh-pocket-use-0.1.0.tgz` 并重启。
3. Windows 默认自动发现 `pocket-use-win.exe`。若只运行了打包脚本，还需按 [Windows 桥说明](../bridges/windows/README.md) 编译助手。自定义安装位置可配置 `helperPath`，旧版桥可填写脚本输出的 `windowsPaths`。
4. 在任意对话输入 `/pocket`，或点击右侧栏 **PocketUse** 卡片打开工作台。

## Codex 对话侧栏

1. 在仓库根目录执行 `node scripts/install.mjs --target codex`。安装脚本为 Codex 写入 Node 绝对路径和 `--codex-sidebar`，保留其他服务及已有工具限制。若使用工具白名单，需包含 `pocket_console` 和仅供面板使用的 `pocket_panel_request`。
2. 重启支持 [MCP Apps 对话入口](https://developers.openai.com/plugins/build/extensions) 的 Codex 桌面端，在本地对话的右侧面板选择 **PocketUse**。打开面板不会扫描或连接相机。面板与同一 MCP 进程的工具共享状态。
3. 在顶部选择连接模式。Webcam 默认 720p、30 fps、关闭机身麦。新版 macOS 助手可选「蓝牙只读遥测」，勾选后需扫描并手动选中同一台 Pocket 3，控制仍走 USB。无线连接时，点「已知 Wi-Fi」可加载本机记录。侧栏支持已保存的凭据和可用的系统授权，手动输入密码请使用独立本机控制台。
4. 使用「断开直连」或「停止直播」结束连接。宿主通知关闭面板时，服务会清理该面板启动的连接。关闭仅用于查看的面板不会断开其他面板的连接。

侧栏模式通过 MCP 传输状态和限速的 JPEG 预览，不监听 HTTP 端口，不生成控制台链接，也不提供本机流输出或调试链接。侧栏刷新率不代表相机采集帧率。Codex CLI 可以使用相机工具，无法显示桌面侧栏。需要浏览器链接时，可移除 `--codex-sidebar` 并重启服务，再调用 `pocket_console`。该参数与 `--open`、`--console-state-file`、`--no-console` 互斥。

## 各 MCP 客户端手动 / CLI 配置

先运行 `node scripts/install.mjs` 构建核心与原生桥，再任选对应宿主配置：

### 宿主 CLI 一行注册

```sh
# Claude Code
claude mcp add -s user pocket-use -- node /abs/path/to/pocket-use/dsh-pocket-use/bin/pocket-use-mcp.mjs

# Codex (CLI / Desktop)
codex mcp add pocket-use -- /abs/path/to/node /abs/path/to/pocket-use/dsh-pocket-use/bin/pocket-use-mcp.mjs --codex-sidebar

# Gemini CLI
gemini mcp add -s user pocket-use -- node /abs/path/to/pocket-use/dsh-pocket-use/bin/pocket-use-mcp.mjs
```

### 通用 JSON 配置（Antigravity / Cursor / Claude Desktop）

- Antigravity：`~/.gemini/config/plugins/pocket-use/mcp_config.json`（推荐通过插件目录安装，亦兼容全局 `~/.gemini/config/mcp_config.json`）
- Cursor：`~/.cursor/mcp.json`
- Claude Desktop：macOS `~/Library/Application Support/Claude/claude_desktop_config.json` · Windows `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "pocket-use": {
      "command": "node",
      "args": ["/abs/path/to/pocket-use/dsh-pocket-use/bin/pocket-use-mcp.mjs"]
    }
  }
}
```

> Windows 自定义原生助手路径时，在 `args` 数组中追加 `"--helper", "C:/pocket-use/bin/pocket-use-win.exe"`。沿用旧版桥时可使用 `"--windows-paths", "C:/pocket-use/windows-paths.json"`。

### Codex TOML 配置（`~/.codex/config.toml`）

```toml
[mcp_servers.pocket-use]
command = "/abs/path/to/node"
args = ["/abs/path/to/pocket-use/dsh-pocket-use/bin/pocket-use-mcp.mjs", "--codex-sidebar"]
```

将示例中的两个绝对路径替换为本机路径。侧栏模式下，`pocket_console` 提供面板入口与连接状态。

## 独立本机控制台与移动端

- **独立本机控制台（macOS / Windows）**：先运行 `node scripts/install.mjs` 完成核心与原生桥构建，再运行：
  ```sh
  node dsh-pocket-use/bin/pocket-use-console.mjs
  ```
  - macOS 自动使用 `~/.local/share/pocket-use/bin/pocket-use-mac`（也可用 `--helper /abs/path` 指定，或直接执行 `sh bridges/apple/macos/build-mac-helper.sh` 一步编译并启动），详见 [macOS 指南](platforms/macos.md)。
  - Windows 自动发现 `%LOCALAPPDATA%\PocketUse\bin\pocket-use-win.exe`（或预编译子包内置二进制），亦支持 `--helper C:\...\pocket-use-win.exe` 及旧版 `--windows-paths <abs-file.json>`，详见 [Windows 桥说明](../bridges/windows/README.md)。
- **iOS（暂未接入/真机测试）**：共享 Swift 与静态 N-API 源码已通过 iPhoneOS SDK 编译检查，需自行集成到宿主 App（如 [`imsai-sh/fish-pocket`](https://github.com/imsai-sh/fish-pocket)）并签名侧载，详见 [iOS 集成指南](platforms/ios.md)。
- **Android（暂未实现）**：仅提供协议与桥接契约，无 Kotlin/Java 原生实现，详见 [Android 指南](platforms/android.md)。
