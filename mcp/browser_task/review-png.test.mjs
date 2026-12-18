import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { maskReviewPng } from './review-png.mjs';

function chunk(type, bytes = Buffer.alloc(0)) {
  const data = Buffer.concat([Buffer.from(type), bytes]);
  const size = Buffer.alloc(4), crc = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  crc.writeUInt32BE(crc32(data));
  return Buffer.concat([size, data, crc]);
}

function png(raw, { width = 6, height = 5, color = 6, interlace = 0, depth = 8, extra, tail } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([depth, color, 0, 0, interlace], 8);
  const data = Buffer.concat([deflateSync(raw), tail || Buffer.alloc(0)]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    extra || chunk('tEXt', Buffer.from('Comment\0private')), chunk('IDAT', data.subarray(0, 5)),
    chunk('IDAT', data.subarray(5)), chunk('IEND')]);
}

function fixture(channels) {
  const stride = 6 * channels;
  const rows = Array.from({ length: 5 }, (_, y) =>
    Buffer.from(Array.from({ length: stride }, (_, x) => (17 + 67 * y + 39 * x + 7 * x * y) & 255)));
  const raw = [];
  for (const [filter, row] of rows.entries()) {
    raw.push(filter);
    for (const [i, value] of row.entries()) {
      const a = row[i - channels] ?? 0;
      const b = rows[filter - 1]?.[i] ?? 0;
      const c = rows[filter - 1]?.[i - channels] ?? 0;
      const p = a + b - c;
      const paeth = [a, b, c].sort((u, v) => Math.abs(p - u) - Math.abs(p - v))[0];
      raw.push(value - [0, a, b, Math.floor((a + b) / 2), paeth][filter]);
    }
  }
  return { rows, input: png(Buffer.from(raw), { color: channels === 3 ? 2 : 6 }) };
}

function unpack(output, width, height) {
  assert.equal(output.readUInt32BE(16), width);
  assert.equal(output.readUInt32BE(20), height);
  assert.equal(output.toString('ascii', 37, 41), 'IDAT');
  const data = output.subarray(41, 41 + output.readUInt32BE(33));
  assert.equal(output.length, 57 + data.length);
  assert.equal(output.includes(Buffer.from('private')), false);
  // Read back all chunk CRCs and verify the no-op identity contract.
  assert.equal(maskReviewPng(output, { width, height }), output);
  return inflateSync(data);
}

for (const channels of [3, 4]) {
  test('reconstructs filters 0–4 and masks only requested pixels, channels=' + channels, () => {
    const { rows, input } = fixture(channels);
    const before = Buffer.from(input);
    const output = maskReviewPng(input, { width: 3, height: 5, masks: [
      { x: 0.75, y: 1.5, width: 1, height: 1.6 },
      { x: -0.5, y: 4, width: 1, height: 3 },
      { x: 400, y: 100, width: 10, height: 10 },
    ] });
    const black = channels === 3 ? [0, 0, 0] : [0, 0, 0, 255];
    for (let y = 1; y <= 3; y++) for (let x = 1; x <= 3; x++) rows[y].set(black, x * channels);
    rows[4].set(black);
    assert.deepEqual(unpack(output, 6, 5), Buffer.concat(rows.flatMap(row => [Buffer.of(0), row])));
    assert.deepEqual(input, before);
  });
}

test('clip and mask share viewport coordinates even when the source is downscaled', () => {
  const { rows, input } = fixture(4);
  const output = maskReviewPng(input, { width: 12, height: 10,
    clip: { x: 4.5, y: 2, width: 5.5, height: 3.5 },
    masks: [{ x: 0, y: 0, width: 5, height: 4 }],
  });
  const first = rows[1].subarray(8, 20);
  first.set([0, 0, 0, 255]);
  assert.deepEqual(unpack(output, 3, 2), Buffer.concat([Buffer.of(0), first, Buffer.of(0), rows[2].subarray(8, 20)]));
  assert.equal(maskReviewPng(input, { width: 12, height: 10 }), input);
});

test('rejects invalid headers, corrupt streams and decompression beyond declared dimensions', () => {
  const raw = Buffer.alloc(125);
  const input = png(raw);
  const badCrc = Buffer.from(input);
  badCrc[30] ^= 1;
  const badFilter = Buffer.from(raw);
  badFilter[25] = 5;
  for (const bad of [
    Buffer.from('no'), input.subarray(0, -1), input.subarray(0, -12), badCrc,
    png(raw, { width: 0 }), png(raw, { width: 32768, height: 32768 }),
    png(raw, { depth: 16 }), png(raw, { color: 3 }), png(raw, { interlace: 1 }),
    png(raw, { extra: chunk('tRNS') }), png(raw, { extra: chunk('ZZZZ') }),
    png(badFilter), png(raw.subarray(1)), png(Buffer.alloc(1024 * 1024)), png(raw, { tail: Buffer.of(1) }),
  ]) assert.throws(() => maskReviewPng(bad, { width: 6, height: 5 }));
});

test('rejects invalid or overflowing geometry instead of silently dropping redactions', () => {
  const { input } = fixture(4);
  const box = { x: 0, y: 0, width: 1, height: 1 };
  for (const invalid of [
    { width: 0 }, { height: Infinity }, { masks: null }, { masks: [null] },
    { masks: [{ ...box, y: NaN }] }, { masks: [{ ...box, width: -1 }] },
    { masks: [{ ...box, x: Number.MAX_SAFE_INTEGER }] }, { clip: { ...box, x: 7 } },
  ]) assert.throws(() => maskReviewPng(input, { width: 6, height: 5, ...invalid }), /Invalid review PNG/);
});
