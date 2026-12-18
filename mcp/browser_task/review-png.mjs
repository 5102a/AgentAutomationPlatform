import { crc32, deflateSync, inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const MAX_DIMENSION = 32768;
const MAX_PIXELS = 32 * 1024 * 1024;

function requirePng(ok, reason) {
  if (!ok) throw new Error('Invalid review PNG: ' + reason);
}

function chunk(name, data) {
  const output = Buffer.alloc(12 + data.length);
  output.writeUInt32BE(data.length);
  output.write(name, 4, 'ascii');
  data.copy(output, 8);
  output.writeUInt32BE(crc32(output.subarray(4, -4)), output.length - 4);
  return output;
}

// Chrome screenshots use 8-bit, non-interlaced truecolor (optionally with alpha).
// Never carry ancillary chunks or the original compressed stream into a masked file.
function decode(input) {
  requirePng(Buffer.isBuffer(input) && input.length <= 160 * 1024 * 1024 &&
    input.subarray(0, 8).equals(SIGNATURE), 'signature or input size');
  let width, height, channels, ended = false, afterData = false, palette = false;
  const parts = [];
  for (let offset = 8, count = 0; offset < input.length;) {
    requirePng(++count <= 16384 && input.length - offset >= 12, 'chunk framing');
    const length = input.readUInt32BE(offset);
    const end = offset + 8 + length;
    requirePng(end + 4 <= input.length, 'truncated chunk');
    const name = input.toString('latin1', offset + 4, offset + 8);
    requirePng(/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(name), 'chunk name');
    requirePng(crc32(input.subarray(offset + 4, end)) === input.readUInt32BE(end), 'chunk CRC');
    const data = input.subarray(offset + 8, end);
    offset = end + 4;
    if (count === 1) {
      requirePng(name === 'IHDR' && length === 13, 'missing header');
      width = data.readUInt32BE();
      height = data.readUInt32BE(4);
      requirePng(width && height && width <= MAX_DIMENSION && height <= MAX_DIMENSION &&
        width * height <= MAX_PIXELS, 'dimensions');
      requirePng(data[8] === 8 && (data[9] === 2 || data[9] === 6) &&
        !data[10] && !data[11] && !data[12], 'unsupported encoding');
      channels = data[9] === 2 ? 3 : 4;
    } else if (name === 'IDAT') {
      requirePng(!afterData, 'nonconsecutive image data');
      parts.push(data);
    } else if (name === 'IEND') {
      requirePng(!length && offset === input.length, 'invalid end');
      ended = true;
    } else if (name === 'PLTE') {
      requirePng(!palette && !parts.length && length && length % 3 === 0 && length <= 768, 'palette');
      palette = true;
    } else {
      requirePng(name[0] === name[0].toLowerCase() && !['tRNS', 'acTL', 'fcTL', 'fdAT'].includes(name),
        'unsupported chunk ' + name);
      if (parts.length) afterData = true;
    }
  }
  requirePng(ended && parts.length, 'missing data or end');
  const stride = width * channels + 1;
  const size = stride * height;
  const compressed = Buffer.concat(parts);
  const { buffer: pixels, engine } = inflateSync(compressed, { maxOutputLength: size, info: true });
  requirePng(pixels.length === size && engine.bytesWritten === compressed.length, 'invalid image stream');
  return { width, height, channels, stride, pixels };
}

function paeth(a, b, c) {
  const da = Math.abs(b - c), db = Math.abs(a - c), dc = Math.abs(a + b - 2 * c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}

// Reconstruct in place before applying any mask. Filtered pixels on subsequent
// rows may depend on the original bytes of pixels inside the mask.
function unfilter({ pixels, stride, channels }) {
  for (let row = 0; row < pixels.length; row += stride) {
    const type = pixels[row];
    requirePng(type <= 4, 'unknown scanline filter');
    if (!type) continue;
    for (let i = row + 1; i < row + stride; i++) {
      const a = i > row + channels ? pixels[i - channels] : 0;
      const b = row ? pixels[i - stride] : 0;
      const c = row && i > row + channels ? pixels[i - stride - channels] : 0;
      pixels[i] += type === 1 ? a : type === 2 ? b : type === 3 ? (a + b) >> 1 : paeth(a, b, c);
    }
    pixels[row] = 0;
  }
}

export function maskReviewPng(input, { width, height, masks = [], clip } = {}) {
  requirePng([width, height].every(n => Number.isFinite(n) && n >= 1 && n <= MAX_DIMENSION),
    'CSS viewport');
  requirePng(Array.isArray(masks) && masks.length <= 4096, 'mask count');
  const image = decode(input);
  const { pixels, channels, stride } = image;
  const scale = (n, css, physical) => n <= 0 ? 0 : n >= css ? physical : n * physical / css;
  function project(rect) {
    requirePng(rect && [rect.x, rect.y, rect.width, rect.height].every(n =>
      Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER) && rect.width > 0 && rect.height > 0,
      'invalid rectangle');
    const right = rect.x + rect.width, bottom = rect.y + rect.height;
    requirePng(right > rect.x && bottom > rect.y && Math.abs(right) <= Number.MAX_SAFE_INTEGER &&
      Math.abs(bottom) <= Number.MAX_SAFE_INTEGER, 'rectangle overflow');
    return {
      left: Math.floor(scale(rect.x, width, image.width)),
      top: Math.floor(scale(rect.y, height, image.height)),
      right: Math.ceil(scale(right, width, image.width)),
      bottom: Math.ceil(scale(bottom, height, image.height)),
    };
  }
  const region = clip == null ? { left: 0, top: 0, right: image.width, bottom: image.height } : project(clip);
  const w = region.right - region.left, h = region.bottom - region.top;
  requirePng(w > 0 && h > 0, 'empty clip');
  if (!masks.length && clip == null) {
    for (let i = 0; i < pixels.length; i += stride) requirePng(pixels[i] <= 4, 'unknown scanline filter');
    return input;
  }
  unfilter(image);
  const outStride = w * channels + 1;
  const rows = Buffer.alloc(outStride * h);
  for (let y = 0; y < h; y++) {
    const from = (region.top + y) * stride + 1 + region.left * channels;
    pixels.copy(rows, y * outStride + 1, from, from + w * channels);
  }
  const black = Buffer.from(channels === 4 ? [0, 0, 0, 255] : [0, 0, 0]);
  for (const mask of masks) {
    const box = project(mask);
    const left = Math.max(box.left, region.left) - region.left;
    const right = Math.min(box.right, region.right) - region.left;
    if (left >= right) continue;
    for (let y = Math.max(box.top, region.top); y < Math.min(box.bottom, region.bottom); y++) {
      const row = (y - region.top) * outStride + 1;
      rows.fill(black, row + left * channels, row + right * channels);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = channels === 4 ? 6 : 2;
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
