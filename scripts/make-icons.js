// Generates the PNG app icons (run once: node scripts/make-icons.js). Needs `sharp` (global install in this workspace).
const path = require('node:path');
let sharp;
try { sharp = require('sharp'); } catch { sharp = require(path.join(require('node:child_process').execSync('npm root -g').toString().trim(), 'sharp')); }
const out = path.join(__dirname, '..', 'public', 'icons');
const glyph = (pad) => `
  <g transform="translate(${pad} ${pad}) scale(${(512 - 2 * pad) / 512})">
    <path d="M96 268 L256 124 L416 268" fill="none" stroke="#fff" stroke-width="34" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M140 250 V388 H372 V250" fill="none" stroke="#fff" stroke-width="34" stroke-linecap="round" stroke-linejoin="round"/>
    <rect x="224" y="300" width="64" height="88" rx="10" fill="#fff"/>
  </g>`;
const svg = (pad, rounded) => `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="${rounded ? 112 : 0}" fill="#0f766e"/>${glyph(pad)}</svg>`;
(async () => {
  await sharp(Buffer.from(svg(0, true))).resize(512).png().toFile(path.join(out, 'icon-512.png'));
  await sharp(Buffer.from(svg(0, true))).resize(192).png().toFile(path.join(out, 'icon-192.png'));
  await sharp(Buffer.from(svg(70, false))).resize(512).png().toFile(path.join(out, 'icon-maskable-512.png'));
  console.log('icons written');
})();
