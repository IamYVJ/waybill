// Generates PNG icons from scratch (no deps) using Node's built-in zlib.
// Draws the Waybill mark: two stations (rings) joined by one route made of
// three wagons, ink-blue on a deep slate backdrop with a soft glow.
// Mirrors icons/icon.svg; CHANGE ONE, CHANGE BOTH. Run:
//   npm run icons
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

// Straight from css/styles.css (dark theme): --bg, --bg-glow, --accent.
const BG = [0x0E, 0x11, 0x18];
const GLOW = [0x19, 0x1F, 0x2E];
const ACCENT = [0x8F, 0xA8, 0xF0];
const INK = [0xEE, 0xEC, 0xE6];

// Design grid is 512. Two stations on the diagonal, three wagons between.
const A = { x: 140, y: 372 };
const B = { x: 372, y: 140 };
const STATION_R = 46;      // outer radius of the station ring
const STATION_RING = 15;   // ring thickness
const CAR_HALF_W = 24;     // half the wagon width (across the route)
const CAR_R = 11;          // wagon corner radius
// Wagons occupy these fractions of the A->B span (leaving room for stations).
const CARS = [[0.2, 0.3667], [0.4167, 0.5833], [0.6333, 0.8]];

function smoothstep(e0, e1, x) {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/** Coverage in [0,1] for a distance crossing an edge, anti-aliased over +-aa. */
function edgeCoverage(dist, edge, aa) { return 1 - smoothstep(edge - aa, edge + aa, dist); }

/** Blend `src` over the running colour by `cov`, in place on a 3-tuple. */
function over(rgb, src, cov) {
  if (cov <= 0) return;
  rgb[0] = rgb[0] * (1 - cov) + src[0] * cov;
  rgb[1] = rgb[1] * (1 - cov) + src[1] * cov;
  rgb[2] = rgb[2] * (1 - cov) + src[2] * cov;
}

/** Signed distance to a rounded rectangle centred on (cx, cy), half-size (hx, hy), corner radius r. */
function roundedRectDist(px, py, cx, cy, hx, hy, r) {
  const qx = Math.max(Math.abs(px - cx) - (hx - r), 0);
  const qy = Math.max(Math.abs(py - cy) - (hy - r), 0);
  return Math.hypot(qx, qy) - r;
}

function drawIcon(size, scale = 1) {
  const u = size / 512;              // design units -> pixels
  const aa = u * 1.4;
  const cx = size / 2, cy = size / 2;
  const buf = Buffer.alloc(size * size * 4);

  // Laid out on the 512 grid, then scaled about the centre (scale < 1 shrinks
  // the content into a maskable safe area while the backdrop stays full bleed).
  const k = u * scale;
  const at = (v) => cx + (v - 256) * k;
  const ax = at(A.x), ay = at(A.y), bx = at(B.x), by = at(B.y);
  const dx = bx - ax, dy = by - ay;
  const len = Math.hypot(dx, dy);
  const ux = dx / len, uy = dy / len;   // along the route
  const vx = -uy, vy = ux;              // across the route

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5, py = y + 0.5;

      const glow = 1 - smoothstep(0, size * 0.75, Math.hypot(px - cx, py) * 0.9);
      const rgb = [
        BG[0] * (1 - glow) + GLOW[0] * glow,
        BG[1] * (1 - glow) + GLOW[1] * glow,
        BG[2] * (1 - glow) + GLOW[2] * glow,
      ];

      // The route: three wagons.
      for (const [t0, t1] of CARS) {
        const mid = (t0 + t1) / 2 * len, half = (t1 - t0) / 2 * len;
        const rx = px - ax, ry = py - ay;
        const along = rx * ux + ry * uy - mid;
        const across = rx * vx + ry * vy;
        const d = roundedRectDist(along, across, 0, 0, half, CAR_HALF_W * k, CAR_R * k);
        over(rgb, ACCENT, edgeCoverage(d, 0, aa));
      }

      // The stations: a ring around a solid dot.
      for (const s of [[ax, ay], [bx, by]]) {
        const d = Math.hypot(px - s[0], py - s[1]);
        const outer = STATION_R * k;
        over(rgb, INK, edgeCoverage(d, outer, aa) * (1 - edgeCoverage(d, outer - STATION_RING * k, aa)));
        over(rgb, INK, edgeCoverage(d, 16 * k, aa));
      }

      const i = (y * size + x) * 4;
      buf[i] = Math.round(rgb[0]);
      buf[i + 1] = Math.round(rgb[1]);
      buf[i + 2] = Math.round(rgb[2]);
      buf[i + 3] = 255;
    }
  }
  return buf;
}

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (~c) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePNG(rgba, size) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 6;   // colour type RGBA
  // rest 0 (compression, filter, interlace)

  // Filter each scanline with filter type 0.
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(here, '..', 'icons');
fs.mkdirSync(outDir, { recursive: true });
const targets = [
  { name: 'icon-192.png', size: 192, scale: 1 },
  { name: 'icon-512.png', size: 512, scale: 1 },
  { name: 'icon-maskable.png', size: 512, scale: 0.7 }, // shrink for safe area
];
for (const t of targets) {
  const png = encodePNG(drawIcon(t.size, t.scale), t.size);
  fs.writeFileSync(path.join(outDir, t.name), png);
  console.log('wrote', t.name, png.length, 'bytes');
}


// icon.svg is hand-maintained (see header); write it too so the pair stays in step.
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" role="img" aria-label="Waybill">
  <defs>
    <radialGradient id="g" cx="50%" cy="0%" r="90%">
      <stop offset="0" stop-color="#191F2E"/>
      <stop offset="1" stop-color="#0E1118"/>
    </radialGradient>
  </defs>
  <rect width="512" height="512" fill="url(#g)"/>
  <g transform="rotate(-45 256 256)" fill="#8FA8F0">
    <rect x="${256 - 339.4 * 0.5 + 339.4 * 0.2}" y="232" width="${339.4 * (0.3667 - 0.2)}" height="48" rx="11"/>
    <rect x="${256 - 339.4 * 0.5 + 339.4 * 0.4167}" y="232" width="${339.4 * (0.5833 - 0.4167)}" height="48" rx="11"/>
    <rect x="${256 - 339.4 * 0.5 + 339.4 * 0.6333}" y="232" width="${339.4 * (0.8 - 0.6333)}" height="48" rx="11"/>
  </g>
  <g fill="none" stroke="#EEECE6" stroke-width="15">
    <circle cx="140" cy="372" r="38.5"/><circle cx="372" cy="140" r="38.5"/>
  </g>
  <g fill="#EEECE6"><circle cx="140" cy="372" r="16"/><circle cx="372" cy="140" r="16"/></g>
</svg>
`;
fs.writeFileSync(path.join(outDir, 'icon.svg'), svg);
console.log('wrote icon.svg');
