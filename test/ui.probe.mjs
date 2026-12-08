/**
 * Drives the real interface over CDP and reports what it rendered.
 *
 * Development builds only: it uses the `__renamerOpenFolder` hook, which Vite
 * compiles out of a production bundle. Launch the app first:
 *
 *   npm run dev -- --remoteDebuggingPort 9222
 *   node test/ui.probe.mjs
 *
 * Env: RENAMER_CDP_PORT (default 9222), RENAMER_SANDBOX (required),
 *      RENAMER_SHOT_DIR (optional, saves PNGs).
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.RENAMER_CDP_PORT ?? 9222);
const SANDBOX =
  process.env.RENAMER_SANDBOX ?? path.join(os.tmpdir(), 'renamer-ui-sandbox');
const SHOT_DIR = process.env.RENAMER_SHOT_DIR;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A small library shaped like the real one: hashed chapter folders three
 * levels down, an ancestor that must stay a container, a protected title, and
 * a couple of outliers.
 */
async function makeSandbox() {
  const series = path.join(SANDBOX, 'Team X (AR)', 'Damn Reincarnation');
  const chapters = [
    'الفصل 1 - DR 1_a1b2c3',
    'الفصل 2 - DR 2_d4e5f6',
    'الفصل 3 - DR 3_aa11bb',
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
    throw new Error(
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text ??
        'evaluation threw',
    );
  }
  return result.result.value;
}

async function waitFor(cdp, expression, attempts = 80) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      if (await evaluate(cdp, expression)) return true;
    } catch {
      // The page navigated and the execution context is gone; retry.
    }
    await sleep(250);
  }
  return false;
}

/** Types into a tree row's inline editor and commits it by leaving the field. */
const editInline = (name, value) => `(async () => {
  const row = [...document.querySelectorAll('.trow')].find(
    (candidate) => candidate.querySelector('.tname')?.textContent === ${JSON.stringify(name)},
  );
  const input = row?.querySelector('input.inline-input');
  if (!input) return false;
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  setter.call(input, ${JSON.stringify(value)});
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 80));
  // Commit the way clicking away does. A native blur() in an unfocused Electron
  // window moves focus but emits no focusout, so send the event React listens for.
  input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  input.blur();
  await new Promise((resolve) => setTimeout(resolve, 120));
  return true;
})()`;

const READ = `(() => {
  const q = (s) => document.querySelector(s);
  const text = (s) => q(s)?.textContent?.replace(/\\s+/g, ' ').trim() ?? null;
  const sheet = q('.sheet');
  const rail = q('.rail');
  const main = q('main');
  const footer = q('.footer');
  const depthSection = q('.stepper')?.closest('section');
  const rows = [...document.querySelectorAll('.trow')].map((row) => ({
    name: row.querySelector('.tname')?.textContent ?? null,
    after: row.querySelector('.tnew')?.textContent ?? null,
    ctx: row.querySelector('.ctxlabel')?.textContent ?? null,
    box: row.querySelector('input.box')?.dataset.state ?? null,
    count: row.querySelector('.tcount')?.textContent ?? null,
  }));
  return {
    theme: document.documentElement?.dataset?.theme ?? null,
    level: text('.lvl b'),
    depthNote: depthSection?.querySelector('.depth-note')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null,
    depthHint: depthSection?.querySelector('.hint')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null,
    counts: [...document.querySelectorAll('.count')].map((c) => c.textContent.replace(/\\s+/g, ' ').trim()),
    headTargets: text('.head p b'),
    headerBox: q('.tree-head input.box')?.dataset.state ?? null,
    rows,
    rowCount: rows.length,
    footer: (() => {
      const lede = q('.footer .lede');
      if (!lede) return null;
      const number = lede.querySelector('b')?.textContent ?? '';
      const tail = [...lede.childNodes]
        .filter((node) => node.nodeType === 3)
        .map((node) => node.textContent)
        .join(' ');
      return (number + ' ' + tail).replace(/\\s+/g, ' ').trim();
    })(),
    primary: text('.footer .primary'),
    doc: {
      iw: innerWidth,
      ih: innerHeight,
      sw: document.documentElement.scrollWidth,
      sh: document.documentElement.scrollHeight,
    },
    sheet: sheet
      ? { clientH: sheet.clientHeight, scrollH: sheet.scrollHeight, overflowY: getComputedStyle(sheet).overflowY }
      : null,
    rail: rail
      ? { clientH: rail.clientHeight, scrollH: rail.scrollHeight, overflowY: getComputedStyle(rail).overflowY }
      : null,
    main: main
      ? {
          top: Math.round(main.getBoundingClientRect().top),
          bottom: Math.round(main.getBoundingClientRect().bottom),
          height: Math.round(main.getBoundingClientRect().height),
        }
      : null,
    footerBottom: footer ? Math.round(footer.getBoundingClientRect().bottom) : null,
    storedTheme: (() => { try { return localStorage.getItem('renamer-theme'); } catch { return null; } })(),
  };
})()`;

const READ_FLAT = `(() => {
  const q = (s) => document.querySelector(s);
  const sheet = q('.sheet');
  return {
    listRows: document.querySelectorAll('tbody tr').length,
    diffRows: document.querySelectorAll('.drow').length,
    pathRows: document.querySelectorAll('.prow').length,
    bucketRows: document.querySelectorAll('.bucket-row').length,
    del: document.querySelectorAll('.dold del').length,
    ins: document.querySelectorAll('.dnew ins').length,
    plines: document.querySelectorAll('.prow .pline').length,
    modeNote: q('.mode-note')?.textContent?.trim() ?? null,
    sheetEmpty: q('.sheet-empty')?.textContent?.trim() ?? null,
    historyEmpty: q('.hist-empty')?.textContent?.trim() ?? null,
    historyRows: document.querySelectorAll('.hist-list > li').length,
    sheet: sheet
      ? { cw: sheet.clientWidth, sw: sheet.scrollWidth, ch: sheet.clientHeight, sh: sheet.scrollHeight }
      : null,
    doc: {
      iw: innerWidth,
      ih: innerHeight,
      sw: document.documentElement.scrollWidth,
      sh: document.documentElement.scrollHeight,
    },
  };
})()`;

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

async function shot(cdp, name) {
  if (!SHOT_DIR) return;
  await mkdir(SHOT_DIR, { recursive: true });
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(SHOT_DIR, name);
  await writeFile(file, Buffer.from(data, 'base64'));
  console.log(`  shot  ${file}`);
}

