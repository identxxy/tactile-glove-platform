# Matrix Tactile

墨现触觉数采手套的跨平台实时采集、压力可视化和 CSV 记录程序。

**当前版本：v0.1.0**

## 功能

- 通过 Web Serial 连接 STM32 USB CDC 手套（VID `0483` / PID `5740`）
- 以约 200 Hz 解析 468 字节数据帧并校验加和校验码
- 显示 23×20、共 460 个压力点的实时热力图
- 可调活跃点阈值和显示色阶
- 持续记录完整数据到 CSV，支持导出当前帧
- 支持 Windows、Linux、macOS 桌面系统

Chrome 官方文档确认 Web Serial 支持 Linux、macOS 和 Windows 等桌面平台。浏览器会负责选择并打开系统串口，应用不依赖 Windows 的 `COM` 路径，也不会硬编码 Linux 的 `/dev/ttyACM*` 路径。

## 浏览器要求

- 推荐最新版 Google Chrome 或 Microsoft Edge
- 必须通过 HTTPS 或 `localhost` 打开
- Firefox 和 Safari 当前不提供完整 Web Serial 支持
- 首次连接必须由用户点击“连接手套”并在浏览器弹窗中授权设备

## Linux 串口权限

手套通常会显示为 `/dev/ttyACM0` 或类似设备。应用的串口代码与 Windows 相同，但 Linux 用户必须具有设备访问权限。

仓库提供了配置脚本：

```bash
sudo ./scripts/setup-linux-serial.sh
```

脚本会：

1. 为 STM32 CDC 设备写入 udev 规则；
2. 将当前登录用户加入 `dialout` 组；
3. 重新加载 udev 规则。

执行后请拔插手套，并注销后重新登录。如果浏览器仍未列出设备，可在 `chrome://device-log` 查看 Chrome 的串口日志。

手动配置命令如下：

```bash
sudo usermod -aG dialout "$USER"
sudo cp scripts/99-matrix-tactile.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules
sudo udevadm trigger
```

## Windows 使用

1. 连接手套，确认设备管理器中出现 STM32 USB 串口；
2. 打开程序并点击“连接手套”；
3. 在浏览器设备选择窗口中选择对应串口。

浏览器不会向页面公开 `COM5`、`/dev/ttyACM0` 等端口路径，因此界面统一显示为 `STM32 USB CDC`。

## 本地运行

需要 Node.js 22 或更高版本，以及 pnpm。

```bash
pnpm install
pnpm run dev
```

访问 `http://localhost:3000`。

生产构建：

```bash
pnpm run build
```

## 数据格式

- 帧头：`A5 5A`
- 帧类型：`01`
- 帧长度字段：`D2 01`（小端 466）
- 当前固件数据类型：`70`
- 压力数据：460 个 `uint8` ADC 原始值
- 校验：前 466 字节累加后取低 16 位，与帧尾小端 `uint16` 比较

CSV 包含主机时间、相对时间、帧号、压力总值、峰值、峰值点位以及 `p000`–`p459`。

## 安全说明

程序只读取串口数据，不会修改手套配置或向设备发送控制指令。停止记录时会等待缓存写入完成后关闭 CSV 文件。

## 参考

- [Chrome Web Serial 文档](https://developer.chrome.com/docs/capabilities/serial)
