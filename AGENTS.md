# OpenPocket

Read README.md, docs/STATUS.md and docs/MIGRATION.md first. Later project records supersede earlier experimental conclusions.

Work within this project; do not modify the source deepseek-harness tree. Do not copy credentials, private media, SD databases, raw captures, environments or unrelated files. Never commit secrets or firmware/media binaries.

Project setup is not authorization for hardware experiments. Do not autonomously change Wi-Fi, routing, VPN or security settings. Do not flash firmware, change partitions or write to a camera/SD card without specific user authorization and backups. Review legacy scripts before running: some pair devices, send protocol commands or write credentials/databases.

Default checks are offline:
- python3 -B -m unittest discover -s tests -v
- python3 -B tools/duml.py

Report which checks ran and distinguish offline tests from hardware validation. No dependency installation, external communication, pushing or publishing unless requested.
