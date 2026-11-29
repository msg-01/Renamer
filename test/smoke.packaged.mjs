/**
 * Smoke test for a *packaged* build, where the dev hook is stripped.
 *
 * Launch first, e.g.:
 *   %LOCALAPPDATA%\Programs\Renamer\Renamer.exe --remote-debugging-port=9231
 *   node test/smoke.packaged.mjs
 *
 * Env: RENAMER_CDP_PORT (default 9231).
 */
const PORT = Number(process.env.RENAMER_CDP_PORT ?? 9231);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findTarget() {
  // A portable build spends ~20 s re-extracting before the renderer exists.
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const targets = await response.json();
      const pages = targets.filter(
        (target) => target.type === 'page' && target.webSocketDebuggerUrl,
      );
      const page = pages.find((target) => !target.url.startsWith('about:')) ?? pages[0];
      if (page) return page;
    } catch {
      // Debugger not up yet.
    }
    await sleep(250);
  }
  throw new Error('No CDP page target appeared');
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    const events = [];
    let nextId = 1;

    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) {
        events.push(message);
        return;
      }
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
    });

    socket.addEventListener('error', () => reject(new Error('CDP socket failed')));

    socket.addEventListener('open', () => {
      resolve({
        events,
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
      // Navigating; retry.
    }
    await sleep(250);
  }
  return false;
}

let failures = 0;
const check = (name, actual, expected) => {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`  ${same ? 'PASS' : 'FAIL'}  ${name}`);
  if (!same) {
    console.log(`        expected ${JSON.stringify(expected)}`);
    console.log(`        actual   ${JSON.stringify(actual)}`);
    failures++;
  }
};

const target = await findTarget();
const cdp = await connect(target.webSocketDebuggerUrl);
await cdp.send('Runtime.enable');
await cdp.send('Log.enable');

if (!(await waitFor(cdp, `Boolean(document.querySelector('.rail'))`))) {
  throw new Error('The packaged interface never mounted');
}

// Session restore could reopen the last folder from a previous run. Clear it
// and reload, so "first run" really is a first run.
await waitFor(
  cdp,
  `Boolean(document.querySelector('.empty h2'))
    || document.querySelectorAll('.trow').length > 0`,
);
await evaluate(
  cdp,
  `window.renamer.saveSettings({
    version: 1,
    lastSession: null,
    recentFolders: [],
    presets: []
  }).then(() => true)`,
);
const bootTime = await evaluate(cdp, `performance.timeOrigin`);
await cdp.send('Page.reload', { ignoreCache: false });
if (
  !(await waitFor(
    cdp,
    `performance.timeOrigin !== ${JSON.stringify(bootTime)}
      && document.readyState === 'complete'
      && Boolean(document.querySelector('.rail'))`,
  ))
) {
  throw new Error('The packaged interface never mounted after reload');
}

console.log('=== production bundle ===');
check(
  'the dev-only test hook is absent',
  await evaluate(cdp, `typeof window.__renamerOpenFolder`),
  'undefined',
);
check(
  'the shell is the new one',
  await evaluate(cdp, `document.querySelectorAll('.rail section').length > 0`),
  true,
);
check(
  'first run asks for a folder',
  await evaluate(cdp, `document.querySelector('.empty h2')?.textContent`),
  'Pick a folder to begin',
);
check(
  'no placeholder rows',
  await evaluate(cdp, `document.querySelectorAll('.trow').length`),
  0,
);
check(
  'no invented target count',
  await evaluate(cdp, `document.querySelector('.head p b')?.textContent ?? null`),
  null,
);
check(
  'no checkboxes before a scan',
  await evaluate(cdp, `document.querySelectorAll('input.box').length`),
  0,
);

console.log('\n=== theme switch in the packaged build ===');
await evaluate(
  cdp,
  `[...document.querySelectorAll('.switch button')].find((b) => b.textContent.trim() === 'Darkroom')?.click()`,
);
await sleep(400);
check(
  'dark theme applies',
  await evaluate(cdp, `getComputedStyle(document.body).backgroundColor`),
  'rgb(14, 17, 16)',
);
check(
  'dark theme persists',
  await evaluate(cdp, `localStorage.getItem('renamer-theme')`),
  'darkroom',
);
await evaluate(
  cdp,
  `[...document.querySelectorAll('.switch button')].find((b) => b.textContent.trim() === 'Paper')?.click()`,
);
await sleep(300);

const errors = cdp.events.filter(
  (event) =>
    event.method === 'Runtime.exceptionThrown' ||
    (event.method === 'Log.entryAdded' && event.params?.entry?.level === 'error'),
);
check('no renderer errors', errors.length, 0);
for (const error of errors.slice(0, 5)) console.log('        ' + JSON.stringify(error.params));

cdp.close();
console.log(failures === 0 ? '\nPACKAGED SMOKE PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
