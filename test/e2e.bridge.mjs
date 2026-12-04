/**
 * End-to-end proof of the main <-> preload <-> renderer bridge.
 *
 * Drives the *real* app over the Chrome DevTools Protocol: the renderer calls
 * window.renamer, main touches the filesystem, and we assert on the results.
 *
 * Usage: launch the app with --remote-debugging-port=9222 first.
 */
import { promises as fs } from 'node:fs';

const PORT = Number(process.env.RENAMER_CDP_PORT ?? 9222);
const SANDBOX = process.env.RENAMER_SANDBOX;

if (!SANDBOX) {
  console.error('RENAMER_SANDBOX is not set');
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findTarget() {
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const targets = await response.json();
      const pages = targets.filter(
        (target) => target.type === 'page' && target.webSocketDebuggerUrl,
      );
      // A portable build briefly exposes an about:blank page while it
      // extracts. Prefer the real renderer; never attach to the placeholder.
      const page =
        pages.find((target) => !target.url.startsWith('about:')) ?? pages[0];
      if (page) return page;
    } catch {
      // Debugger not up yet.
    }
    await sleep(250);
  }
  throw new Error('No CDP page target appeared');
}

/**
 * The page can navigate after we attach (portable extraction, reloads), which
 * destroys the execution context. Poll until the preload bridge is live.
 */
async function waitForBridge(cdp) {
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      const result = await cdp.send('Runtime.evaluate', {
        expression: 'typeof window.renamer',
        returnByValue: true,
      });
      if (result.result?.value === 'object') return;
    } catch {
      // Context destroyed mid-navigation; try again.
    }
    await sleep(250);
  }
  throw new Error('window.renamer never appeared');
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

/**
 * Progress events travel over a separate IPC channel from the invoke reply, so
 * the final event can land just after the promise resolves. Poll instead of
 * assuming ordering.
 */
