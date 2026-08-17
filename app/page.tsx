"use client";

import { useEffect, useRef, useState } from "react";
import {
  createGloveParser,
  GLOVE_SPECS,
  HUAWEIKE_PARTS,
  type GloveModel,
  type GloveUpdate,
} from "../lib/glove-protocols";

type SerialPortInfo = { usbVendorId?: number; usbProductId?: number };
type SerialReader = ReadableStreamDefaultReader<Uint8Array>;
type SerialPortLike = {
  readable: ReadableStream<Uint8Array> | null;
  open(options: { baudRate: number; bufferSize?: number }): Promise<void>;
  setSignals?(signals: {
    dataTerminalReady?: boolean;
    requestToSend?: boolean;
  }): Promise<void>;
  close(): Promise<void>;
  getInfo(): SerialPortInfo;
};
type SerialApi = {
  requestPort(options?: {
    filters?: Array<{ usbVendorId: number; usbProductId?: number }>;
  }): Promise<SerialPortLike>;
};
type SaveHandle = { createWritable(): Promise<FileSystemWritableFileStream> };

declare global {
  interface Navigator { serial?: SerialApi }
  interface Window {
    showSaveFilePicker?: (options: {
      suggestedName: string;
      types: Array<{ description: string; accept: Record<string, string[]> }>;
    }) => Promise<SaveHandle>;
  }
}

function emptyValues(model: GloveModel) {
  return new Uint8Array(GLOVE_SPECS[model].pointCount);
}

function csvHeader(pointCount: number) {
  return [
    "model",
    "host_time_iso",
    "elapsed_ms",
    "frame",
    "sum",
    "max",
    "max_point",
    ...Array.from({ length: pointCount }, (_, index) => `p${String(index).padStart(3, "0")}`),
  ].join(",") + "\n";
}

function fileStamp() {
  const date = new Date();
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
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
  const ratio = Math.min(1, value / Math.max(1, ceiling));
  if (ratio < 0.02) return "rgb(229 234 238)";
  if (ratio < 0.45) {
    const progress = ratio / 0.45;
    return `rgb(${Math.round(32 - progress * 25)} ${Math.round(91 + progress * 116)} ${Math.round(135 + progress * 43)})`;
  }
  const progress = (ratio - 0.45) / 0.55;
  return `rgb(${Math.round(7 + progress * 244)} ${Math.round(207 - progress * 55)} ${Math.round(178 - progress * 126)})`;
}

function runningOnLinux() {
  return typeof navigator !== "undefined" && /Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent);
}

function serialErrorMessage(error: unknown, prefix: string) {
  const message = error instanceof Error ? error.message : "未知错误";
  if (runningOnLinux()) {
    return `${prefix}：${message}。请确认当前用户属于 dialout 组，并具有该串口的 udev 访问权限。`;
  }
  return `${prefix}：${message}`;
}

const BRIDGE_URL = "ws://127.0.0.1:8765";

// Firefox 等浏览器没有 Web Serial API，改走本地串口桥
// （scripts/glove-ws-bridge.py），把 WebSocket 包装成 SerialPortLike。
function createBridgePort(): SerialPortLike {
  let socket: WebSocket | null = null;
  let stream: ReadableStream<Uint8Array> | null = null;
  return {
    get readable() {
      return stream;
    },
    async open() {
      const ws = new WebSocket(BRIDGE_URL);
      ws.binaryType = "arraybuffer";
      socket = ws;
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () =>
          reject(new Error(`无法连接本地串口桥 ${BRIDGE_URL}，请先运行 scripts/glove-ws-bridge.py`));
      });
      stream = new ReadableStream<Uint8Array>({
        start(controller) {
          ws.onmessage = (event) => {
            if (typeof event.data === "string") {
              try {
                const info = JSON.parse(event.data) as { error?: string };
                if (info.error) controller.error(new Error(info.error));
              } catch {
                // ignore non-JSON text frames
              }
              return;
            }
            controller.enqueue(new Uint8Array(event.data as ArrayBuffer));
          };
          ws.onclose = () => {
            try {
              controller.close();
            } catch {
              // stream may already be errored or closed
            }
          };
        },
        cancel() {
          ws.close();
        },
      });
    },
    async close() {
      socket?.close();
      socket = null;
      stream = null;
    },
    getInfo() {
      return { usbVendorId: 0x0483, usbProductId: 0x5739 };
    },
  };
}

