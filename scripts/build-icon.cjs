/**
 * Builds build/icon.png and build/icon.ico from the app's own palette.
 *
 *   npx electron scripts/build-icon.cjs
 *
 * Renders an SVG in an offscreen window and rasterises it on a canvas, so the
 * icon keeps true transparency (capturePage on Windows composites onto the
 * window background). The .ico embeds PNG frames for 16–256 px.
 */
const { app, BrowserWindow, nativeImage } = require('electron');
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const SVG = `
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="pine" x1="0" y1="0" x2="0.35" y2="1">
      <stop offset="0" stop-color="#0f6b58"/>
      <stop offset="1" stop-color="#094b3e"/>
    </linearGradient>
  </defs>
  <rect x="28" y="28" width="968" height="968" rx="204" fill="url(#pine)"/>
  <rect x="56" y="56" width="912" height="912" rx="180" fill="none"
        stroke="#f4f1ea" stroke-opacity="0.13" stroke-width="6"/>
  <text x="512" y="648" text-anchor="middle"
        font-family="Segoe UI Variable Display, Segoe UI, sans-serif"
        font-weight="700" font-size="620"
        fill="#f4f1ea">R</text>
  <rect x="352" y="720" width="320" height="64" rx="32" fill="#d9a851"/>
</svg>`;

const HTML = `<!doctype html><meta charset="utf-8">
<body style="margin:0;background:transparent">
<script>
  window.render = async (svg) => {
    await document.fonts.ready;
    const image = new Image();
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 1024;
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0, 1024, 1024);
    return canvas.toDataURL('image/png');
  };
</script></body>`;

/** Packs PNG frames into a Vista-style .ico. */
function packIco(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // icon
  header.writeUInt16LE(frames.length, 4);

  const entries = [];
  let offset = 6 + frames.length * 16;
  for (const { size, png } of frames) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(size >= 256 ? 0 : size, 0);
    entry.writeUInt8(size >= 256 ? 0 : size, 1);
    entry.writeUInt8(0, 2); // palette
    entry.writeUInt8(0, 3); // reserved
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...entries, ...frames.map((frame) => frame.png)]);
}

app.disableHardwareAcceleration();

app
  .whenReady()
  .then(async () => {
    const win = new BrowserWindow({
      width: 1024,
      height: 1024,
      show: false,
      transparent: true,
      webPreferences: { offscreen: true, sandbox: true, contextIsolation: true },
    });

    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
    const dataUrl = await win.webContents.executeJavaScript(
      `window.render(${JSON.stringify(SVG)})`,
    );

    const image = nativeImage.createFromDataURL(dataUrl);
    if (image.isEmpty()) throw new Error('The icon canvas rendered nothing');

    const outDir = path.join(__dirname, '..', 'build');
    mkdirSync(outDir, { recursive: true });

    const full = image.resize({ width: 1024, height: 1024, quality: 'best' });
    writeFileSync(path.join(outDir, 'icon.png'), full.toPNG());

    const frames = [16, 24, 32, 48, 64, 128, 256].map((size) => ({
      size,
      png: image.resize({ width: size, height: size, quality: 'best' }).toPNG(),
    }));
    writeFileSync(path.join(outDir, 'icon.ico'), packIco(frames));

    const { width, height } = full.getSize();
    console.log(`icon.png ${width}x${height}`);
    console.log(`icon.ico ${frames.map((frame) => frame.size).join(', ')} px`);

    win.destroy();
    app.quit();
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