async function waitForProgress(cdp, expectedDone, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  let seen = [];

  while (Date.now() < deadline) {
    seen = await evaluate(cdp, 'window.__progress');
    if (seen.at(-1)?.done === expectedDone) return seen;
    await sleep(50);
  }

  return seen;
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
  await waitForBridge(cdp);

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
  await evaluate(
    cdp,
    `window.__progress = []; window.__offProgress = window.renamer.onApplyProgress((p) => window.__progress.push(p))`,
  );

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

  const progress = await waitForProgress(cdp, 4);
  check('progress streamed to the renderer', progress.length > 0, true);
  check('progress reaches the total', progress.at(-1)?.done, 4);
  check('progress total matches the batch', progress.at(-1)?.total, 4);
  check('progress names the last item', typeof progress.at(-1)?.current, 'string');
  await evaluate(cdp, 'window.__offProgress(); window.__progress = []');

  console.log('\n=== history + revert through IPC ===');
  const runs = await evaluate(cdp, `window.renamer.listRuns(${root})`);
  check('one run recorded', runs.length, 1);
  check('run counts 4 renames', runs[0]?.renamedCount, 4);

  const preview = await evaluate(
    cdp,
    `window.renamer.previewRevert({ logPath: ${JSON.stringify(runs[0]?.logPath)} })`,
  );
  check('preview plan returned', preview?.rows?.length, 4);
  check('preview rows are revertible', preview.rows.filter((r) => r.status === 'OK').length, 4);
  check('preview rows are unblocked', preview.rows.filter((r) => r.blocked).length, 0);
  check('preview keeps the original name', preview.rows.some((r) => r.restoreName === 'photo_abc123.jpg'), true);
  check(
    'preview resolves the renamed path',
    preview.rows.some((r) => r.currentPath.endsWith('photo.jpg')),
    true,
  );

  const reverted = await evaluate(
    cdp,
    `window.renamer.revert({ logPath: ${JSON.stringify(runs[0]?.logPath)} })`,
  );
  check('revert error', reverted.error ?? null, null);
  check('reverted all', reverted.renamedCount, 4);
  check('revert failed', reverted.failedCount, 0);

  console.log('\n=== apply stays inside the folder it declares ===');
  const boundaryScan = await evaluate(
    cdp,
    `window.renamer.scan({ rootPath: ${JSON.stringify(process.env.RENAMER_NESTED)}, pattern: ${rule}, scope: 'folders' })`,
  );
  check('second folder scans', boundaryScan.error ?? null, null);

  const outside = await evaluate(
    cdp,
    `window.renamer.apply({ rootPath: ${root}, items: ${JSON.stringify(
      boundaryScan.items.slice(0, 1),
    )} })`,
  );
  check(
    'apply refuses a path from another scanned folder',
    /outside the scanned folder/.test(outside.error ?? ''),
    true,
  );

  const dupItems = [
    {
      oldPath: `${SANDBOX}\\photo_abc123.jpg`,
      oldName: 'photo_abc123.jpg',
      newName: 'dup.jpg',
      type: 'file',
      status: 'PENDING',
      matched: true,
      depth: 1,
    },
    {
      oldPath: `${SANDBOX}\\Chapter 3_def456.png`,
      oldName: 'Chapter 3_def456.png',
      newName: 'dup.jpg',
      type: 'file',
      status: 'PENDING',
      matched: true,
      depth: 1,
    },
  ];
  const duplicate = await evaluate(
    cdp,
    `window.renamer.apply({ rootPath: ${root}, items: ${JSON.stringify(dupItems)} })`,
  );
  check(
    'apply refuses two rows with one target name',
    /both be renamed/.test(duplicate.error ?? ''),
    true,
  );

  const takenItems = [
    {
      oldPath: `${SANDBOX}\\photo_abc123.jpg`,
      oldName: 'photo_abc123.jpg',
      newName: 'normal.txt',
      type: 'file',
      status: 'PENDING',
      matched: true,
      depth: 1,
    },
  ];
  const taken = await evaluate(
    cdp,
    `window.renamer.apply({ rootPath: ${root}, items: ${JSON.stringify(takenItems)} })`,
  );
  check(
    'apply refuses a target that already exists',
    /already exists/.test(taken.error ?? ''),
    true,
  );

  // None of the refused batches may have touched the disk.
  const intact = await evaluate(
    cdp,
    `window.renamer.scan({ rootPath: ${root}, pattern: ${rule}, scope: 'both' })`,
  );
  check('refused batches rename nothing', intact.items.filter((i) => i.matched).length, 4);

  console.log('\n=== edited names re-check against disk ===');
  const photoPath = `${SANDBOX}\\photo_abc123.jpg`;
  const takenCheck = await evaluate(
    cdp,
    `window.renamer.checkTargets({ rootPath: ${root}, items: [{ oldPath: ${JSON.stringify(
      photoPath,
    )}, newName: 'normal.txt' }] })`,
  );
  check('target check reports a taken name', takenCheck.includes(photoPath), true);
  const freeCheck = await evaluate(
    cdp,
    `window.renamer.checkTargets({ rootPath: ${root}, items: [{ oldPath: ${JSON.stringify(
      photoPath,
    )}, newName: 'free-name.jpg' }] })`,
  );
  check('target check clears a free name', freeCheck.length, 0);

  console.log('\n=== true case-only apply through IPC ===');
  const caseOnlyItems = [
    {
      oldPath: photoPath,
      oldName: 'photo_abc123.jpg',
      newName: 'PHOTO_ABC123.JPG',
      type: 'file',
      status: 'PENDING',
      matched: true,
      depth: 1,
    },
  ];
  const caseOnly = await evaluate(
    cdp,
    `window.renamer.apply({ rootPath: ${root}, items: ${JSON.stringify(
      caseOnlyItems,
    )}, verificationLevel: 'standard' })`,
  );
  check('case-only apply error', caseOnly.error ?? null, null);
  check('case-only renamed', caseOnly.renamedCount, 1);
  const caseEntries = await fs.readdir(SANDBOX);
  check('case-only name is on disk', caseEntries.includes('PHOTO_ABC123.JPG'), true);
  check('old casing is gone', caseEntries.includes('photo_abc123.jpg'), false);

  const caseRevert = await evaluate(
    cdp,
    `window.renamer.revert({ logPath: ${JSON.stringify(caseOnly.logPath)} })`,
  );
  check('case-only revert error', caseRevert.error ?? null, null);
  check('case-only reverted', caseRevert.renamedCount, 1);
  const restoredEntries = await fs.readdir(SANDBOX);
  check('original casing restored', restoredEntries.includes('photo_abc123.jpg'), true);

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
  check('unsubscribe stops the progress stream', await evaluate(cdp, 'window.__progress.length'), 0);

  console.log('\n=== rule inference and per-type rules through IPC ===');
  const blkom = [
    {
      current: '[Blkom.com] Kusuriya no Hitorigoto 3rd Season Ep8 [720p].mp4',
      desired: 'Kusuriya no Hitorigoto S3 Ep 08.mp4',
    },
    {
      current: '[Blkom.com] Kusuriya no Hitorigoto 3rd Season Ep7 [720p].mp4',
      desired: 'Kusuriya no Hitorigoto S3 Ep 07.mp4',
    },
    {
      current: '[Blkom.com] Kusuriya no Hitorigoto 3rd Season Ep6 [720p].mp4',
      desired: 'Kusuriya no Hitorigoto S3 Ep 06.mp4',
    },
  ];

  const patternInfer = await evaluate(
    cdp,
    `window.renamer.inferRule({ examples: ${JSON.stringify(blkom)}, mode: 'pattern' })`,
  );
  check('pattern inference refuses a rewrite', patternInfer.ok, false);
  check('and says it cannot be expressed', patternInfer.reason, 'cannot-express');

  const replaceInfer = await evaluate(
    cdp,
    `window.renamer.inferRule({ examples: ${JSON.stringify(blkom)}, mode: 'replace' })`,
  );
  check('replace inference succeeds', replaceInfer.ok, true);
  check('it returns replace steps', replaceInfer.rule?.kind, 'replace');
  check('and enough of them', (replaceInfer.rule?.steps?.length ?? 0) >= 3, true);
  check('confidence rides a success over IPC', replaceInfer.confidence?.level, 'high');

  const relaxedInfer = await evaluate(
    cdp,
    `window.renamer.inferRule({ examples: ${JSON.stringify([
      { current: 'Ep1 X', desired: 'Episode 1 Y' },
      { current: 'Ep2 X', desired: 'Episode 2 Y' },
      { current: 'Ep3 X', desired: 'Episode 3 Y' },
    ])}, mode: 'replace', relaxed: true })`,
  );
  check('relaxed inference succeeds over IPC', relaxedInfer.ok, true);
  check('the relaxed rule is steps', relaxedInfer.rule?.kind, 'replace');
  check('relaxed confidence is downgraded', relaxedInfer.confidence?.level, 'medium');

  const conflictedInfer = await evaluate(
    cdp,
    `window.renamer.inferRule({ examples: ${JSON.stringify([
      { current: 'Ep1', desired: 'Ep 01' },
      { current: 'Ep2', desired: 'Ep 02' },
      { current: 'Ep3', desired: 'Episode 3' },
    ])}, mode: 'replace' })`,
  );
  check('the failure keeps its reason', conflictedInfer.reason, 'cannot-express');
  check('the conflict crosses the bridge', conflictedInfer.conflict?.current, 'Ep3');

  // The preview must agree with the scan it dry-runs, row for row.
  const inferDryScan = await evaluate(
    cdp,
    `window.renamer.scan({ rootPath: ${root}, scope: 'files', pattern: '^(?<base>.+)_[0-9a-f]{6}$' })`,
  );
  const inferDry = await evaluate(
    cdp,
    `window.renamer.previewInference({ rule: { kind: 'pattern', pattern: '^(?<base>.+)_[0-9a-f]{6}$' }, rootPath: ${root} })`,
  );
  check('the preview totals the scanned rows', inferDry.total, inferDryScan.items.length);
  check(
    'the preview matches the scan row for row',
    inferDry.matched,
    inferDryScan.items.filter((item) => item.matched && item.newName !== item.oldName).length,
  );
  check(
    'unchanged rows agree too',
    inferDry.unchanged,
    inferDryScan.items.filter((item) => item.matched && item.newName === item.oldName).length,
  );
  check('samples are capped at eight', inferDry.samples.length <= 8, true);

  const wrongRoot = await evaluate(
    cdp,
    `window.renamer.previewInference({ rule: { kind: 'pattern', pattern: '^(?<base>.+)$' }, rootPath: 'C:\\\\' })`,
  );
  check('another root gets an error, not names', !!wrongRoot.error, true);
  check('another root previews nothing', wrongRoot.total, 0);

  const malformedPreview = await evaluate(
    cdp,
    `window.renamer.previewInference({ rule: { kind: 'replace', steps: [{ kind: 'strip', characters: 1, replace: '' }] }, rootPath: ${root} })`,
  );
  check('a malformed step over IPC is an error result', !!malformedPreview.error, true);

  const rulesScan = await evaluate(
    cdp,
    `window.renamer.scan({ rootPath: ${root}, scope: 'both', rules: { files: ${JSON.stringify(
      replaceInfer.rule,
    )} } })`,
  );
  check('rules scan error', rulesScan.error ?? null, null);
  check('the unruled type is reported', rulesScan.ruleGaps, ['folders']);
  check(
    'and is not previewed',
    rulesScan.items.every((item) => item.type === 'file'),
    true,
  );

  const brokenRule = await evaluate(
    cdp,
    `window.renamer.scan({ rootPath: ${root}, scope: 'files', rules: { files: { kind: 'pattern', pattern: '([' } } })`,
  );
  check(
    'a broken rule comes back as a message, not a rejection',
    /invalid regular expression/.test(brokenRule.error ?? ''),
    true,
  );
  check('and produces no rows', brokenRule.items.length, 0);

  console.log('\n=== settings through IPC ===');

  const emptyDoc = { version: 1, lastSession: null, recentFolders: [], presets: [] };
  const cleared = await evaluate(
    cdp,
    `window.renamer.saveSettings(${JSON.stringify(emptyDoc)})`,
  );
  check('save returns a document', cleared.version, 1);
  check('and an empty recent list', cleared.recentFolders, []);

  const storedDoc = {
    version: 1,
    lastSession: {
      rootPath: SANDBOX,
      scope: 'both',
      depthLevel: 2,
      depthMode: 'only',
      depthSource: 'manual',
      rule: {
        files: {
          mode: 'regex',
          pattern: '^(?<base>.+)_[0-9a-f]{6}$',
          patternSource: 'typed',
          examples: [{ current: '', desired: '' }],
          steps: [],
          stepsSource: 'typed',
        },
        folders: {
          mode: 'smart',
          pattern: '^(?<base>.+)_[0-9a-f]{6}$',
          patternSource: 'default',
          examples: [{ current: '', desired: '' }],
          steps: [],
          stepsSource: 'typed',
        },
        sameRule: true,
        active: 'files',
      },
    },
    recentFolders: [SANDBOX, 'C:\\A', 'c:\\a'],
    presets: [
      { id: 'p1', name: 'Hash trim', createdAt: '2026-01-01', scope: 'both', rule: {} },
    ],
  };

  const stored = await evaluate(
    cdp,
    `window.renamer.saveSettings(${JSON.stringify(storedDoc)})`,
  );
  check('duplicate recents collapse through the bridge', stored.recentFolders, [
    SANDBOX,
    'C:\\A',
  ]);
  check('a preset survives', stored.presets[0]?.name, 'Hash trim');

  const loaded = await evaluate(cdp, `window.renamer.loadSettings()`);
  check('settings round-trip through the file', loaded.lastSession?.rootPath, SANDBOX);
  check(
    'the depth decision survives',
    [loaded.lastSession?.depthLevel, loaded.lastSession?.depthSource],
    [2, 'manual'],
  );

  const sanitized = await evaluate(
    cdp,
    `window.renamer.saveSettings({ version: 1, presets: 'nope', recentFolders: [1, ''], lastSession: { rootPath: '' } })`,
  );
  check(
    'junk is sanitized, not stored',
    [sanitized.recentFolders, sanitized.presets, sanitized.lastSession],
    [[], [], null],
  );

  // Leave the app on a clean first run for the next test.
  await evaluate(cdp, `window.renamer.saveSettings(${JSON.stringify(emptyDoc)})`);

  cdp.close();

  console.log(`\n${failures === 0 ? 'E2E PASSED' : `${failures} E2E CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('E2E crashed:', error);
  process.exit(1);
});
