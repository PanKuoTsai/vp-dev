'use strict';
/**
 * The virtual screen: a frame buffer in the guest's memory (the platform's
 * "screen": where it is, its size and pixel format), read through the sim
 * agent and shown as a picture. Linux draws into it with its
 * simple-framebuffer driver (the device tree VP Studio generates has the
 * node); bare-metal software just writes the pixels.
 *
 *   "screen": { "address": "0xbf000000", "width": 800, "height": 600,
 *               "format": "x8r8g8b8", "stride"?: bytes a line, "bus"?: router index }
 *
 * No VS Code dependency.
 */
const zlib = require('zlib');

// Formats of Linux's simple-framebuffer, as it names them: the bytes of a pixel in memory (little endian).
const FORMATS = {
  x8r8g8b8: { bytes: 4, rgb: (b, i) => [b[i + 2], b[i + 1], b[i]] },
  a8r8g8b8: { bytes: 4, rgb: (b, i) => [b[i + 2], b[i + 1], b[i]] },
  x8b8g8r8: { bytes: 4, rgb: (b, i) => [b[i], b[i + 1], b[i + 2]] },
  a8b8g8r8: { bytes: 4, rgb: (b, i) => [b[i], b[i + 1], b[i + 2]] },
  r8g8b8: { bytes: 3, rgb: (b, i) => [b[i + 2], b[i + 1], b[i]] },
  r5g6b5: { bytes: 2, rgb: (b, i) => { const v = b[i] | (b[i + 1] << 8); const r = v >> 11, g = (v >> 5) & 63, bl = v & 31; return [(r << 3) | (r >> 2), (g << 2) | (g >> 4), (bl << 3) | (bl >> 2)]; } },
};
const MOST = 4096;          // pixels a side
const CHUNK = 4096;         // bytes the agent reads at once (mem.read)

const big = (v) => {
  if (typeof v === 'number' && Number.isInteger(v)) return BigInt(v);
  if (typeof v === 'string' && /^(0x[0-9a-fA-F]+|\d+)$/.test(v.trim())) return BigInt(v.trim());
  throw new Error(`"${v}" is not a number`);
};

/** The screen of a platform, or null: { address (BigInt), width, height, format, bytes (a pixel), stride, size, bus }. Throws on what is wrong. */
function screenOf(doc) {
  const s = doc && doc.screen;
  if (!s) return null;
  if (typeof s !== 'object' || Array.isArray(s)) throw new Error('screen must be an object');
  for (const k of ['address', 'width', 'height']) if (s[k] === undefined) throw new Error(`screen.${k} is missing`);
  const format = s.format || 'x8r8g8b8';
  const f = FORMATS[format];
  if (!f) throw new Error(`screen.format "${format}" is not one of ${Object.keys(FORMATS).join(', ')}`);
  let address;
  try { address = big(s.address); } catch (e) { throw new Error(`screen.address: ${e.message}`); }
  for (const k of ['width', 'height']) if (!Number.isInteger(s[k]) || s[k] < 1 || s[k] > MOST) throw new Error(`screen.${k} must be 1 to ${MOST}`);
  const stride = s.stride === undefined ? s.width * f.bytes : s.stride;
  if (!Number.isInteger(stride) || stride < s.width * f.bytes) throw new Error(`screen.stride must be at least ${s.width * f.bytes} (width × ${f.bytes} bytes a pixel)`);
  const bus = s.bus === undefined ? 0 : s.bus;
  if (!Number.isInteger(bus) || bus < 0) throw new Error('screen.bus must be the index of a router, from 0');
  return { address, width: s.width, height: s.height, format, bytes: f.bytes, stride, size: stride * s.height, bus };
}

/** Problems of a platform's screen for the Problems panel: [{ severity, message }]. memoryMap: core.analyze's. */
function check(doc, analysis) {
  if (!doc || doc.screen === undefined) return [];
  let s;
  try { s = screenOf(doc); } catch (e) { return [{ severity: 'error', message: e.message }]; }
  const out = [];
  const routers = (analysis && analysis.routers) || [];
  if (routers.length && s.bus >= routers.length) out.push({ severity: 'error', message: `screen.bus ${s.bus}: the platform has ${routers.length} router${routers.length === 1 ? '' : 's'}` });
  const router = routers[s.bus];
  const map = ((analysis && analysis.memoryMap) || []).filter((m) => m.bus === router);
  const end = s.address + BigInt(s.size);
  const inside = map.find((m) => s.address >= m.start && end <= m.start + m.size);
  if (map.length && !inside) out.push({ severity: 'warning', message: `screen: ${hex(s.address)} to ${hex(end - 1n)} (${s.width} × ${s.height}, ${s.format}) is not inside one region of ${router}: the screen will show nothing` });
  return out;
}

