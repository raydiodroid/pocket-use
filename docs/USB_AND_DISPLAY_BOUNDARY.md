# DJI Osmo Pocket 3 USB 控制面与机身屏显边界实测

日期：2026-12-07。测试机型：DJI Osmo Pocket 3（`HG212`，固件 `01.07.05.01`，实测构建串 `E3T HG212 AC Aug  1 2025|12:58:28`，`export_list.json` 报告 `product_info.type="AC202"`、`drone_type=143`）。

本文记录针对 Pocket 3 两条 USB 模式（文件传输/RNDIS `2ca3:0020` 与 Webcam `2ca3:0023`）以及机身导出 SD 卡日志的**纯只读**实机边界核验，并对照外部公开仓库的能力边界，作为 OpenPocket 不再尝试未越狱机身屏显注入、专注宿主端交互的工程依据。

> 声明：所有检查均在只读约束下完成，未刷写固件或分区、未向相机或 SD 卡写入任何数据、未在 Webcam 模式下执行 `libusb_claim_interface` / `detach_kernel_driver` 或 UVC `SET_*` 写入控制，也未读取 USB `iSerialNumber` 描述符；本文已对序列号与内网推流地址脱敏。

---

## 1. 核心结论（自定义机身屏显与调试边界）

1. **未越狱零售固件下不存在软件方式实现“机身屏幕自定义显示”的入口**：无论在 USB 文件传输/RNDIS 模式（`2ca3:0020`）还是 Webcam 模式（`2ca3:0023`），均未暴露可向 Pocket 3 机载屏幕写入自定义文本、图形或叠加层（OSD）的协议接口。
2. **未发现隐藏调试 Shell 或未锁死的零售后门**：文件模式仅开放 TCP `21`（FTP）与 TCP `7001`（RNDIS/Datalink 握手），UDP 仅 `7400` 与 `9004` 无 ICMP 拒绝响应；Webcam 模式仅包含标准 UVC Video 与 UAC1 Audio 共 5 个接口，无 HID、Vendor-Specific、CDC/ACM、Mass Storage 或 ADB 接口。
3. **外部相关仓库为何不能用于 Pocket 3 自定义屏显**：
   - `ggurov/dji-goggles3-display-unit`（`retail_root`、`o3_fileio.py`）：依赖 FPV Goggles 3 / O3 图传侧的显示服务与 DDS 运行时（如 `dji_gui_server`、`disp_config_for_gui.json`、`libddsc.so`）及系统 root 权限；经实机路径存在性校验与 DUML 探测，Pocket 3 上不存在上述服务文件，且 `08/75` 与 `53/*` 命令均返回拒绝（`0xE0`），类 `o3_fileio` 明文读取在 Pocket 3 上也被收窄到仅 `/blackbox/info/export_list.json` 可读。
   - `YuhuanStudio/Pocket3-Controller`：定位为 BLE/Wi-Fi 无线控制客户端（与 OpenPocket 已实现的无线链路同类），不涉及自定义固件或机身屏显注入。
4. **工程落点**：Pocket 3 机载屏幕继续保留相机原生状态与取景指示；任何自定义表情、文本卡片、字幕与可编程显示交互，统一收敛在宿主侧实现（[DSH 原生控制台 / 远程网页](MAC_GUI_QUICKSTART.md) 及 [iOS Fish Pocket](IOS_FISH_POCKET_INTEGRATION.md) 等前端承载视图）。

---

## 2. `2ca3:0020`（文件传输 / RNDIS 模式）只读核验

### 2.1 USB IF4 DUML 探测

- **主机节点标识**：
  - 向 `0x01` 发送 `00/01` 返回 `PP-101`。
  - 向 `0x1f` 与 `0x28` 发送 `00/FF` 均返回构建串 `E3T HG212 AC Aug  1 2025|12:58:28`；向 `0x01`、`0x07`、`0x1d`、`0x48`、`0x68`、`0x88` 发送 `00/FF` 返回 `0xE0`，`0x04` 无应答。
- **OSD / 水印 / UI / 诊断候选命令核验**（覆盖 `0x01`，并按需交叉检查 `0x07`、`0x1f`、`0x28`、`0x48`、`0x88`）：
  - `02/4D`（`get_video_out_para`）、`02/51`（`get_osd_param`）、`02/53`（`get_preview_osd_param`）：返回 `0xE0`。
  - `00/A3`、`59/02`、`53/00`、`53/05`、`53/15` 在上述被测节点均返回 `0xE0`。
  - `02/63`（`get_video_caption`）在 `0x01` 返回 `00 00`；`02/E5`（传参 `0x20`）在 `0x01` 返回 6 字节全 `00`（且实机 UI 菜单中无自定义水印/文字入口）。
  - `02/A0`（`get_audio_param`）在 `0x01` 正常返回音频参数载荷。

### 2.2 IF4 文件读回与 `/system` 路径存在性预言机

