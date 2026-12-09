'use strict';
/* Offline animated-GIF sticker generator: GIF89a + LZW written from scratch (no dependencies).
   Usage: node scripts/make-stickers.js  → writes public/stickers/*.gif  */
const fs = require('node:fs');
const path = require('node:path');

const W = 64, H = 64;
const PALETTE = [
  [255, 255, 255], [20, 117, 101], [8, 120, 104], [236, 90, 85],
  [246, 201, 76], [64, 134, 219], [168, 113, 220], [25, 26, 26],
];
const WHITE = 0, TEAL = 1, GREEN = 2, RED = 3, YELLOW = 4, BLUE = 5, PURPLE = 6, DARK = 7;

function frame(fill = WHITE) { return new Uint8Array(W * H).fill(fill); }
function px(img, x, y, v) { x = Math.round(x); y = Math.round(y); if (x >= 0 && y >= 0 && x < W && y < H) img[y * W + x] = v; }
function disc(img, cx, cy, r, v) { for (let y = Math.floor(cy - r); y <= cy + r; y++) for (let x = Math.floor(cx - r); x <= cx + r; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) px(img, x, y, v); }
function ring(img, cx, cy, r, t, v) { for (let y = Math.floor(cy - r - 1); y <= cy + r + 1; y++) for (let x = Math.floor(cx - r - 1); x <= cx + r + 1; x++) { const d = (x - cx) ** 2 + (y - cy) ** 2; if (d <= r * r && d > (r - t) * (r - t)) px(img, x, y, v); } }

function ballFrames() {
  const out = [];
  for (let i = 0; i < 8; i++) {
    const img = frame(); const t = i / 8 * Math.PI;
    disc(img, 10 + 44 * (i / 7), 46 - Math.abs(Math.sin(t)) * 26, 7, RED);
    disc(img, 10 + 44 * (i / 7), 55, 6 - Math.abs(Math.sin(t)) * 2, TEAL);
    out.push({ pixels: img, delay: 12 });
  }
  return out.concat([...out].reverse().slice(1, -1));
}
function pulseFrames() {
  const out = [];
  for (let i = 0; i < 10; i++) { const img = frame(); ring(img, 32, 32, 6 + i * 2.6, 3, GREEN); out.push({ pixels: img, delay: 9 }); }
  for (let i = 9; i > 0; i--) { const img = frame(); ring(img, 32, 32, 6 + i * 2.6, 3, GREEN); out.push({ pixels: img, delay: 9 }); }
  return out;
}
function spinFrames() {
  const out = [];
  for (let k = 0; k < 12; k++) {
    const img = frame(); const a = k * Math.PI / 6;
    for (let r = -22; r <= 22; r++) { px(img, 32 + Math.cos(a) * r, 32 + Math.sin(a) * r, PURPLE); px(img, 32 + Math.cos(a) * r + 1, 32 + Math.sin(a) * r, PURPLE); }
    disc(img, 32, 32, 4, DARK); out.push({ pixels: img, delay: 5 });
  }
  return out;
}
function heartFrames() {
  const out = [];
  const scaleSeq = [1, 1.12, 1, 0.9, 1, 1.12, 1, 0.9];
  for (const s of scaleSeq) {
    const img = frame();
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const nx = (x - 32) / (24 / s), ny = (y - 30) / (24 / s);
      const f = (nx * nx + ny * ny - 1) ** 3 - nx * nx * ny * ny * ny;
      if (f <= 0) px(img, x, y, RED);
    }
    out.push({ pixels: img, delay: 11 });
  }
  return out;
}
function blinkFrames() {
  const out = [];
  for (let i = 0; i < 8; i++) {
    const img = frame(); disc(img, 32, 32, 22, YELLOW);
    const closed = i === 3 || i === 4;
    for (const ex of [23, 40]) { if (closed) { for (let x = -3; x <= 3; x++) px(img, ex + x, 26, DARK); } else { for (let x = -2; x <= 2; x++) for (let y = -3; y <= 3; y++) px(img, ex + x, 26 + y, DARK); } }
    for (let a = 20; a <= 160; a += 2) { const r = 12; px(img, 32 + Math.cos(a * Math.PI / 180) * r, 36 + Math.abs(Math.sin(a * Math.PI / 180)) * r * 0.8, DARK); }
    out.push({ pixels: img, delay: i === 3 || i === 4 ? 7 : 14 });
  }
  return out;
}
function barsFrames() {
  const out = [];
  for (let i = 0; i < 12; i++) {
    const img = frame();
    [[14, BLUE, 0], [28, TEAL, 2], [42, PURPLE, 4]].forEach(([x, c, ph]) => {
      const h = 12 + Math.abs(Math.sin((i + ph) * Math.PI / 6)) * 34;
      for (let y = 54 - h; y <= 54; y++) for (let x2 = x; x2 < x + 8; x2++) px(img, x2, y, c);
    });
    out.push({ pixels: img, delay: 7 });
  }
  return out;
}

