# Tactile Glove Platform

跨平台触觉手套实时采集、压力可视化和 CSV 记录程序。

**当前版本：v0.2.1**

## 支持型号

| 型号 | 点数 | 串口 | 数据协议 |
| --- | ---: | --- | --- |
| 墨现触觉数采手套 | 460 | USB CDC；主机设置 115200 | 468 字节整手帧，`A5 5A` 帧头，SUM16 校验 |
| 华威科触觉手套 | 360 | 921600、8N1 | 六部位变长帧，`3C 3C` / `3E 3E`，CRC16/A001 |

连接设备前在界面右侧选择型号。型号切换会同时切换串口参数、数据帧解析器、点位数量和可视化布局。

## 功能

- 墨现 23×20 整手压力热力图
- 华威科拇指、食指、中指、无名指、小指和 16×16 手掌分区热力图
- 可调活跃点阈值和显示色阶
- 实时压力总值、峰值、活跃点、平均值、帧率和校验错误统计
- USB CDC 连接时自动启用 DTR/RTS，并显示原始接收字节数，便于判断设备是否实际发送数据
- 持续写入 CSV，支持导出当前整手快照
- 支持 Windows、Linux、macOS 桌面系统

## 华威科协议实现

华威科每轮按拇指、食指、中指、无名指、小指、手掌上传六个 DATA 帧：

- 波特率：921600，8 data bits，1 stop bit，no parity
- 通用帧：`3C 3C | CHANNEL | FLAGS | LENGTH_LE | PAYLOAD | CRC_LE | 3E 3E`
- 触觉数据：`CHANNEL=0x02`，`FLAGS=0x00`
- Payload：`part_id | format | rows | cols | data...`
- CRC：初值 `0x0000`，多项式 `0xA001`，只计算 payload，小端发送
- 点数据：1 字节/点，按 x 外层、y 内层的列优先顺序发送

程序会把各部位数据还原成行优先矩阵，并在收到手掌帧后形成一帧完整的 360 点整手快照用于记录。

华威科点位顺序：拇指 0–23、食指 24–43、中指 44–63、无名指 64–83、小指 84–103、手掌 104–359。

## 浏览器要求

- 推荐最新版 Google Chrome 或 Microsoft Edge
- 必须通过 HTTPS 或 `localhost` 打开
- 首次连接必须由用户点击并在浏览器弹窗中选择设备
- 华威科协议未指定固定 USB VID/PID，因此浏览器会列出可用串口供用户选择

## Linux 串口权限

Chrome 的 Web Serial 在 Linux、macOS 和 Windows 桌面平台使用同一套接口。Linux 用户需确保当前账号有串口访问权限：

```bash
sudo ./scripts/setup-linux-serial.sh
```

脚本会把当前用户加入 `dialout` 组，并安装已知墨现 STM32 CDC 设备的 udev 规则。执行后请拔插手套，并注销后重新登录。

如果华威科设备仍未出现，请先检查系统识别信息：

```bash
lsusb
ls -l /dev/ttyACM* /dev/ttyUSB* 2>/dev/null
```

通常加入 `dialout` 组即可访问。若发行版需要专用 udev 规则，可根据 `lsusb` 返回的 VID/PID 增加规则。

## 本地运行

需要 Node.js 22 或更高版本，以及 pnpm。

```bash
pnpm install
pnpm run dev
```

访问 `http://localhost:3000`。生产构建使用：

```bash
pnpm run build
```

## CSV

CSV 包含：

- `model`：`moxian` 或 `huaweike`
- 主机时间、相对时间和帧号
- 压力总值、峰值和峰值点位
- 当前型号的全部压力点：墨现 `p000`–`p459`，华威科 `p000`–`p359`

华威科 CSV 每行对应一轮六部位数据收齐后的整手快照。

## 安全说明

程序只读取串口主动上传数据，不会修改手套配置，也不会发送归零、标定、Flash 或 OTA 指令。

## 参考

- [Chrome Web Serial 文档](https://developer.chrome.com/docs/capabilities/serial)