export default function Home() {
  const [gloveModel, setGloveModel] = useState<GloveModel>("moxian");
  const [values, setValues] = useState(() => emptyValues("moxian"));
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [recording, setRecording] = useState(false);
  const [status, setStatus] = useState("墨现触觉数采手套 · 等待连接");
  const [fps, setFps] = useState(0);
  const [frameTotal, setFrameTotal] = useState(0);
  const [checksumErrors, setChecksumErrors] = useState(0);
  const [receivedBytes, setReceivedBytes] = useState(0);
  const [dataType, setDataType] = useState("--");
  const [recordFrames, setRecordFrames] = useState(0);
  const [recordSeconds, setRecordSeconds] = useState(0);
  const [scaleMax, setScaleMax] = useState(64);
  const [showNumbers, setShowNumbers] = useState(true);
  const [activeThreshold, setActiveThreshold] = useState(5);

  const portRef = useRef<SerialPortLike | null>(null);
  const readerRef = useRef<SerialReader | null>(null);
  const keepReadingRef = useRef(false);
  const latestValuesRef = useRef(emptyValues("moxian"));
  const lastUiRef = useRef(0);
  const rateStartRef = useRef(0);
  const rateFramesRef = useRef(0);
  const totalFramesRef = useRef(0);
  const checksumErrorsRef = useRef(0);
  const receivedBytesRef = useRef(0);
  const lastByteUiRef = useRef(0);

  const recordingRef = useRef(false);
  const recordStartRef = useRef(0);
  const recordFramesRef = useRef(0);
  const rowQueueRef = useRef<string[]>([]);
  const memoryChunksRef = useRef<string[]>([]);
  const writerRef = useRef<FileSystemWritableFileStream | null>(null);
  const writeChainRef = useRef<Promise<void>>(Promise.resolve());

  const spec = GLOVE_SPECS[gloveModel];
  const summary = (() => {
    let sum = 0;
    let max = 0;
    let maxPoint = 0;
    let active = 0;
    values.forEach((value, point) => {
      sum += value;
      if (value > max) { max = value; maxPoint = point; }
      if (value >= activeThreshold) active += 1;
    });
    return { sum, max, maxPoint, active, average: values.length ? sum / values.length : 0 };
  })();

  function queueWrite(chunk: string) {
    const writer = writerRef.current;
    if (writer) {
      writeChainRef.current = writeChainRef.current.then(async () => { await writer.write(chunk); });
    } else {
      memoryChunksRef.current.push(chunk);
    }
  }

  function flushRows() {
    if (rowQueueRef.current.length) queueWrite(rowQueueRef.current.splice(0).join(""));
  }

  function recordSnapshot(sensors: Uint8Array, now: number) {
    let sum = 0;
    let max = 0;
    let maxPoint = 0;
    sensors.forEach((value, point) => {
      sum += value;
      if (value > max) { max = value; maxPoint = point; }
    });
    recordFramesRef.current += 1;
    const elapsed = now - recordStartRef.current;
    rowQueueRef.current.push(
      `${gloveModel},${new Date().toISOString()},${elapsed.toFixed(3)},${recordFramesRef.current},${sum},${max},${maxPoint},${Array.from(sensors).join(",")}\n`,
    );
    if (rowQueueRef.current.length >= 100) flushRows();
    if (recordFramesRef.current % 20 === 0) {
      setRecordFrames(recordFramesRef.current);
      setRecordSeconds(elapsed / 1000);
    }
  }

  function acceptUpdate(update: GloveUpdate) {
    const now = performance.now();
    latestValuesRef.current = update.values;

    if (update.completeCycle) {
      totalFramesRef.current += 1;
      rateFramesRef.current += 1;
      if (!rateStartRef.current) rateStartRef.current = now;
      const windowMs = now - rateStartRef.current;
      if (windowMs >= 500) {
        setFps((rateFramesRef.current * 1000) / windowMs);
        rateFramesRef.current = 0;
        rateStartRef.current = now;
      }
      if (recordingRef.current) recordSnapshot(update.values, now);
    }

    if (update.completeCycle || now - lastUiRef.current >= 32) {
      lastUiRef.current = now;
      setValues(update.values);
      setFrameTotal(totalFramesRef.current);
      setDataType(update.dataType);
    }
  }

  async function readLoop(port: SerialPortLike, model: GloveModel) {
    if (!port.readable) throw new Error("设备没有可读数据流");
    const parser = createGloveParser(model);
    const reader = port.readable.getReader();
    readerRef.current = reader;
    try {
      while (keepReadingRef.current) {
        const { value, done } = await reader.read();
        if (done || !value) break;
        const previousBytes = receivedBytesRef.current;
        receivedBytesRef.current += value.byteLength;
        const byteNow = performance.now();
        if (previousBytes === 0) {
          setStatus(`${GLOVE_SPECS[model].label}已连接 · 正在接收数据`);
        }
        if (previousBytes === 0 || byteNow - lastByteUiRef.current >= 200) {
          lastByteUiRef.current = byteNow;
          setReceivedBytes(receivedBytesRef.current);
        }
        const result = parser.push(value);
        if (result.checksumErrors) {
          checksumErrorsRef.current += result.checksumErrors;
          setChecksumErrors(checksumErrorsRef.current);
        }
        result.updates.forEach(acceptUpdate);
      }
    } finally {
      reader.releaseLock();
      readerRef.current = null;
    }
  }

  function chooseModel(model: GloveModel) {
    if (connected || recording || model === gloveModel) return;
    const blank = emptyValues(model);
    setGloveModel(model);
    setValues(blank);
    latestValuesRef.current = blank;
    totalFramesRef.current = 0;
    checksumErrorsRef.current = 0;
    receivedBytesRef.current = 0;
    setFrameTotal(0);
    setChecksumErrors(0);
    setReceivedBytes(0);
    setDataType("--");
    setFps(0);
    setRecordFrames(0);
    setRecordSeconds(0);
    setStatus(`${GLOVE_SPECS[model].label} · 等待连接`);
  }

  async function connect() {
    // snap 版 Firefox 即使实现了 navigator.serial 也被沙箱挡住看不到设备，
    // 因此 Firefox 一律直接走本地串口桥。
    const isFirefox = typeof navigator !== "undefined" && /Firefox/i.test(navigator.userAgent);
    let useBridge = !navigator.serial || isFirefox;
    setConnecting(true);
    setStatus(useBridge ? `使用本地串口桥连接${spec.shortLabel}…` : `正在选择${spec.shortLabel}设备…`);
    try {
      let port: SerialPortLike;
      if (useBridge) {
        port = createBridgePort();
      } else {
        const requestOptions = gloveModel === "moxian"
          ? {
              filters: [
                { usbVendorId: 0x0483, usbProductId: 0x5739 },
                { usbVendorId: 0x0483, usbProductId: 0x5740 },
              ],
            }
          : undefined;
        try {
          port = await navigator.serial!.requestPort(requestOptions);
        } catch (pickError: unknown) {
          // 选择器里没有设备或被取消时，回退到本地串口桥再试一次。
          if (!(pickError instanceof DOMException && pickError.name === "NotFoundError")) throw pickError;
          useBridge = true;
          setStatus(`选择器中无可用设备，改用本地串口桥连接${spec.shortLabel}…`);
          port = createBridgePort();
        }
      }
      await port.open({ baudRate: spec.baudRate, bufferSize: 1024 * 1024 });
      if (port.setSignals) {
        try {
          await port.setSignals({ dataTerminalReady: true, requestToSend: true });
        } catch {
          // Some USB CDC implementations do not expose modem control signals.
        }
      }
      portRef.current = port;
      keepReadingRef.current = true;
      receivedBytesRef.current = 0;
      lastByteUiRef.current = 0;
      setReceivedBytes(0);
      rateStartRef.current = performance.now();
      rateFramesRef.current = 0;
      setConnected(true);
      window.setTimeout(() => {
        if (portRef.current === port && keepReadingRef.current && receivedBytesRef.current === 0) {
          setStatus(`${spec.label}已连接 · 尚未收到原始字节，请确认手套已上电并使用数据线`);
        }
      }, 1800);
      setStatus(`${spec.label}已连接 · ${runningOnLinux() ? "Linux / " : ""}${useBridge ? "WS 串口桥" : "USB Serial"}`);
      void readLoop(port, gloveModel).catch((error: unknown) => {
        if (keepReadingRef.current) setStatus(serialErrorMessage(error, "读取中断"));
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
    setStatus(`${spec.label}已断开`);
  }

  async function startRecording() {
    if (!connected || recordingRef.current) return;
    const name = `tactile-${gloveModel}-${fileStamp()}.csv`;
    try {
      memoryChunksRef.current = [];
      rowQueueRef.current = [];
      writeChainRef.current = Promise.resolve();
      const header = csvHeader(spec.pointCount);
      if (window.showSaveFilePicker) {
        const handle = await window.showSaveFilePicker({
          suggestedName: name,
          types: [{ description: "CSV 压力数据", accept: { "text/csv": [".csv"] } }],
        });
        writerRef.current = await handle.createWritable();
        await writerRef.current.write(header);
      } else {
        memoryChunksRef.current = [header];
      }
      recordFramesRef.current = 0;
      recordStartRef.current = performance.now();
      recordingRef.current = true;
      setRecordFrames(0);
      setRecordSeconds(0);
      setRecording(true);
      setStatus(`正在记录${spec.shortLabel}压力数据`);
    } catch (error: unknown) {
      if (error instanceof Error && error.name !== "AbortError") setStatus(`无法开始记录：${error.message}`);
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
        downloadText(memoryChunksRef.current.join(""), `tactile-${gloveModel}-${fileStamp()}.csv`);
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
      if (value > max) { max = value; maxPoint = point; }
    });
    const row = `${gloveModel},${new Date().toISOString()},0,1,${sum},${max},${maxPoint},${Array.from(latestValuesRef.current).join(",")}\n`;
    downloadText(csvHeader(spec.pointCount) + row, `tactile-${gloveModel}-frame-${fileStamp()}.csv`);
    setStatus("当前帧已导出");
  }

  function resetSession() {
    const blank = emptyValues(gloveModel);
    totalFramesRef.current = 0;
    checksumErrorsRef.current = 0;
    receivedBytesRef.current = 0;
    setFrameTotal(0);
    setChecksumErrors(0);
    setReceivedBytes(0);
    setRecordFrames(0);
    setRecordSeconds(0);
    setValues(blank);
    latestValuesRef.current = blank;
    setStatus(connected ? "会话计数已清零，手套保持连接" : "会话数据已清空");
  }

  useEffect(() => {
    return () => {
      keepReadingRef.current = false;
      void readerRef.current?.cancel();
    };
  }, []);

  const renderPressureCell = (point: number, value: number, compact = false) => {
    const isActive = value >= activeThreshold;
    return (
      <div
        className={`heat-cell ${compact ? "compact" : ""} ${isActive ? "active" : "inactive"}`}
        key={point}
        style={{ backgroundColor: isActive ? heatColor(value, scaleMax) : "transparent" }}
        title={isActive ? `点位 ${point} · ADC ${value}` : `点位 ${point} · 未达到阈值`}
      >
        {showNumbers && isActive && <span>{value}</span>}
      </div>
    );
  };

  const moxianPoints = Array.from({ length: GLOVE_SPECS.moxian.pointCount }, (_, displayIndex) => {
    const displayRow = Math.floor(displayIndex / 20);
    const column = displayIndex % 20;
    const point = (22 - displayRow) * 20 + column;
    return { point, value: values[point] ?? 0 };
  });

  return (
    <main className="app-shell">
      <header className="topbar">
        <div className="brand-block">
          <div className="brand-mark">TG</div>
          <div>
            <p className="eyebrow">TACTILE GLOVE PLATFORM <span className="version-chip">v0.2.1</span></p>
            <h1>触觉手套采集平台</h1>
          </div>
        </div>
        <div className={`connection-pill ${connected ? "online" : ""}`}>
          <span className="status-dot" />
          {connected ? `${fps.toFixed(1)} Hz · ${spec.shortLabel}` : `${spec.shortLabel} · 设备离线`}
        </div>
      </header>

      <section className="workspace">
        <div className="visual-panel">
          <div className="panel-heading">
            <div>
              <p className="section-kicker">实时压力场 · {spec.shortLabel}</p>
              <h2>{spec.arrayLabel}</h2>
            </div>
            <div className="view-options">
              <label className="threshold-control">
                <span>活跃点阈值</span>
                <input type="range" min="1" max="255" value={activeThreshold} onChange={(event) => {
                  const threshold = Number(event.target.value);
                  setActiveThreshold(threshold);
                  if (threshold > scaleMax) setScaleMax(threshold);
                }} />
                <output>{activeThreshold}</output>
              </label>
              <label className="toggle-label">
                <input type="checkbox" checked={showNumbers} onChange={(event) => setShowNumbers(event.target.checked)} />
                显示数值
              </label>
              <label className="scale-control">
                色阶上限
                <input type="range" min="8" max="255" value={scaleMax} onChange={(event) => setScaleMax(Number(event.target.value))} />
                <output>{scaleMax}</output>
              </label>
            </div>
          </div>

          {gloveModel === "moxian" ? (
            <>
              <div className="finger-legend" aria-hidden="true">
                <span>小指</span><span>无名指</span><span>中指</span><span>食指</span><span>拇指</span>
              </div>
              <div className="heatmap-wrap">
                <div className="row-axis"><span>440</span><span>掌心 / 手指点位</span><span>0</span></div>
                <div className="heatmap" aria-label="墨现压力传感器热力图">
                  {moxianPoints.map(({ point, value }) => renderPressureCell(point, value))}
                </div>
              </div>
            </>
          ) : (
            <div className="huaweike-layout" aria-label="华威科六部位压力热力图">
              {HUAWEIKE_PARTS.map((part) => (
                <section className={`part-card ${part.id === 0x61 ? "palm" : "finger"}`} key={part.id}>
                  <header><strong>{part.name}</strong><span>{part.rows} × {part.cols}</span></header>
                  <div className="part-heatmap" style={{ gridTemplateColumns: `repeat(${part.cols}, minmax(0, 1fr))` }}>
                    {Array.from({ length: part.rows * part.cols }, (_, localPoint) => {
                      const point = part.offset + localPoint;
                      return renderPressureCell(point, values[point] ?? 0, true);
                    })}
                  </div>
                </section>
              ))}
            </div>
          )}

          <div className="color-key">
            <span>{activeThreshold}</span><div className="gradient" /><span>{scaleMax}+</span><small>ADC 原始值</small>
          </div>
        </div>

        <aside className="control-panel">
          <section className="control-card device-card">
            <div className="card-title-row">
              <div><p className="section-kicker">设备</p><h2>型号与连接</h2></div>
              <span className={`mini-state ${connected ? "online" : ""}`}>{connected ? "ONLINE" : "OFFLINE"}</span>
            </div>
            <div className="model-selector" role="radiogroup" aria-label="选择手套型号">
              {(["moxian", "huaweike"] as GloveModel[]).map((model) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={gloveModel === model}
                  className={gloveModel === model ? "selected" : ""}
                  disabled={connected || recording}
                  onClick={() => chooseModel(model)}
                  key={model}
                >
                  <strong>{GLOVE_SPECS[model].shortLabel}</strong>
                  <small>{GLOVE_SPECS[model].pointCount} 点</small>
                </button>
              ))}
            </div>
            <p className="status-copy">{status}</p>
            {gloveModel === "huaweike" && !connected && <p className="model-hint">华威科未提供固定 USB VID/PID，请在系统弹窗中选择手套对应串口。</p>}
            <div className="button-row">
              {!connected ? (
                <button className="button primary" onClick={connect} disabled={connecting}>{connecting ? "正在连接…" : `连接${spec.shortLabel}手套`}</button>
              ) : (
                <button className="button secondary" onClick={disconnect} disabled={recording}>断开连接</button>
              )}
            </div>
            <dl className="device-details">
              <div><dt>帧长度</dt><dd>{spec.frameLabel}</dd></div>
              <div><dt>数据类型</dt><dd>{dataType}</dd></div>
              <div><dt>校验 / 错误</dt><dd>{spec.checksumLabel} · {checksumErrors}</dd></div>
              <div><dt>原始接收</dt><dd>{receivedBytes.toLocaleString()} B</dd></div>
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
              <div><p className="section-kicker">记录 · {spec.shortLabel}</p><h2>数据保存</h2></div>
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
            <p className="save-note">CSV 包含型号、时间戳、统计值和当前型号的全部压力点。华威科在每轮六部位数据收齐后写入一帧。</p>
          </section>
        </aside>
      </section>
    </main>
  );
}
