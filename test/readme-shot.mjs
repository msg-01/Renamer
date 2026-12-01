/**
 * Regenerates docs/screenshot.png from the real app with an English-only
 * fixture, so the README never shows placeholder Arabic chapter names.
 *
 * Launch first: npm run dev -- --remoteDebuggingPort 9222
 * Then:          node test/readme-shot.mjs
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.RENAMER_CDP_PORT ?? 9222);
// A natural-looking library path, so the README shot does not show a temp dir.
const SANDBOX = path.join(os.homedir(), 'Documents', 'Library');
const OUT = path.resolve('docs/screenshot.png');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function makeSandbox() {
  const series = path.join(SANDBOX, 'Team X', 'Damn Reincarnation');
  const chapters = [
    'Chapter 1 - DR 1_a1b2c3',
    'Chapter 2 - DR 2_d4e5f6',
    'Chapter 3 - DR 3_aa11bb',
  ];

  await rm(SANDBOX, { recursive: true, force: true });
  for (const chapter of chapters) {
    await mkdir(path.join(series, chapter), { recursive: true });
  }

  await writeFile(path.join(series, 'notes.txt'), 'notes');
  await writeFile(path.join(series, chapters[0], 'page_01_a1b2c3.png'), 'png');
  await writeFile(path.join(series, chapters[0], 'page_02_d4e5f6.png'), 'png');
  await writeFile(path.join(series, chapters[0], 'cover.png'), 'png');

  await mkdir(path.join(SANDBOX, 'For Sale_ Fallen Lady, Never Used'), { recursive: true });

  const other = path.join(SANDBOX, 'Other Series', 'Chapter 1_bb5ec6');
  await mkdir(other, { recursive: true });
  await writeFile(path.join(other, 'x_cc22dd.jpg'), 'jpg');
}

async function findTarget() {
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const targets = await response.json();
      const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      const page = pages.find((t) => !t.url.startsWith('about:')) ?? pages[0];
      if (page) return page;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error('No CDP page target appeared');
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    let nextId = 1;

    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) return;
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
    });
    socket.addEventListener('error', () => reject(new Error('CDP socket failed')));
    socket.addEventListener('open', () => {
      resolve({
        send(method, params) {
          const id = nextId++;
          socket.send(JSON.stringify({ id, method, params }));
          return new Promise((res, rej) => pending.set(id, { resolve: res, reject: rej }));
        },
        close: () => socket.close(),
      });
    });
  });
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? 'evaluation threw');
  }
  return result.result.value;
}

async function waitFor(cdp, expression, attempts = 80) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      if (await evaluate(cdp, expression)) return true;
    } catch {
      /* navigating */
    }
    await sleep(250);
  }
  return false;
}

await makeSandbox();

const target = await findTarget();
const cdp = await connect(target.webSocketDebuggerUrl);
await cdp.send('Runtime.enable');

if (!(await waitFor(cdp, `Boolean(document.querySelector('.rail'))`))) {
  throw new Error('The interface never mounted');
}

await evaluate(cdp, `window.__renamerOpenFolder(${JSON.stringify(SANDBOX)}).then(() => true)`);

if (!(await waitFor(cdp, `document.querySelectorAll('.trow').length > 0`, 120))) {
  throw new Error('The tree never rendered rows');
}

// Show the Files scope: a file renamer's core job, and the file rows make the
// preview read at a glance. The rule itself comes from the saved session.
await evaluate(
  cdp,
  `[...document.querySelectorAll('.seg button')].find((b) => b.textContent.trim() === 'Files')?.click()`,
);
if (!(await waitFor(cdp, `document.querySelectorAll('.trow').length > 0`, 120))) {
  throw new Error('The file scope never rendered rows');
}

// Open every branch so the affected files are visible in the capture instead
// of hidden inside collapsed containers.
for (let round = 0; round < 4; round++) {
  const closed = await evaluate(
    cdp,
    `document.querySelectorAll('.trow[aria-expanded="false"]').length`,
  );
  if (!closed) break;
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.trow[aria-expanded="false"]')].forEach((row) => row.querySelector('.ttwist')?.click())`,
  );
  await sleep(250);
}

// Paper is the default theme; the tree is the default view. Give the layout a
// moment to settle so the capture is not mid-transition.
await sleep(800);

const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
await writeFile(OUT, Buffer.from(data, 'base64'));
console.log(`saved ${OUT}`);

// Report any non-ASCII text still visible, so an Arabic placeholder cannot
// slip back into the README shot unnoticed.
const nonAscii = await evaluate(
  cdp,
  `[...document.querySelectorAll('.trow, .rail, .head')]
     .map((el) => el.textContent)
     .join(' ')
     .match(/[^\\x00-\\x7F]/g) ?? []`,
);
console.log(`non-ASCII characters visible: ${nonAscii.length}`);

cdp.close();

// Leave no fixture behind in the user's Documents folder.
await rm(SANDBOX, { recursive: true, force: true });
process.exit(0);
