// Render the HeadFacility emblem without external image tooling.
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const chunk = (type, data) => {
  const payload = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return Buffer.concat([u32(data.length), payload, u32((~crc) >>> 0)]);
};

function segment(x, y, [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay;
  const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

const outline = [[32, 12], [49, 22], [49, 42], [32, 52], [15, 42], [15, 22]];
const bridge = [[15, 32], [25, 32], [32, 22], [39, 32], [49, 32]];
const edges = outline.map((p, i) => [p, outline[(i + 1) % outline.length]]);
const links = bridge.slice(1).map((p, i) => [bridge[i], p]);
const transparent = [0, 0, 0, 0];

function emblem(x, y) {
  if (Math.hypot(Math.max(0, Math.abs(x - 32) - 18), Math.max(0, Math.abs(y - 32) - 18)) > 12) return transparent;
  if ([outline[0], outline[3], bridge[0], bridge[2], bridge[4]].some(([px, py]) => Math.hypot(x - px, y - py) < 2.5)) return [233, 251, 255, 255];
  if (links.some(([a, b]) => segment(x, y, a, b) < 1.45)) return [166, 231, 247, 255];
  if (edges.some(([a, b]) => segment(x, y, a, b) < 1.25)) return [214, 237, 249, 255];
  const shade = (x + y - 64) / 64;
  return [15 - shade * 9, 76 - shade * 39, 129 - shade * 51, 255];
}

function tray(color) {
  return (x, y) => {
    const radius = Math.hypot(x - 32, y - 32);
    if (radius > 29) return transparent;
    if (radius > 25) return [242, 246, 252, 255];
    if (links.some(([a, b]) => segment(x, y + 4, a, b) < 2.7)) return [255, 255, 255, 255];
    return [...color, 255];
  };
}

function png(size, draw) {
  const stride = 1 + 4 * size;
  const raw = Buffer.alloc(stride * size);
  const samples = size <= 128 ? 4 : 2;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const sums = [0, 0, 0, 0];
    for (let sy = 0; sy < samples; sy++) for (let sx = 0; sx < samples; sx++) {
      const p = draw((x + (sx + .5) / samples) * 64 / size, (y + (sy + .5) / samples) * 64 / size);
      for (let i = 0; i < 3; i++) sums[i] += p[i] * p[3];
      sums[3] += p[3];
    }
    const offset = y * stride + 1 + x * 4;
    for (let i = 0; i < 3; i++) raw[offset + i] = Math.round(sums[3] ? sums[i] / sums[3] : 0);
    raw[offset + 3] = Math.round(sums[3] / samples ** 2);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', Buffer.concat([u32(size), u32(size), Buffer.from([8, 6, 0, 0, 0])])),
    chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const images = new Map(sizes.map((size) => [size, png(size, emblem)]));
const write = (name, data) => writeFileSync(new URL(name, import.meta.url), data);
for (const [name, size] of [['32x32.png', 32], ['128x128.png', 128], ['128x128@2x.png', 256]]) write(name, images.get(size));
for (const [name, color] of [['offline', [76, 88, 104]], ['online', [4, 118, 85]], ['pending', [159, 96, 5]]]) write(`tray-${name}.png`, png(32, tray(color)));

const icoSizes = sizes.filter((size) => size <= 256);
const header = Buffer.alloc(6 + icoSizes.length * 16);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(icoSizes.length, 4);
let offset = header.length;
const layers = icoSizes.map((size, index) => {
  const image = images.get(size);
  const pos = 6 + index * 16;
  header[pos] = header[pos + 1] = size === 256 ? 0 : size;
  header.writeUInt16LE(1, pos + 4);
  header.writeUInt16LE(32, pos + 6);
  header.writeUInt32LE(image.length, pos + 8);
  header.writeUInt32LE(offset, pos + 12);
  offset += image.length;
  return image;
});
write('icon.ico', Buffer.concat([header, ...layers]));

const macLayers = [['icp4', 16], ['icp5', 32], ['icp6', 64], ['ic07', 128], ['ic08', 256],
  ['ic09', 512], ['ic10', 1024], ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512]]
  .map(([type, size]) => Buffer.concat([Buffer.from(type), u32(images.get(size).length + 8), images.get(size)]));
write('icon.icns', Buffer.concat([Buffer.from('icns'), u32(8 + macLayers.reduce((sum, part) => sum + part.length, 0)), ...macLayers]));
