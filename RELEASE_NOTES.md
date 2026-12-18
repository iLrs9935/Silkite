# Silkite 1.0.0

NetSwitch Next 更名为 **Silkite**。新版采用米白纸色、深海军蓝和薄荷绿，配有飞鸢图标和深浅两套界面。连接时海浪随实时网速起伏，断开或开启“减少动态效果”时静止。

## 开始使用

1. macOS Apple Silicon 用户可解压 `Silkite-1.0.0-macOS-arm64.zip`，将 Silkite 拖到“应用程序”。这个构建使用本地临时签名，未经 Apple 公证，系统可能阻止首次启动。Windows 和 Linux 提供构建流程，尚未完成实机验证。
2. 备份配置，从托盘退出 NetSwitch Next 或 Clash Verge，再打开 Silkite。应用沿用原后端的订阅、网络配置和服务，请勿同时运行。旧版偏好可能保存在不同位置，首次启动请核对避让名单、备用订阅与恢复设置。
3. 拖入 YAML 文件或使用已有订阅，选择系统代理或 TUN。需要固定两跳时，可在「节点」分别选择来自不同订阅的入口和出口。

## 连接与恢复

- Codex、Antigravity 和 Gemini 网页版可独立设置出口避让。探测结果只能帮助诊断网络，无法确认账号权限、额度或模型调用成功。
- 自动恢复默认开启，可在偏好设置里关闭。固定链路期间暂停自动修复。重开客户端和连续失败后的电源操作均需另行开启，可能中断任务。
- 本版关闭了 Clash Verge Rev 的后台更新检查，后续版本请手动更新。

## 下载与校验

- `Silkite-1.0.0-source.zip` 包含界面、补丁、测试和构建说明。
- `Silkite-1.0.0-upstream.zip` 包含 Clash Verge Rev 2.6.0、Mihomo v1.19.35、Mihomo Alpha 89c812b 和 Clash Verge Service IPC 2.8.2 的上游源码。构建步骤见源码包中的 README。
- 下载所有 ZIP 和 `SHA256SUMS` 后，可在同一目录运行 `shasum -a 256 -c SHA256SUMS` 核对文件。
