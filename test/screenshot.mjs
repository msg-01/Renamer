/**
 * Captures a PNG of the running app through CDP, so the UI can be checked
 * visually rather than assumed to work because it compiled.
 *
 * Usage: launch with --remote-debugging-port=9222, then
 *   node test/screenshot.mjs <output.png> [javascript to run first]
 */
import { writeFileSync } from 'node:fs';

const PORT = 9222;
const output = process.argv[2] ?? 'screenshot.png';
const prelude = process.argv[3] ?? '';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findTarget() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const targets = await response.json();
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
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

const target = await findTarget();
const cdp = await connect(target.webSocketDebuggerUrl);

await cdp.send('Page.enable', {});

if (prelude) {
  const result = await cdp.send('Runtime.evaluate', {
    expression: prelude,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    console.error('prelude threw:', result.exceptionDetails.exception?.description);
  } else if (result.result?.value !== undefined) {
    console.log('prelude =>', JSON.stringify(result.result.value));
  }
}

// Let React paint whatever the prelude changed.
await sleep(600);

const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
writeFileSync(output, Buffer.from(shot.data, 'base64'));
console.log(`wrote ${output}`);

cdp.close();
process.exit(0);
