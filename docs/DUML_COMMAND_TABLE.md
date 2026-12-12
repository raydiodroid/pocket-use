# Mimo 的 DUML 命令全表（v1）

日期：2026-11-08。来源：本地 `libdjisdk_jni.so`（Mimo arm64-v8a，43,388,320 字节）。**纯离线符号表解析**，未连接设备、未发送任何命令。

完整原始 JSON 数据文件归档于本机历史调研目录（324 条，含原始类型名）。

---

## 1. 提取方法

符号形如：

```
_ZN3dji4core16dji_cmd_base_reqILh1ELh2ELh12E34dji_camera_switch_playbackmode_req...
                            ^^^^ ^^^^ ^^^^^
                            p1   p2   p3
```

模板参数为 `unsigned char`，实测含义：

| 参数 | 含义 | 证据 |
|---|---|---|
| p1 | sender | 全部 308 条唯一组合中恒为 `1` |
| p2 | **cmdSet** | `firmware_data_transfer` → `<1,0,9>`；`debug_cmd` → `<1,0,112>`；`switch_playbackmode` → `<1,2,12>`，与实机「cmdSet 0x00 是通用/会话集」一致 |
| p3 | **cmdId** | 与 p2 组合后共 308 个唯一 (cmdSet, cmdId) |

提取脚本逻辑：解析 `.dynsym`（42,703 条，偏移 `0x2F8`，字符串表 `0x150B74`/`0x51186D`），用正则取出三个模板参数，payload 类型名即其后紧跟的 `dji_<子集>_<语义>`。

**局限**：符号表只保留被实例化的模板。未在此表出现的命令，不能推断为「设备不支持」——可能只是 Mimo 这一侧没有构造它的代码。

---

## 2. 总览

| 项 | 数量 |
|---|---|
| 唯一命令 | **324** |
| cmdSet 数 | 23 |
| 只读类（get/read） | 90 |
| 写入类（set/write） | 132 |
| 推送/通知类 | 18 |
| 动作类 | 84 |

### 按 cmdSet 分布

| cmdSet | 数量 | 归属（由 payload 前缀判断） |
|---:|---:|---|
| `0x02` | 127 | 相机 |
| `0x00` | 40 | 通用/会话 |
| `0x04` | 32 | 云台 |
| `0x07` | 28 | WiFi |
| `0x0D` | 12 | 智能电池 |
| `0x5B` | 9 | 音频 |
| `0x12` | 9 | 蓝牙 |
| `0x03` | 8 | 飞控 |
| `0x18` | 8 | （未归类） |
| `0xEE` | 7 | App 桥接 |
| `0x08` | 6 | 图传 |
| `0x0A` | 5 | 视觉 |
| `0x05` | 4 | 中板/电池 |
| `0x21` | 4 | 健康/自检 |
| `0x53` | 4 | **UI 服务** |
| `0x09` | 4 | OFDM |
| 其余 | 24 | 各 1–2 条 |

---

## 3. 三条与项目目标直接相关的发现

### 3.1 固件升级命令**存在**，此前结论需更正

| 命令 | payload 类型 | 性质 |
|---|---|---|
| `00/07` | `dji_general_get_upgrade_request_enter` | 进入升级请求 |
| `00/08` | `dji_general_upgrade_request_receive` | 接收升级请求 |
| `00/09` | `dji_general_firmware_data_transfer` | **固件数据传输** |
| `00/0A` | `dji_general_set_firmware_upgrade_finish` | 升级完成 |
| `00/41` | `dji_general_set_upgrade_set_action` | 升级动作 |
| `00/72` | `dji_general_set_upgrade_notification` | 升级通知 |
| `00/96` | `dji_general_get_enter_force_upgrade` | **强制升级** |
| `5B/35` | `dji_audio_product_audio_hid_upgrade` | 音频模块 HID 升级 |

**更正**：项目 2026-11-06 记录「已知 58 个 DUML 命令里没有任何固件写入/升级相关命令」。该结论基于社区命令表，而社区表未覆盖 cmdSet `0x00`。本次从官方 App 符号中取到了完整升级链路。

这不等于升级链路可用——验签仍在设备端，历史固件研究记录中的签名结论不变。但「没有这条通路」这个判断是错的。

### 3.2 回放控制是一组命令，不只是一个模式开关

| 命令 | payload 类型 |
|---|---|
| `02/0C` | `dji_camera_switch_playbackmode` — 切换回放模式 |
| `02/7A` | `dji_camera_video_playback_control` — 播放控制 |
| `02/7B` | `dji_camera_single_playback_select` — 选中单个文件 |
| `5B/19` | `dji_camera_switch_playbackmode`（第二实例，cmdSet 不同） |

对应 SDK 侧类 `dji::sdk::ScreenPlaybackHandler`，含完整方法集：