- **类 `o3_fileio` 文件读取能力核验**：
  - 向 `0x1d` 发送 `00/EA`（载荷 `0a0101`）可触发导出准备 `/blackbox/info/export_list.json`，随后经 IF4 分片读回完整清单并通过摘要校验。
  - 读回 JSON 顶层键为 `product_info`（`type="AC202"`、`drone_type=143`）、`addr_list`（`["U-E3T"]`）、`boot_list`（47 条）及 `log_list`（44 条，涵盖 `camera`、`dji_dsp`、`dji_ml`、`dji_nn_server`、`gimbal`、`gui`、`hms`、`info`、`system` 模块）。
  - 其他 `/blackbox/` 路径测试结果：`/blackbox/info/boot_list.json`、`/blackbox/info/log_list.json`、`/blackbox/tags/tag_info.json` 均返回 `0xD6`（拒绝明文导出）；`/blackbox/info/list.json` 返回 `0xDF`（未找到）。
- **经标定的路径存在性预言机**（`0xD6` = `/blackbox` 外常规文件存在但拒绝读取，`0xDF` = 不存在，`0xE3` = 目录/空文件/proc 特殊节点）：

| 返回码 | 实测含义（已对照 `/system/build.prop` 与不存在路径标定） | 实测路径 |
|---|---|---|
| `0xD6` | 文件存在（拒绝读取） | `/system/build.prop`、`/vendor/etc/init/init.e3t.usb.rc`、`/system/lib64/liblog_util.so`、`/proc/device-tree/model` |
| `0xE3` | 目录 / 空节点 / proc 接口 | `/proc/cmdline` |
| `0xDF` | 路径不存在 | `/system/etc/gui/disp_config_for_gui.json`、`/system/etc/gui/config.json`、`/system/lib64/libgui_image_loader.so`、`/system/bin/dji_gui_server`、`/system/bin/dji_gui_on_disp1`、`/system/bin/dji_display`、`/system/lib64/libddsc.so`、`/system/lib64/libfastrtps.so`、`/system/lib64/libfastcdr.so`、`/system/lib64/libcyclonedds.so`、`/system/bin/dji_dds_server`、`/system/etc/lighttpd.conf`、`/system/etc/http_server.conf`、`/system/bin/dji_rtmp`、`/system/bin/dji_webcam`、`/system/etc/init/init.e3t.usb.rc`、`/data/wifi_factory`、`/data/sysmode/debug_usb`、`/tmp/enable_log_export_sd_noenc`、`/tmp/skip_encrypt_state_check` |

### 2.3 USB RNDIS（`192.168.42.2`）端口与 DUML 核验

- **TCP 扫描（`1,583` 个端口）**：仅 `21` 与 `7001` 处于开放状态，其余 `1,581` 个端口均返回关闭。
- **UDP 标定扫描（1.15 s 发包间隔，避开内核 ICMP 限速）**：3 个已知关闭对照端口（`7402`、`7403`、`12345`）全部返回 `ICMP_UNREACHABLE`；全部候选端口中仅 **`7400` 与 `9004` 返回 `NO_ICMP`**。5 秒被动监听收到 `0` 帧；RTPS 探测无应答。
- **UDP:9004 DUML 探测**：
  - 在 13 个已知主机地址中共有 11 个有响应：`0x01`、`0x04`、`0x05`、`0x07`（版本串 `0.00.17.83,-0240914145207`）、`0x08`、`0x1c`、`0x1f`（`HG212 AC Ver.A`）、`0x28`（`HG212 AC Ver.06`）、`0x48`（`HG212 AC Ver.06`）、`0x68`、`0x88`（批量全地址扫描至 `0x3f` 区块因连续 `4A` 对照校验失败按只读保护规则中止）。
  - 针对 `0x1c` 定向验证：`00/00` 返回 `00`，`00/FA(00)` 返回 `00 80 00 00 00`；而 `00/01`、`00/FF`、`00/A3`、`53/00`、`53/05`、`53/15`、`59/02` 均返回 `0xE0`。
  - 针对 `0x08` 定向验证：`08/75`（参考仓库图传选项）与 `00/FF` 返回 `0xE0`，仅 `08/79(00)` 正常返回当前持久化的 RTMP 推流地址配置（格式如 `rtmp://<host>:1935/live/pocket`）。

---

## 3. 机身导出 SD 卡日志格式核验

在机身菜单触发导出日志后，核验导出目录下的全部 `15` 个日志文件（位于 `U-E3T/` 子目录）：文件头均为 `LOGH` v3（十六进制魔数 `4c 4f 47 48 03 00 00 00`），确认为加密/封装格式而非明文文本，与前文路径预言机测得 `/tmp/enable_log_export_sd_noenc` 为 `0xDF` 一致。

---

## 4. `2ca3:0023`（USB Webcam 模式）完整只读描述符与 UVC 控制面

