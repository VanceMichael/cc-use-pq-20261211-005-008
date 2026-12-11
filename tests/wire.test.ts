import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { encodeFrame, decodeSegment, MAX_SEGMENT, TapeDecoder } from '../wire/framing.js';
import {
  assertRecord,
  isIdentifier,
  MAX_COLOR,
  MAX_MASS,
  MAX_SAMPLES,
  MAX_SUGAR,
  RecordError,
  type OpenRecord,
  type Version,
} from '../wire/record.js';
import { makeLot, scan, tape } from './fixtures.js';

const goldenOpen: OpenRecord = {
  station: 'A',
  lot: 'B',
  kind: 'open',
  seq: 0,
  plan: 'fresh',
  expected: 1,
};

function withCrc(bytes: number[]): Buffer {
  const data = Buffer.from(bytes);
  const check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(data));
  const packed = Buffer.concat([data, check]);
  const escaped = [];
  for (const byte of packed) {
    escaped.push(...(byte === 0 ? [255, 1] : byte === 255 ? [255, 2] : [byte]));
  }
  return Buffer.from(escaped);
}

test('旧版开批帧逐字节符合协议，CRC 独立核对', () => {
  const encoded = encodeFrame(goldenOpen, 1);
  assert.equal(encoded.toString('hex'), 'c70101ff01ff010101414201ff01013ec520f100');
  assert.deepEqual(decodeSegment(encoded.subarray(0, -1)), {
    version: 1,
    record: goldenOpen,
  });
  const header = [0xc7, 1, 1, 0, 0, 1, 1, 65, 66];
  assert.deepEqual(withCrc([...header, 1, 0, 1]), encoded.subarray(0, -1));
});

test('两个协议版本归一化到同一批次和相同测量单位', () => {
  const lot = makeLot();
  for (const version of [1, 2] as const) {
    const frames = lot.records.map(record => encodeFrame(record, version));
    const outcomes = scan(Buffer.concat(frames), 1);
    assert.equal(outcomes.length, frames.length);
    let start = 0;
    for (const [index, frame] of frames.entries()) {
      const end = start + frame.length;
      assert.deepEqual(outcomes[index], {
        status: 'valid',
        start,
        end,
        version,
        record: lot.records[index],
      });
      start = end;
    }
  }
});

test('精度无损转换覆盖旧版最大值及新版最小刻度', () => {
  const record = { ...makeLot().samples[0], massMg: MAX_MASS, sugarMilli: MAX_SUGAR, color: MAX_COLOR };
  assert.equal(decodeSegment(encodeFrame(record, 1).subarray(0, -1)).record.kind, 'sample');
  assert.deepEqual(decodeSegment(encodeFrame(record, 1).subarray(0, -1)).record, record);
  const fine = { ...record, massMg: 1, sugarMilli: 0, color: 0 };
  assert.deepEqual(decodeSegment(encodeFrame(fine, 2).subarray(0, -1)).record, fine);
  assert.throws(() => encodeFrame(fine, 1), { code: 'precision-loss' });
  assert.throws(() => encodeFrame({ ...record, sugarMilli: 12_001 }, 1), { code: 'precision-loss' });
  assert.throws(() => encodeFrame(record, 3 as Version), { code: 'version' });
});

test('零与转义字节跨块，空分隔符保持物理偏移', () => {
  const seal = { ...makeLot().seal, digest: '00ff'.repeat(16) };
  const a = encodeFrame(goldenOpen, 2);
  const b = encodeFrame(seal, 2);
  assert.equal(b.includes(Buffer.from([255, 2])), true);
  const input = Buffer.concat([Buffer.from([0, 0]), a, Buffer.from([0]), b]);
  for (const size of [1, 2, 3, 7, input.length]) {
    const outcomes = scan(input, size);
    assert.deepEqual(outcomes, [
      { status: 'valid', start: 2, end: a.length + 2, version: 2, record: goldenOpen },
      { status: 'valid', start: a.length + 3, end: input.length, version: 2, record: seal },
    ]);
  }
});

