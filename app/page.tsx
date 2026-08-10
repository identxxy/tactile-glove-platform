"use client";

import { useEffect, useRef, useState } from "react";

type SerialPortInfo = { usbVendorId?: number; usbProductId?: number };
type SerialReader = ReadableStreamDefaultReader<Uint8Array>;
type SerialPortLike = {
  readable: ReadableStream<Uint8Array> | null;
  open(options: { baudRate: number; bufferSize?: number }): Promise<void>;
  close(): Promise<void>;
  getInfo(): SerialPortInfo;
};
type SerialApi = {
  requestPort(options?: {
    filters?: Array<{ usbVendorId: number; usbProductId?: number }>;
  }): Promise<SerialPortLike>;
};
type SaveHandle = {
  createWritable(): Promise<FileSystemWritableFileStream>;
};

declare global {
  interface Navigator {
    serial?: SerialApi;
  }
  interface Window {
    showSaveFilePicker?: (options: {
      suggestedName: string;
      types: Array<{
        description: string;
        accept: Record<string, string[]>;
      }>;
    }) => Promise<SaveHandle>;
  }
}

const POINT_COUNT = 460;
const FRAME_SIZE = 468;
const CSV_HEADER = [
  "host_time_iso",
  "elapsed_ms",
  "frame",
  "sum",
  "max",
  "max_point",
  ...Array.from({ length: POINT_COUNT }, (_, i) => `p${String(i).padStart(3, "0")}`),
].join(",") + "\n";

const EMPTY_VALUES = new Uint8Array(POINT_COUNT);

function fileStamp() {
  const d = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
}

function downloadText(text: string, name: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

function heatColor(value: number, ceiling: number) {
  const t = Math.min(1, value / Math.max(1, ceiling));
  if (t < 0.02) return "rgb(229 234 238)";
  if (t < 0.45) {
    const p = t / 0.45;
    return `rgb(${Math.round(32 - p * 25)} ${Math.round(91 + p * 116)} ${Math.round(135 + p * 43)})`;
  }
  const p = (t - 0.45) / 0.55;
  return `rgb(${Math.round(7 + p * 244)} ${Math.round(207 - p * 55)} ${Math.round(178 - p * 126)})`;
}

function runningOnLinux() {
  return typeof navigator !== "undefined" && /Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent);
}

function serialErrorMessage(error: unknown, prefix: string) {
  const message = error instanceof Error ? error.message : "未知错误";
  if (runningOnLinux()) {
    return `${prefix}：${message}。请确认当前用户属于 dialout 组，并已为 VID 0483 / PID 5740 配置 udev 权限。`;
  }
  return `${prefix}：${message}`;
}