function lzwEncode(pixels, minCodeSize) {
  const clear = 1 << minCodeSize, eoi = clear + 1;
  let dict, next, codeSize;
  const out = [];
  let buf = 0, bits = 0;
  const emit = (code) => { buf |= code << bits; bits += codeSize; while (bits >= 8) { out.push(buf & 0xff); buf >>= 8; bits -= 8; } };
  const reset = () => { dict = new Map(); for (let i = 0; i < clear; i++) dict.set(String.fromCharCode(i), i); next = eoi + 1; codeSize = minCodeSize + 1; };
  reset(); emit(clear);
  let cur = String.fromCharCode(pixels[0]);
  for (let i = 1; i < pixels.length; i++) {
    const pxv = String.fromCharCode(pixels[i]);
    if (dict.has(cur + pxv)) { cur += pxv; continue; }
    emit(dict.get(cur));
    if (next >= 4096) { emit(clear); reset(); }
    else { dict.set(cur + pxv, next); next++; if (next === (1 << codeSize) && codeSize < 12) codeSize++; }
    cur = pxv;
  }
  emit(dict.get(cur)); emit(eoi);
  if (bits > 0) out.push(buf & 0xff);
  return out;
}

function buildGif(frames) {
  const gctBits = Math.ceil(Math.log2(PALETTE.length)) - 1;
  const minCode = Math.max(2, gctBits + 1);
  const parts = [Buffer.from('GIF89a', 'ascii')];
  const sd = Buffer.alloc(7); sd.writeUInt16LE(W, 0); sd.writeUInt16LE(H, 2); sd[4] = 0x80 | gctBits; parts.push(sd);
  const gct = Buffer.alloc(3 * (1 << (gctBits + 1)));
  PALETTE.forEach((c, i) => { gct[i * 3] = c[0]; gct[i * 3 + 1] = c[1]; gct[i * 3 + 2] = c[2]; });
  parts.push(gct);
  parts.push(Buffer.from([0x21, 0xff, 0x0b]), Buffer.from('NETSCAPE2.0', 'ascii'), Buffer.from([0x03, 0x01, 0, 0, 0x00]));
  for (const fr of frames) {
    const gce = Buffer.from([0x21, 0xf9, 0x04, 0x04, fr.delay & 0xff, (fr.delay >> 8) & 0xff, 0x00, 0x00]);
    parts.push(gce);
    const id = Buffer.alloc(10); id[0] = 0x2c; id.writeUInt16LE(W, 5); id.writeUInt16LE(H, 7); id[9] = 0;
    parts.push(id, Buffer.from([minCode]));
    const data = lzwEncode(fr.pixels, minCode);
    for (let i = 0; i < data.length; i += 255) { const chunk = data.slice(i, i + 255); parts.push(Buffer.from([chunk.length]), Buffer.from(chunk)); }
    parts.push(Buffer.from([0x00]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

const set = { 'ball': ballFrames(), 'pulse': pulseFrames(), 'spin': spinFrames(), 'heart': heartFrames(), 'blink': blinkFrames(), 'bars': barsFrames() };
const dir = path.join(__dirname, '..', 'public', 'stickers');
fs.mkdirSync(dir, { recursive: true });
for (const [name, frames] of Object.entries(set)) {
  const gif = buildGif(frames);
  fs.writeFileSync(path.join(dir, `${name}.gif`), gif);
  console.log(`${name}.gif: ${gif.length} bytes, ${frames.length} frames`);
}
console.log('Stickers written to public/stickers/');
