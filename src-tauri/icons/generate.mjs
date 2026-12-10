// Render the HeadFacility Headscale-series (Rose Matrix Bridge) icon system
// without external image tooling: SVG sources, PNGs, Windows .ico, macOS .icns,
// light/dark app icons, and light/dark Windows taskbar tray icons.
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

const chunk = (type, data) => {
  const payload = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const byte of payload) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return Buffer.concat([u32(data.length), payload, u32((~crc) >>> 0)]);
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const mix = (a, b, t) => a + (b - a) * t;

function sdRoundedBox(px, py, cx, cy, hx, hy, r) {
  const qx = Math.abs(px - cx) - (hx - r);
  const qy = Math.abs(py - cy) - (hy - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdCircle(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r;
}

function over(dst, src) {
  const sa = src[3] / 255;
  if (sa <= 0) return dst;
  const da = dst[3] / 255;
  const oa = sa + da * (1 - sa);
  if (oa <= 0) return [0, 0, 0, 0];
  return [
    (src[0] * sa + dst[0] * da * (1 - sa)) / oa,
    (src[1] * sa + dst[1] * da * (1 - sa)) / oa,
    (src[2] * sa + dst[2] * da * (1 - sa)) / oa,
    oa * 255,
  ];
}

function coverage(sd, aa) {
  return clamp(0.5 - sd / aa, 0, 1);
}

const APP_THEMES = {
  light: {
    bgTop: [255, 255, 255],
    bgBottom: [244, 246, 249],
    border: [215, 221, 230],
    rose: [226, 107, 150],
    roseGlow: [226, 107, 150, 14],
    ink: [30, 32, 36],
    muted: [213, 211, 208],
    bridgeDot: [226, 107, 150],
  },
  dark: {
    bgTop: [28, 32, 43],
    bgBottom: [19, 22, 30],
    border: [43, 50, 66],
    rose: [248, 181, 203],
    roseGlow: [248, 181, 203, 18],
    ink: [241, 239, 234],
    muted: [54, 60, 73],
    bridgeDot: [248, 181, 203],
  },
};

// Option A · Rose Matrix Bridge (64x64 coordinate space)
function makeAppDrawer(themeKey) {
  const pal = APP_THEMES[themeKey];
  const inkDots = [
    [32, 18.5],
    [45.5, 18.5],
    [18.5, 32],
    [18.5, 45.5],
  ];
  const mutedDots = [
    [32, 45.5],
    [45.5, 45.5],
  ];

  return (x, y, aa) => {
    let col = [0, 0, 0, 0];

    // Outer squircle card (1.5..62.5, r=15)
    const cardSd = sdRoundedBox(x, y, 32, 32, 30.5, 30.5, 15);
    const cardCov = coverage(cardSd, aa);
    if (cardCov <= 0) return col;

    const gradT = clamp((x + y) / 128, 0, 1);
    const bg = [
      mix(pal.bgTop[0], pal.bgBottom[0], gradT),
      mix(pal.bgTop[1], pal.bgBottom[1], gradT),
      mix(pal.bgTop[2], pal.bgBottom[2], gradT),
      cardCov * 255,
    ];
    col = over(col, bg);

    // Crisp 1.6px inner border
    const innerSd = sdRoundedBox(x, y, 32, 32, 29.0, 29.0, 13.6);
    const borderCov = clamp(cardCov - coverage(innerSd, aa), 0, 1);
    if (borderCov > 0) {
      col = over(col, [pal.border[0], pal.border[1], pal.border[2], borderCov * 255]);
    }

    // Subtle rose ambient halo around primary head node
    const haloDist = Math.hypot(x - 18.5, y - 18.5);
    if (haloDist < 10.5) {
      const haloAlpha = (1 - haloDist / 10.5) * pal.roseGlow[3] * cardCov;
      col = over(col, [pal.roseGlow[0], pal.roseGlow[1], pal.roseGlow[2], haloAlpha]);
    }

    // Row 1 col 1: Headscale Rose primary head dot
    const roseCov = coverage(sdCircle(x, y, 18.5, 18.5, 5.2), aa);
    if (roseCov > 0) {
      col = over(col, [pal.rose[0], pal.rose[1], pal.rose[2], roseCov * 255]);
    }

    // Active ink matrix dots forming F skeleton
    for (const [cx, cy] of inkDots) {
      const cov = coverage(sdCircle(x, y, cx, cy, 4.6), aa);
      if (cov > 0) {
        col = over(col, [pal.ink[0], pal.ink[1], pal.ink[2], cov * 255]);
      }
    }

    // Row 2 tunnel bridge pill (center -> right)
    const pillCov = coverage(sdRoundedBox(x, y, 38.75, 32, 11.35, 4.6, 4.6), aa);
    if (pillCov > 0) {
      col = over(col, [pal.ink[0], pal.ink[1], pal.ink[2], pillCov * 255]);
    }

    // Rose endpoint dot inside the tunnel bridge pill
    const bridgeDotCov = coverage(sdCircle(x, y, 45.5, 32, 2.25), aa);
    if (bridgeDotCov > 0) {
      col = over(col, [pal.bridgeDot[0], pal.bridgeDot[1], pal.bridgeDot[2], bridgeDotCov * 255]);
    }

    // Muted lattice dots (row 3 middle & right)
    for (const [cx, cy] of mutedDots) {
      const cov = coverage(sdCircle(x, y, cx, cy, 4.6), aa);
      if (cov > 0) {
        col = over(col, [pal.muted[0], pal.muted[1], pal.muted[2], cov * 255]);
      }
    }

    return col;
  };
}

// Windows & macOS Tray Icon (24x24 coordinate space -> rendered at 32x32 for sharp HiDPI)
// taskbarTheme: 'dark' (bright glyph for dark taskbar) | 'light' (dark ink glyph for light taskbar)
function makeTrayDrawer(state, taskbarTheme) {
  const isDarkTaskbar = taskbarTheme === 'dark';
  const ink = isDarkTaskbar ? [241, 245, 249] : [30, 41, 59];
  const muted = isDarkTaskbar ? [241, 245, 249, 76] : [30, 41, 59, 68];
  const rose = state === 'offline'
    ? muted
    : isDarkTaskbar
      ? [248, 181, 203, 255]
      : [223, 102, 145, 255];
  const activeInk = state === 'offline' ? muted : [ink[0], ink[1], ink[2], 255];
  const badge =
    state === 'online'
      ? [16, 185, 129, 255]
      : state === 'pending'
        ? [245, 158, 11, 255]
        : isDarkTaskbar
          ? [148, 163, 184, 255]
          : [100, 116, 139, 255];

  const inkDots = [
    [12, 5],
    [19, 5],
    [5, 12],
    [5, 19],
  ];

  return (x, y, aa) => {
    let col = [0, 0, 0, 0];

    // Rose head dot (top-left)
    const roseCov = coverage(sdCircle(x, y, 5, 5, 2.5), aa);
    if (roseCov > 0) {
      col = over(col, [rose[0], rose[1], rose[2], rose[3] * roseCov]);
    }

    // F-matrix dots
    for (const [cx, cy] of inkDots) {
      const cov = coverage(sdCircle(x, y, cx, cy, 2.25), aa);
      if (cov > 0) {
        col = over(col, [activeInk[0], activeInk[1], activeInk[2], activeInk[3] * cov]);
      }
    }

    // Row 2 tunnel pill
    const pillCov = coverage(sdRoundedBox(x, y, 15.5, 12, 5.75, 2.25, 2.25), aa);
    if (pillCov > 0) {
      col = over(col, [activeInk[0], activeInk[1], activeInk[2], activeInk[3] * pillCov]);
    }

    // Muted bottom-center dot
    const mutedCov = coverage(sdCircle(x, y, 12, 19, 2.05), aa);
    if (mutedCov > 0) {
      col = over(col, [muted[0], muted[1], muted[2], muted[3] * mutedCov]);
    }

    // Clear ring cutout around bottom-right status badge for clean legibility
    const ringCov = coverage(sdCircle(x, y, 18.5, 18.5, 4.1), aa);
    if (ringCov > 0) {
      col = [col[0], col[1], col[2], col[3] * (1 - ringCov)];
    }

    // Status dot (online green / pending amber / offline slate)
    const badgeCov = coverage(sdCircle(x, y, 18.5, 18.5, 3.0), aa);
    if (badgeCov > 0) {
      col = over(col, [badge[0], badge[1], badge[2], badge[3] * badgeCov]);
    }

    return col;
  };
}

function renderPng(size, coordSize, draw) {
  const stride = 1 + 4 * size;
  const raw = Buffer.alloc(stride * size);
  const samples = size <= 128 ? 4 : 2;
  const aa = coordSize / size;
  const sampleScale = 1 / samples;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const px = ((x + (sx + 0.5) * sampleScale) * coordSize) / size;
          const py = ((y + (sy + 0.5) * sampleScale) * coordSize) / size;
          const p = draw(px, py, aa);
          const alpha = p[3];
          r += p[0] * alpha;
          g += p[1] * alpha;
          b += p[2] * alpha;
          a += alpha;
        }
      }
      const offset = y * stride + 1 + x * 4;
      if (a > 0) {
        raw[offset] = clamp(Math.round(r / a), 0, 255);
        raw[offset + 1] = clamp(Math.round(g / a), 0, 255);
        raw[offset + 2] = clamp(Math.round(b / a), 0, 255);
      }
      raw[offset + 3] = clamp(Math.round(a / (samples * samples)), 0, 255);
    }
  }

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', Buffer.concat([u32(size), u32(size), Buffer.from([8, 6, 0, 0, 0])])),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildSvg(mode) {
  if (mode === 'adaptive') {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <style>
    .card { fill: url(#hf-light); stroke: #D7DDE6; }
    .ink { fill: #1E2024; }
    .muted { fill: #D5D3D0; }
    .rose { fill: #E26B96; }
    @media (prefers-color-scheme: dark) {
      .card { fill: url(#hf-dark); stroke: #2B3242; }
      .ink { fill: #F1EFEA; }
      .muted { fill: #363C49; }
      .rose { fill: #F8B5CB; }
    }
  </style>
  <defs>
    <linearGradient id="hf-light" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#FFFFFF"/>
      <stop offset="100%" stop-color="#F4F6F9"/>
    </linearGradient>
    <linearGradient id="hf-dark" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#1C202B"/>
      <stop offset="100%" stop-color="#13161E"/>
    </linearGradient>
  </defs>
  <rect class="card" x="1.5" y="1.5" width="61" height="61" rx="15" stroke-width="1.5"/>
  <circle class="rose" cx="18.5" cy="18.5" r="5.2"/>
  <circle class="ink" cx="32" cy="18.5" r="4.6"/>
  <circle class="ink" cx="45.5" cy="18.5" r="4.6"/>
  <circle class="ink" cx="18.5" cy="32" r="4.6"/>
  <rect class="ink" x="27.4" y="27.4" width="22.7" height="9.2" rx="4.6"/>
  <circle class="rose" cx="45.5" cy="32" r="2.25"/>
  <circle class="ink" cx="18.5" cy="45.5" r="4.6"/>
  <circle class="muted" cx="32" cy="45.5" r="4.6"/>
  <circle class="muted" cx="45.5" cy="45.5" r="4.6"/>
</svg>
`;
  }

  const isDark = mode === 'dark';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <defs>
    <linearGradient id="hf-bg" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${isDark ? '#1C202B' : '#FFFFFF'}"/>
      <stop offset="100%" stop-color="${isDark ? '#13161E' : '#F4F6F9'}"/>
    </linearGradient>
  </defs>
  <rect x="1.5" y="1.5" width="61" height="61" rx="15" fill="url(#hf-bg)" stroke="${isDark ? '#2B3242' : '#D7DDE6'}" stroke-width="1.5"/>
  <circle cx="18.5" cy="18.5" r="5.2" fill="${isDark ? '#F8B5CB' : '#E26B96'}"/>
  <circle cx="32" cy="18.5" r="4.6" fill="${isDark ? '#F1EFEA' : '#1E2024'}"/>
  <circle cx="45.5" cy="18.5" r="4.6" fill="${isDark ? '#F1EFEA' : '#1E2024'}"/>
  <circle cx="18.5" cy="32" r="4.6" fill="${isDark ? '#F1EFEA' : '#1E2024'}"/>
  <rect x="27.4" y="27.4" width="22.7" height="9.2" rx="4.6" fill="${isDark ? '#F1EFEA' : '#1E2024'}"/>
  <circle cx="45.5" cy="32" r="2.25" fill="${isDark ? '#F8B5CB' : '#E26B96'}"/>
  <circle cx="18.5" cy="45.5" r="4.6" fill="${isDark ? '#F1EFEA' : '#1E2024'}"/>
  <circle cx="32" cy="45.5" r="4.6" fill="${isDark ? '#363C49' : '#D5D3D0'}"/>
  <circle cx="45.5" cy="45.5" r="4.6" fill="${isDark ? '#363C49' : '#D5D3D0'}"/>
</svg>
`;
}

const write = (name, data) => writeFileSync(new URL(name, import.meta.url), data);

// Write SVG master sources (light, dark, prefers-color-scheme adaptive)
write('icon-light.svg', buildSvg('light'));
write('icon-dark.svg', buildSvg('dark'));
write('icon-adaptive.svg', buildSvg('adaptive'));

// Render bundle app icons (dark slate squircle stands out sharply on both light and dark wallpapers/taskbars,
// while runtime window icon also switches dynamically between app-light.png and app-dark.png).
const sizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const darkDrawer = makeAppDrawer('dark');
const lightDrawer = makeAppDrawer('light');
const darkImages = new Map(sizes.map((size) => [size, renderPng(size, 64, darkDrawer)]));

for (const [name, size] of [
  ['32x32.png', 32],
  ['128x128.png', 128],
  ['128x128@2x.png', 256],
]) {
  write(name, darkImages.get(size));
}

// Dual-theme runtime window icons (used by Tauri on theme change)
write('app-dark.png', darkImages.get(128));
write('app-light.png', renderPng(128, 64, lightDrawer));

// Tray icons: default (for dark Windows taskbar / macOS dark menu bar) + light-taskbar variants
for (const state of ['offline', 'online', 'pending']) {
  write(`tray-${state}.png`, renderPng(32, 24, makeTrayDrawer(state, 'dark')));
  write(`tray-${state}-light.png`, renderPng(32, 24, makeTrayDrawer(state, 'light')));
}

// Windows multi-resolution icon.ico
const icoSizes = sizes.filter((size) => size <= 256);
const header = Buffer.alloc(6 + icoSizes.length * 16);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(icoSizes.length, 4);
let offset = header.length;
const layers = icoSizes.map((size, index) => {
  const image = darkImages.get(size);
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

// macOS multi-resolution icon.icns
const macLayers = [
  ['icp4', 16],
  ['icp5', 32],
  ['icp6', 64],
  ['ic07', 128],
  ['ic08', 256],
  ['ic09', 512],
  ['ic10', 1024],
  ['ic11', 32],
  ['ic12', 64],
  ['ic13', 256],
  ['ic14', 512],
].map(([type, size]) => {
  const img = darkImages.get(size);
  return Buffer.concat([Buffer.from(type), u32(img.length + 8), img]);
});
write(
  'icon.icns',
  Buffer.concat([
    Buffer.from('icns'),
    u32(8 + macLayers.reduce((sum, part) => sum + part.length, 0)),
    ...macLayers,
  ]),
);

console.log('Generated HeadFacility Rose Matrix Bridge icon set successfully.');