const hex = (v) => '0x' + BigInt(v).toString(16);

/** The reads that fetch a frame: [{ address (hex string), size, offset }]. */
function reads(s) {
  const out = [];
  for (let off = 0; off < s.size; off += CHUNK) out.push({ address: hex(s.address + BigInt(off)), size: Math.min(CHUNK, s.size - off), offset: off });
  return out;
}

/** The frame as RGBA bytes (width × height × 4), from the memory read (a Buffer of s.size bytes). */
function toRgba(s, mem) {
  const f = FORMATS[s.format];
  const out = Buffer.alloc(s.width * s.height * 4);
  let o = 0;
  for (let y = 0; y < s.height; y++) {
    let i = y * s.stride;
    for (let x = 0; x < s.width; x++, i += f.bytes) {
      const [r, g, b] = f.rgb(mem, i);
      out[o++] = r; out[o++] = g; out[o++] = b; out[o++] = 255;
    }
  }
  return out;
}

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

/** A PNG file (8-bit RGB) of RGBA bytes. */
function png(rgba, width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let o = 0;
  for (let y = 0; y < height; y++) {
    raw[o++] = 0; // no filter
    for (let x = 0, i = y * width * 4; x < width; x++, i += 4) { raw[o++] = rgba[i]; raw[o++] = rgba[i + 1]; raw[o++] = rgba[i + 2]; }
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8 bits a channel, RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** The pixels of a PNG this module wrote (8-bit RGB, no filter): { width, height, rgb }. For comparing screenshots. */
function readPng(file) {
  if (file.length < 33 || file.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG file');
  let width = 0, height = 0, kind = -1;
  const parts = [];
  for (let p = 8; p + 8 <= file.length;) {
    const n = file.readUInt32BE(p), type = file.toString('latin1', p + 4, p + 8);
    if (type === 'IHDR') { width = file.readUInt32BE(p + 8); height = file.readUInt32BE(p + 12); kind = file[p + 16] * 16 + file[p + 17]; }
    if (type === 'IDAT') parts.push(file.subarray(p + 8, p + 8 + n));
    p += 12 + n;
  }
  if (kind !== 8 * 16 + 2) throw new Error('only 8-bit RGB PNG files written by VP Studio can be compared');
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const rgb = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    if (raw[y * (width * 3 + 1)] !== 0) throw new Error('only PNG files written by VP Studio can be compared (this one is filtered)');
    raw.copy(rgb, y * width * 3, y * (width * 3 + 1) + 1, (y + 1) * (width * 3 + 1));
  }
  return { width, height, rgb };
}

/** How two screenshots differ: { same, pixels (that differ), share, first: {x, y} | null }; tolerance: per channel. */
function compare(a, b, tolerance = 0) {
  const A = readPng(a), B = readPng(b);
  if (A.width !== B.width || A.height !== B.height) return { same: false, pixels: -1, share: 1, first: null, sizes: `${A.width} × ${A.height} against ${B.width} × ${B.height}` };
  let pixels = 0, first = null;
  for (let i = 0, p = 0; i < A.rgb.length; i += 3, p++) {
    if (Math.abs(A.rgb[i] - B.rgb[i]) > tolerance || Math.abs(A.rgb[i + 1] - B.rgb[i + 1]) > tolerance || Math.abs(A.rgb[i + 2] - B.rgb[i + 2]) > tolerance) {
      if (!first) first = { x: p % A.width, y: Math.floor(p / A.width) };
      pixels++;
    }
  }
  return { same: pixels === 0, pixels, share: pixels / (A.width * A.height), first };
}

/** Read a frame through an agent client: the memory as a Buffer. request: (method, params) => result. */
async function grab(s, request, parallel = 8) {
  const mem = Buffer.alloc(s.size);
  const list = reads(s);
  for (let i = 0; i < list.length; i += parallel) {
    const got = await Promise.all(list.slice(i, i + parallel).map((r) => request('mem.read', { address: r.address, size: r.size, bus: s.bus })));
    got.forEach((g, k) => Buffer.from(g.data, 'hex').copy(mem, list[i + k].offset));
  }
  return mem;
}

/** The device tree's part: the simple-framebuffer node and the memory reserved for it. */
function deviceTree(s) {
  const unit = s.address.toString(16);
  const hi = (v) => Number(BigInt(v) >> 32n), lo = (v) => Number(BigInt(v) & 0xffffffffn);
  return { unit, reg: [hi(s.address), lo(s.address), hi(s.size), lo(s.size)], width: s.width, height: s.height, stride: s.stride, format: s.format };
}

module.exports = { FORMATS, CHUNK, screenOf, check, reads, toRgba, png, readPng, compare, grab, deviceTree, hex };
