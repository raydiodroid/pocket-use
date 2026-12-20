# 安装指南

OpenPocket 通过纯 ESM 核心（`dsh-openpocket`）与单文件平台原生桥（macOS `openpocket-mac`、Windows `openpocket-win.exe`）运行，支持以下安装方式。

## 环境要求

- **通用**：`Node.js 22.13+`
- **macOS**：`macOS 14+`（源码构建需 Xcode Command Line Tools `swiftc`）
- **Windows**：`Windows 10/11 x64`（无需 Python、无需 FFmpeg；源码构建仅需 Visual Studio C++17 Build Tools `cl.exe`）

## 一键安装脚本（macOS / Windows）

仓库内置零依赖跨平台脚本 [scripts/install.mjs](../scripts/install.mjs)，负责构建 ESM 核心、编译本机原生桥并注册到目标宿主：

```sh
git clone https://github.com/raydiodroid/openpocket.git
cd openpocket

# 自动检测本机已安装的宿主并完成构建与注册（加 --dry-run 可先预览）
node scripts/install.mjs --target auto
```

指定宿主（支持逗号分隔多选，例如 `--target dsh,antigravity,codex`）：

| 宿主 | 命令 | 目标配置 / 产物 |
|---|---|---|
| **DeepSeek Harness (DSH)** | `node scripts/install.mjs --target dsh` | 生成 `dsh-openpocket-0.1.0.tgz`（有 `dsh` CLI 时自动 `add`，否则在 DSH 插件页导入） |
| **Antigravity** | `node scripts/install.mjs --target antigravity` | `~/.gemini/config/plugins/openpocket/`（插件包：`plugin.json` + `mcp_config.json` + 侧栏 UI `sidecars/console/`） |
| **Codex (CLI / Desktop)** | `node scripts/install.mjs --target codex` | `~/.codex/config.toml` |
| **Claude Code** | `node scripts/install.mjs --target claude-code` | `~/.claude.json` |
| **Claude Desktop** | `node scripts/install.mjs --target claude-desktop` | `claude_desktop_config.json` |
| **Cursor** | `node scripts/install.mjs --target cursor` | `~/.cursor/mcp.json` |
| **Gemini CLI** | `node scripts/install.mjs --target gemini` | `~/.gemini/settings.json` |

### 平台自动处理细节

- **macOS**：编译单文件原生助手至 `~/.local/share/openpocket/bin/openpocket-mac`（可用 `--helper <abs-path>` 自定义）。
- **Windows**：通过 `bridges/windows/build-win-helper.cmd` 编译单文件原生助手至 `%LOCALAPPDATA%\OpenPocket\bin\openpocket-win.exe`（基于 WinRT / Media Foundation / WIC / Winsock2 / WinMM，无需 Python 与 FFmpeg；也兼容显式传入 `--python`/`--ffmpeg`/`--ble` 的旧版四路径模式）。
- **预编译二进制自动发现**：当通过 npm 多平台发布包（含平台 `optionalDependencies`）安装时，macOS 与 Windows 均自动定位内置原生二进制，无需本地编译。

## DeepSeek Harness（DSH）

### 通过 CLI 安装

```sh
node scripts/install.mjs --target dsh
# 或手动指定 profile：
dsh plugin --profile desktop add ./outputs/release/dsh-openpocket-0.1.0.tgz
```

### 通过桌面端 UI 安装

1. 运行 `node scripts/install.mjs --target dsh`（或单独运行 `python3 -B scripts/package_openpocket.py ./outputs/release`）生成 `.tgz`。
2. 在 DSH 中进入 **设置 → 插件管理 → 添加插件 → 安装第三方插件**，导入 `outputs/release/dsh-openpocket-0.1.0.tgz` 并重启。
3. Windows 默认自动发现 `openpocket-win.exe`。若只运行了打包脚本，还需按 [Windows 桥说明](../bridges/windows/README.md) 编译助手。自定义安装位置可配置 `helperPath`，旧版桥可填写脚本输出的 `windowsPaths`。
4. 在任意对话输入 `/pocket`，或点击右侧栏 **OpenPocket** 卡片打开工作台。

## 各 MCP 客户端手动 / CLI 配置

先运行 `node scripts/install.mjs` 构建核心与原生桥，再任选对应宿主配置：

### 宿主 CLI 一行注册

```sh
# Claude Code
claude mcp add -s user openpocket -- node /abs/path/to/openpocket/dsh-openpocket/bin/openpocket-mcp.mjs

# Codex (CLI / Desktop)
codex mcp add openpocket -- node /abs/path/to/openpocket/dsh-openpocket/bin/openpocket-mcp.mjs

# Gemini CLI
gemini mcp add -s user openpocket -- node /abs/path/to/openpocket/dsh-openpocket/bin/openpocket-mcp.mjs
```

### 通用 JSON 配置（Antigravity / Cursor / Claude Desktop）

- Antigravity：`~/.gemini/config/plugins/openpocket/mcp_config.json`（推荐通过插件目录安装，亦兼容全局 `~/.gemini/config/mcp_config.json`）
- Cursor：`~/.cursor/mcp.json`
- Claude Desktop：macOS `~/Library/Application Support/Claude/claude_desktop_config.json` · Windows `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "openpocket": {
      "command": "node",
      "args": ["/abs/path/to/openpocket/dsh-openpocket/bin/openpocket-mcp.mjs"]
    }
  }
}
```

> Windows 自定义原生助手路径时，在 `args` 数组中追加 `"--helper", "C:/OpenPocket/bin/openpocket-win.exe"`。沿用旧版桥时可使用 `"--windows-paths", "C:/OpenPocket/windows-paths.json"`。

### Codex TOML 配置（`~/.codex/config.toml`）

```toml
[mcp_servers.openpocket]
command = "node"
args = ["/abs/path/to/openpocket/dsh-openpocket/bin/openpocket-mcp.mjs"]
```

在 MCP 会话中调用 `pocket_console` 可按需获取本机 Web 控制台地址。

## 独立本机控制台与移动端

- **独立本机控制台（macOS / Windows）**：先运行 `node scripts/install.mjs` 完成核心与原生桥构建，再运行：
  ```sh
  node dsh-openpocket/bin/openpocket-console.mjs
  ```
  - macOS 自动使用 `~/.local/share/openpocket/bin/openpocket-mac`（也可用 `--helper /abs/path` 指定，或直接执行 `sh bridges/apple/macos/build-mac-helper.sh` 一步编译并启动），详见 [macOS 指南](platforms/macos.md)。
  - Windows 自动发现 `%LOCALAPPDATA%\OpenPocket\bin\openpocket-win.exe`（或预编译子包内置二进制），亦支持 `--helper C:\...\openpocket-win.exe` 及旧版 `--windows-paths <abs-file.json>`，详见 [Windows 桥说明](../bridges/windows/README.md)。
- **iOS（暂未接入/真机测试）**：共享 Swift 与静态 N-API 源码已通过 iPhoneOS SDK 编译检查，需自行集成到宿主 App（如 [`imsai-sh/fish-pocket`](https://github.com/imsai-sh/fish-pocket)）并签名侧载，详见 [iOS 集成指南](platforms/ios.md)。
- **Android（暂未实现）**：仅提供协议与桥接契约，无 Kotlin/Java 原生实现，详见 [Android 指南](platforms/android.md)。
