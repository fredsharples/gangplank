#!/usr/bin/env node
// Draws GangPlank's home-screen icon (a ferry on the water, in the board's slate, cream and brass)
// and renders the PNG sizes phones want into public/icons/. Run after changing the drawing:
//   NODE_PATH=$(npm root -g) node scripts/build-icons.js     (needs Playwright with Chromium)
const fs = require("fs");
const path = require("path");
const out = path.join(__dirname, "..", "public", "icons");
const SLATE = "#2b3a40", CREAM = "#efe4c8", BRASS = "#b8955a";

// The ferry, drawn in a 512 box: hull, two decks of windows, wheelhouse, mast, and two waves.
const ferry = `
  <g stroke-linejoin="round" stroke-linecap="round">
    <path d="M70 286 L442 286 L408 352 Q402 362 390 362 L128 362 Q114 362 108 350 Z" fill="${CREAM}"/>
    <rect x="110" y="300" width="292" height="9" rx="4" fill="${BRASS}"/>
    <path d="M118 286 L132 222 Q134 214 142 214 L378 214 Q386 214 389 222 L404 286 Z" fill="${CREAM}"/>
    <g fill="${SLATE}">${[0, 1, 2, 3, 4, 5].map((i) => `<rect x="${150 + i * 37}" y="232" width="24" height="32" rx="5"/>`).join("")}</g>
    <path d="M178 214 L190 168 Q192 160 200 160 L318 160 Q326 160 328 168 L340 214 Z" fill="${CREAM}"/>
    <g fill="${SLATE}">${[0, 1, 2].map((i) => `<rect x="${206 + i * 38}" y="176" width="26" height="24" rx="5"/>`).join("")}</g>
    <rect x="252" y="112" width="10" height="50" rx="4" fill="${BRASS}"/>
    <path d="M262 116 L300 128 L262 140 Z" fill="${BRASS}"/>
    <path d="M60 392 q32 -20 64 0 t64 0 t64 0 t64 0 t64 0 t64 0" fill="none" stroke="${BRASS}" stroke-width="14"/>
    <path d="M92 428 q32 -20 64 0 t64 0 t64 0 t64 0 t64 0" fill="none" stroke="${BRASS}" stroke-width="10" opacity=".6"/>
  </g>`;
// scale: how much of the square the drawing fills (maskable icons keep it in the middle 80%).
const svg = (scale, round = 0) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="${round}" fill="${SLATE}"/>
  <g transform="translate(256 270) scale(${scale}) translate(-256 -270)">${ferry}</g>
</svg>`;

fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "icon.svg"), svg(1, 96)); // the browser tab's icon
(async () => {
  const { chromium } = require("playwright");
  const b = await chromium.launch();
  const p = await b.newPage();
  const shot = async (file, size, scale) => {
    await p.setViewportSize({ width: size, height: size });
    await p.setContent(`<html><body style="margin:0">${svg(scale).replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`);
    await p.screenshot({ path: path.join(out, file), omitBackground: false });
  };
  await shot("apple-touch-icon.png", 180, 1); // iPhone rounds the corners itself
  await shot("icon-192.png", 192, 1);
  await shot("icon-512.png", 512, 1);
  await shot("maskable-512.png", 512, 0.78); // Android may crop to a circle: keep the ferry inside
  await shot("favicon-32.png", 32, 1.08);
  await b.close();
  console.log("built public/icons/");
})();
