export type GloveModel = "moxian" | "huaweike";

export type GlovePart = {
  id: number;
  name: string;
  rows: number;
  cols: number;
  offset: number;
};

export type GloveUpdate = {
  values: Uint8Array;
  completeCycle: boolean;
  dataType: string;
  partId?: number;
};

export type ParseResult = {
  updates: GloveUpdate[];
  checksumErrors: number;
};

export type GloveSpec = {
  label: string;
  shortLabel: string;
  pointCount: number;
  baudRate: number;
  arrayLabel: string;
  frameLabel: string;
  checksumLabel: string;
};

export const HUAWEIKE_PARTS: GlovePart[] = [
  { id: 0x11, name: "拇指", rows: 6, cols: 4, offset: 0 },
  { id: 0x21, name: "食指", rows: 5, cols: 4, offset: 24 },
  { id: 0x31, name: "中指", rows: 5, cols: 4, offset: 44 },
  { id: 0x41, name: "无名指", rows: 5, cols: 4, offset: 64 },
  { id: 0x51, name: "小指", rows: 5, cols: 4, offset: 84 },
  { id: 0x61, name: "手掌", rows: 16, cols: 16, offset: 104 },
];

export const GLOVE_SPECS: Record<GloveModel, GloveSpec> = {
  moxian: {
    label: "墨现触觉数采手套",
    shortLabel: "墨现",
    pointCount: 460,
    baudRate: 115200,
    arrayLabel: "23 × 20 传感阵列 · 460 点",
    frameLabel: "468 bytes",
    checksumLabel: "SUM16",
  },
  huaweike: {
    label: "华威科触觉手套",
    shortLabel: "华威科",
    pointCount: 360,
    baudRate: 921600,
    arrayLabel: "6 部位矩阵 · 360 点",
    frameLabel: "34–270 bytes",
    checksumLabel: "CRC16/A001",
  },
};

export interface GloveStreamParser {
  push(chunk: Uint8Array): ParseResult;
}

function appendBytes(left: Uint8Array, right: Uint8Array) {
  const merged = new Uint8Array(left.length + right.length);
  merged.set(left);
  merged.set(right, left.length);
  return merged;
}

function crc16A001(payload: Uint8Array) {
  let crc = 0;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
  }
  return crc & 0xffff;
}

class MoxianParser implements GloveStreamParser {
  private pending = new Uint8Array(0);

  push(chunk: Uint8Array): ParseResult {
    this.pending = appendBytes(this.pending, chunk);
    const updates: GloveUpdate[] = [];
    let checksumErrors = 0;
    let offset = 0;

    while (this.pending.length - offset >= 2) {
      while (
        offset < this.pending.length - 1 &&
        !(this.pending[offset] === 0xa5 && this.pending[offset + 1] === 0x5a)
      ) {
        offset += 1;
      }
      if (this.pending.length - offset < 468) break;

      const length = this.pending[offset + 3] | (this.pending[offset + 4] << 8);
      if (this.pending[offset + 2] !== 0x01 || length !== 466) {
        offset += 2;
        continue;
      }

      const frame = this.pending.slice(offset, offset + 468);
      let checksum = 0;
      for (let index = 0; index < 466; index += 1) checksum = (checksum + frame[index]) & 0xffff;
      const received = frame[466] | (frame[467] << 8);
      if (checksum !== received) {
        checksumErrors += 1;
        offset += 2;
        continue;
      }

      updates.push({
        values: frame.slice(6, 466),
        completeCycle: true,
        dataType: `0x${frame[5].toString(16).padStart(2, "0").toUpperCase()}`,
      });
      offset += 468;
    }

    this.pending = this.pending.slice(offset);
    return { updates, checksumErrors };
  }
}

class HuaweikeParser implements GloveStreamParser {
  private pending = new Uint8Array(0);
  private hand = new Uint8Array(GLOVE_SPECS.huaweike.pointCount);

  push(chunk: Uint8Array): ParseResult {
    this.pending = appendBytes(this.pending, chunk);
    const updates: GloveUpdate[] = [];
    let checksumErrors = 0;
    let offset = 0;

    while (this.pending.length - offset >= 2) {
      while (
        offset < this.pending.length - 1 &&
        !(this.pending[offset] === 0x3c && this.pending[offset + 1] === 0x3c)
      ) {
        offset += 1;
      }
      if (this.pending.length - offset < 10) break;

      const payloadLength = this.pending[offset + 4] | (this.pending[offset + 5] << 8);
      if (payloadLength < 4 || payloadLength > 260) {
        offset += 2;
        continue;
      }
      const frameLength = payloadLength + 10;
      if (this.pending.length - offset < frameLength) break;

      const tailIndex = offset + frameLength - 2;
      if (this.pending[tailIndex] !== 0x3e || this.pending[tailIndex + 1] !== 0x3e) {
        offset += 2;
        continue;
      }

      const payloadStart = offset + 6;
      const payload = this.pending.slice(payloadStart, payloadStart + payloadLength);
      const crcIndex = payloadStart + payloadLength;
      const receivedCrc = this.pending[crcIndex] | (this.pending[crcIndex + 1] << 8);
      if (crc16A001(payload) !== receivedCrc) {
        checksumErrors += 1;
        offset += frameLength;
        continue;
      }

      const channel = this.pending[offset + 2];
      const partId = payload[0];
      const rows = payload[2];
      const cols = payload[3];
      const part = HUAWEIKE_PARTS.find((candidate) => candidate.id === partId);
      if (
        channel === 0x02 &&
        payload[1] === 0x01 &&
        payloadLength === 4 + rows * cols &&
        part &&
        part.rows === rows &&
        part.cols === cols
      ) {
        const nextHand = this.hand.slice();
        for (let x = 0; x < cols; x += 1) {
          for (let y = 0; y < rows; y += 1) {
            nextHand[part.offset + y * cols + x] = payload[4 + x * rows + y];
          }
        }
        this.hand = nextHand;
        updates.push({
          values: nextHand,
          completeCycle: partId === 0x61,
          dataType: "CH 0x02",
          partId,
        });
      }
      offset += frameLength;
    }

    this.pending = this.pending.slice(offset);
    return { updates, checksumErrors };
  }
}

export function createGloveParser(model: GloveModel): GloveStreamParser {
  return model === "moxian" ? new MoxianParser() : new HuaweikeParser();
}
