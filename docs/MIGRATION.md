# 迁入说明

## 来源

- `<legacy-workspace>/work/dji-pocket3`
- `<legacy-workspace>/dji-op3`
- `<legacy-workspace>/dji-osmo-pocket3-research.md`
- 已有公开工具 /tmp/dft，来源 https://github.com/o-gs/dji-firmware-tools ，提交 1db36ddf45d8018ea849f0c03c5e45d2f3068844。

以复制方式建立独立目录，不移动或修改源文件，不链接回旧项目，不联网下载。源项目不是 Git 仓库，没有可迁移的提交历史或 Git 未提交状态。新目录初始化本地 Git，未提交或推送。

已保留研究文档、全部相关脚本、两个固件版本及提取模块、明文配置和官方资料。大体积二进制保留在本地，但由 .gitignore 排除以防误提交。

## 排除

- 已获取凭据.md：设备凭据，不读取、不复制。
- sdcard_exp/PP-101.db.bak：原 SD 卡索引备份。
- sdcard_exp/*.MP4、experiment/probe/*.mp4：媒体。
- sniff_iface4_*.bin、usb_watch_*.json：抓包与设备日志。
- 缓存、旧虚拟环境、无关项目、配置备份、/tmp 下的凭据和临时音频。

排除项均仍在原位置，后续按需确认后再取，不批量迁入。

## 修正

仅修改新副本的 4 个脚本：
- imah_v2.py、bruteforce_keys.py、bruteforce_md5.py 从项目 vendor 加载公开工具，消除 /tmp/dft 依赖。
- bruteforce_md5.py 使用项目自己的 extracted/。
- sdcard_exp/build_test_media.py 使用自身目录，不再写回原项目。

未改变硬件通信/数据库写入逻辑。其他脚本仍需检查 /Volumes 与 /tmp 目标。本页记录早期迁入过程。公开交付文件及其校验方式见[离线交付说明](OPENPOCKET_DELIVERY.md)。
