# 安装指南

OpenPocket 通过纯 ESM 核心（`dsh-openpocket`）与平台原生桥（macOS/iOS Swift、Windows WinRT/FFmpeg）运行，支持以下安装方式。

## 环境要求

- **通用**：`Node.js 22.13+`
- **macOS**：`macOS 14+`、`Swift CLI`（Xcode Command Line Tools）
- **Windows**：`Windows 10/11`、`Python 3.10+`、`FFmpeg`、Visual Studio C++17 构建工具（`cl.exe`）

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
| **DeepSeek Harness (DSH)** | `node scripts/install.mjs --target dsh` | 生成 `dsh-openpocket-1.0.0.tgz`（有 `dsh` CLI 时自动 `add`，否则在 DSH 插件页导入） |
| **Antigravity** | `node scripts/install.mjs --target antigravity` | `~/.gemini/config/mcp_config.json` |
| **Codex (CLI / Desktop)** | `node scripts/install.mjs --target codex` | `~/.codex/config.toml` |
| **Claude Code** | `node scripts/install.mjs --target claude-code` | `~/.claude.json` |
| **Claude Desktop** | `node scripts/install.mjs --target claude-desktop` | `claude_desktop_config.json` |
| **Cursor** | `node scripts/install.mjs --target cursor` | `~/.cursor/mcp.json` |
| **Gemini CLI** | `node scripts/install.mjs --target gemini` | `~/.gemini/settings.json` |

### 平台自动处理细节

- **macOS**：编译原生助手至 `~/.local/share/openpocket/bin/openpocket-mac`（可用 `--helper <abs-path>` 自定义）。
- **Windows**：查找或通过 `cl.exe` / `vswhere` 编译 `OpenPocketBLE.exe`，探测 `python` 与 `ffmpeg`（可用 `--python` / `--ffmpeg` / `--ble` 指定），生成 `%LOCALAPPDATA%\OpenPocket\windows-paths.json` 并自动附加到 MCP `--windows-paths` 参数；安装 DSH 时同时打印对应的 `windowsPaths` YAML 配置。

## DeepSeek Harness（DSH）

### 通过 CLI 安装

```sh
node scripts/install.mjs --target dsh
# 或手动指定 profile：
dsh plugin --profile desktop add ./outputs/release/dsh-openpocket-1.0.0.tgz
```

### 通过桌面端 UI 安装

1. 运行 `node scripts/install.mjs --target dsh`（或单独运行 `python3 -B scripts/package_openpocket.py ./outputs/release`）生成 `.tgz`。
2. 在 DSH 中进入 **设置 → 插件管理 → 添加插件 → 安装第三方插件**，导入 `outputs/release/dsh-openpocket-1.0.0.tgz` 并重启。
3. Windows 用户在插件配置中填入脚本输出的 `windowsPaths`（详见 [Windows 桥说明](../bridges/windows/README.md)）。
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

- Antigravity：`~/.gemini/config/mcp_config.json`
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

> Windows 上若未使用 DSH 默认配置，需在 `args` 后追加 `"--windows-paths", "C:\\Users\\<you>\\AppData\\Local\\OpenPocket\\windows-paths.json"`。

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
  - Windows 自动读取 `%LOCALAPPDATA%\OpenPocket\windows-paths.json`（由 `scripts/install.mjs` 生成）或 `~/.dsh/profiles/desktop/cordis.patch.yml`，也支持 `--windows-paths <abs-file.json>` 或 `--python` / `--worker` / `--ble` / `--ffmpeg`，详见 [Windows 桥说明](../bridges/windows/README.md)。
- **iOS（暂未接入/真机测试）**：共享 Swift 与静态 N-API 源码已通过 iPhoneOS SDK 编译检查，需自行集成到宿主 App（如 [`imsai-sh/fish-pocket`](https://github.com/imsai-sh/fish-pocket)）并签名侧载，详见 [iOS 集成指南](platforms/ios.md)。
- **Android（暂未实现）**：仅提供协议与桥接契约，无 Kotlin/Java 原生实现，详见 [Android 指南](platforms/android.md)。