在机身以 Webcam 模式连接 macOS（`DJIPocket3`，VID:PID `2ca3:0023`，`bcdDevice=0x0504`，`bcdUSB=0x0201`，`iManufacturer="DJI"`，`iProduct="DJIPocket3"`）下，通过 `libusb` 读取全配置描述符并在不调用 `claim_interface` 的前提下对接口 `0` 发送 `0xA1` EP0 只读 `GET_*` 控制传输（全程无 `LIBUSB_ERROR_ACCESS (-3)`）：

### 4.1 USB 接口拓扑（仅 1 个 Configuration，零隐藏接口）

- `bConfigurationValue=1`（`iConfiguration="uvc,uac1"`，描述符总长 `741 B`，总计 `5` 个接口）：
  - `if0`：VideoControl（`0x0e/0x01/0x00`，中断端点 `0x81` `16 B`）
  - `if1`：VideoStreaming（`0x0e/0x02/0x00`，Bulk 端点 `0x82` `512 B`）
  - `if2`：AudioControl（`0x01/0x01/0x00`）
  - `if3`：AudioStreaming Playback（`0x01/0x02/0x00`，`alt0`/`alt1`）
  - `if4`：AudioStreaming Capture（`0x01/0x02/0x00`，`alt0`/`alt1`）
- **无任何 HID（`0x03`）、Vendor-Specific（`0xFF`）、CDC/ACM、Mass Storage 或 ADB 接口**。

### 4.2 VideoStreaming（`if1`）格式与帧率声明

| 格式 | 分辨率 | 描述符声明帧率（fps） |
|---|---|---|
| MJPEG | `1280×720`、`720×1280` | `30 / 25` |
| MJPEG | `1920×1080`、`1080×1920`、`3840×2160` | `30 / 25 / 24` |
| Frame-Based `H264`（GUID `34363248-0000-0010-8000-00aa00389b71`） | `1280×720`、`720×1280` | `30 / 25` |
| Frame-Based `H264` | `1920×1080`、`1080×1920` | `30 / 25 / 24` |
| Frame-Based `H264` | `3840×2160` | `60 / 50 / 48 / 30 / 25 / 24`（注：仅描述符声明，未实际拉流验证是否稳定 4K60） |

### 4.3 VideoControl（`if0`）EP0 控制面实测读回

- **Camera Terminal（`unit_id=1`，`ITT_CAMERA`，`bmControls=0x002a00`）**——均支持读/写（`GET_INFO=0x03`）：
  - `ZOOM_ABSOLUTE`（`CS=11`）：`100..400`（步进 `1`，当前实测 `100`，对应 `1.0×–4.0×`）。
  - `PANTILT_ABSOLUTE`（`CS=13`）：Pan `-35.00°..+215.00°`（`-126000..774000` 角秒）、Tilt `-90.00°..+90.00°`（`-324000..324000` 角秒），步进 `1.00°`（`3600` 角秒）。
  - `ROLL_ABSOLUTE`（`CS=15`）：`-30°..+30°`，步进 `1°`，当前实测 `0°`。
- **Processing Unit（`unit_id=2`）**：`bmControls=0x0000`（无亮度/对比度/白平衡等 PU 控制项）。
- **Extension Unit（`unit_id=6`）**：
  - 原始 GUID 字节为 `a2 9e 76 41 de 04 47 e3 8b 2b f4 34 1a ff 00 3b`（小端布局解码 `41769ea2-04de-e347-8b2b-f4341aff003b`），与标准 **UVC H.264 Extension Unit** GUID `{A29E7641-DE04-47E3-8B2B-F4341AFF003B}` 大端字节序一致。
  - 仅激活 `CS=1` 与 `CS=2`（`CS=3..16` 均 STALL），两者均返回 `GET_INFO=0x03`、`GET_LEN=16`、`GET_MIN=00*16`、`GET_MAX=ff*16`、`GET_RES=01 00...00`。
  - `CS=1` 的 `GET_CUR` 返回 `0000000000000000 207576635f657665`（后 8 字节 ASCII 为 `" uvc_eve"`）；`CS=2` 的 `GET_CUR` 返回 16 字节全 `0`。结合配置字符串 `"uvc,uac1"`，表现符合设备侧 Linux `uvc-gadget` 处理 16 字节 `XU` 读请求时缓冲区尾部未清零（疑似残留 `uvc_event` 标识/堆栈片段）的特征，而非屏显或 DUML 命令通道（本次未做 `SET_CUR` 写入探测）。

---

## 5. 未测边界清单

以下分支经确认保留为“未实测”，后续若确实需要可单独安排现场实机授权验证：

1. Pocket 3 自建 Wi-Fi 热点 AP（`192.168.2.1`）侧的独立端口/服务对照扫描（需临时切换电脑 Wi-Fi，本次未动网络设置）。
2. USB Webcam（`2ca3:0023`）实际开启 `3840×2160` Frame-Based `H264` 拉流时的真实最大稳定帧率，以及 `XU id=6`（`CS=1/2`）`SET_CUR` 写行为。