test('坏帧直到下一分隔符隔离，后续正常帧精确保留', () => {
  const first = encodeFrame(goldenOpen, 1);
  const damaged = Buffer.from(first);
  damaged[2] = 2;
  const illegalEscape = Buffer.from([255, 7, 0]);
  const long = Buffer.concat([Buffer.alloc(MAX_SEGMENT + 17, 1), Buffer.from([0])]);
  const last = Buffer.from([8, 9, 255]);
  const input = Buffer.concat([damaged, illegalEscape, long, first, last]);
  const events = scan(input, 5);
  const longStart = damaged.length + illegalEscape.length;
  const goodStart = longStart + long.length;
  assert.deepEqual(events, [
    { status: 'invalid', code: 'checksum', start: 0, end: damaged.length },
    { status: 'invalid', code: 'escape', start: damaged.length, end: longStart },
    { status: 'invalid', code: 'oversized', start: longStart, end: goodStart },
    { status: 'valid', version: 1, record: goldenOpen, start: goodStart, end: goodStart + first.length },
    { status: 'invalid', code: 'unterminated', start: goodStart + first.length, end: input.length },
  ]);
});

test('校验和正确仍会筛掉协议不支持的帧及非法字段', () => {
  const header = [0xc7, 1, 1, 0, 0, 1, 1, 65, 66];
  const cases: { bytes: number[]; code: string }[] = [
    { bytes: [1, ...header.slice(1), 1, 0, 1], code: 'marker' },
    { bytes: [0xc7, 3, ...header.slice(2), 1, 0, 1], code: 'version' },
    { bytes: [0xc7, 1, 99, ...header.slice(3), 1, 0, 1], code: 'record-kind' },
    { bytes: [...header, 1, 0], code: 'body-length' },
    { bytes: [...header, 7, 0, 1], code: 'plan' },
    { bytes: [...header, 1, 0, 0], code: 'open-count' },
    { bytes: [...header.slice(0, 7), 193, 66, 1, 0, 1], code: 'identifier' },
    { bytes: [...header.slice(0, 5), 25, ...header.slice(6), 1, 0, 1], code: 'identifier-length' },
    { bytes: [...header.slice(0, 3), 0, 1, ...header.slice(5), 1, 0, 1], code: 'open-count' },
  ];
  for (const { bytes, code } of cases) {
    assert.throws(() => decodeSegment(withCrc(bytes)), { code });
  }
});

test('槽位、编号和物理范围拒绝边界外的记录', () => {
  const lot = makeLot();
  assert.equal(isIdentifier('LINE-2_A'), true);
  assert.equal(isIdentifier('A'.repeat(24)), true);
  for (const invalid of ['', 'a', 'A/B', 'A\n', 'A'.repeat(25), '-A']) {
    assert.equal(isIdentifier(invalid), false, invalid);
  }
  assert.throws(() => assertRecord({ ...lot.open, expected: MAX_SAMPLES + 1 }), { code: 'open-count' });
  assert.throws(() => assertRecord({ ...lot.samples[0], seq: 0 }), { code: 'sample-sequence' });
  assert.throws(() => assertRecord({ ...lot.samples[0], massMg: MAX_MASS + 1 }), { code: 'sample-range' });
  assert.throws(() => assertRecord({ ...lot.samples[0], sugarMilli: -1 }), { code: 'sample-range' });
  assert.throws(() => assertRecord({ ...lot.samples[0], color: 1.5 }), { code: 'sample-range' });
  assert.throws(() => assertRecord({ ...lot.seal, count: 2 }), { code: 'seal-count' });
  assert.throws(() => assertRecord({ ...lot.seal, digest: 'g'.repeat(64) }), { code: 'seal-digest' });
});

test('EOF 后禁止再次写入或结尾，正常上传的每一个切点等价', () => {
  const input = tape(makeLot().records);
  const expected = scan(input);
  for (let cut = 0; cut <= input.length; cut++) {
    const scanner = new TapeDecoder();
    assert.deepEqual([
      ...scanner.write(input.subarray(0, cut)),
      ...scanner.write(input.subarray(cut)),
    ], expected);
    assert.equal(scanner.finish(), undefined);
    assert.throws(() => [...scanner.write(Buffer.from([0]))], /已结束/);
    assert.throws(() => scanner.finish(), /已结束/);
  }
  assert.deepEqual(scan(Buffer.from([1, 0])), [
    { status: 'invalid', code: 'short-frame', start: 0, end: 2 },
  ]);
  assert.deepEqual(scan(Buffer.alloc(MAX_SEGMENT + 1, 3)), [
    { status: 'invalid', code: 'oversized', start: 0, end: MAX_SEGMENT + 1 },
  ]);
  assert.throws(() => decodeSegment(Buffer.from([0])), RecordError);
});
