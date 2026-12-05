import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT_PATH = path.join(REPO_ROOT, "build", "icon.ico");
const SIZE = 256;

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function pointInRoundedRect(x, y, left, top, width, height, radius) {
  if (x < left || x >= left + width || y < top || y >= top + height) {
    return false;
  }
  const right = left + width - 1;
  const bottom = top + height - 1;
  const cx = x < left + radius ? left + radius : x > right - radius ? right - radius : x;
  const cy = y < top + radius ? top + radius : y > bottom - radius ? bottom - radius : y;
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function renderIconRgba(size) {
  const rgba = Buffer.alloc(size * size * 4);

  const setPixel = (x, y, r, g, b, a) => {
    const idx = (y * size + x) * 4;
    rgba[idx] = r;
    rgba[idx + 1] = g;
    rgba[idx + 2] = b;
    rgba[idx + 3] = a;
  };

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (!pointInRoundedRect(x, y, 8, 8, size - 16, size - 16, 48)) {
        setPixel(x, y, 0, 0, 0, 0);
        continue;
      }

      // Outer subtle border
      if (!pointInRoundedRect(x, y, 14, 14, size - 28, size - 28, 42)) {
        setPixel(x, y, 0x3a, 0x38, 0x33, 255);
        continue;
      }

      // Dark charcoal canvas (#1c1b18)
      let r = 0x1c;
      let g = 0x1b;
      let b = 0x18;

      // Top window chrome bar accent
      if (pointInRoundedRect(x, y, 36, 40, 184, 18, 9)) {
        r = 0x2e;
        g = 0x2c;
        b = 0x27;
      }
      // Three minimalist dots on the window bar
      const dots = [
        { cx: 50, cy: 49, col: [0x1d, 0x6f, 0x5a] },
        { cx: 66, cy: 49, col: [0xd9, 0x77, 0x06] },
        { cx: 82, cy: 49, col: [0x94, 0x8f, 0x84] },
      ];
      for (const dot of dots) {
        const dx = x - dot.cx;
        const dy = y - dot.cy;
        if (dx * dx + dy * dy <= 20) {
          [r, g, b] = dot.col;
        }
      }

      // Left pane: Chat / Workspace card (#f4f1ea)
      if (pointInRoundedRect(x, y, 36, 70, 82, 146, 16)) {
        r = 0xf4;
        g = 0xf1;
        b = 0xea;
        // Chat lines inside left pane
        if (
          pointInRoundedRect(x, y, 48, 88, 52, 10, 5) ||
          pointInRoundedRect(x, y, 48, 108, 40, 10, 5) ||
          pointInRoundedRect(x, y, 48, 134, 58, 10, 5)
        ) {
          r = 0x1c;
          g = 0x1b;
          b = 0x18;
        }
        // Highlighted file-link chip in chat
        if (pointInRoundedRect(x, y, 48, 156, 56, 18, 9)) {
          r = 0x1d;
          g = 0x6f;
          b = 0x5a;
        }
        // Composer bar at bottom of left pane
        if (pointInRoundedRect(x, y, 48, 188, 58, 14, 7)) {
          r = 0xd6;
          g = 0xd1;
          b = 0xc4;
        }
      }

      // Right pane: Isolated Preview / Browser Pro (#1d6f5a)
      if (pointInRoundedRect(x, y, 128, 70, 92, 146, 16)) {
        r = 0x1d;
        g = 0x6f;
        b = 0x5a;
        // Inner preview document/page frame (#278c72)
        if (pointInRoundedRect(x, y, 140, 84, 68, 118, 10)) {
          r = 0x26;
          g = 0x8b;
          b = 0x71;
        }
        // Crisp geometric content blocks (#ecfdf5)
        if (
          pointInRoundedRect(x, y, 150, 96, 48, 12, 6) ||
          pointInRoundedRect(x, y, 150, 118, 36, 10, 5) ||
          pointInRoundedRect(x, y, 150, 138, 48, 52, 8)
        ) {
          r = 0xec;
          g = 0xfd;
          b = 0xf5;
        }
      }

      setPixel(x, y, r, g, b, 255);
    }
  }

  return rgba;
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter type 0 (None)
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function wrapPngAsIco(pngBuffer) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(1, 4); // count = 1 image

  const entry = Buffer.alloc(16);
  entry[0] = 0; // 256px width
  entry[1] = 0; // 256px height
  entry[2] = 0; // palette colors
  entry[3] = 0; // reserved
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bits per pixel
  entry.writeUInt32LE(pngBuffer.length, 8);
  entry.writeUInt32LE(22, 12); // offset = 6 + 16

  return Buffer.concat([header, entry, pngBuffer]);
}

const rgba = renderIconRgba(SIZE);
const png = encodePng(SIZE, SIZE, rgba);
const ico = wrapPngAsIco(png);

fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
fs.writeFileSync(OUTPUT_PATH, ico);
console.log(`Generated ${path.relative(REPO_ROOT, OUTPUT_PATH)} (${ico.length} bytes, ${SIZE}x${SIZE} PNG-in-ICO).`);