export default function Home() {
  const [values, setValues] = useState(EMPTY_VALUES);
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [recording, setRecording] = useState(false);
  const [status, setStatus] = useState("等待连接手套");
  const [fps, setFps] = useState(0);
  const [frameTotal, setFrameTotal] = useState(0);
  const [checksumErrors, setChecksumErrors] = useState(0);
  const [dataType, setDataType] = useState("--");
  const [recordFrames, setRecordFrames] = useState(0);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [scaleMax, setScaleMax] = useState(64);
  const [showNumbers, setShowNumbers] = useState(true);
  const [activeThreshold, setActiveThreshold] = useState(5);

  const portRef = useRef<SerialPortLike | null>(null);
  const readerRef = useRef<SerialReader | null>(null);
  const keepReadingRef = useRef(false);
  const latestValuesRef = useRef(EMPTY_VALUES);
  const lastUiRef = useRef(0);
  const rateStartRef = useRef(0);
  const rateFramesRef = useRef(0);
  const totalFramesRef = useRef(0);
  const checksumErrorsRef = useRef(0);

  const recordingRef = useRef(false);
  const recordStartRef = useRef(0);
  const recordFramesRef = useRef(0);
  const rowQueueRef = useRef<string[]>([]);
  const memoryChunksRef = useRef<string[]>([]);
  const writerRef = useRef<FileSystemWritableFileStream | null>(null);
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());

  const summary = (() => {
    let sum = 0;
    let max = 0;
    let maxPoint = 0;
    let active = 0;
    values.forEach((value, point) => {
      sum += value;
      if (value > max) {
        max = value;
        maxPoint = point;
      }
      if (value >= activeThreshold) active += 1;
    });
    return { sum, max, maxPoint, active, average: sum / POINT_COUNT };
  })();

  function queueWrite(chunk: string) {
    const writer = writerRef.current;
    if (writer) {
      writeChainRef.current = writeChainRef.current.then(async () => {
        await writer.write(chunk);
      });
    } else {
      memoryChunksRef.current.push(chunk);
    }
  }

  function flushRows() {
    if (!rowQueueRef.current.length) return;
    queueWrite(rowQueueRef.current.splice(0).join(""));
  }

  function acceptFrame(frame: Uint8Array) {
    const sensors = frame.slice(6, 466);
    const now = performance.now();
    latestValuesRef.current = sensors;
    totalFramesRef.current += 1;
    rateFramesRef.current += 1;

    if (!rateStartRef.current) rateStartRef.current = now;
    const rateWindow = now - rateStartRef.current;
    if (rateWindow >= 500) {
      setFps((rateFramesRef.current * 1000) / rateWindow);
      rateFramesRef.current = 0;
      rateStartRef.current = now;
    }

    if (recordingRef.current) {
      let sum = 0;
      let max = 0;
      let maxPoint = 0;
      sensors.forEach((value, point) => {
        sum += value;
        if (value > max) {
          max = value;
          maxPoint = point;
        }
      });
      recordFramesRef.current += 1;
      const elapsed = now - recordStartRef.current;
      rowQueueRef.current.push(
        `${new Date().toISOString()},${elapsed.toFixed(3)},${recordFramesRef.current},${sum},${max},${maxPoint},${Array.from(sensors).join(",")}\n`,
      );
      if (rowQueueRef.current.length >= 100) flushRows();
      if (recordFramesRef.current % 20 === 0) {
        setRecordFrames(recordFramesRef.current);
        setRecordSeconds(elapsed / 1000);
      }
    }

    if (now - lastUiRef.current >= 32) {
      lastUiRef.current = now;
      setValues(sensors);
      setFrameTotal(totalFramesRef.current);
      setDataType(`0x${frame[5].toString(16).padStart(2, "0").toUpperCase()}`);
    }
  }

  async function readLoop(port: SerialPortLike) {
    if (!port.readable) throw new Error("设备没有可读数据流");
    const reader = port.readable.getReader();
    readerRef.current = reader;
    let pending = new Uint8Array(0);

    try {
      while (keepReadingRef.current) {
        const { value, done } = await reader.read();
        if (done || !value) break;
        const merged = new Uint8Array(pending.length + value.length);
        merged.set(pending);
        merged.set(value, pending.length);
        pending = merged;

        let offset = 0;
        while (pending.length - offset >= 2) {
          while (
            offset < pending.length - 1 &&
            !(pending[offset] === 0xa5 && pending[offset + 1] === 0x5a)
          ) {
            offset += 1;
          }
          if (pending.length - offset < FRAME_SIZE) break;

          const declaredLength = pending[offset + 3] | (pending[offset + 4] << 8);
          if (pending[offset + 2] !== 0x01 || declaredLength !== 466) {
            offset += 2;
            continue;
          }

          const frame = pending.slice(offset, offset + FRAME_SIZE);
          let checksum = 0;
          for (let i = 0; i < 466; i += 1) checksum = (checksum + frame[i]) & 0xffff;
          const receivedChecksum = frame[466] | (frame[467] << 8);
          if (checksum === receivedChecksum) {
            acceptFrame(frame);
            offset += FRAME_SIZE;
          } else {
            checksumErrorsRef.current += 1;
            setChecksumErrors(checksumErrorsRef.current);
            offset += 2;
          }
        }
        pending = pending.slice(offset);
      }
    } finally {
      reader.releaseLock();
      readerRef.current = null;
    }
  }

  async function connect() {
    if (!navigator.serial) {
      setStatus("当前浏览器不支持串口，请使用最新版 Chrome 或 Edge");
      return;
    }
    setConnecting(true);
    setStatus("正在选择设备…");
    try {
      const port = await navigator.serial.requestPort({
        filters: [{ usbVendorId: 0x0483, usbProductId: 0x5740 }],
      });
      await port.open({ baudRate: 115200, bufferSize: 1024 * 1024 });
      portRef.current = port;
      keepReadingRef.current = true;
      rateStartRef.current = performance.now();
      rateFramesRef.current = 0;
      setConnected(true);
      const info = port.getInfo();
      setStatus(
        info.usbVendorId === 0x0483
          ? `墨现手套已连接 · ${runningOnLinux() ? "Linux / " : ""}STM32 USB CDC`
          : "串口设备已连接",
      );
      void readLoop(port).catch((error: unknown) => {
        if (keepReadingRef.current) {
          setStatus(serialErrorMessage(error, "读取中断"));
        }
        setConnected(false);
      });
    } catch (error: unknown) {
      const cancelled = error instanceof DOMException && error.name === "NotFoundError";
      setStatus(cancelled ? "已取消设备选择" : serialErrorMessage(error, "连接失败"));
    } finally {
      setConnecting(false);
    }
  }

  async function disconnect() {
    keepReadingRef.current = false;
    try {
      await readerRef.current?.cancel();
      await portRef.current?.close();
    } catch {
      // The device may already be physically disconnected.
    }
    portRef.current = null;
    setConnected(false);
    setFps(0);
    setStatus("手套已断开");
  }

  async function startRecording() {
    if (!connected || recordingRef.current) return;
    const name = `moxian-glove-${fileStamp()}.csv`;
    try {
      memoryChunksRef.current = [];
      rowQueueRef.current = [];
      writeChainRef.current = Promise.resolve();
      if (window.showSaveFilePicker) {
        const handle = await window.showSaveFilePicker({
          suggestedName: name,
          types: [{ description: "CSV 压力数据", accept: { "text/csv": [".csv"] } }],
        });
        writerRef.current = await handle.createWritable();
        await writerRef.current.write(CSV_HEADER);
      } else {
        memoryChunksRef.current = [CSV_HEADER];
      }
      recordFramesRef.current = 0;
      recordStartRef.current = performance.now();
      recordingRef.current = true;
      setRecordFrames(0);
      setRecordSeconds(0);
      setRecording(true);
      setStatus("正在记录压力数据");
    } catch (error: unknown) {
      if (error instanceof Error && error.name !== "AbortError") {
        setStatus(`无法开始记录：${error.message}`);
      }
    }
  }

  async function stopRecording() {
    if (!recordingRef.current) return;
    recordingRef.current = false;
    setRecording(false);
    flushRows();
    try {
      await writeChainRef.current;
      if (writerRef.current) {
        await writerRef.current.close();
      } else {
        downloadText(memoryChunksRef.current.join(""), `moxian-glove-${fileStamp()}.csv`);
      }
      setRecordFrames(recordFramesRef.current);
      setRecordSeconds((performance.now() - recordStartRef.current) / 1000);
      setStatus(`记录完成 · 已保存 ${recordFramesRef.current.toLocaleString()} 帧`);
    } catch (error: unknown) {
      setStatus(`保存失败：${error instanceof Error ? error.message : "未知错误"}`);
    } finally {
      writerRef.current = null;
      memoryChunksRef.current = [];
      rowQueueRef.current = [];
    }
  }

  function exportCurrentFrame() {
    let sum = 0;
    let max = 0;
    let maxPoint = 0;
    latestValuesRef.current.forEach((value, point) => {
      sum += value;
      if (value > max) {
        max = value;
        maxPoint = point;
      }
    });
    const row = `${new Date().toISOString()},0,1,${sum},${max},${maxPoint},${Array.from(latestValuesRef.current).join(",")}\n`;
    downloadText(CSV_HEADER + row, `moxian-current-frame-${fileStamp()}.csv`);
    setStatus("当前帧已导出");
  }

  function resetSession() {
    totalFramesRef.current = 0;
    checksumErrorsRef.current = 0;
    setFrameTotal(0);
    setChecksumErrors(0);
    setRecordFrames(0);
    setRecordSeconds(0);
    setValues(EMPTY_VALUES);
    latestValuesRef.current = EMPTY_VALUES;
    setStatus(connected ? "会话计数已清零，手套保持连接" : "会话数据已清空");
  }

  useEffect(() => {
    return () => {
      keepReadingRef.current = false;
      void readerRef.current?.cancel();
    };
  }, []);

  const displayedPoints = Array.from({ length: POINT_COUNT }, (_, displayIndex) => {
    const displayRow = Math.floor(displayIndex / 20);
    const column = displayIndex % 20;
    const point = (22 - displayRow) * 20 + column;
    return { point, value: values[point] };
  });

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand-block">
          <div className="brand-mark">MX</div>
          <div>
            <p className="eyebrow">MATRIX TACTILE LAB <span className="version-chip">v0.1.0</span></p>
            <h1>触觉数采工作台</h1>
          </div>
        </div>
        <div className={`connection-pill ${connected ? "online" : ""}`}>
          <span className="status-dot" />
          {connected ? `${fps.toFixed(1)} Hz` : "设备离线"}
        </div>
      </header>

      <section className="workspace">
        <div className="visual-panel">
          <div className="panel-heading">
            <div>
              <p className="section-kicker">实时压力场</p>
              <h2>23 × 20 传感阵列</h2>
            </div>
            <div className="view-options">
              <label className="threshold-control">
                <span>活跃点阈值</span>
                <input
                  type="range"
                  min="1"
                  max="255"
                  value={activeThreshold}
                  onChange={(event) => {
                    const threshold = Number(event.target.value);
                    setActiveThreshold(threshold);
                    if (threshold > scaleMax) setScaleMax(threshold);
                  }}
                />
                <output>{activeThreshold}</output>
              </label>
              <label className="toggle-label">
                <input
                  type="checkbox"
                  checked={showNumbers}
                  onChange={(event) => setShowNumbers(event.target.checked)}
                />
                显示数值
              </label>
              <label className="scale-control">
                色阶上限
                <input
                  type="range"
                  min="8"
                  max="255"
                  value={scaleMax}
                  onChange={(event) => setScaleMax(Number(event.target.value))}
                />
                <output>{scaleMax}</output>
              </label>
            </div>
          </div>

          <div className="finger-legend" aria-hidden="true">
            <span>小指</span><span>无名指</span><span>中指</span><span>食指</span><span>拇指</span>
          </div>
          <div className="heatmap-wrap">
            <div className="row-axis"><span>440</span><span>掌心 / 手指点位</span><span>0</span></div>
            <div className="heatmap" aria-label="压力传感器热力图">
              {displayedPoints.map(({ point, value }) => {
                const isActive = value >= activeThreshold;
                return (
                  <div
                    className={`heat-cell ${isActive ? "active" : "inactive"}`}
                    key={point}
                    style={{ backgroundColor: isActive ? heatColor(value, scaleMax) : "transparent" }}
                    title={isActive ? `点位 ${point} · ADC ${value}` : `点位 ${point} · 未达到阈值`}
                  >
                    {showNumbers && isActive && <span>{value}</span>}
                  </div>
                );
              })}
            </div>
          </div>
          <div className="color-key">
            <span>{activeThreshold}</span><div className="gradient" /><span>{scaleMax}+</span>
            <small>ADC 原始值</small>
          </div>
        </div>

        <aside className="control-panel">
          <section className="control-card device-card">
            <div className="card-title-row">
              <div>
                <p className="section-kicker">设备</p>
                <h2>采集连接</h2>
              </div>
              <span className={`mini-state ${connected ? "online" : ""}`}>{connected ? "ONLINE" : "OFFLINE"}</span>
            </div>
            <p className="status-copy">{status}</p>
            <div className="button-row">
              {!connected ? (
                <button className="button primary" onClick={connect} disabled={connecting}>
                  {connecting ? "正在连接…" : "连接手套"}
                </button>
              ) : (
                <button className="button secondary" onClick={disconnect} disabled={recording}>
                  断开连接
                </button>
              )}
            </div>
            <dl className="device-details">
              <div><dt>帧格式</dt><dd>468 bytes</dd></div>
              <div><dt>数据类型</dt><dd>{dataType}</dd></div>
              <div><dt>校验错误</dt><dd>{checksumErrors}</dd></div>
            </dl>
          </section>

          <section className="metric-grid">
            <article><span>压力总值</span><strong>{summary.sum.toLocaleString()}</strong><small>ADC SUM</small></article>
            <article><span>峰值</span><strong>{summary.max}</strong><small>点位 {summary.maxPoint}</small></article>
            <article><span>活跃点</span><strong>{summary.active}</strong><small>阈值 ≥ {activeThreshold}</small></article>
            <article><span>平均值</span><strong>{summary.average.toFixed(2)}</strong><small>{frameTotal.toLocaleString()} 帧</small></article>
          </section>

          <section className={`control-card record-card ${recording ? "is-recording" : ""}`}>
            <div className="card-title-row">
              <div>
                <p className="section-kicker">记录</p>
                <h2>数据保存</h2>
              </div>
              {recording && <span className="record-indicator"><i /> REC</span>}
            </div>
            <div className="record-readout">
              <div><span>已记录</span><strong>{recordFrames.toLocaleString()}</strong><small>帧</small></div>
              <div><span>时长</span><strong>{recordSeconds.toFixed(1)}</strong><small>秒</small></div>
            </div>
            <div className="record-actions">
              {!recording ? (
                <button className="button record" onClick={startRecording} disabled={!connected}>开始记录</button>
              ) : (
                <button className="button stop" onClick={stopRecording}>停止并保存</button>
              )}
              <button className="button ghost" onClick={exportCurrentFrame} disabled={!connected || recording}>导出当前帧</button>
              <button className="button ghost" onClick={resetSession} disabled={recording}>清空会话</button>
            </div>
            <p className="save-note">记录格式为 CSV，包含时间戳、统计值和全部 460 个点位。Chrome / Edge 会直接持续写入所选文件。</p>
          </section>

        </aside>
      </section>
    </main>
  );
}