```
Play / Pause / Stop / Seek / Resume / ResetHandler
StartScreenDownload / StopScreenDownload
OnScreenDataUpdate / UpdateState / UpdateStateEnable
TryPlayLogic / TryCallbackDataLogic / PreparePlayData
```

**含义**：屏幕播放是受 SDK 管理的完整功能，包含播放、暂停、跳转、缓冲下载与数据回调。此前项目认为「只能靠 01/01 SPECIAL 间接进入回放」，这个判断不完整。

### 3.3 存在一个独立的 UI 服务命令集（cmdSet `0x53`）

| 命令 | payload 类型 |
|---|---|
| `53/10` | `dji_ui_UI_SERVICE_CONTROL` |
| `53/15` | `dji_ui_get_ui_service_parameter_option` |
| `53/16` | `dji_ui_set_ui_service_parameter_option` |
| `53/17` | `dji_ui_set_UI_FILE_SELECTED_LIST_PUSH_SYNC` |

此前所有调研（含四份官方文档交叉验证）都得出「Pocket 3 没有任何 UI 控制接口」。cmdSet `0x53` 的存在说明至少有一层 UI 服务协议。

**未知**：它能否影响屏幕显示内容、能改到什么程度。`UI_SERVICE_CONTROL` 的参数语义尚未恢复。

> **2026-12-07 实机复核补充**：在 `HG212 / 01.07.05.01`（USB `2ca3:0020` IF4 与 RNDIS UDP:9004）上只读发送 `53/00`、`53/05`、`53/15`（测试节点覆盖 `0x01`/`0x07`/`0x1c`/`0x1f`/`0x28`/`0x48`/`0x88`）以及相机 OSD 候选 `02/4D`、`02/51`、`02/53` 均返回 `0xE0` 拒绝，`02/63` 与 `02/E5(0x20)` 返回全 `0` 载荷。详见 [USB 与机身屏显边界实测](USB_AND_DISPLAY_BOUNDARY.md)。

---

## 4. 只读命令候选（90 条，白名单基础）

按 payload 名含 `get_`/`read_` 筛选。**这是命名推断，不是行为验证**：`get` 前缀表示读取意图，但仍需逐条确认参数格式后才可上机。

样例（cmdSet `0x02` 相机）：

```
02/29  get_camera_shutter_speed     02/2B  get_camera_iso_para
02/45  get_digital_denoising        02/4D  get_video_out_para
02/57  get_language_para            02/63  get_video_caption
02/69  get_ae_lock                  02/6F  get_pano_mode
02/92  get_video_recording_info     02/98  get_file_system_info
02/A0  get_audio_param              02/A5  get_tracking_params
02/B5  get_sensor_id                02/C3  get_config_name
02/FC  …

通用（cmdSet 0x00）：
00/01  get_get_version              00/4F  get_get_version_config
00/74  get_accesslocker             00/88  get_query_device_information
```

完整 90 条见 JSON 的 `kind == "read"`。

---

## 5. 尚未完成

| 项 | 状态 | 说明 |
|---|---|---|
| payload 字段结构 | ❌ 未提取 | 需要反汇编 `SendGetPack`/`SendSetPack` 模板实例，恢复每个 pack 结构体的字段布局 |
| 参数取值范围 | ❌ | 依赖字段结构 |
| 命令语义验证 | ❌ | 命名推断，未经实机确认 |
| 上机白名单 | ❌ | 必须先完成字段结构提取 |

### 已知的可用技术路径

`libdjisdk_jni.so` 的节头被裁剪到 4 项（无 `.text`），`llvm-objdump` 无法直接反汇编。已验证可行做法：用 `LOAD` 段把虚拟地址映射为文件偏移（第一段 vaddr == offset），把目标区间包进一个自造的最小 ELF（含 `.text` 节），再反汇编。原型脚本可用，尚未入库。

---

## 6. 对项目目标的影响

| 验收条件 | 变化 |
|---|---|
| 开机常驻自定义显示 | 无直接变化；但 `0x53` 与 `ScreenPlaybackHandler` 是新线索 |
| 手机选画面 | **新线索**：`02/0C` + `02/7B` 可能直接指定播放文件，无需经过模式切换 |
| 实时更新语音 | 无变化（仍卡在写卡通道） |
| 显示时麦克风 | 无变化（模式互斥已实测） |
| 无线随身 | 无变化 |

**最值得先追的是 `02/7B single_playback_select` 与 `53/16 UI 参数设置`**：前者可能直接指定屏幕播放内容，后者可能触及 UI 层。两者都不能绕开「回放态与麦克风互斥」这个已实测的硬约束。

（注：2026-12-07 实机只读复核已确认 `53/00`、`53/05`、`53/15` 及 `02/4D`、`02/51`、`02/53` 在 USB IF4 与 RNDIS UDP:9004 均返回 `0xE0`，OpenPocket 已将自定义屏显需求彻底收敛至宿主侧实现，见 [USB 与机身屏显边界实测](USB_AND_DISPLAY_BOUNDARY.md)。）
