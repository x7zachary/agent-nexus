import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function renderNeuralIconPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const radius = size / 2;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const dx = (x - cx) / radius;
      const dy = (y - cy) / radius;
      const dist = Math.hypot(dx, dy);

      // Rounded squircle alpha mask
      const squircle = Math.pow(Math.abs(dx), 3.4) + Math.pow(Math.abs(dy), 3.4);
      if (squircle > 0.92) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      const edgeAlpha = squircle > 0.82 ? Math.max(0, Math.min(1, (0.92 - squircle) / 0.1)) : 1;

      // Obsidian base (#080D14 -> #0F1A2A subtle radial lift)
      let r = 8 + Math.round((1 - dist) * 10);
      let g = 13 + Math.round((1 - dist) * 16);
      let b = 22 + Math.round((1 - dist) * 24);

      // Outer neural ring (dist ~ 0.56) in Polar Ice Cyan (#38BDF8 -> #5EEAD4)
      const ringDist = Math.abs(dist - 0.56);
      if (ringDist < 0.14) {
        const t = Math.pow(1 - ringDist / 0.14, 1.8);
        const angleMix = (dx + dy + 2) / 4;
        const tr = Math.round(56 * (1 - angleMix) + 94 * angleMix);
        const tg = Math.round(189 * (1 - angleMix) + 234 * angleMix);
        const tb = Math.round(248 * (1 - angleMix) + 212 * angleMix);
        r = Math.min(255, Math.round(r * (1 - t) + tr * t));
        g = Math.min(255, Math.round(g * (1 - t) + tg * t));
        b = Math.min(255, Math.round(b * (1 - t) + tb * t));
      }

      // Inner luminous core (dist < 0.23)
      if (dist < 0.24) {
        const coreT = Math.pow(1 - dist / 0.24, 1.5);
        r = Math.min(255, Math.round(r * (1 - coreT) + 225 * coreT));
        g = Math.min(255, Math.round(g * (1 - coreT) + 248 * coreT));
        b = Math.min(255, Math.round(b * (1 - coreT) + 255 * coreT));
      }

      // Specular top border glint
      if (squircle > 0.72 && dy < -0.15) {
        r = Math.min(255, r + 26);
        g = Math.min(255, g + 34);
        b = Math.min(255, b + 44);
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = Math.round(edgeAlpha * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildIco(sizes) {
  const pngs = sizes.map((s) => ({ size: s, buf: renderNeuralIconPng(s) }));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(pngs.length, 4);

  const dirEntries = [];
  let offset = 6 + pngs.length * 16;
  for (const item of pngs) {
    const entry = Buffer.alloc(16);
    entry[0] = item.size >= 256 ? 0 : item.size;
    entry[1] = item.size >= 256 ? 0 : item.size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(item.buf.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += item.buf.length;
  }

  return {
    icoBuffer: Buffer.concat([header, ...dirEntries, ...pngs.map((p) => p.buf)]),
    png256: pngs[pngs.length - 1].buf,
  };
}

const { icoBuffer, png256 } = buildIco([16, 32, 48, 256]);
fs.mkdirSync(path.join(rootDir, 'resources'), { recursive: true });
fs.mkdirSync(path.join(rootDir, 'public'), { recursive: true });
fs.writeFileSync(path.join(rootDir, 'resources', 'icon.ico'), icoBuffer);
fs.writeFileSync(path.join(rootDir, 'public', 'icon.png'), png256);
