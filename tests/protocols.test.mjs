import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../lib/glove-protocols.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const module = { exports: {} };
Function("exports", "module", compiled)(module.exports, module);
const { createGloveParser } = module.exports;

function crc16(payload) {
  let crc = 0;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc & 0xffff;
}

function huaweikeFrame(partId, rows, cols, data) {
  const payload = Uint8Array.from([partId, 0x01, rows, cols, ...data]);
  const crc = crc16(payload);
  return Uint8Array.from([
    0x3c, 0x3c, 0x02, 0x00, payload.length & 0xff, payload.length >>> 8,
    ...payload, crc & 0xff, crc >>> 8, 0x3e, 0x3e,
  ]);
}

test("parses a split Matrix 468-byte frame", () => {
  const frame = new Uint8Array(468);
  frame.set([0xa5, 0x5a, 0x01, 0xd2, 0x01, 0x70]);
  for (let index = 0; index < 460; index += 1) frame[6 + index] = index % 251;
  let sum = 0;
  for (let index = 0; index < 466; index += 1) sum = (sum + frame[index]) & 0xffff;
  frame[466] = sum & 0xff;
  frame[467] = sum >>> 8;

  const parser = createGloveParser("moxian");
  assert.equal(parser.push(frame.slice(0, 73)).updates.length, 0);
  const result = parser.push(frame.slice(73));
  assert.equal(result.checksumErrors, 0);
  assert.equal(result.updates.length, 1);
  assert.equal(result.updates[0].values.length, 460);
  assert.equal(result.updates[0].values[100], 100);
  assert.equal(result.updates[0].dataType, "0x70");
});

test("parses the Huaweike thumb example and restores row-major matrix order", () => {
  const example = Uint8Array.from([
    0x3c, 0x3c, 0x02, 0x00, 0x1c, 0x00, 0x11, 0x01, 0x06, 0x04,
    0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a,
    0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14,
    0x15, 0x16, 0x17, 0x18, 0x49, 0xfe, 0x3e, 0x3e,
  ]);
  const parser = createGloveParser("huaweike");
  const result = parser.push(example);
  assert.equal(result.checksumErrors, 0);
  assert.equal(result.updates.length, 1);
  assert.equal(result.updates[0].completeCycle, false);
  assert.deepEqual(Array.from(result.updates[0].values.slice(0, 8)), [1, 7, 13, 19, 2, 8, 14, 20]);
});

test("marks the Huaweike palm frame as a complete 360-point hand cycle", () => {
  const parser = createGloveParser("huaweike");
  const palm = huaweikeFrame(0x61, 16, 16, Array.from({ length: 256 }, (_, index) => index));
  const result = parser.push(palm);
  assert.equal(result.checksumErrors, 0);
  assert.equal(result.updates.length, 1);
  assert.equal(result.updates[0].completeCycle, true);
  assert.equal(result.updates[0].values.length, 360);
  assert.equal(result.updates[0].values[104], 0);
  assert.equal(result.updates[0].values[105], 16);
});
