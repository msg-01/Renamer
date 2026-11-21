/**
 * End-to-end proof of the main <-> preload <-> renderer bridge.
 *
 * Drives the *real* app over the Chrome DevTools Protocol: the renderer calls
 * window.renamer, main touches the filesystem, and we assert on the results.
 *
 * Usage: launch the app with --remote-debugging-port=9222 first.
 */
const PORT = 9222;
const SANDBOX = process.env.RENAMER_SANDBOX;

if (!SANDBOX) {
  console.error('RENAMER_SANDBOX is not set');
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findTarget() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const targets = await response.json();
      const page = targets.find(
        (target) => target.type === 'page' && target.webSocketDebuggerUrl,
      );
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

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        'evaluation threw',
    );
  }
  return result.result.value;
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

async function main() {
  const target = await findTarget();
  const cdp = await connect(target.webSocketDebuggerUrl);

  const root = JSON.stringify(SANDBOX);
  const rule = JSON.stringify('^(?<base>.+)_[0-9a-f]{6}$');

  console.log('\n=== bridge is exposed ===');
  const version = await evaluate(cdp, 'window.renamer.getAppVersion()');
  check('window.renamer exists', typeof version, 'string');
  check('version is non-empty', version.length > 0, true);
  check(
    'no Node globals leak into the renderer',
    await evaluate(cdp, 'typeof require + "/" + typeof process'),
    'undefined/undefined',
  );

  console.log('\n=== scan through IPC ===');
  const scan = await evaluate(
    cdp,
    `window.renamer.scan({ rootPath: ${root}, pattern: ${rule}, scope: 'both' })`,
  );
  check('scan error', scan.error ?? null, null);
  check('all items surfaced', scan.items.length, 7);
  check('matched items', scan.items.filter((i) => i.matched).length, 4);
  check('outliers surfaced', scan.items.filter((i) => !i.matched).length, 3);
  check('no collisions', scan.collisions.length, 0);
  check('no existing targets', scan.existing.length, 0);

  console.log('\n=== apply through IPC, with verification ===');
  const result = await evaluate(
    cdp,
    `window.renamer.apply({ rootPath: ${root}, items: ${JSON.stringify(
      scan.items.filter((i) => i.status === 'PENDING' && i.matched),
    )}, verificationLevel: 'verification' })`,
  );
  check('apply error', result.error ?? null, null);
  check('renamed', result.renamedCount, 4);
  check('failed', result.failedCount, 0);
  check('verification ran', Boolean(result.verification), true);
  check('verification ok', result.verification?.ok, true);
  check('verification problems', result.verification?.problems?.length, 0);
  check('journal written', typeof result.logPath, 'string');

  console.log('\n=== history + revert through IPC ===');
  const runs = await evaluate(cdp, `window.renamer.listRuns(${root})`);
  check('one run recorded', runs.length, 1);
  check('run counts 4 renames', runs[0]?.renamedCount, 4);

  const preview = await evaluate(
    cdp,
    `window.renamer.readRun({ logPath: ${JSON.stringify(runs[0]?.logPath)} })`,
  );
  check('preview rows returned', preview.length, 4);
  check('preview rows are revertible', preview.filter((r) => r.status === 'OK').length, 4);
  check('preview keeps the original name', preview.some((r) => r.newName === 'photo.jpg'), true);

  const reverted = await evaluate(
    cdp,
    `window.renamer.revert({ logPath: ${JSON.stringify(runs[0]?.logPath)} })`,
  );
  check('revert error', reverted.error ?? null, null);
  check('reverted all', reverted.renamedCount, 4);
  check('revert failed', reverted.failedCount, 0);

  // Nested rename: a parent and a child both renamed, with an unrenamed folder
  // between them. Verification must not report false failures here.
  const nestedRoot = JSON.stringify(process.env.RENAMER_NESTED);
  console.log('\n=== nested rename verifies through IPC ===');

  const nestedScan = await evaluate(
    cdp,
    `window.renamer.scan({ rootPath: ${nestedRoot}, pattern: ${rule}, scope: 'folders' })`,
  );
  check('nested scan error', nestedScan.error ?? null, null);
  check('nested matched', nestedScan.items.filter((i) => i.matched).length, 2);

  const nestedResult = await evaluate(
    cdp,
    `window.renamer.apply({ rootPath: ${nestedRoot}, items: ${JSON.stringify(
      nestedScan.items.filter((i) => i.status === 'PENDING' && i.matched),
    )}, verificationLevel: 'verification' })`,
  );
  check('nested apply error', nestedResult.error ?? null, null);
  check('nested renamed', nestedResult.renamedCount, 2);
  check('nested verification ok (no false alarm)', nestedResult.verification?.ok, true);
  check('nested verification problems', nestedResult.verification?.problems, []);
  check('nested success flag', nestedResult.success, true);

  const nestedRuns = await evaluate(cdp, `window.renamer.listRuns(${nestedRoot})`);
  const nestedRevert = await evaluate(
    cdp,
    `window.renamer.revert({ logPath: ${JSON.stringify(nestedRuns[0]?.logPath)} })`,
  );
  check('nested revert', nestedRevert.renamedCount, 2);
  check('nested revert failed', nestedRevert.failedCount, 0);

  cdp.close();

  console.log(`\n${failures === 0 ? 'E2E PASSED' : `${failures} E2E CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('E2E crashed:', error);
  process.exit(1);
});
