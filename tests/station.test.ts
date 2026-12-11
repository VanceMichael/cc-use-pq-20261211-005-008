import assert from 'node:assert/strict';
import test from 'node:test';
import { packManifest, readManifest } from '../station/manifest.js';
import { verifyTape } from '../station/verify.js';
import { makeLot, tape } from './fixtures.js';

const manifest = {
  station: 'BAY-02',
  lot: 'PACK-03',
  plan: 'fresh',
  samples: [
    { massMg: 90_000, sugarMilli: 12_000, color: 3 },
    { massMg: 45_000, sugarMilli: 8_000, color: 1 },
  ],
};

function read(value: unknown) {
  return readManifest(Buffer.from(JSON.stringify(value)));
}

test('站点生成的两代分选带可在离线终端核验并得到同一封签', () => {
  const data = read(manifest);
  const legacy = packManifest(data, 1);
  const current = packManifest(data, 2);
  assert.equal(legacy.seal.digest, current.seal.digest);
  assert.notDeepEqual(legacy.tape, current.tape);
  const v1 = verifyTape(legacy.tape);
  const v2 = verifyTape(current.tape);
  assert.equal(v1.version, 1);
  assert.equal(v2.version, 2);
  assert.equal(v1.frameCount, 4);
  assert.deepEqual(v1.lot, v2.lot);
  assert.deepEqual(v1.lot.grades, {
    'fresh-premium': 1, 'fresh-standard': 0, processing: 1, reject: 0,
  });
});

test('清单中的结构、精度和范围错误保留可定位字段', () => {
  for (const [value, field] of [
    [{ ...manifest, station: '..' }, 'station'],
    [{ ...manifest, notes: '误加列' }, 'manifest'],
    [{ ...manifest, plan: 'pending' }, 'plan'],
    [{ ...manifest, samples: [] }, 'samples'],
    [{ ...manifest, samples: [{ ...manifest.samples[0], color: 6 }] }, 'samples[0]'],
    [{ ...manifest, samples: [{ ...manifest.samples[0], massMg: 0.01 }] }, 'samples[0].massMg'],
  ] as const) {
    assert.throws(() => read(value), { field });
  }
  assert.throws(() => readManifest(Buffer.from([255])), { field: 'manifest' });
  const fine = read({ ...manifest, samples: [{ ...manifest.samples[0], massMg: 90_001 }] });
  assert.throws(() => packManifest(fine, 1), { field: 'samples[0]' });
  assert.equal(verifyTape(packManifest(fine, 2).tape).lot.status, 'verified');
});

test('离线验带要求单批单版本且顺序完备，收件容错不适用', () => {
  const { open, samples, seal, records } = makeLot();
  const good = tape(records, 2);
  const begin = tape([open], 2);
  const options = [
    { bytes: tape(samples, 2), code: 'missing-open', position: 0 },
    { bytes: tape([open, samples[1]], 2), code: 'sequence', position: begin.length },
    { bytes: Buffer.concat([begin, tape(samples, 1)]), code: 'mixed-tape', position: begin.length },
    { bytes: Buffer.concat([Buffer.from([0]), good]), code: 'empty-segment', position: 0 },
    { bytes: Buffer.concat([good, Buffer.from([0])]), code: 'empty-segment', position: good.length },
    { bytes: Buffer.concat([good, begin]), code: 'extra-frame', position: good.length },
    { bytes: tape([open, ...samples]), code: 'missing-seal', position: tape([open, ...samples]).length },
    { bytes: good.subarray(0, -1), code: 'unterminated', position: good.length - tape([seal]).length },
  ];
  for (const { bytes, code, position } of options) {
    assert.throws(() => verifyTape(bytes), { code, position });
  }
  const falseSeal = tape([open, ...samples, { ...seal, digest: 'f'.repeat(64) }]);
  assert.throws(() => verifyTape(falseSeal), { code: 'seal-check' });
});