async function main() {
  const target = await findTarget();
  const cdp = await connect(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  // A hidden window renders no frames, and Chromium dispatches scroll events
  // on frames - the virtualization section would never see one. Show it.
  await cdp.send('Page.enable');
  await cdp.send('Page.bringToFront');

  if (!(await waitFor(cdp, `Boolean(document.querySelector('.rail'))`))) {
    throw new Error('The interface never mounted');
  }

  // Session restore may open a folder before the probe starts. Let any restore
  // settle, then clear settings so "first run" is genuinely empty.
  await waitFor(
    cdp,
    `Boolean(document.querySelector('.empty h2'))
      || document.querySelectorAll('.trow').length > 0`,
    160,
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

  // Start from a known page, not from whatever an earlier run left behind.
  // A content check alone is not enough: the previous document may already
  // show the empty state, so wait for the navigation itself to land.
  const before = await evaluate(cdp, `performance.timeOrigin`);
  await cdp.send('Page.reload', { ignoreCache: false });
  if (
    !(await waitFor(
      cdp,
      `performance.timeOrigin !== ${JSON.stringify(before)}
        && document.readyState === 'complete'
        && Boolean(document.querySelector('.rail'))
        && typeof window.__renamerOpenFolder === 'function'
        && document.querySelector('.empty h2')?.textContent === 'Pick a folder to begin'`,
    ))
  ) {
    throw new Error('The interface never mounted after reload');
  }

  console.log('\n=== first run ===');
  const boot = await evaluate(cdp, READ);
  check('no rows before a folder is chosen', boot.rowCount, 0);
  check('no target count is invented', boot.headTargets, null);
  check(
    'the empty state asks for a folder',
    await evaluate(cdp, `document.querySelector('.empty h2')?.textContent`),
    'Pick a folder to begin',
  );
  check(
    'nothing is offered before a scan',
    await evaluate(cdp, `document.querySelectorAll('.box').length`),
    0,
  );

  console.log('\n=== opening a sandbox through the dev hook ===');
  await makeSandbox();
  const opened = await evaluate(
    cdp,
    `window.__renamerOpenFolder(${JSON.stringify(SANDBOX)}).then(() => true)`,
  );
  check('folder opened', opened, true);
  check('tree rendered', await waitFor(cdp, `document.querySelectorAll('.trow').length > 0`), true);
  await sleep(400);

  // Set the scope explicitly: the probe must not depend on state left behind
  // by an earlier run.
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.seg button')].find((b) => b.textContent.trim() === 'Folders')?.click()`,
  );
  check(
    'folders-only preview is ready',
    await waitFor(cdp, `document.querySelector('.head p b')?.textContent === '3'`),
    true,
  );
  await sleep(400);

  const first = await evaluate(cdp, READ);
  console.log('\nDIAG ' + JSON.stringify(first));

  console.log('\n=== depth is learned, not guessed ===');
  check('auto-detected level', first.level, '3');
  check(
    'hint says it learned from the scan',
    first.depthHint,
    'Learned from this scan: most matches sit at level 3.',
  );
  check('folders-only scope finds the chapter folders', first.headTargets, '3');
  check(
    'the starting rule is labelled as a default, not as learned',
    await evaluate(cdp, `document.querySelector('.pattern .label')?.textContent?.trim()`),
    'Default rule',
  );

  console.log('\n=== changing scope rescans, it does not lie ===');
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.seg button')].find((b) => b.textContent.trim() === 'Both')?.click()`,
  );
  check(
    'preview refreshed under the new scope',
    await waitFor(cdp, `document.querySelector('.head p b')?.textContent === '6'`),
    true,
  );
  await sleep(400);

  const both = await evaluate(cdp, READ);
  console.log('\nDIAG ' + JSON.stringify(both));
  check('targets in window', both.headTargets, '6');
  check('everything in the window is ticked', both.headerBox, 'on');
  check('footer agrees', both.footer, '6 of 6 selected');
  check('outliers are counted', both.counts.includes('2 need you'), true);

  console.log('\n=== the counts are filters, not just numbers ===');

  const rowCount = `document.querySelectorAll('.trow').length`;
  const rowVisible = (name) =>
    `[...document.querySelectorAll('.trow .tname')].some((n) => n.textContent === ${JSON.stringify(name)})`;

  // The tree starts collapsed; open every branch so deep rows can be judged.
  const expandedBefore = await evaluate(
    cdp,
    `[...document.querySelectorAll('.trow[aria-expanded="true"] .tname')].map((n) => n.textContent)`,
  );
  for (let round = 0; round < 4; round++) {
    const twisties = await evaluate(
      cdp,
      `[...document.querySelectorAll('.trow')].filter((r) => r.getAttribute('aria-expanded') === 'false').length`,
    );
    if (!twisties) break;
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.trow')].filter((r) => r.getAttribute('aria-expanded') === 'false').forEach((r) => r.querySelector('.ttwist')?.click())`,
    );
    await sleep(200);
  }
  const allRows = await evaluate(cdp, rowCount);

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.count')].find((c) => c.textContent.includes('need you'))?.click()`,
  );
  await sleep(250);
  check(
    'clicking "need you" keeps the outlier',
    await evaluate(cdp, rowVisible('notes.txt')),
    true,
  );
  check(
    'and hides the rows that are ready',
    await evaluate(cdp, `document.querySelectorAll('.trow[data-sel="true"]').length`),
    0,
  );
  check(
    'the chip reads as pressed',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.count')].find((c) => c.textContent.includes('need you'))?.getAttribute('aria-pressed')`,
    ),
    'true',
  );

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.count')].find((c) => c.textContent.includes('ready'))?.click()`,
  );
  await sleep(250);
  check(
    'chips add up: ready rows join the outliers',
    await evaluate(cdp, rowCount),
    allRows,
  );

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.count')].find((c) => c.textContent.includes('need you'))?.click()`,
  );
  await sleep(250);
  check(
    'unpressing "need you" takes its rows back out',
    await evaluate(cdp, rowVisible('notes.txt')),
    false,
  );

  // Leave no chip pressed: the rest of the probe expects the full preview.
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.count')].find((c) => c.textContent.includes('ready'))?.click()`,
  );
  await sleep(250);
  check(
    'clearing the last chip restores the whole preview',
    await evaluate(cdp, rowCount),
    allRows,
  );

  console.log('\n=== the filter box narrows the preview as you type ===');

  const setFilterText = (value) => `(() => {
    const input = document.querySelector('input[aria-label="Filter"]');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`;

  check('the filter box is there', await evaluate(cdp, `Boolean(document.querySelector('input[aria-label="Filter"]'))`), true);

  await evaluate(cdp, setFilterText('page_01'));
  await sleep(300);
  check(
    'the matching page stays',
    await evaluate(cdp, rowVisible('page_01_a1b2c3.png')),
    true,
  );
  check(
    'a row that does not match goes away',
    await evaluate(cdp, rowVisible('notes.txt')),
    false,
  );
  check(
    'and at least one row survives',
    await evaluate(cdp, `${rowCount} > 0`),
    true,
  );
  await evaluate(cdp, setFilterText('zzz-no-match'));
  await sleep(300);
  check(
    'a filter that matches nothing says so',
    await evaluate(cdp, `document.querySelector('.sheet-empty')?.textContent ?? null`),
    'Nothing to show.',
  );
  await evaluate(cdp, setFilterText(''));
  await sleep(300);
  check(
    'clearing the filter brings every row back',
    await evaluate(cdp, rowCount),
    allRows,
  );

  // Later sections expect the tree exactly as it was. Collapse what this
  // section opened, then re-open what was open before it.
  for (let round = 0; round < 4; round++) {
    const open = await evaluate(
      cdp,
      `[...document.querySelectorAll('.trow')].filter((r) => r.getAttribute('aria-expanded') === 'true').length`,
    );
    if (!open) break;
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.trow')].filter((r) => r.getAttribute('aria-expanded') === 'true').forEach((r) => r.querySelector('.ttwist')?.click())`,
    );
    await sleep(200);
  }
  const wanted = JSON.stringify(expandedBefore);
  for (let round = 0; round < 4; round++) {
    const missing = await evaluate(
      cdp,
      `[...document.querySelectorAll('.trow')]
        .filter((r) => r.getAttribute('aria-expanded') === 'false'
          && ${wanted}.includes(r.querySelector('.tname')?.textContent)).length`,
    );
    if (!missing) break;
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.trow')]
        .filter((r) => r.getAttribute('aria-expanded') === 'false'
          && ${wanted}.includes(r.querySelector('.tname')?.textContent))
        .forEach((r) => r.querySelector('.ttwist')?.click())`,
    );
    await sleep(200);
  }

  console.log('\n=== ancestors are containers, not targets ===');
  const containers = both.rows.filter((row) => row.ctx === 'container');
  check('container count', containers.length, 3);
  check('containers offer no checkbox', containers.map((row) => row.box), [null, null, null]);
  check(
    'the series folder is shown but not offered',
    both.rows.find((row) => row.name === 'Team X (AR)')?.box,
    null,
  );
  check(
    'the target level is offered',
    both.rows.find((row) => row.name === 'الفصل 1 - DR 1_a1b2c3')?.after,
    'الفصل 1 - DR 1',
  );
  check(
    'a parent folder outside the window is left alone',
    both.rows.find((row) => row.name === 'Chapter 1_bb5ec6')?.ctx,
    'left alone',
  );
  check(
    'a protected title is left alone',
    both.rows.find((row) => row.name === 'For Sale_ Fallen Lady, Never Used')?.ctx,
    'left alone',
  );
  check(
    'an outlier is labelled',
    both.rows.find((row) => row.name === 'notes.txt')?.ctx,
    'no match',
  );
  check(
    'a file at the target level is a target',
    both.rows.find((row) => row.name === 'x_cc22dd.jpg')?.after,
    'x.jpg',
  );

  console.log('\n=== the sheet scrolls, the window does not ===');
  check('no horizontal document overflow', both.doc.sw, both.doc.iw);
  check('no vertical document overflow', both.doc.sh, both.doc.ih);
  check('sheet owns its scrollbar', both.sheet?.overflowY, 'auto');
  check('footer stays inside the window', (both.footerBottom ?? 0) <= both.doc.ih, true);
  check('rail owns its scrollbar', both.rail?.overflowY, 'auto');

  await shot(cdp, 'app-tree-paper.png');

  console.log('\n=== tri-state: part of a folder selected ===');
  await evaluate(
    cdp,
    `(() => {
      const row = [...document.querySelectorAll('.trow')].find((r) =>
        r.querySelector('.tname')?.textContent?.startsWith('الفصل 1'));
      row?.querySelector('.ttwist')?.click();
      return Boolean(row);
    })()`,
  );
  await sleep(300);

  const expanded = await evaluate(
    cdp,
    `(() => {
      const row = [...document.querySelectorAll('.trow')].find(
        (r) => r.querySelector('.tname')?.textContent === 'page_01_a1b2c3.png',
      );
      row?.querySelector('.tcell-check input')?.click();
      return Boolean(row);
    })()`,
  );
  check('a page row is reachable when expanded', expanded, true);
  await sleep(400);

  const partial = await evaluate(cdp, READ);
  console.log('\nDIAG ' + JSON.stringify(partial));

  const chapter = partial.rows.find((row) => row.name === 'الفصل 1 - DR 1_a1b2c3');
  check('folder box shows partial', chapter?.box, 'part');
  check('folder reports how much is in', chapter?.count, '2 of 3');
  check('header box shows partial', partial.headerBox, 'part');
  check('footer counts only the window', partial.footer, '5 of 6 selected');

  await shot(cdp, 'app-tree-partial.png');

  console.log('\n=== only level: deeper items are left alone ===');
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.seg button')].find((b) => b.textContent.trim() === 'Only level')?.click()`,
  );
  await sleep(400);

  const only = await evaluate(cdp, READ);
  console.log('\nDIAG ' + JSON.stringify(only));
  check('depth note states the confinement', only.depthNote, 'Only level 3 is renamed; anything deeper is left alone.');
  check('targets shrink to the level', only.headTargets, '4');
  check('footer follows the window', only.footer, '4 of 4 selected');
  check(
    'a deeper page is now left alone',
    only.rows.find((row) => row.name === 'page_01_a1b2c3.png')?.ctx,
    'left alone',
  );
  check(
    'the folder itself stays a target',
    only.rows.find((row) => row.name === 'الفصل 1 - DR 1_a1b2c3')?.box,
    'on',
  );

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.seg button')].find((b) => b.textContent.trim() === 'From level')?.click()`,
  );
  await sleep(300);

  console.log('\n=== the other direction ===');
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.switch button')].find((b) => b.textContent.trim() === 'Darkroom')?.click()`,
  );
  await sleep(400);

  const dark = await evaluate(cdp, READ);
  check('theme attribute follows the switch', dark.theme, 'darkroom');
  check('theme choice is remembered', dark.storedTheme, 'darkroom');
  check(
    'dark palette is applied',
    await evaluate(cdp, `getComputedStyle(document.body).backgroundColor`),
    'rgb(14, 17, 16)',
  );

  await shot(cdp, 'app-tree-dark.png');

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.switch button')].find((b) => b.textContent.trim() === 'Paper')?.click()`,
  );
  await sleep(300);

  console.log('\n=== a run reports itself, and the rescan does not erase it ===');
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.bar-right button')].find((b) => b.textContent.trim() === 'Select window')?.click()`,
  );
  await sleep(200);
  check(
    'the whole window is ticked before applying',
    await evaluate(cdp, `document.querySelector('.footer .lede b')?.textContent`),
    '6',
  );
  await evaluate(cdp, `document.querySelector('.footer .primary')?.click()`);

  check(
    'apply reports what it renamed',
    await waitFor(cdp, `document.querySelector('.notice.ok')?.textContent?.includes('Renamed 6 items')`, 200),
    true,
  );
  check(
    'the automatic rescan leaves the report alone',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.bar-right button')].some((b) => b.textContent.trim() === 'Rescan')
        && document.querySelector('.notice.ok')?.textContent?.includes('Renamed 6 items')`,
      200,
    ),
    true,
  );
  check(
    'the renamed rows are gone from the preview',
    await evaluate(cdp, `document.querySelector('.head p b')?.textContent ?? null`),
    '0',
  );

  console.log('\n=== undo from the journal, and keep its report too ===');
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.tabs button')].find((b) => b.textContent.trim() === 'Undo history')?.click()`,
  );
  check(
    'the run is listed',
    await waitFor(cdp, `document.querySelectorAll('.hist-list > li').length > 0`, 120),
    true,
  );
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.hist-list button')].find((b) => b.textContent.trim() === 'Preview revert')?.click()`,
  );
  check(
    'the undo preview is ready',
    await waitFor(cdp, `Boolean(document.querySelector('.hist-actions .primary'))`, 120),
    true,
  );
  await evaluate(cdp, `document.querySelector('.hist-actions .primary')?.click()`);
  check(
    'revert reports what it restored',
    await waitFor(cdp, `document.querySelector('.notice.ok')?.textContent?.includes('Reverted 6 rename(s)')`, 200),
    true,
  );
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.tabs button')].find((b) => b.textContent.trim() === 'Preview')?.click()`,
  );
  check(
    'the restored targets are back in the window',
    await waitFor(cdp, `document.querySelector('.head p b')?.textContent === '6'`, 160),
    true,
  );
  check(
    'the rescan after undo leaves that report alone',
    await evaluate(cdp, `document.querySelector('.notice.ok')?.textContent?.includes('Reverted 6 rename(s)') ?? false`),
    true,
  );

  console.log('\n=== editing a name cannot make the preview lie ===');
  const seriesDir = path.join(SANDBOX, 'Team X (AR)', 'Damn Reincarnation');
  await writeFile(path.join(seriesDir, 'edit-me.txt'), 'a');
  await writeFile(path.join(seriesDir, 'edit-two.txt'), 'b');
  await writeFile(path.join(seriesDir, 'taken.txt'), 'c');
  await evaluate(
    cdp,
    `window.__renamerOpenFolder(${JSON.stringify(SANDBOX)}).then(() => true)`,
  );
  await waitFor(cdp, `document.querySelector('.head p b')?.textContent === '6'`, 160);
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.seg button')].find((b) => b.textContent.trim() === 'Inline')?.click()`,
  );
  await sleep(250);

  check(
    'inline outliers are editable',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.trow')].some((row) =>
        row.querySelector('.tname')?.textContent === 'edit-me.txt'
        && row.querySelector('input.inline-input'))`,
    ),
    true,
  );

  check(
    'editing to a name already on disk keeps the row blocked',
    await evaluate(cdp, editInline('edit-me.txt', 'taken.txt')),
    true,
  );
  check(
    'the taken target is blocked',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.trow')].find((row) =>
        row.querySelector('.tname')?.textContent === 'edit-me.txt'
      )?.querySelector('.ctxlabel')?.textContent === 'blocked'`,
      80,
    ),
    true,
  );

  await evaluate(cdp, editInline('edit-me.txt', 'edit-me-2.txt'));
  check(
    'editing to a free name clears the block',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.trow')].find((row) =>
        row.querySelector('.tname')?.textContent === 'edit-me.txt'
      )?.querySelector('.tnew')?.textContent === 'edit-me-2.txt'`,
      120,
    ),
    true,
  );
  check(
    'the free row is selected',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.trow')].find((row) =>
        row.querySelector('.tname')?.textContent === 'edit-me.txt'
      )?.querySelector('input.box')?.dataset.state`,
    ),
    'on',
  );
  check(
    'the footer counts it',
    await waitFor(cdp, `document.querySelector('.footer .lede b')?.textContent === '7'`, 80),
    true,
  );

  await evaluate(cdp, editInline('edit-two.txt', 'bad:name.txt'));
  check(
    'an invalid edited name stays blocked',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.trow')].find((row) =>
        row.querySelector('.tname')?.textContent === 'edit-two.txt'
      )?.querySelector('.ctxlabel')?.textContent === 'blocked'`,
      80,
    ),
    true,
  );
  check(
    'the banner names the invalid edit',
    await evaluate(
      cdp,
      `document.querySelector('.notice.error')?.textContent?.includes('not valid Windows names') ?? false`,
    ),
    true,
  );

  await evaluate(cdp, editInline('edit-two.txt', 'edit-me-2.txt'));
  check(
    'a duplicate target blocks both rows',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.trow')].filter(
        (row) => row.querySelector('.ctxlabel')?.textContent === 'blocked',
      ).length === 2`,
      120,
    ),
    true,
  );
  check(
    'the conflict is named in the banner',
    await evaluate(
      cdp,
      `document.querySelector('.notice.error')?.textContent?.includes('conflict with another row') ?? false`,
    ),
    true,
  );

  await evaluate(cdp, editInline('edit-two.txt', 'edit-two.txt'));
  check(
    'clearing the duplicate frees the other row',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.trow')].find((row) =>
        row.querySelector('.tname')?.textContent === 'edit-me.txt'
      )?.querySelector('.tnew')?.textContent === 'edit-me-2.txt'`,
      120,
    ),
    true,
  );

  console.log('\n=== a cleared rule offers edits, not a ready batch ===');

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.seg.views button')].find((b) => b.textContent.trim() === 'List')?.click()`,
  );
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.modes button')].find((b) => b.textContent.trim() === 'Regex')?.click()`,
  );
  check(
    'the rule field is available',
    await waitFor(cdp, `Boolean(document.querySelector('input[aria-label="Regular expression"]'))`),
    true,
  );

  const setRule = (value) => `(() => {
    const input = document.querySelector('input[aria-label="Regular expression"]');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`;

  check('the rule field can be emptied', await evaluate(cdp, setRule('')), true);
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.bar-right button')].find((b) => b.textContent.trim() === 'Rescan')?.click()`,
  );
  check(
    'a no-rule scan finishes with nothing ready',
    await waitFor(cdp, `document.querySelector('.footer .lede b')?.textContent === '0'`, 160),
    true,
  );
  check(
    'the no-rule scan still lists rows',
    await evaluate(cdp, `document.querySelectorAll('table tbody tr').length > 0`),
    true,
  );
  check(
    'every no-rule row is editable',
    await evaluate(
      cdp,
      `(() => {
        const rows = [...document.querySelectorAll('table tbody tr')];
        return rows.length > 0 && rows.every((row) => row.querySelector('input.inline-input'));
      })()`,
    ),
    true,
  );
  check(
    'rename is disabled with no rule',
    await evaluate(cdp, `document.querySelector('.footer button.primary')?.disabled`),
    true,
  );
  check(
    'the rail says names are listed for manual edit',
    await evaluate(
      cdp,
      `document.querySelector('.pattern code')?.textContent?.includes('no pattern') ?? false`,
    ),
    true,
  );

  await evaluate(cdp, setRule('^(?<base>.+)_[0-9a-f]{6}$'));
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.bar-right button')].find((b) => b.textContent.trim() === 'Rescan')?.click()`,
  );
  check(
    'restoring the rule brings the targets back',
    await waitFor(cdp, `document.querySelector('.head p b')?.textContent === '6'`, 160),
    true,
  );
  check(
    'the restored batch is selected again',
    await evaluate(cdp, `document.querySelector('.footer .lede b')?.textContent === '6'`),
    true,
  );

  console.log('\n=== a rule per type, and Replace steps ===');

  const clickRescan = `[...document.querySelectorAll('.bar-right button')].find((b) => b.textContent.trim() === 'Rescan')?.click()`;

  check(
    'the rule editor offers three languages',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.modes button')].map((b) => b.textContent.trim())`,
    ),
    ['From examples', 'Regex', 'Replace'],
  );
  check(
    'the same-rule switch is on for Both',
    await evaluate(
      cdp,
      `document.querySelector('.same-rule button.link-switch')?.getAttribute('aria-checked')`,
    ),
    'true',
  );
  await shot(cdp, 'app-rail-same-rule.png');

  await evaluate(cdp, `document.querySelector('.same-rule button.link-switch')?.click()`);
  await sleep(200);

  check(
    'turning the link off shows one slot per type',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('[aria-label="Rule for"] button')].map((b) => b.textContent.trim())`,
    ),
    ['Folders', 'Files'],
  );
  check(
    'and the rail says whose rule is on screen',
    await evaluate(
      cdp,
      `document.querySelectorAll('.rail section')[1]?.querySelector('.hint')?.textContent`,
    ),
    'Files get their own rule.',
  );

  // Leave folders unruled: they must be announced, not turned into outliers.
  await evaluate(
    cdp,
    `[...document.querySelectorAll('[aria-label="Rule for"] button')].find((b) => b.textContent.trim() === 'Folders')?.click()`,
  );
  await sleep(200);
  check(
    'the new slot starts as a copy of the linked rule',
    await evaluate(cdp, `document.querySelector('input[aria-label="Regular expression"]')?.value`),
    '^(?<base>.+)_[0-9a-f]{6}$',
  );

  await evaluate(cdp, setRule(''));
  await evaluate(cdp, clickRescan);
  check(
    'a type with no rule is announced',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.rail .depth-note.warn')].some((p) => p.textContent.includes('No rule for Folders'))`,
      160,
    ),
    true,
  );
  check(
    'the warning says that type will not move',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.rail .depth-note.warn')].find((p) => p.textContent.includes('No rule for Folders'))?.textContent?.replace(/\\s+/g, ' ').trim()`,
    ),
    'No rule for Folders — left alone. Nothing of that type will be renamed.',
  );
  check(
    'the slot panel agrees: no rule, not "listed for manual edit"',
    await evaluate(cdp, `document.querySelector('.pattern .label')?.textContent?.trim()`),
    'No rule',
  );
  check(
    'and the panel names the type that stays put',
    await evaluate(cdp, `document.querySelector('.pattern .muted')?.textContent?.trim()`),
    'Folders are left alone until you add a rule',
  );
  check(
    'only the ruled type is previewed',
    await waitFor(cdp, `document.querySelector('.head p b')?.textContent === '2'`, 160),
    true,
  );
  await shot(cdp, 'app-rail-gap.png');
  check(
    'no folder row is offered',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('table tbody tr .old')].some((cell) => cell.textContent === 'الفصل 1 - DR 1_a1b2c3')`,
    ),
    false,
  );

  // Files: Replace instead of Pattern.
  await evaluate(
    cdp,
    `[...document.querySelectorAll('[aria-label="Rule for"] button')].find((b) => b.textContent.trim() === 'Files')?.click()`,
  );
  await sleep(200);
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.modes button')].find((b) => b.textContent.trim() === 'Replace')?.click()`,
  );
  await sleep(200);
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.rail .add')].find((b) => b.textContent.includes('Add step'))?.click()`,
  );
  await sleep(200);

  const setStepField = (index, part, value) => `(() => {
    const input = document.querySelector('input[aria-label="Step ${index} ${part}"]');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`;

  check('the step has a find field', await evaluate(cdp, setStepField(1, 'find', 'page_')), true);
  await sleep(150);
  check('and a replace field', await evaluate(cdp, setStepField(1, 'replace', 'pg-')), true);
  await sleep(200);

  check(
    'the rail summarizes the step',
    await evaluate(cdp, `document.querySelector('.pattern .label')?.textContent?.trim()`),
    '1 step in use',
  );
  check(
    'the summary reads like the change',
    await evaluate(cdp, `document.querySelector('.step-summary li code')?.textContent`),
    'page_ → pg-',
  );

  await evaluate(cdp, clickRescan);
  check(
    'the Replace rule drives the preview',
    await waitFor(cdp, `document.querySelector('.head p b')?.textContent === '2'`, 160),
    true,
  );
  const replaced = await evaluate(
    cdp,
    `[...document.querySelectorAll('table tbody tr')].map((row) => ({
      name: row.querySelector('.old')?.textContent ?? null,
      after: row.querySelector('.new')?.textContent ?? null,
    }))`,
  );
  check(
    'the extension is kept and only the stem is rewritten',
    replaced.find((row) => row.name === 'page_01_a1b2c3.png')?.after,
    'pg-01_a1b2c3.png',
  );
  check(
    'a name the rule leaves alone is counted, not hidden',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.count')].map((c) => c.textContent.replace(/\\s+/g, ' ').trim()).includes('6 already correct')`,
    ),
    true,
  );
  await shot(cdp, 'app-rail-replace.png');

  console.log('\n=== steps copy to the other type slot ===');

  const copyButton = (to) =>
    `[...document.querySelectorAll('.rail button')].find((b) => b.textContent.trim() === 'Copy steps to ${to}')`;
  const pickRuleTab = (name) =>
    `[...document.querySelectorAll('[aria-label="Rule for"] button')].find((b) => b.textContent.trim() === ${JSON.stringify(name)})?.click()`;

  check(
    'the copy action names its destination',
    await evaluate(cdp, `Boolean(${copyButton('Folders')})`),
    true,
  );
  await evaluate(cdp, pickRuleTab('Folders'));
  await sleep(250);
  check(
    'an empty slot cannot copy anything',
    await evaluate(cdp, `${copyButton('Files')}?.disabled`),
    true,
  );
  await evaluate(cdp, pickRuleTab('Files'));
  await sleep(250);
  check(
    'a filled slot can',
    await evaluate(cdp, `${copyButton('Folders')}?.disabled`),
    false,
  );
  await evaluate(cdp, `${copyButton('Folders')}?.click()`);
  await sleep(600);
  check(
    'the copy rebuilds the preview',
    await evaluate(cdp, `document.querySelector('.head p b')?.textContent`),
    '2',
  );
  await evaluate(cdp, pickRuleTab('Folders'));
  await sleep(250);
  check(
    'the folders slot now runs Replace',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.modes button')].find((b) => b.getAttribute('aria-selected') === 'true')?.textContent`,
    ),
    'Replace',
  );
  check(
    'and holds the copied step',
    await evaluate(cdp, `document.querySelector('.step-summary li code')?.textContent`),
    'page_ → pg-',
  );
  check(
    'the missing-rule warning is gone',
    await evaluate(
      cdp,
      `Boolean([...document.querySelectorAll('.rail .depth-note.warn')].find((p) => p.textContent.includes('No rule for')))`,
    ),
    false,
  );
  await evaluate(cdp, pickRuleTab('Files'));
  await sleep(250);
  check(
    'the files slot kept its own step',
    await evaluate(cdp, `document.querySelector('.step-summary li code')?.textContent`),
    'page_ → pg-',
  );

  console.log('\n=== a numbering step counts in scan order ===');

  const addNumbering = `[...document.querySelectorAll('.rail .add')].find((b) => b.textContent.includes('Add numbering'))`;
  check(
    'the rail offers a numbering step',
    await evaluate(cdp, `Boolean(${addNumbering})`),
    true,
  );
  await evaluate(cdp, `${addNumbering}?.click()`);
  await sleep(250);
  check(
    'adding one creates a second step',
    await evaluate(cdp, `document.querySelectorAll('.step-edit').length`),
    2,
  );
  check(
    'the counter goes before the name by default',
    await evaluate(cdp, `document.querySelector('select[aria-label="Step 2 position"]')?.value`),
    'start',
  );
  check(
    'with two digits',
    await evaluate(cdp, `document.querySelector('select[aria-label="Step 2 digits"]')?.value`),
    '2',
  );
  check(
    'starting at one',
    await evaluate(cdp, `document.querySelector('input[aria-label="Step 2 start"]')?.value`),
    '1',
  );
  check(
    'and a separator that keeps the name readable',
    await evaluate(cdp, `document.querySelector('input[aria-label="Step 2 separator"]')?.value`),
    ' - ',
  );

  await evaluate(cdp, clickRescan);

  const numberedAfter = (name) =>
    `[...document.querySelectorAll('table tbody tr')].find((row) => row.querySelector('.old')?.textContent === ${JSON.stringify(name)})?.querySelector('.new')?.textContent ?? null`;

  check(
    'the preview numbers the page_ targets',
    await waitFor(
      cdp,
      `(() => {
        const a = ${numberedAfter('page_01_a1b2c3.png')};
        const b = ${numberedAfter('page_02_d4e5f6.png')};
        return a !== null && a.endsWith(' - pg-01_a1b2c3.png')
          && b !== null && b.endsWith(' - pg-02_d4e5f6.png');
      })()`,
      200,
    ),
    true,
  );
  check(
    'their counters are consecutive in scan order',
    await evaluate(
      cdp,
      `(() => {
        const a = ${numberedAfter('page_01_a1b2c3.png')};
        const b = ${numberedAfter('page_02_d4e5f6.png')};
        return Number(b.slice(0, 2)) - Number(a.slice(0, 2));
      })()`,
    ),
    1,
  );

  await evaluate(
    cdp,
    `(() => {
      const select = document.querySelector('select[aria-label="Step 2 digits"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(select, '3');
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  );
  await evaluate(cdp, clickRescan);
  check(
    'a wider padding shows in the preview',
    await waitFor(
      cdp,
      `(() => {
        const a = ${numberedAfter('page_01_a1b2c3.png')};
        return a !== null && a.slice(3) === ' - pg-01_a1b2c3.png' && Number(a.slice(0, 3)) >= 1;
      })()`,
      200,
    ),
    true,
  );
  check(
    'the summary describes the counter',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.step-summary li code')].map((c) => c.textContent)`,
    ),
    ['page_ → pg-', '001 - name'],
  );
  check(
    'the tester can try a numbered name',
    await evaluate(
      cdp,
      `(() => {
        const input = document.querySelector('input[aria-label="Sample name"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        setter.call(input, 'page_09_a1b2c3.png');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`,
    ),
    true,
  );
  await sleep(200);
  check(
    'and shows the counter in the final name',
    await evaluate(cdp, `document.querySelector('.tester-final code')?.textContent`),
    '001 - pg-09_a1b2c3.png',
  );
  check(
    'the note explains which number it shows',
    await evaluate(cdp, `document.querySelector('.tester-note')?.textContent?.trim()`),
    "Counters show the first item's number.",
  );

  // Put the rule back to the single step the later sections expect.
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.step-edit button')].find((b) => b.getAttribute('aria-label')?.startsWith('Remove step 2'))?.click()`,
  );
  await evaluate(cdp, clickRescan);
  check(
    'removing the counter restores the rule',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('table tbody tr .new')].some((c) => c.textContent === 'pg-01_a1b2c3.png')`,
      200,
    ),
    true,
  );
  check(
    'and the step count is back to one',
    await evaluate(cdp, `document.querySelectorAll('.step-edit').length`),
    1,
  );

  console.log('\n=== a case step rewrites without replacing ===');

  const addCase = `[...document.querySelectorAll('.rail .add')].find((b) => b.textContent.includes('Add case'))`;
  check('the rail offers a case step', await evaluate(cdp, `Boolean(${addCase})`), true);
  await evaluate(cdp, `${addCase}?.click()`);
  await sleep(250);
  check(
    'adding one creates a second step',
    await evaluate(cdp, `document.querySelectorAll('.step-edit').length`),
    2,
  );
  check(
    'it defaults to Title Case',
    await evaluate(cdp, `document.querySelector('select[aria-label="Step 2 case"]')?.value`),
    'title',
  );
  check(
    'and a blank find',
    await evaluate(cdp, `document.querySelector('input[aria-label="Step 2 find"]')?.value`),
    '',
  );
  check(
    'the placeholder says blank means the whole name',
    await evaluate(cdp, `document.querySelector('input[aria-label="Step 2 find"]')?.placeholder`),
    'Find (blank = whole name)',
  );

  await evaluate(cdp, clickRescan);
  check(
    'a blank find title-cases the whole name',
    await waitFor(cdp, `${numberedAfter('page_01_a1b2c3.png')} === 'Pg-01_A1b2c3.png'`, 200),
    true,
  );
  check(
    'the summary says so',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.step-summary li code')].map((c) => c.textContent)`,
    ),
    ['page_ → pg-', 'Title the whole name'],
  );

  await evaluate(
    cdp,
    `(() => {
      const input = document.querySelector('input[aria-label="Step 2 find"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, 'pg-');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );
  await sleep(150);
  await evaluate(
    cdp,
    `(() => {
      const select = document.querySelector('select[aria-label="Step 2 case"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(select, 'upper');
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`,
  );
  await evaluate(cdp, clickRescan);
  check(
    'only the match is uppercased',
    await waitFor(cdp, `${numberedAfter('page_01_a1b2c3.png')} === 'PG-01_a1b2c3.png'`, 200),
    true,
  );
  check(
    'the summary names the match',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.step-summary li code')].map((c) => c.textContent)`,
    ),
    ['page_ → pg-', 'UPPER "pg-"'],
  );

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.step-edit button')].find((b) => b.getAttribute('aria-label')?.startsWith('Remove step 2'))?.click()`,
  );
  await evaluate(cdp, clickRescan);
  check(
    'removing the case step restores the rule',
    await waitFor(cdp, `${numberedAfter('page_01_a1b2c3.png')} === 'pg-01_a1b2c3.png'`, 200),
    true,
  );

  console.log('\n=== an extension step changes only the suffix ===');

  const addExtension = `[...document.querySelectorAll('.rail .add')].find((b) => b.textContent.includes('Add extension'))`;
  check(
    'the rail offers an extension step',
    await evaluate(cdp, `Boolean(${addExtension})`),
    true,
  );
  await evaluate(cdp, `${addExtension}?.click()`);
  await sleep(250);
  check(
    'adding one creates a second step',
    await evaluate(cdp, `document.querySelectorAll('.step-edit').length`),
    2,
  );
  check(
    'it starts with an open from',
    await evaluate(cdp, `document.querySelector('input[aria-label="Step 2 from"]')?.value`),
    '',
  );
  check(
    'and an open to',
    await evaluate(cdp, `document.querySelector('input[aria-label="Step 2 to"]')?.value`),
    '',
  );
  check(
    'the placeholders explain both sides',
    await evaluate(
      cdp,
      `[
        document.querySelector('input[aria-label="Step 2 from"]')?.placeholder,
        document.querySelector('input[aria-label="Step 2 to"]')?.placeholder,
      ]`,
    ),
    ['any ext', '(none)'],
  );
  check(
    'an extension step has no regex chip',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.step-edit')][1]?.querySelector('.step-tools')?.textContent?.includes('regex')`,
    ),
    false,
  );

  await evaluate(cdp, setStepField(2, 'from', 'png'));
  await sleep(150);
  await evaluate(cdp, setStepField(2, 'to', 'jpg'));
  await sleep(200);
  await evaluate(cdp, clickRescan);
  check(
    'the preview swaps the extension and keeps the stem',
    await waitFor(cdp, `${numberedAfter('page_01_a1b2c3.png')} === 'pg-01_a1b2c3.jpg'`, 200),
    true,
  );
  check(
    'the summary reads like the change',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.step-summary li code')].map((c) => c.textContent)`,
    ),
    ['page_ → pg-', '.png → .jpg'],
  );
  check(
    'the tester applies the extension step too',
    await evaluate(cdp, `document.querySelector('.tester-final code')?.textContent`),
    'pg-09_a1b2c3.jpg',
  );
  check(
    'and no longer says the extension was kept',
    await evaluate(cdp, `Boolean(document.querySelector('.tester-final small'))`),
    false,
  );

  await evaluate(cdp, pickRuleTab('Folders'));
  await sleep(250);
  check(
    'folders cannot take an extension step',
    await evaluate(cdp, `Boolean(${addExtension})`),
    false,
  );
  await evaluate(cdp, pickRuleTab('Files'));
  await sleep(250);
  check(
    'files still can',
    await evaluate(cdp, `Boolean(${addExtension})`),
    true,
  );

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.step-edit button')].find((b) => b.getAttribute('aria-label')?.startsWith('Remove step 2'))?.click()`,
  );
  await evaluate(cdp, clickRescan);
  check(
    'removing the extension step restores the rule',
    await waitFor(cdp, `${numberedAfter('page_01_a1b2c3.png')} === 'pg-01_a1b2c3.png'`, 200),
    true,
  );
  check(
    'and the step count is back to one',
    await evaluate(cdp, `document.querySelectorAll('.step-edit').length`),
    1,
  );

  console.log('\n=== whitespace, removal and insert steps ===');

  const setStepSelect = (index, part, value) => `(() => {
    const select = document.querySelector('select[aria-label="Step ${index} ${part}"]');
    if (!select) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(select, ${JSON.stringify(value)});
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`;
  const setSampleNow = (value) => `(() => {
    const input = document.querySelector('input[aria-label="Sample name"]');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`;

  const addWhitespace = `[...document.querySelectorAll('.rail .add')].find((b) => b.textContent.includes('Add whitespace'))`;
  check(
    'the rail offers a whitespace step',
    await evaluate(cdp, `Boolean(${addWhitespace})`),
    true,
  );
  await evaluate(cdp, `${addWhitespace}?.click()`);
  await sleep(250);
  check(
    'adding one creates a second step',
    await evaluate(cdp, `document.querySelectorAll('.step-edit').length`),
    2,
  );
  check(
    'it explains itself with no fields to fill',
    await evaluate(cdp, `document.querySelector('.step-static')?.textContent`),
    'Trim ends · collapse repeated spaces',
  );
  check(
    'the summary says so',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.step-summary li code')].map((c) => c.textContent)`,
    ),
    ['page_ → pg-', 'Trim and collapse spaces'],
  );
  await evaluate(cdp, setSampleNow('  page_09  .png'));
  await sleep(250);
  check(
    'the tester trims and collapses',
    await evaluate(cdp, `document.querySelector('.tester-final code')?.textContent`),
    'pg-09.png',
  );
  await evaluate(cdp, setSampleNow('page_09_a1b2c3.png'));
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.step-edit button')].find((b) => b.getAttribute('aria-label')?.startsWith('Remove step 2'))?.click()`,
  );
  await sleep(250);
  check(
    'removing it restores the rule',
    await evaluate(cdp, `document.querySelectorAll('.step-edit').length`),
    1,
  );

  const addRemoval = `[...document.querySelectorAll('.rail .add')].find((b) => b.textContent.includes('Add removal'))`;
  check(
    'the rail offers a removal step',
    await evaluate(cdp, `Boolean(${addRemoval})`),
    true,
  );
  await evaluate(cdp, `${addRemoval}?.click()`);
  await sleep(250);
  check(
    'it starts with empty fields',
    await evaluate(
      cdp,
      `[
        document.querySelector('input[aria-label="Step 2 characters"]')?.value,
        document.querySelector('input[aria-label="Step 2 replacement"]')?.value,
      ]`,
    ),
    ['', ''],
  );
  await evaluate(cdp, setStepField(2, 'characters', '_-'));
  await sleep(150);
  await evaluate(cdp, setStepField(2, 'replacement', ' '));
  await sleep(200);
  await evaluate(cdp, clickRescan);
  check(
    'the preview turns both characters into spaces',
    await waitFor(cdp, `${numberedAfter('page_01_a1b2c3.png')} === 'pg 01 a1b2c3.png'`, 200),
    true,
  );
  check(
    'the summary names the set and its replacement',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.step-summary li code')].map((c) => c.textContent)`,
    ),
    ['page_ → pg-', 'Remove "_-" → " "'],
  );
  check(
    'the tester follows the same rule',
    await evaluate(cdp, `document.querySelector('.tester-final code')?.textContent`),
    'pg 09 a1b2c3.png',
  );
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.step-edit button')].find((b) => b.getAttribute('aria-label')?.startsWith('Remove step 2'))?.click()`,
  );
  await evaluate(cdp, clickRescan);
  check(
    'removing it restores the rule',
    await waitFor(cdp, `${numberedAfter('page_01_a1b2c3.png')} === 'pg-01_a1b2c3.png'`, 200),
    true,
  );

  const addInsert = `[...document.querySelectorAll('.rail .add')].find((b) => b.textContent.includes('Add insert'))`;
  check('the rail offers an insert step', await evaluate(cdp, `Boolean(${addInsert})`), true);
  await evaluate(cdp, `${addInsert}?.click()`);
  await sleep(250);
  check(
    'it starts at the start',
    await evaluate(cdp, `document.querySelector('select[aria-label="Step 2 insert at"]')?.value`),
    'start',
  );
  check(
    'with no character count field yet',
    await evaluate(cdp, `Boolean(document.querySelector('input[aria-label="Step 2 after"]'))`),
    false,
  );
  await evaluate(cdp, setStepField(2, 'text', 'PRE-'));
  await sleep(200);
  await evaluate(cdp, clickRescan);
  check(
    'the preview gains the prefix',
    await waitFor(cdp, `${numberedAfter('page_01_a1b2c3.png')} === 'PRE-pg-01_a1b2c3.png'`, 200),
    true,
  );
  check(
    'the summary describes the prefix',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.step-summary li code')].map((c) => c.textContent)`,
    ),
    ['page_ → pg-', 'Start with "PRE-"'],
  );
  check(
    'the tester shows the prefix on the stem',
    await evaluate(cdp, `document.querySelector('.tester-final code')?.textContent`),
    'PRE-pg-09_a1b2c3.png',
  );

  await evaluate(cdp, setStepSelect(2, 'insert at', 'after'));
  await sleep(200);
  check(
    'choosing After reveals a character count',
    await evaluate(cdp, `Boolean(document.querySelector('input[aria-label="Step 2 after"]'))`),
    true,
  );
  await evaluate(cdp, setStepField(2, 'text', 'X'));
  await sleep(150);
  await evaluate(
    cdp,
    `(() => {
      const input = document.querySelector('input[aria-label="Step 2 after"]');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, '3');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
  );
  await sleep(200);
  await evaluate(cdp, clickRescan);
  check(
    'the text lands after the chosen count',
    await waitFor(cdp, `${numberedAfter('page_01_a1b2c3.png')} === 'pg-X01_a1b2c3.png'`, 200),
    true,
  );
  check(
    'the summary names the position',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.step-summary li code')].map((c) => c.textContent)`,
    ),
    ['page_ → pg-', 'Insert "X" after 3'],
  );
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.step-edit button')].find((b) => b.getAttribute('aria-label')?.startsWith('Remove step 2'))?.click()`,
  );
  await evaluate(cdp, clickRescan);
  check(
    'removing the insert restores the rule',
    await waitFor(cdp, `${numberedAfter('page_01_a1b2c3.png')} === 'pg-01_a1b2c3.png'`, 200),
    true,
  );

  console.log('\n=== a half-typed regex cannot crash the editor ===');

  const stepOneRegexChip = `[...document.querySelectorAll('.step-edit')][0]?.querySelector('.step-tools .chip')`;
  check(
    'the text step offers a regex toggle',
    await evaluate(cdp, `Boolean(${stepOneRegexChip})`),
    true,
  );
  await evaluate(cdp, `${stepOneRegexChip}?.click()`);
  await sleep(150);
  check(
    'turning it on marks the step as regex',
    await evaluate(cdp, `${stepOneRegexChip}?.getAttribute('aria-pressed')`),
    'true',
  );
  await evaluate(cdp, setStepField(1, 'find', '('));
  await sleep(300);
  check(
    'an unfinished regex leaves the editor standing',
    await evaluate(cdp, `document.querySelectorAll('.step-edit').length`),
    1,
  );
  check(
    'and is reported as a step problem',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.rail .depth-note.warn')].some((p) => p.textContent.includes('Invalid regex'))`,
    ),
    true,
  );
  check(
    'the tester marks the step instead of throwing',
    await evaluate(
      cdp,
      `Boolean(document.querySelector('.tester-step .tester-note')?.textContent.includes('cannot run'))`,
    ),
    true,
  );
  check(
    'and leaves the name untouched',
    await evaluate(cdp, `document.querySelector('.tester-final code')?.textContent`),
    'page_09_a1b2c3.png',
  );
  await evaluate(cdp, setStepField(1, 'find', 'page_'));
  await sleep(150);
  await evaluate(cdp, `${stepOneRegexChip}?.click()`);
  await sleep(250);
  check(
    'fixing the find clears the warning',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.rail .depth-note.warn')].some((p) => p.textContent.includes('Invalid regex'))`,
    ),
    false,
  );
  check(
    'and the tester runs the rule again',
    await evaluate(cdp, `document.querySelector('.tester-final code')?.textContent`),
    'pg-09_a1b2c3.png',
  );

  console.log('\n=== the live step tester ===');

  const setSample = (value) => `(() => {
    const input = document.querySelector('input[aria-label="Sample name"]');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`;

  check(
    'the tester offers a sample field',
    await evaluate(cdp, `Boolean(document.querySelector('input[aria-label="Sample name"]'))`),
    true,
  );
  await evaluate(cdp, setSample('page_01_a1b2c3.png'));
  await sleep(250);
  check(
    'the step shows its transformation',
    await evaluate(cdp, `document.querySelectorAll('.tester-step').length`),
    1,
  );
  check(
    'the final name is right',
    await evaluate(cdp, `document.querySelector('.tester-final code')?.textContent ?? null`),
    'pg-01_a1b2c3.png',
  );
  check(
    'the extension is annotated as kept',
    await evaluate(cdp, `document.querySelector('.tester-final small')?.textContent ?? ''`),
    ' · extension kept',
  );
  await evaluate(cdp, setSample('nothing-matches'));
  await sleep(250);
  check(
    'a name no step touches still shows its fate',
    await evaluate(cdp, `document.querySelector('.tester-final code')?.textContent ?? null`),
    'nothing-matches',
  );
  await evaluate(cdp, setSample(''));
  await sleep(200);
  check(
    'an empty sample shows nothing',
    await evaluate(cdp, `Boolean(document.querySelector('.tester-result'))`),
    false,
  );

  console.log('\n=== steps can be reordered ===');

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.rail .add')].find((b) => b.textContent.includes('Add step'))?.click()`,
  );
  await sleep(200);
  await evaluate(cdp, setStepField(2, 'find', 'DR '));
  await sleep(150);
  await evaluate(cdp, setStepField(2, 'replace', 'DR-'));
  await sleep(200);

  const summaryOrder = `document.querySelectorAll('.step-summary li code')`;
  check(
    'two steps are listed in order',
    await evaluate(cdp, `[...${summaryOrder}].map((c) => c.textContent)`),
    ['page_ → pg-', 'DR  → DR-'],
  );

  await evaluate(
    cdp,
    `document.querySelector('.step-grip[aria-label="Reorder step 2"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }))`,
  );
  await sleep(250);
  check(
    'moving step 2 up swaps the order',
    await evaluate(cdp, `[...${summaryOrder}].map((c) => c.textContent)`),
    ['DR  → DR-', 'page_ → pg-'],
  );
  check(
    'the tester follows the new order',
    await evaluate(cdp, setSample('page_01_DR 4_a1b2c3.png')),
    true,
  );
  await sleep(250);
  check(
    'and the final name reflects both steps in their new order',
    await evaluate(cdp, `document.querySelector('.tester-final code')?.textContent ?? null`),
    'pg-01_DR-4_a1b2c3.png',
  );

  // Back to the single-step rule the later sections expect: drop the DR step
  // that was moved to the top, so the page_ step is the one that remains.
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.step-edit button')].find((b) => b.getAttribute('aria-label')?.startsWith('Remove step 1'))?.click()`,
  );
  await sleep(200);
  check(
    'removing the extra step restores the rule',
    await evaluate(cdp, `document.querySelectorAll('.step-edit').length`),
    1,
  );
  check(
    'the remaining step is the page_ rule',
    await evaluate(cdp, `document.querySelector('.step-summary li code')?.textContent`),
    'page_ → pg-',
  );

  console.log('\n=== jump-to-folder ===');

  const selectedBefore = await evaluate(
    cdp,
    `document.querySelectorAll('table tbody tr[data-sel="true"], .trow[data-sel="true"]').length`,
  );
  check(
    'every list row offers a reveal button',
    await evaluate(
      cdp,
      `document.querySelectorAll('table tbody tr').length > 0
        && [...document.querySelectorAll('table tbody tr')].every((r) => r.querySelector('button.reveal'))`,
    ),
    true,
  );
  await evaluate(cdp, `document.querySelector('table tbody tr button.reveal')?.click()`);
  await sleep(400);
  check(
    'clicking reveal does not select the row',
    await evaluate(
      cdp,
      `document.querySelectorAll('table tbody tr[data-sel="true"], .trow[data-sel="true"]').length`,
    ),
    selectedBefore,
  );

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.views button')].find((b) => b.textContent.trim() === 'Tree')?.click()`,
  );
  await sleep(300);
  check(
    'every tree row offers a reveal button too',
    await evaluate(
      cdp,
      `document.querySelectorAll('.trow').length > 0
        && [...document.querySelectorAll('.trow')].every((r) => r.querySelector('button.reveal'))`,
    ),
    true,
  );
  check(
    'the button says what it does',
    await evaluate(cdp, `document.querySelector('button.reveal')?.getAttribute('title')`),
    'Show in Explorer',
  );

  console.log('\n=== a step can be skipped without deleting it ===');

  const skipChip = `[...document.querySelectorAll('.step-edit .chip')].find((b) => b.textContent.trim() === 'skip')`;
  check(
    'each step offers a skip toggle',
    await evaluate(cdp, `Boolean(${skipChip})`),
    true,
  );
  await evaluate(cdp, `${skipChip}?.click()`);
  await sleep(400);
  check(
    'the skipped step reads as off',
    await evaluate(cdp, `${skipChip}?.getAttribute('aria-pressed')`),
    'true',
  );
  check(
    'the row is dimmed',
    await evaluate(cdp, `document.querySelector('.step-edit')?.className.includes('step-off')`),
    true,
  );
  check(
    'with the only step skipped, nothing is ready',
    await evaluate(cdp, `document.querySelector('.head p b')?.textContent ?? null`),
    '0',
  );
  check(
    'the panel calls it paused, not missing',
    await evaluate(cdp, `document.querySelector('.pattern .label')?.textContent?.trim()`),
    'All steps skipped',
  );
  check(
    'and says the names stay as they are',
    await evaluate(cdp, `document.querySelector('.pattern .muted')?.textContent?.trim()`),
    'Every step is skipped - names stay as they are',
  );
  await evaluate(cdp, `${skipChip}?.click()`);
  await sleep(400);
  check(
    'unskipping brings the targets back',
    await evaluate(cdp, `document.querySelector('.head p b')?.textContent ?? null`),
    '2',
  );
  check(
    'the panel counts the live step again',
    await evaluate(cdp, `document.querySelector('.pattern .label')?.textContent?.trim()`),
    '1 step in use',
  );
  check(
    'and the row is live again',
    await evaluate(cdp, `document.querySelector('.step-edit')?.className.includes('step-off')`),
    false,
  );

  console.log('\n=== the screenshot failure, through the interface ===');

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.modes button')].find((b) => b.textContent.trim() === 'From examples')?.click()`,
  );
  await sleep(200);
  for (let i = 0; i < 2; i++) {
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.rail .add')].find((b) => b.textContent.includes('Add example'))?.click()`,
    );
    await sleep(150);
  }

  const blkomExamples = [
    [
      '[Blkom.com] Kusuriya no Hitorigoto 3rd Season Ep8 [720p].mp4',
      'Kusuriya no Hitorigoto S3 Ep 08.mp4',
    ],
    [
      '[Blkom.com] Kusuriya no Hitorigoto 3rd Season Ep7 [720p].mp4',
      'Kusuriya no Hitorigoto S3 Ep 07.mp4',
    ],
    [
      '[Blkom.com] Kusuriya no Hitorigoto 3rd Season Ep6 [720p].mp4',
      'Kusuriya no Hitorigoto S3 Ep 06.mp4',
    ],
  ];

  const fillExample = (index, current, desired) => `(async () => {
    const block = document.querySelectorAll('.example')[${index}];
    if (!block) return false;
    const [cur, des] = block.querySelectorAll('input');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(cur, ${JSON.stringify(current)});
    cur.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    setter.call(des, ${JSON.stringify(desired)});
    des.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`;

  for (let i = 0; i < blkomExamples.length; i++) {
    check(
      `example ${i + 1} is filled in`,
      await evaluate(cdp, fillExample(i, ...blkomExamples[i])),
      true,
    );
    await sleep(150);
  }

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.rail button')].find((b) => b.textContent.trim() === 'Work out the rule')?.click()`,
  );
  check(
    'three filled examples are not called ambiguous',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.rail .depth-note.warn')].some((p) => p.textContent.includes('switch to Replace'))`,
      160,
    ),
    true,
  );
  check(
    'and the app does not ask for examples it already has',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.rail .depth-note.warn')].some((p) => p.textContent.includes('Add a second and third'))`,
    ),
    false,
  );

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.rail .add')].find((b) => b.textContent.includes('Switch to Replace'))?.click()`,
  );
  await sleep(200);
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.rail button')].find((b) => b.textContent.trim() === 'Work out steps')?.click()`,
  );
  check(
    'the steps are filled in from the examples',
    await waitFor(cdp, `document.querySelectorAll('.step-edit').length >= 3`, 200),
    true,
  );
  check(
    'and the preview is rebuilt under them',
    await waitFor(cdp, `document.querySelector('.head p b')?.textContent === '0'`, 200),
    true,
  );
  check(
    'the rail says the steps came from the examples',
    await evaluate(
      cdp,
      `document.querySelector('.pattern-note')?.textContent?.includes('Generated from your examples') ?? false`,
    ),
    true,
  );

  console.log('\n=== intelligence: confidence, preview, more examples, conflict, relaxation ===');

  // 37: three examples that agree are high confidence.
  check(
    'the inference carries a confidence score',
    await evaluate(
      cdp,
      `document.querySelector('[data-testid="infer-confidence"]')?.textContent?.includes('high') ?? false`,
    ),
    true,
  );

  // 38: the candidate rule was dry-run over the scanned names before the rescan.
  check(
    'the inference preview reports against the scanned names',
    await evaluate(
      cdp,
      `(document.querySelector('[data-testid="infer-preview"]')?.textContent ?? '').includes('Against the scanned names')`,
    ),
    true,
  );

  // 31: more than three examples; the cap is ten, not three.
  for (let i = 0; i < 7; i++) {
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.rail .add')].find((b) => b.textContent.includes('Add example'))?.click()`,
    );
    await sleep(120);
  }
  check(
    'ten example rows can exist',
    await evaluate(cdp, `document.querySelectorAll('.example').length`),
    10,
  );
  check(
    'the add button stops at ten',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.rail .add')].some((b) => b.textContent.includes('Add example'))`,
    ),
    false,
  );

  // 33: a disagreeing example is named, and relaxation is offered.
  const conflictExamples = [
    ['Ep1', 'Ep 01'],
    ['Ep2', 'Ep 02'],
    ['Ep3', 'Episode 3'],
  ];
  for (let i = 0; i < conflictExamples.length; i++) {
    await evaluate(cdp, fillExample(i, ...conflictExamples[i]));
    await sleep(120);
  }
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.rail button')].find((b) => b.textContent.trim() === 'Work out steps')?.click()`,
  );
  check(
    'the disagreeing example is shown',
    await waitFor(
      cdp,
      `(document.querySelector('[data-testid="infer-conflict"]')?.textContent ?? '').includes('Examples 1 and 3')`,
      200,
    ),
    true,
  );
  check(
    'the conflict quotes the example itself',
    await evaluate(
      cdp,
      `(document.querySelector('[data-testid="infer-conflict"]')?.textContent ?? '').includes('Episode 3')`,
    ),
    true,
  );
  check(
    'a relaxed retry is offered',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.rail button')].some((b) => b.textContent.trim() === 'Try again with looser rules')`,
    ),
    true,
  );

  // 32 + 34: a numbering sequence only relaxed inference can express.
  const sequenceExamples = [
    ['Ep1 X', 'Episode 1 Y'],
    ['Ep2 X', 'Episode 2 Y'],
    ['Ep3 X', 'Episode 3 Y'],
  ];
  for (let i = 0; i < sequenceExamples.length; i++) {
    await evaluate(cdp, fillExample(i, ...sequenceExamples[i]));
    await sleep(120);
  }
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.rail button')].find((b) => b.textContent.trim() === 'Work out steps')?.click()`,
  );
  await waitFor(
    cdp,
    `[...document.querySelectorAll('.rail .depth-note.warn')].some((p) => p.textContent.includes('do not share one sequence'))`,
    200,
  );
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.rail button')].find((b) => b.textContent.trim() === 'Try again with looser rules')?.click()`,
  );
  check(
    'relaxed inference finds the sequence',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.pattern-note')].some((p) => p.textContent.includes('relaxed'))`,
      240,
    ),
    true,
  );
  check(
    'the relaxed rule is visible as steps',
    await evaluate(cdp, `document.querySelectorAll('.step-edit').length >= 1`),
    true,
  );
  check(
    'relaxed confidence is downgraded to medium',
    await evaluate(
      cdp,
      `document.querySelector('[data-testid="infer-confidence"]')?.textContent?.includes('medium') ?? false`,
    ),
    true,
  );

  console.log('\n=== presets save, apply, and survive a reload ===');

  const setPresetName = (value) => `(() => {
    const input = document.querySelector('input[aria-label="Preset name"]');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`;

  // A clean, explainable state to capture: folders, hash rule.
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.seg button')].find((b) => b.textContent.trim() === 'Folders')?.click()`,
  );
  await sleep(300);
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.modes button')].find((b) => b.textContent.trim() === 'Regex')?.click()`,
  );
  await sleep(200);
  await evaluate(cdp, setRule('^(?<base>.+)_[0-9a-f]{6}$'));
  await sleep(200);

  check(
    'the preset field is available',
    await evaluate(cdp, `Boolean(document.querySelector('input[aria-label="Preset name"]'))`),
    true,
  );
  check('a preset can be named', await evaluate(cdp, setPresetName('Chapter folders')), true);
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.preset-save button')].find((b) => b.textContent.trim() === 'Save')?.click()`,
  );
  await sleep(300);
  check(
    'the preset is listed',
    await evaluate(
      cdp,
      `document.querySelector('.preset-list .preset-apply b')?.textContent ?? null`,
    ),
    'Chapter folders',
  );
  check(
    'the summary says what it restores',
    await evaluate(
      cdp,
      `document.querySelector('.preset-list .preset-apply small')?.textContent ?? ''`,
    ),
    'Folders · regex',
  );

  // Move away from the saved state, then come back through the preset.
  await evaluate(cdp, setRule('^(?<base>.+)$'));
  await sleep(200);
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.seg button')].find((b) => b.textContent.trim() === 'Both')?.click()`,
  );
  await sleep(300);
  check(
    'the state has moved on',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.seg button')].find((b) => b.textContent.trim() === 'Both')?.getAttribute('aria-checked')`,
    ),
    'true',
  );

  await evaluate(cdp, `document.querySelector('.preset-list .preset-apply')?.click()`);
  await sleep(400);
  check(
    'applying the preset restores the scope',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.seg button')].find((b) => b.textContent.trim() === 'Folders')?.getAttribute('aria-checked')`,
    ),
    'true',
  );
  check(
    'and the rule',
    await evaluate(cdp, `document.querySelector('input[aria-label="Regular expression"]')?.value`),
    '^(?<base>.+)_[0-9a-f]{6}$',
  );

  console.log('\n=== recent folders, and session restore ===');

  // A fresh empty state that still knows where the library is. Presets are
  // preserved so the reload below can prove they persist.
  await evaluate(
    cdp,
    `window.renamer.loadSettings().then((s) => window.renamer.saveSettings({
      version: 1,
      lastSession: null,
      recentFolders: [${JSON.stringify(SANDBOX)}],
      presets: s.presets
    }).then(() => true))`,
  );
  const beforeRecents = await evaluate(cdp, `performance.timeOrigin`);
  await cdp.send('Page.reload', { ignoreCache: false });
  check(
    'the empty state comes back',
    await waitFor(
      cdp,
      `performance.timeOrigin !== ${JSON.stringify(beforeRecents)}
        && document.querySelector('.empty h2')?.textContent === 'Pick a folder to begin'`,
      160,
    ),
    true,
  );
  check(
    'the last folder is offered as a recent',
    await evaluate(cdp, `document.querySelector('.recents .recent span')?.textContent ?? null`),
    SANDBOX,
  );

  await evaluate(cdp, `document.querySelector('.recents .recent')?.click()`);
  check(
    'one click reopens it',
    await waitFor(cdp, `document.querySelector('.head p b')?.textContent === '3'`, 200),
    true,
  );

  // loadSettings shares the save queue, so this both proves the session was
  // stored and waits for the write to land before reloading.
  check(
    'opening a folder is remembered',
    await evaluate(
      cdp,
      `window.renamer.loadSettings().then((s) => s.lastSession?.rootPath ?? null)`,
    ),
    SANDBOX,
  );

  // Reload without opening anything: the session itself must restore.
  const beforeRestore = await evaluate(cdp, `performance.timeOrigin`);
  await cdp.send('Page.reload', { ignoreCache: false });
  check(
    'a reload restores the last folder and its preview',
    await waitFor(
      cdp,
      `performance.timeOrigin !== ${JSON.stringify(beforeRestore)}
        && document.querySelectorAll('.trow').length > 0
        && document.querySelector('.head p b')?.textContent === '3'`,
      240,
    ),
    true,
  );
  check(
    'the restored session shows its path',
    await evaluate(
      cdp,
      `document.querySelector('.head p')?.textContent?.includes(${JSON.stringify(SANDBOX)}) ?? false`,
    ),
    true,
  );

  console.log('\n=== presets persist, and can be deleted ===');
  check(
    'the preset survived the reload',
    await evaluate(
      cdp,
      `document.querySelector('.preset-list .preset-apply b')?.textContent ?? null`,
    ),
    'Chapter folders',
  );
  await evaluate(cdp, `document.querySelector('.preset-list .chip')?.click()`);
  await sleep(300);
  check(
    'deleting removes it from the list',
    await evaluate(cdp, `document.querySelectorAll('.preset-list li').length`),
    0,
  );
  check(
    'and from the stored settings',
    await evaluate(cdp, `window.renamer.loadSettings().then((s) => s.presets.length)`),
    0,
  );

  console.log('\n=== the density toggle changes row height and persists ===');

  const densityButton = `[...document.querySelectorAll('.bar-right button')].find((b) => b.textContent.trim() === 'Comfortable' || b.textContent.trim() === 'Compact')`;
  await evaluate(cdp, `${densityButton}?.click()`);
  await sleep(150);
  check(
    'switching to compact is announced on the button',
    await evaluate(cdp, `${densityButton}?.textContent.trim()`),
    'Compact',
  );
  check(
    'the sheet carries the compact class',
    await evaluate(cdp, `document.querySelector('.sheet')?.classList.contains('compact')`),
    true,
  );
  check(
    'rows actually shrink',
    await evaluate(cdp, `document.querySelector('.trow')?.getBoundingClientRect().height`),
    24,
  );
  // The setting is global, so every view must honour it.
  const tab = (label) =>
    `[...document.querySelectorAll('[role="tab"]')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})?.click()`;
  await evaluate(cdp, tab('List'));
  await sleep(200);
  // List rows carry two lines of text, so the compact height is content-bound
  // rather than the tree's exact 24px; what matters is that it really shrinks.
  check(
    'list rows shrink too',
    await evaluate(
      cdp,
      `document.querySelector('tbody td')?.getBoundingClientRect().height < 42`,
    ),
    true,
  );
  check(
    'the choice is stored',
    await evaluate(cdp, `window.renamer.loadSettings().then((s) => s.density)`),
    'compact',
  );
  await evaluate(cdp, `${densityButton}?.click()`);
  await sleep(150);
  check(
    'switching back restores comfortable',
    await evaluate(cdp, `window.renamer.loadSettings().then((s) => s.density)`),
    'comfortable',
  );
  check(
    'list rows return to comfortable',
    await evaluate(cdp, `document.querySelector('tbody td')?.getBoundingClientRect().height`),
    42,
  );
  await evaluate(cdp, tab('Tree'));
  await sleep(200);

  console.log('\n=== the Stop button aborts a long scan ===');

  // Folders heavy enough that the scan is still walking when Stop lands. The
  // app's scope here is Folders, so the weight must be directories: each one
  // costs a traversal lstat, a rule match, and an existing-target stat. The
  // section runs last so the extra rows cannot disturb earlier counts.
  const bigDir = path.join(SANDBOX, 'Big Library');
  await mkdir(bigDir, { recursive: true });
  const batch = [];
  for (let i = 0; i < 1200; i++) {
    batch.push(mkdir(path.join(bigDir, `Chapter ${i}_a1b2c3`), { recursive: true }));
  }
  await Promise.all(batch);

  const barButton = (label) =>
    `[...document.querySelectorAll('.bar-right button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`;
  const countBefore = await evaluate(
    cdp,
    `document.querySelector('.footer .lede b')?.textContent ?? null`,
  );

  await evaluate(cdp, `${barButton('Rescan')}?.click()`);
  // Tight poll that clicks the instant the Stop label appears: the scan is
  // fast, so a separate click roundtrip could land after it finished.
  let sawStop = false;
  for (let attempt = 0; attempt < 200 && !sawStop; attempt++) {
    sawStop = await evaluate(
      cdp,
      `(() => { const b = ${barButton('Stop')}; if (b) { b.click(); return true; } return false; })()`,
    );
    if (!sawStop) await sleep(10);
  }
  check('a scan in flight turns Rescan into Stop', sawStop, true);
  check(
    'stopping says so and keeps the last preview',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.notice')].some((n) => n.textContent.includes('Scan stopped'))`,
    ),
    true,
  );
  check(
    'the stopped scan did not paint a half-tree',
    await evaluate(cdp, `document.querySelector('.footer .lede b')?.textContent ?? null`),
    countBefore,
  );
  check(
    'the button returns to Rescan',
    await waitFor(cdp, `!!${barButton('Rescan')}`),
    true,
  );

  console.log('\n=== row virtualization mounts only what is visible ===');

  // The Big Library from the Stop section is still there: 1200 folders plus
  // the small library. A full rescan must not mount them all.
  await evaluate(cdp, `${barButton('Rescan')}?.click()`);
  check(
    'the big scan finishes',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.bar-right button')].some((b) => b.textContent.trim() === 'Rescan')`,
    ),
    true,
  );
  await sleep(300);
  const mounted = await evaluate(cdp, `document.querySelectorAll('.trow').length`);
  check('only a window of rows is mounted', mounted < 200, true);
  check(
    'the window is big enough to fill the viewport',
    mounted > 5,
    true,
  );
  check(
    'the last folder is not mounted yet',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.tname')].every((el) => !el.textContent.includes('1199'))`,
    ),
    true,
  );

  // Chromium dispatches scroll events on rendering frames, and a minimized
  // window renders none - so the scroll is driven by hand: set the position,
  // then fire the same event a real scroll would. The handler, window math
  // and spacer rendering are all still the app's own.
  await evaluate(
    cdp,
    `(() => { const s = document.querySelector('.sheet'); s.scrollTop = 999999; s.dispatchEvent(new Event('scroll')); return s.scrollTop; })()`,
  );
  await sleep(400);
  check(
    'scrolling to the bottom mounts the last folder',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.tname')].some((el) => el.textContent.includes('1199'))`,
    ),
    true,
  );
  const mountedAfter = await evaluate(cdp, `document.querySelectorAll('.trow').length`);
  check('the window stays bounded while scrolled', mountedAfter < 200, true);

  // A view switch shares one scroller: the new view must adopt its position,
  // not render a window around a stale one (which looks like a blank preview).
  await evaluate(cdp, tab('List'));
  await sleep(300);
  check(
    'switching views after scrolling keeps rows in view',
    await evaluate(
      cdp,
      `(() => {
        const sheet = document.querySelector('.sheet').getBoundingClientRect();
        return [...document.querySelectorAll('tbody tr')].some((tr) => {
          const r = tr.getBoundingClientRect();
          return r.height > 0 && r.bottom > sheet.top && r.top < sheet.bottom;
        });
      })()`,
    ),
    true,
  );

  // A filter can shrink 1,200 rows to one while the user is scrolled deep;
  // the window must clamp to the row set instead of mounting nothing.
  await evaluate(cdp, setFilterText('Chapter 0_a1b2c3'));
  await sleep(400);
  check(
    'a filter that shrinks the list still shows its row',
    await evaluate(
      cdp,
      `(() => {
        const sheet = document.querySelector('.sheet').getBoundingClientRect();
        return [...document.querySelectorAll('tbody tr')].some((tr) => {
          const r = tr.getBoundingClientRect();
          return r.height > 0 && r.bottom > sheet.top && r.top < sheet.bottom;
        });
      })()`,
    ),
    true,
  );
  await evaluate(cdp, setFilterText(''));
  await sleep(300);

  // A view first mounted while the filter hides everything used to stay
  // capped at the 24-row first paint once rows returned; the layout-effect
  // measurement must recover the real window. The expected size comes from
  // the live viewport (ceil(sheet/row) + 2×10 overscan, the hook's own
  // formula), so the check does not depend on the OS window height.
  await evaluate(cdp, setFilterText('zzz-no-match'));
  await evaluate(cdp, tab('Diff'));
  await sleep(200);
  await evaluate(cdp, setFilterText(''));
  await sleep(400);
  check(
    'a view first mounted empty recovers its window',
    await evaluate(
      cdp,
      `(() => {
        const sheet = document.querySelector('.sheet')?.clientHeight ?? 0;
        const row = document.querySelector('.drow')?.getBoundingClientRect().height ?? 0;
        if (!sheet || !row) return false;
        const expected = Math.ceil(sheet / row) + 20;
        const mounted = document.querySelectorAll('.drow').length;
        return Math.abs(mounted - expected) <= 2;
      })()`,
    ),
    true,
  );
  await evaluate(cdp, tab('Tree'));
  await sleep(200);

  console.log('\n=== simulate runs every check and touches nothing ===');

  // A dedicated folder, so the counts below are exact no matter what the
  // earlier sections left behind.
  const simDir = path.join(SANDBOX, 'Sim Town');
  await mkdir(simDir, { recursive: true });
  for (const name of ['alpha_a1b2c3', 'beta_d4e5f6']) {
    await mkdir(path.join(simDir, name), { recursive: true });
    await writeFile(path.join(simDir, name, 'keep.txt'), 'x');
  }
  await evaluate(cdp, `window.__renamerOpenFolder(${JSON.stringify(simDir)}).then(() => true)`);
  check(
    'the sim folder shows two targets',
    await waitFor(cdp, `document.querySelector('.head p b')?.textContent === '2'`),
    true,
  );
  await evaluate(cdp, `${barButton('Select window')}?.click()`);
  await sleep(200);
  await evaluate(cdp, `[...document.querySelectorAll('.footer button')].find((b) => b.textContent.trim() === 'Simulate')?.click()`);
  check(
    'the simulation reports what would happen',
    await waitFor(
      cdp,
      `document.querySelector('.notice.ok')?.textContent?.includes('Simulated: all 2 would be renamed. No files were touched.')`,
      200,
    ),
    true,
  );
  check(
    'the simulation really touched nothing',
    existsSync(path.join(simDir, 'alpha_a1b2c3')) && !existsSync(path.join(simDir, 'alpha')),
    true,
  );
  check(
    'no journal was written for a simulation',
    !existsSync(path.join(simDir, '_rename_logs')),
    true,
  );

  console.log('\n=== protected names are never offered, and apply agrees ===');

  await evaluate(cdp, `${barButton('Protected (0)')}?.click()`);
  await sleep(200);
  const protectInput = `document.querySelector('input[aria-label="Protected name"]')`;
  await evaluate(cdp, `(() => {
    const input = ${protectInput};
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'alpha_a1b2c3');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await evaluate(cdp, `[...document.querySelectorAll('.protect-add button')].find((b) => b.textContent.trim() === 'Protect')?.click()`);
  check(
    'the protected name is saved',
    await waitFor(cdp, `window.renamer.loadSettings().then((s) => s.protectedNames.includes('alpha_a1b2c3'))`, 120),
    true,
  );
  check(
    'protecting a name rescans and drops its row',
    await waitFor(cdp, `document.querySelector('.head p b')?.textContent === '1'`, 200),
    true,
  );
  check(
    'the protected row is really gone from the preview',
    await evaluate(cdp, `[...document.querySelectorAll('.tname')].some((el) => el.textContent.includes('alpha'))`),
    false,
  );
  await evaluate(cdp, `document.querySelector('.protect-chips button[aria-label="Stop protecting alpha_a1b2c3"]')?.click()`);
  check(
    'removing the protection brings the row back',
    await waitFor(cdp, `document.querySelector('.head p b')?.textContent === '2'`, 200),
    true,
  );
  await evaluate(cdp, `${barButton('Protected (0)')}?.click()`);
  await sleep(200);

  console.log('\n=== the revert preview resolves moved ancestors, row by row ===');

  const undoDir = path.join(SANDBOX, 'Undo Town');
  await mkdir(path.join(undoDir, 'nest_aa11bb', 'kid_bb22cc'), { recursive: true });
  await writeFile(path.join(undoDir, 'nest_aa11bb', 'kid_bb22cc', 'leaf.txt'), 'x');
  await evaluate(cdp, `window.__renamerOpenFolder(${JSON.stringify(undoDir)}).then(() => true)`);
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.seg button')].find((b) => b.textContent.trim() === 'Folders')?.click()`,
  );
  check(
    'the undo folder shows two targets',
    await waitFor(cdp, `document.querySelector('.head p b')?.textContent === '2'`, 200),
    true,
  );
  await evaluate(cdp, `${barButton('Select window')}?.click()`);
  await sleep(200);
  await evaluate(cdp, `document.querySelector('.footer .primary')?.click()`);
  check(
    'the nested rename lands',
    await waitFor(cdp, `document.querySelector('.notice.ok')?.textContent?.includes('Renamed 2 items')`, 200),
    true,
  );
  check(
    'both folders carry their new names',
    existsSync(path.join(undoDir, 'nest', 'kid')),
    true,
  );

  await evaluate(
    cdp,
    `[...document.querySelectorAll('.tabs button')].find((b) => b.textContent.trim() === 'Undo history')?.click()`,
  );
  check(
    'the undo run is listed',
    await waitFor(cdp, `document.querySelectorAll('.hist-list > li').length > 0`, 120),
    true,
  );
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.hist-list button')].find((b) => b.textContent.trim() === 'Preview revert')?.click()`,
  );
  check(
    'the revert preview is ready with both rows ticked',
    await waitFor(
      cdp,
      `document.querySelectorAll('.rrow input.box').length === 2
        && [...document.querySelectorAll('.rrow input.box')].every((b) => b.checked)`,
      200,
    ),
    true,
  );
  check(
    'the child resolves under its renamed parent',
    await evaluate(
      cdp,
      `[...document.querySelectorAll('.rrow .from')].some((el) => el.title.endsWith('nest\\\\kid'))`,
    ),
    true,
  );

  // Per-row revert: uncheck the child, revert only the parent.
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.rrow input.box')].find((b) => b.getAttribute('aria-label') === 'Select kid')?.click()`,
  );
  await sleep(150);
  check(
    'the button counts only the selected row',
    await evaluate(cdp, `document.querySelector('.hist-actions .primary')?.textContent?.trim()`),
    'Revert 1 selected row',
  );
  await evaluate(cdp, `document.querySelector('.hist-actions .primary')?.click()`);
  check(
    'the partial revert reports one rename',
    await waitFor(cdp, `document.querySelector('.notice.ok')?.textContent?.includes('Reverted 1 rename(s)')`, 200),
    true,
  );
  check(
    'only the selected row went back',
    existsSync(path.join(undoDir, 'nest_aa11bb')) && !existsSync(path.join(undoDir, 'nest_aa11bb', 'kid_bb22cc')),
    true,
  );

  // Reopening the preview must not offer the already-reverted row again.
  // The panel stayed open through the revert, and the automatic rescan keeps
  // it busy, so wait for the buttons to re-enable before closing.
  check(
    'the panel unlocks after the revert',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.hist-list button')].some((b) => b.textContent.trim() === 'Close' && !b.disabled)`,
      200,
    ),
    true,
  );
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.hist-list button')].find((b) => b.textContent.trim() === 'Close')?.click()`,
  );
  await sleep(150);
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.hist-list button')].find((b) => b.textContent.trim() === 'Preview revert')?.click()`,
  );
  check(
    'the reverted row is blocked in the next preview',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.rrow')].some((row) => row.textContent.includes('No longer on disk'))`,
      200,
    ),
    true,
  );

  console.log('\n=== a target past the Windows path limit is caught before apply ===');

  // The revert section left the app on the history tab; the guard is a
  // preview feature, so go back first.
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.tabs button')].find((b) => b.textContent.trim() === 'Preview')?.click()`,
  );
  check(
    'the preview toolbar is back',
    await waitFor(cdp, `Boolean(document.querySelector('.bar-right'))`, 120),
    true,
  );

  // The folder's own path is near the limit; its rename crosses it.
  const longBase = 'x'.repeat(240);
  await mkdir(path.join(undoDir, `${longBase}_ee44ff`), { recursive: true });
  await evaluate(
    cdp,
    `[...document.querySelectorAll('[aria-label="Rule for"] button')].find((b) => b.textContent.trim() === 'Folders')?.click()`,
  );
  await evaluate(
    cdp,
    `[...document.querySelectorAll('.modes button')].find((b) => b.textContent.trim() === 'Regex')?.click()`,
  );
  await evaluate(cdp, setRule('^(?<base>.+)_[0-9a-f]{6}$'));
  await evaluate(cdp, `${barButton('Rescan')}?.click()`);
  check(
    'the rescan with the long folder finishes',
    await waitFor(
      cdp,
      `[...document.querySelectorAll('.bar-right button')].some((b) => b.textContent.trim() === 'Rescan')`,
      300,
    ),
    true,
  );
  await sleep(300);
  check(
    'the preview warns about the path limit',
    await evaluate(
      cdp,
      `document.querySelector('.notice.error')?.textContent?.includes('would exceed the Windows path limit') ?? false`,
    ),
    true,
  );
  await evaluate(cdp, `${barButton('Select window')}?.click()`);
  await sleep(200);
  // Only nest_aa11bb is a target here: kid was left renamed by the partial
  // revert and no longer matches the rule.
  check(
    'the too-long row is not offered as a target',
    await evaluate(cdp, `document.querySelector('.footer .lede b')?.textContent`),
    '1',
  );

  console.log('\n=== the folder queue lays out its pills without overlap ===');

  // Two fresh sibling roots, so the queue bar is the only thing under test.
  const queueParent = path.join(os.tmpdir(), 'renamer-probe-queue');
  const queueA = path.join(queueParent, 'Queue A');
  const queueB = path.join(queueParent, 'Queue B');
  await rm(queueParent, { recursive: true, force: true });
  await mkdir(path.join(queueA, 'one_aa11bb'), { recursive: true });
  await mkdir(path.join(queueB, 'two_bb22cc'), { recursive: true });
  await evaluate(
    cdp,
    `window.__renamerOpenFolders([${JSON.stringify(queueA)}, ${JSON.stringify(queueB)}]).then(() => true)`,
  );
  check(
    'both roots open',
    await waitFor(cdp, `document.querySelectorAll('.queue-bar li').length === 2`, 300),
    true,
  );
  await sleep(300);
  const queueLayout = await evaluate(
    cdp,
    `JSON.stringify((() => {
      const bar = document.querySelector('.queue-bar');
      if (!bar) return { bar: null };
      const barRect = bar.getBoundingClientRect();
      const bodyRect = document.querySelector('.body')?.getBoundingClientRect();
      const pills = [...bar.querySelectorAll('li')].map((li) => li.getBoundingClientRect());
      return {
        height: barRect.height,
        pillsInside: pills.every((p) => p.top >= barRect.top && p.bottom <= barRect.bottom + 0.5),
        bodyBelow: Boolean(bodyRect) && bodyRect.top >= barRect.bottom - 0.5,
      };
    })())`,
  );
  const layout = JSON.parse(queueLayout);
  check('queue bar has a real row, not a squeezed sliver', layout.height > 30, true);
  check('queue pills sit inside the bar', layout.pillsInside, true);
  check('the preview starts below the queue bar', layout.bodyBelow, true);

  // Removing one root hides the bar and leaves exactly one root behind.
  await evaluate(
    cdp,
    `document.querySelector('.queue-bar li button[aria-label^="Remove"]')?.click()`,
  );
  check(
    'removing a queued root closes the queue bar',
    await waitFor(cdp, `!document.querySelector('.queue-bar')`, 200),
    true,
  );

  const errors = cdp.events.filter(
    (event) =>
      event.method === 'Runtime.exceptionThrown' ||
      (event.method === 'Log.entryAdded' && event.params?.entry?.level === 'error'),
  );
  check('no renderer errors', errors.length, 0);
  if (errors.length > 0) {
    for (const error of errors.slice(0, 5)) console.log('        ' + JSON.stringify(error.params));
  }

  cdp.close();
  console.log(`\n${failures === 0 ? 'UI PROBE PASSED' : `${failures} UI CHECK(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('UI probe crashed:', error);
  process.exit(1);
});
