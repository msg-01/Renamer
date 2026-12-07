import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import assert from 'assert';
import { Renamer, ScanCancelledError } from '../src/main/renamer.ts';
import { createSettingsStore } from '../src/main/settingsStore.ts';
import {
  defaultSettings,
  sanitizeSettings,
  withRecentFolder,
} from '../src/shared/settings.ts';
import {
  copyStepsToSlot,
  fromSavedRule,
  initialRuleState,
  toSavedRule,
} from '../src/renderer/src/lib/rules.ts';
import {
  WINDOWS_PATH_LIMIT,
  checkBatch,
  describeNameProblem,
  describePathProblem,
  describeTargetProblem,
  targetPath,
} from '../src/shared/names.ts';
import { etaLabel } from '../src/renderer/src/lib/format.ts';
import { fuzzyScore, rankCommands, type Command } from '../src/renderer/src/lib/commands.ts';
import { sanitizeRunRecipe } from '../src/main/recipe.ts';
import { isInsidePath } from '../src/shared/paths.ts';
import {
  buildGroups,
  buildTree,
  oldPathOf,
  newPathOf,
  parentLabelFor,
  rootOf,
  type Plan,
} from '../src/renderer/src/lib/preview.ts';
import {
  activeSteps,
  applyReplaceSteps,
  cleanSteps,
  describeStep,
  firstStepProblem,
  moveStep,
  newCaseStep,
  newExtensionStep,
  newInsertStep,
  newNumberingStep,
  newStripStep,
  newWhitespaceStep,
  runStemSteps,
} from '../src/shared/replace.ts';
import type {
  CaseStep,
  ExtensionStep,
  InsertStep,
  NumberingStep,
  StripStep,
} from '../src/shared/types.ts';
import { dominantDepth, withinDepth } from '../src/shared/depth.ts';

const HASH_RULE = '^(?<base>.+)_[0-9a-f]{6}$';

async function makeSandbox(tag: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `renamer-${tag}-`));

  // Folders the downloader created, with hash suffixes.
  for (const d of ['Chapter 1_bb5ec6', 'Chapter 2_6ea5c9']) {
    await fs.mkdir(path.join(dir, d), { recursive: true });
  }

  // Titles that must NEVER be renamed. The naive rule `_.*$` would eat these.
  for (const d of [
    'For Sale_ Fallen Lady',
    'For Sale_ Fallen Lady, Never Used',
    'Is This The Way that You Do It_',
  ]) {
    await fs.mkdir(path.join(dir, d), { recursive: true });
  }

  // Files with hash suffixes, in several extensions.
  await fs.writeFile(path.join(dir, 'photo_abc123.jpg'), 'jpg');
  await fs.writeFile(path.join(dir, 'Chapter 3_def456.png'), 'png');
  await fs.writeFile(path.join(dir, 'normal.txt'), 'plain');

  // A nested folder proves traversal is independent of rename scope.
  const deep = path.join(dir, 'nested', 'Chapter 9_aa11bb');
  await fs.mkdir(deep, { recursive: true });
  await fs.writeFile(path.join(deep, 'deep_cc22dd.jpg'), 'deep');

  return dir;
}

let failures = 0;
const check = (name: string, actual: unknown, expected: unknown) => {
  try {
    assert.deepStrictEqual(actual, expected);
    console.log(`  PASS  ${name}`);
  } catch {
    console.log(
      `  FAIL  ${name}\n        expected ${JSON.stringify(expected)}\n        actual   ${JSON.stringify(actual)}`,
    );
    failures++;
  }
};

async function main() {
  console.log('\n=== 1. Smart rule generation ===');

  const rule = (current: string, desired: string) => {
    const p = Renamer.generateSmartRule({ current, desired });
    return p ? new RegExp(p) : null;
  };

  check('hash rule inferred from folder', rule('Chapter 1_bb5ec6', 'Chapter 1')?.source, HASH_RULE);
  check('hash rule inferred from a FILE example', rule('photo_abc123.jpg', 'photo.jpg')?.source, HASH_RULE);
  check('numeric prefix rule', rule('01 - Title', 'Title')?.source, '^(?:\\d+[_.\\s-]+)(?<base>.+)$');
  check('ambiguous example returns null', rule('abc', 'xyz'), null);
  check('same name returns null', rule('Chapter 1', 'Chapter 1'), null);

  console.log('\n=== 2. Multi-example rule (the "give me 3 examples" flow) ===');

  const multi = (pairs: Array<[string, string]>) =>
    Renamer.generateSmartRuleFromExamples(pairs.map(([current, desired]) => ({ current, desired })));

  check(
    'three hash examples agree',
    multi([
      ['Chapter 1_bb5ec6', 'Chapter 1'],
      ['Chapter 2_6ea5c9', 'Chapter 2'],
      ['Chapter 10_aa11bb', 'Chapter 10'],
    ]),
    HASH_RULE,
  );

  check(
    'common-affix fallback',
    multi([
      ['[Alpha]', 'Alpha'],
      ['[Beta]', 'Beta'],
    ]),
    '^\\[(?<base>.+?)\\]$',
  );

  check(
    'inconsistent examples return null',
    multi([
      ['abc_123456', 'xyz'],
      ['def', 'uvw'],
    ]),
    null,
  );

  console.log('\n=== 3. scope = folders (files untouched) ===');

  let dir = await makeSandbox('folders');
  let items = await Renamer.scan(dir, { pattern: HASH_RULE, scope: 'folders' });
  const folders = items.map((i) => i.oldName);

  check('found only directories', items.every((i) => i.type === 'directory'), true);
  check('all folders surfaced (matched + outliers)', items.length, 7);
  check('matched folders', items.filter((i) => i.matched).length, 3);
  check('outliers surfaced, not dropped', items.filter((i) => !i.matched).length, 4);
  check('nested folder found', folders.includes('Chapter 9_aa11bb'), true);
  check('files excluded', folders.includes('photo_abc123.jpg'), false);

  console.log('\n=== 4. Protected titles are never matched ===');

  for (const title of [
    'For Sale_ Fallen Lady',
    'For Sale_ Fallen Lady, Never Used',
    'Is This The Way that You Do It_',
  ]) {
    const item = items.find((i) => i.oldName === title);
    check(`"${title}" surfaced`, item !== undefined, true);
    check(`"${title}" not matched`, item?.matched, false);
    check(`"${title}" keeps its name`, item?.newName, title);
    check(`"${title}" not scheduled`, item?.status, 'SKIPPED');
  }

  console.log('\n=== 5. scope = files (folders untouched) ===');

  dir = await makeSandbox('files');
  items = await Renamer.scan(dir, { pattern: HASH_RULE, scope: 'files' });
  const files = items.map((i) => i.oldName);

  check('found only files', items.every((i) => i.type === 'file'), true);
  check('all files surfaced', items.length, 4);
  check('matched files', items.filter((i) => i.matched).length, 3);
  check('jpg matched', files.includes('photo_abc123.jpg'), true);
  check('png matched', files.includes('Chapter 3_def456.png'), true);
  check('clean file is an outlier', items.find((i) => i.oldName === 'normal.txt')?.matched, false);
  check('file inside hash-named folder still found', files.includes('deep_cc22dd.jpg'), true);
  check('folders excluded', files.includes('Chapter 1_bb5ec6'), false);
  check('extension preserved', items.find((i) => i.oldName === 'photo_abc123.jpg')?.newName, 'photo.jpg');

  console.log('\n=== 6. scope = both ===');

  dir = await makeSandbox('both');
  items = await Renamer.scan(dir, { pattern: HASH_RULE, scope: 'both' });
  check('all items surfaced', items.length, 11);
  check('matched', items.filter((i) => i.matched).length, 6);
  check('types present', [...new Set(items.map((i) => i.type))].sort(), ['directory', 'file']);
  check('every item reports its level', [...new Set(items.map((i) => i.depth))].sort(), [1, 2, 3]);
  check(
    'a nested folder is level 2',
    items.find((i) => i.oldName === 'Chapter 9_aa11bb')?.depth,
    2,
  );
  check(
    'a file inside it is level 3',
    items.find((i) => i.oldName === 'deep_cc22dd.jpg')?.depth,
    3,
  );

  console.log('\n=== 7. collision detection ===');

  const at = path.join(dir, 'x');
  const collisions = Renamer.checkCollisions([
    { oldPath: path.join(at, 'a'), newName: 'same', oldName: 'a', type: 'file', status: 'PENDING', matched: true, depth: 0 },
    { oldPath: path.join(at, 'b'), newName: 'SAME', oldName: 'b', type: 'file', status: 'PENDING', matched: true, depth: 0 },
    { oldPath: path.join(at, 'c'), newName: 'same', oldName: 'c', type: 'file', status: 'SKIPPED', matched: false, depth: 0 },
  ]).collisions;
  check('case-insensitive collision detected', collisions.length, 2);
  check('both sides of the collision are named', collisions.map((i) => i.oldName), ['a', 'b']);

  console.log('\n=== 8. pre-existing target check ===');

  const guardDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-guard-'));
  await fs.mkdir(path.join(guardDir, 'Chapter 4_aaaaaa'));
  await fs.mkdir(path.join(guardDir, 'Chapter 4')); // target already there
  const guardItems = await Renamer.scan(guardDir, { pattern: HASH_RULE, scope: 'folders' });
  const existing = await Renamer.findExistingTargets(guardItems);
  check('conflict with existing folder detected', existing.length, 1);
  check('conflict names the right item', existing[0]?.oldName, 'Chapter 4_aaaaaa');

  console.log('\n=== 9. apply + verification + outliers untouched ===');

  const pending = items.filter((i) => i.status === 'PENDING');
  check('pending count', pending.length, 6);

  const result = await Renamer.applyRenames(items, dir, 'verification');
  check('all pending renamed', result.renamedCount, 6);
  check('none failed', result.failedCount, 0);
  check('success', result.success, true);

  const allNames = (await fs.readdir(dir, { recursive: true, withFileTypes: true })).map((e) => e.name);
  check('no hash names remain', allNames.filter((n) => /_[0-9a-f]{6}(\.[a-z]+)?$/i.test(n)).length, 0);
  check('protected title still present after apply', allNames.includes('For Sale_ Fallen Lady, Never Used'), true);
  check('protected title 2 still present after apply', allNames.includes('Is This The Way that You Do It_'), true);

  const photo = await fs.stat(path.join(dir, 'photo.jpg'));
  check('renamed file kept its bytes', photo.size, 3);

  console.log('\n=== 10. journal + undo script ===');

  const log = await fs.readFile(result.logPath!, 'utf8');
  const undo = await fs.readFile(result.undoPath!, 'utf8');
  check('log has one row per renamed item', log.trim().split(/\r?\n/).length, 7);
  check('undo reverts OK and crash-leftover rows', undo.includes("$_.Status -eq 'OK' -or $_.Status -eq 'PENDING'"), true);
  check('undo restores children before parents', undo.includes('-Descending'), true);

  const parsed = await Renamer.readJournal(result.logPath!);
  check('journal round-trips', parsed.length, 6);
  check('journal keeps old name', parsed.find((p) => p.newName === 'Chapter 1')?.oldName, 'Chapter 1_bb5ec6');

  console.log('\n=== 11. case-only rename ===');

  const caseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-case-'));
  await fs.mkdir(path.join(caseDir, 'chapter 5_aaaaaa'));
  const caseItems = await Renamer.scan(caseDir, { pattern: HASH_RULE, scope: 'folders' });
  caseItems[0].newName = 'CHAPTER 5_AAAAAA';
  const caseResult = await Renamer.applyRenames(caseItems, caseDir, 'standard');
  check('case-only rename succeeded', caseResult.renamedCount, 1);
  const caseNames = await fs.readdir(caseDir);
  check('case-only rename applied', caseNames.includes('CHAPTER 5_AAAAAA'), true);
  check('old casing is gone', caseNames.includes('chapter 5_aaaaaa'), false);

  console.log('\n=== 12. nested apply + revert (parent AND child renamed) ===');

  const exists = (target: string) => fs.stat(target).then(() => true).catch(() => false);
  const nestDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-nest-'));
  const outer = path.join(nestDir, 'Series 1_aaaaaa');
  await fs.mkdir(path.join(outer, 'Chapter 1_bbbbbb'), { recursive: true });
  await fs.writeFile(path.join(outer, 'Chapter 1_bbbbbb', 'page.jpg'), 'bytes');

  const nestItems = await Renamer.scan(nestDir, { pattern: HASH_RULE, scope: 'folders' });
  check('parent and child both matched', nestItems.filter((i) => i.matched).length, 2);

  const nestResult = await Renamer.applyRenames(nestItems, nestDir, 'standard');
  check('both renamed', nestResult.renamedCount, 2);
  check('parent renamed on disk', await exists(path.join(nestDir, 'Series 1')), true);
  check(
    'child followed its parent',
    await exists(path.join(nestDir, 'Series 1', 'Chapter 1')),
    true,
  );

  const nestCsv = await fs.readFile(nestResult.logPath!, 'utf8');
  check(
    'journal records the resolved child path',
    nestCsv.includes('Series 1\\Chapter 1'),
    true,
  );

  const nestRevert = await Renamer.revertJournal(nestResult.logPath!);
  check('both reverted', nestRevert.renamedCount, 2);
  check('parent name restored', await exists(path.join(nestDir, 'Series 1_aaaaaa')), true);
  check(
    'child restored inside original parent',
    await exists(path.join(nestDir, 'Series 1_aaaaaa', 'Chapter 1_bbbbbb')),
    true,
  );
  check(
    'child content survived the round trip',
    await fs.readFile(path.join(nestDir, 'Series 1_aaaaaa', 'Chapter 1_bbbbbb', 'page.jpg'), 'utf8'),
    'bytes',
  );

  console.log('\n=== 13. unrenamed folder between two renamed ones ===');

  // The ancestor resolver must keep walking past folders that did NOT match.
  const gapDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-gap-'));
  await fs.mkdir(path.join(gapDir, 'Series_aaaaaa', 'Extras', 'Chapter_1_bbbbbb'), {
    recursive: true,
  });
  await fs.writeFile(
    path.join(gapDir, 'Series_aaaaaa', 'Extras', 'Chapter_1_bbbbbb', 'page.jpg'),
    'bytes',
  );

  const gapItems = await Renamer.scan(gapDir, { pattern: HASH_RULE, scope: 'folders' });
  check('outer and inner matched, middle is an outlier', gapItems.filter((i) => i.matched).length, 2);

  const gapResult = await Renamer.applyRenames(gapItems, gapDir, 'standard');
  check('both renamed', gapResult.renamedCount, 2);
  check(
    'inner item landed under the renamed outer folder',
    await exists(path.join(gapDir, 'Series', 'Extras', 'Chapter_1')),
    true,
  );

  const gapCsv = await fs.readFile(gapResult.logPath!, 'utf8');
  check(
    'journal resolves through the unrenamed folder',
    gapCsv.includes(`${path.join('Series', 'Extras', 'Chapter_1')}"`),
    true,
  );
  check(
    'journal does not keep the stale outer name in NewFullPath',
    gapCsv.includes(`${path.join('Series_aaaaaa', 'Extras', 'Chapter_1')}"`),
    false,
  );

  const gapRevert = await Renamer.revertJournal(gapResult.logPath!);
  check('revert restored both', gapRevert.renamedCount, 2);
  check('revert failed none', gapRevert.failedCount, 0);
  check(
    'inner item restored exactly',
    await exists(path.join(gapDir, 'Series_aaaaaa', 'Extras', 'Chapter_1_bbbbbb')),
    true,
  );
  check(
    'content intact after the round trip',
    await fs.readFile(
      path.join(gapDir, 'Series_aaaaaa', 'Extras', 'Chapter_1_bbbbbb', 'page.jpg'),
      'utf8',
    ),
    'bytes',
  );

  console.log('\n=== 14. name validation is shared by scan and apply ===');

  check('reserved name rejected', describeNameProblem('CON'), 'Reserved by Windows');
  check('illegal character rejected', describeNameProblem('a:b'), 'Contains characters Windows forbids');
  check('trailing dot rejected', describeNameProblem('Chapter 1.'), 'Windows trims trailing dots and spaces');
  check('normal name accepted', describeNameProblem('Chapter 1'), null);

  const badDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-bad-'));
  await fs.mkdir(path.join(badDir, 'CON_aaaaaa'));
  const badItems = await Renamer.scan(badDir, { pattern: HASH_RULE, scope: 'folders' });
  check('scan blocks a reserved result', badItems[0]?.status, 'FAILED');
  check('scan explains why', badItems[0]?.error, 'Reserved by Windows');

  const sneaky = await Renamer.applyRenames(
    [{ ...badItems[0], status: 'PENDING' as const }],
    badDir,
    'standard',
  );
  check('apply refuses the edited name too', sneaky.renamedCount, 0);
  check('apply counts it failed', sneaky.failedCount, 1);

  console.log('\n=== 15. crash-leftover journal is recoverable ===');

  // Simulate dying after the intent write: one row actually landed, one did not.
  const crashDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-crash-'));
  const crashLogs = path.join(crashDir, '_rename_logs');
  await fs.mkdir(crashLogs, { recursive: true });
  await fs.mkdir(path.join(crashDir, 'Chapter 1'));
  await fs.mkdir(path.join(crashDir, 'Chapter 2_bbbbbb'));

  const csvRow = (status: string, oldName: string, newName: string) =>
    [
      new Date().toISOString(),
      status,
      'directory',
      crashDir,
      oldName,
      newName,
      path.join(crashDir, oldName),
      path.join(crashDir, newName),
      '',
    ]
      .map((v) => `"${v.replace(/"/g, '""')}"`)
      .join(',');

  const crashLog = path.join(crashLogs, 'renames-crash.csv');
  await fs.writeFile(
    crashLog,
    [
      'Timestamp,Status,Type,Parent,OldName,NewName,OldFullPath,NewFullPath,Error',
      csvRow('PENDING', 'Chapter 1_aaaaaa', 'Chapter 1'),
      csvRow('PENDING', 'Chapter 2_bbbbbb', 'Chapter 2'),
      '',
    ].join('\n'),
    'utf8',
  );

  const crashRows = await Renamer.readJournal(crashLog);
  check('journal keeps the PENDING status', crashRows.map((r) => r.status), ['PENDING', 'PENDING']);

  const crashRevert = await Renamer.revertJournal(crashLog);
  check('only the landed interrupted row is recovered', crashRevert.renamedCount, 1);
  check('the unlanded row is skipped, not guessed', crashRevert.failedCount, 0);
  check('landed row is back at its original name', await exists(path.join(crashDir, 'Chapter 1_aaaaaa')), true);
  check(
    'unlanded row was left exactly where it was',
    await exists(path.join(crashDir, 'Chapter 2_bbbbbb')),
    true,
  );
  check(
    'no planned name was invented',
    await exists(path.join(crashDir, 'Chapter 2')),
    false,
  );

  const leftovers = (await fs.readdir(crashLogs)).filter((f) => f.endsWith('.tmp'));
  check('atomic writes leave no temp files behind', leftovers, []);

  console.log('\n=== 16. apply reports progress ===');

  const progDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-progress-'));
  for (let i = 1; i <= 5; i++) {
    const hash = (0x100000 + i).toString(16).slice(-6);
    await fs.mkdir(path.join(progDir, `Chapter ${i}_${hash}`));
  }

  const progItems = await Renamer.scan(progDir, { pattern: HASH_RULE, scope: 'folders' });
  const seen: Array<{ done: number; total: number; name: string }> = [];

  const progResult = await Renamer.applyRenames(progItems, progDir, 'standard', (done, total, item) => {
    seen.push({ done, total, name: item.newName });
  });

  check('renamed all five', progResult.renamedCount, 5);
  check('one progress event per item', seen.length, 5);
  check('progress is monotonic', seen.map((s) => s.done), [1, 2, 3, 4, 5]);
  check('total is the planned count', [...new Set(seen.map((s) => s.total))], [5]);
  check('the last event is complete', seen.at(-1), { done: 5, total: 5, name: 'Chapter 5' });

  const silent = await Renamer.scan(progDir, { pattern: HASH_RULE, scope: 'folders' });
  check('a no-op run emits nothing', silent.filter((i) => i.status === 'PENDING').length, 0);

  console.log('\n=== 17. depth window bounds what may be renamed ===');

  const depthDir = await makeSandbox('depth');

  const allBoth = await Renamer.scan(depthDir, { pattern: HASH_RULE, scope: 'both' });
  check('no depth limit returns every level', allBoth.length, 11);

  const from2 = await Renamer.scan(depthDir, {
    pattern: HASH_RULE,
    scope: 'both',
    depthLevel: 2,
    depthMode: 'from',
  });
  check(
    'from level 2 keeps level 2 and deeper',
    from2.map((i) => i.oldName).sort(),
    ['Chapter 9_aa11bb', 'deep_cc22dd.jpg'],
  );

  const only2 = await Renamer.scan(depthDir, {
    pattern: HASH_RULE,
    scope: 'both',
    depthLevel: 2,
    depthMode: 'only',
  });
  check('only level 2 keeps exactly that level', only2.map((i) => i.oldName), ['Chapter 9_aa11bb']);

  const only1Folders = await Renamer.scan(depthDir, {
    pattern: HASH_RULE,
    scope: 'folders',
    depthLevel: 1,
    depthMode: 'only',
  });
  check('only level 1 folders excludes the nested one', only1Folders.length, 6);
  check(
    'a level-1 outlier is still surfaced',
    only1Folders.some((i) => i.oldName === 'nested'),
    true,
  );
  check(
    'an out-of-depth target is absent, not skipped',
    only1Folders.some((i) => i.oldName === 'Chapter 9_aa11bb'),
    false,
  );

  const only3Files = await Renamer.scan(depthDir, {
    pattern: HASH_RULE,
    scope: 'both',
    depthLevel: 3,
    depthMode: 'only',
  });
  check('only level 3 finds the deepest file', only3Files.map((i) => i.oldName), ['deep_cc22dd.jpg']);
  check(
    'containers above the window are absent, not bucketed as outliers',
    only3Files.length,
    1,
  );

  const from1 = await Renamer.scan(depthDir, {
    pattern: HASH_RULE,
    scope: 'folders',
    depthLevel: 1,
    depthMode: 'from',
  });
  check('from level 1 still reaches the nested folder', from1.length, 7);

  const badDepth = await Renamer.scan(depthDir, {
    pattern: HASH_RULE,
    scope: 'both',
    depthLevel: 0,
  });
  check('a depth below 1 is ignored, not clamped to 1', badDepth.length, 11);

  const fracDepth = await Renamer.scan(depthDir, {
    pattern: HASH_RULE,
    scope: 'both',
    depthLevel: 2.7,
    depthMode: 'only',
  });
  check('a fractional level floors to an integer', fracDepth.map((i) => i.oldName), ['Chapter 9_aa11bb']);

  check('from level 2 returns only levels 2 and deeper', from2.every((i) => i.depth >= 2), true);
  check('only level 2 returns exactly depth 2', [...new Set(only2.map((i) => i.depth))], [2]);

  console.log('\n=== 18. the depth rule is one shared definition ===');

  check(
    'no window admits every level',
    [1, 2, 3].map((l) => withinDepth(l, undefined)),
    [true, true, true],
  );
  check(
    'from 2 admits 2 and deeper',
    [1, 2, 3].map((l) => withinDepth(l, 2, 'from')),
    [false, true, true],
  );
  check(
    'only 2 admits just 2',
    [1, 2, 3].map((l) => withinDepth(l, 2, 'only')),
    [false, true, false],
  );
  check('level 0 means no window', withinDepth(1, 0), true);
  check('dominant depth picks the busiest level', dominantDepth(new Map([[1, 2], [3, 9]])), 3);
  check('a tie is not guessed', dominantDepth(new Map([[2, 4], [3, 4]])), null);
  check('no matches means no suggestion', dominantDepth(new Map()), null);

  console.log('\n=== 19. no rule means manual editing, not a ready batch ===');

  const manualDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-manual-'));
  await fs.mkdir(path.join(manualDir, 'alpha_aaaaaa'));
  await fs.writeFile(path.join(manualDir, 'beta.txt'), 'b');

  const manual = await Renamer.scan(manualDir, { scope: 'both' });
  check('no-rule scan lists every item', manual.length, 2);
  check('no-rule items are outliers', manual.filter((i) => i.matched).length, 0);
  check('no-rule items are not pending', manual.filter((i) => i.status === 'PENDING').length, 0);
  check(
    'no-rule items say why',
    [...new Set(manual.map((i) => i.error))],
    ['No rule: edit the name to rename it'],
  );

  // What the interface does when the user types a name: the row becomes a target.
  const manualEdit = manual.map((i) =>
    i.oldName === 'alpha_aaaaaa'
      ? { ...i, newName: 'alpha', matched: true, status: 'PENDING' as const, error: undefined }
      : i,
  );
  const manualResult = await Renamer.applyRenames(manualEdit, manualDir, 'standard');
  check('an edited no-rule row renames', manualResult.renamedCount, 1);
  check(
    'the edited name is on disk',
    (await fs.readdir(manualDir)).includes('alpha'),
    true,
  );

  console.log('\n=== 20. Replace rules, and a rule per type ===');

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

  const asPattern = Renamer.inferRule(blkom, 'pattern');
  check('a rewrite is refused by the pattern language', asPattern.ok, false);
  check(
    'and the reason is "cannot express", not "add examples"',
    !asPattern.ok && asPattern.reason,
    'cannot-express',
  );

  const oneRewrite = Renamer.inferRule([blkom[0]], 'pattern');
  check(
    'one rewrite example does not ask for more examples',
    !oneRewrite.ok && oneRewrite.reason,
    'cannot-express',
  );

  const asReplace = Renamer.inferRule(blkom, 'replace');
  check('the replace language can express it', asReplace.ok, true);

  const replaceSteps =
    asReplace.ok && asReplace.rule.kind === 'replace' ? asReplace.rule.steps : [];
  check('first step removes the downloader tag', replaceSteps[0]?.find, '^\\[Blkom\\.com\\] ');
  check('second step removes the quality tag', replaceSteps[1]?.find, ' \\[720p\\]$');
  check(
    'every example is reproduced exactly',
    replaceSteps.length > 0 &&
      blkom.every((example) => {
        const stem = example.current.replace(/\.mp4$/, '');
        const want = example.desired.replace(/\.mp4$/, '');
        return runStemSteps(stem, replaceSteps) === want;
      }),
    true,
  );

  const oneReplace = Renamer.inferRule([blkom[0]], 'replace');
  check('one example cannot teach a replace rule', oneReplace.ok, false);
  check(
    'and it asks for a second example',
    !oneReplace.ok && oneReplace.reason,
    'need-more',
  );

  console.log('\n17. moving a step changes the order it runs in');
  const steps3 = [
    { find: 'a', replace: '1', regex: false },
    { find: 'b', replace: '2', regex: false },
    { find: 'c', replace: '3', regex: false },
  ];
  check(
    'moving the first step last reorders the list',
    moveStep(steps3, 0, 2).map((step) => step.find),
    ['b', 'c', 'a'],
  );
  check(
    'moving the last step first works too',
    moveStep(steps3, 2, 0).map((step) => step.find),
    ['c', 'a', 'b'],
  );
  check('a no-op move returns the same order', moveStep(steps3, 1, 1), steps3);
  check('an out-of-range target changes nothing', moveStep(steps3, 0, 9), steps3);
  check('an out-of-range source changes nothing', moveStep(steps3, -1, 0), steps3);
  check(
    'the input list is never mutated',
    (moveStep(steps3, 0, 2), steps3.map((step) => step.find)),
    ['a', 'b', 'c'],
  );
  check(
    'order decides the result: a→b then b→c differs from b→c then a→b',
    [
      applyReplaceSteps('ab', [
        { find: 'a', replace: 'b', regex: false },
        { find: 'b', replace: 'c', regex: false },
      ]),
      applyReplaceSteps('ab', moveStep(
        [
          { find: 'a', replace: 'b', regex: false },
          { find: 'b', replace: 'c', regex: false },
        ],
        0,
        1,
      )),
    ],
    ['cc', 'bc'],
  );

  console.log('\n17b. a disabled step stays in the editor but does not run');
  const skippable = [
    { find: 'a', replace: '1', regex: false },
    { find: 'b', replace: '2', regex: false, disabled: true },
    { find: 'c', replace: '3', regex: false },
  ];
  check(
    'applyReplaceSteps skips the disabled step',
    applyReplaceSteps('abc', skippable),
    '1b3',
  );
  check(
    'activeSteps drops it from the running set',
    activeSteps(skippable).map((step) => step.find),
    ['a', 'c'],
  );
  check(
    'a disabled step with a broken regex cannot block',
    firstStepProblem([
      { find: '(', replace: '', regex: true, disabled: true },
      { find: 'x', replace: 'y', regex: false },
    ]),
    null,
  );
  check(
    'the same broken regex blocks while enabled',
    /^Invalid regex/.test(
      firstStepProblem([
        { find: '(', replace: '', regex: true },
        { find: 'x', replace: 'y', regex: false },
      ])?.message ?? '',
    ),
    true,
  );
  const withDisabled = sanitizeSettings({
    version: 1,
    lastSession: {
      rootPath: 'C:\\x',
      scope: 'files',
      depthLevel: 1,
      depthMode: 'only',
      depthSource: 'manual',
      rule: {
        files: {
          mode: 'replace',
          pattern: '',
          patternSource: 'typed',
          examples: [{ current: '', desired: '' }],
          steps: [
            { find: 'a', replace: '1', regex: false, disabled: true },
            { find: 'b', replace: '2', regex: false },
          ],
          stepsSource: 'typed',
        },
        folders: {
          mode: 'smart',
          pattern: '',
          patternSource: 'default',
          examples: [{ current: '', desired: '' }],
          steps: [],
          stepsSource: 'typed',
        },
        sameRule: true,
        active: 'files',
      },
    },
    recentFolders: [],
    presets: [],
  });
  check(
    'a disabled step survives the settings sanitizer',
    withDisabled.lastSession?.rule.files.steps[0],
    { find: 'a', replace: '1', regex: false, disabled: true },
  );
  check(
    'an enabled step comes back without the flag',
    withDisabled.lastSession?.rule.files.steps[1],
    { find: 'b', replace: '2', regex: false },
  );

  console.log('\n17c. steps copy from one type slot to the other');
  const split = initialRuleState();
  split.sameRule = false;
  split.files.mode = 'replace';
  split.files.steps = [
    { find: 'a', replace: 'b', regex: false },
    { find: 'c', replace: 'd', regex: false, disabled: true },
  ];
  split.files.stepsSource = 'typed';
  split.folders.mode = 'smart';
  split.folders.pattern = 'keep me';

  const withCopy = copyStepsToSlot(split, 'folders');
  check(
    'the target gets the steps',
    withCopy.folders.steps.map((step) => step.find),
    ['a', 'c'],
  );
  check('a paused step stays paused', withCopy.folders.steps[1].disabled, true);
  check('the target switches to Replace', withCopy.folders.mode, 'replace');
  check('the target pattern is left alone', withCopy.folders.pattern, 'keep me');
  check('the source keeps its steps', split.files.steps.length, 2);
  check('the target had none before', split.folders.steps, []);
  check(
    'the copy is a new array of new objects',
    withCopy.folders.steps !== split.files.steps &&
      withCopy.folders.steps[0] !== split.files.steps[0],
    true,
  );
  check('the types still have separate rules', withCopy.sameRule, false);

  console.log('\n17d. numbering steps count in scan order');
  const counter = (patch: Partial<NumberingStep> = {}) => ({
    ...newNumberingStep(),
    ...patch,
  });
  check(
    'the first item gets the start number',
    applyReplaceSteps('photo', [counter()], { index: 0 }),
    '01 - photo',
  );
  check(
    'the next item increments',
    applyReplaceSteps('photo', [counter()], { index: 1 }),
    '02 - photo',
  );
  check(
    'padding is a minimum, not a cut',
    applyReplaceSteps('photo', [counter({ start: 99 })], { index: 1 }),
    '100 - photo',
  );
  check(
    'the counter can go at the end',
    applyReplaceSteps(
      'photo',
      [counter({ at: 'end', separator: '_', padding: 1, start: 3 })],
      { index: 0 },
    ),
    'photo_3',
  );
  check(
    'the start can be zero',
    applyReplaceSteps('photo', [counter({ start: 0 })], { index: 0 }),
    '00 - photo',
  );
  check(
    'a paused counter does nothing',
    applyReplaceSteps('photo', [counter({ disabled: true })], { index: 0 }),
    'photo',
  );
  check('a counter needs no find text', firstStepProblem([counter()]), null);
  check('a counter survives cleanSteps', cleanSteps([counter()]).length, 1);
  check('the summary describes a prefix', describeStep(counter()), '01 - name');
  check(
    'the summary describes a suffix',
    describeStep(counter({ at: 'end', separator: '_' })),
    'name_01',
  );
  check(
    'counters and text steps run in order',
    applyReplaceSteps(
      'photo_1',
      [counter({ separator: ' ' }), { find: '_', replace: '-', regex: false }],
      { index: 4 },
    ),
    '05 photo-1',
  );

  const numberDir = await makeSandbox('numbering');
  const numbered = await Renamer.scan(numberDir, {
    rules: { files: { kind: 'replace', steps: [counter()] } },
    scope: 'files',
  });
  const numberedFiles = numbered.filter((item) => item.status === 'PENDING');
  check('every file becomes a target', numberedFiles.length, 4);
  check(
    'each target carries a counter',
    numberedFiles.every((item) => /^\d{2} - /.test(item.newName)),
    true,
  );
  check(
    'the counters are a contiguous run',
    numberedFiles.map((item) => Number(item.newName.slice(0, 2))).sort((a, b) => a - b),
    [1, 2, 3, 4],
  );
  check(
    'the stem and extension are kept',
    numberedFiles.every(
      (item) => item.newName.replace(/^\d{2} - /, '') === item.oldName,
    ),
    true,
  );

  const splitNumbered = await Renamer.scan(numberDir, {
    rules: {
      files: { kind: 'replace', steps: [counter()] },
      folders: { kind: 'replace', steps: [counter({ start: 10 })] },
    },
    scope: 'both',
  });
  check(
    'files count from their own start',
    splitNumbered
      .filter((item) => item.type === 'file')
      .map((item) => Number(item.newName.slice(0, 2)))
      .sort((a, b) => a - b),
    [1, 2, 3, 4],
  );
  check(
    'folders count from theirs',
    splitNumbered
      .filter((item) => item.type === 'directory')
      .map((item) => Number(item.newName.slice(0, 2)))
      .sort((a, b) => a - b),
    [10, 11, 12, 13, 14, 15, 16],
  );

  console.log('\n17e. case steps rewrite without replacing');

  const cased = (patch: Partial<CaseStep> = {}) => ({ ...newCaseStep(), ...patch });

  check(
    'title case the whole name',
    applyReplaceSteps('CHAPTER 1 - the beginning', [cased()]),
    'Chapter 1 - The Beginning',
  );
  check(
    'upper the whole name',
    applyReplaceSteps('chapter one', [cased({ mode: 'upper' })]),
    'CHAPTER ONE',
  );
  check(
    'lower the whole name',
    applyReplaceSteps('CHAPTER One', [cased({ mode: 'lower' })]),
    'chapter one',
  );
  check(
    'title case keeps digits with their neighbours',
    applyReplaceSteps('a1b2_c3', [cased()]),
    'A1b2_C3',
  );
  check(
    'only the match changes',
    applyReplaceSteps('chapter one', [cased({ find: 'chapter', mode: 'upper' })]),
    'CHAPTER one',
  );
  check(
    'every literal match changes',
    applyReplaceSteps('ab-ab', [cased({ find: 'ab', mode: 'upper' })]),
    'AB-AB',
  );
  check(
    'regex matches change case',
    applyReplaceSteps('abc DEF ghi', [
      cased({ find: '[a-z]+', regex: true, mode: 'upper' }),
    ]),
    'ABC DEF GHI',
  );
  check(
    'a paused case step does nothing',
    applyReplaceSteps('chapter', [cased({ disabled: true })]),
    'chapter',
  );
  check('a blank find means the whole name', firstStepProblem([cased()]), null);
  check('a blank regex find is still an error', firstStepProblem([cased({ regex: true })]), {
    index: 1,
    message: 'Find text is empty',
  });
  check(
    'and an invalid blank-regex step does not run',
    applyReplaceSteps('chapter', [cased({ regex: true })]),
    'chapter',
  );
  check(
    'a blank regex case step is not a rule at all',
    cleanSteps([cased({ regex: true })]).length,
    0,
  );
  check('a blank literal case step still is', cleanSteps([cased({ regex: false })]).length, 1);
  check('a case step survives cleanSteps', cleanSteps([cased()]).length, 1);
  check('the summary describes the whole name', describeStep(cased()), 'Title the whole name');
  check(
    'the summary names a match',
    describeStep(cased({ find: 'chapter', mode: 'upper' })),
    'UPPER "chapter"',
  );
  check(
    'the summary shows a regex',
    describeStep(cased({ find: 'x+', regex: true })),
    'Title /x+/',
  );

  const caseRuleDir = await makeSandbox('case');
  const casedItems = await Renamer.scan(caseRuleDir, {
    rules: { files: { kind: 'replace', steps: [cased({ mode: 'upper' })] } },
    scope: 'files',
  });
  const casedFiles = casedItems.filter((item) => item.status === 'PENDING');
  check('every file is a target', casedFiles.length, 4);
  check(
    'a case rule keeps every extension',
    casedFiles.every((item) => {
      const ext = path.extname(item.oldName);
      const stem = item.oldName.slice(0, item.oldName.length - ext.length);
      return item.newName === stem.toUpperCase() + ext;
    }),
    true,
  );

  console.log('\n17f. extension steps change the suffix only');

  const withExt = (patch: Partial<ExtensionStep> = {}) => ({
    ...newExtensionStep(),
    ...patch,
  });

  check(
    'a step can change the extension',
    applyReplaceSteps('photo.jpeg', [withExt({ from: 'jpeg', to: 'jpg' })]),
    'photo.jpg',
  );
  check(
    'the dot is optional on both sides',
    applyReplaceSteps('photo.jpeg', [withExt({ from: '.jpeg', to: '.jpg' })]),
    'photo.jpg',
  );
  check(
    'a dotted stem keeps every dot of its own',
    applyReplaceSteps('my.photo.v2.png', [withExt({ from: 'png', to: 'gif' })]),
    'my.photo.v2.gif',
  );
  check(
    'the from match ignores case',
    applyReplaceSteps('photo.JPEG', [withExt({ from: 'jpeg', to: 'jpg' })]),
    'photo.jpg',
  );
  check(
    'a non-match leaves the name alone',
    applyReplaceSteps('photo.png', [withExt({ from: 'jpeg', to: 'jpg' })]),
    'photo.png',
  );
  check(
    'a blank from matches any extension',
    applyReplaceSteps('photo.bmp', [withExt({ to: 'png' })]),
    'photo.png',
  );
  check(
    'including a file with none',
    applyReplaceSteps('README', [withExt({ to: 'md' })]),
    'README.md',
  );
  check(
    'a blank to removes the extension',
    applyReplaceSteps('photo.png', [withExt({ from: 'png' })]),
    'photo',
  );
  check(
    'a paused extension step does nothing',
    applyReplaceSteps('photo.png', [withExt({ from: 'png', to: 'jpg', disabled: true })]),
    'photo.png',
  );
  check(
    'folders are never touched',
    applyReplaceSteps('Photo.jpg', [withExt({ from: 'jpg', to: 'png' })], { directory: true }),
    'Photo.jpg',
  );
  check(
    'a leading dot is part of the name, not an extension',
    applyReplaceSteps('.gitignore', [withExt({ from: 'gitignore', to: 'txt' })]),
    '.gitignore',
  );
  check(
    'a text step cannot rewrite the extension',
    applyReplaceSteps('photo.jpg', [{ find: 'jpg', replace: 'png', regex: false }]),
    'photo.jpg',
  );
  check(
    'text and extension steps do not depend on their order',
    [
      applyReplaceSteps('IMG_0001.jpeg', [
        withExt({ from: 'jpeg', to: 'jpg' }),
        { find: 'IMG_', replace: '', regex: false },
      ]),
      applyReplaceSteps('IMG_0001.jpeg', [
        { find: 'IMG_', replace: '', regex: false },
        withExt({ from: 'jpeg', to: 'jpg' }),
      ]),
    ],
    ['0001.jpg', '0001.jpg'],
  );
  check('an extension step needs no find text', firstStepProblem([withExt({ from: 'png', to: 'jpg' })]), null);
  check('a blank extension step is not a rule', cleanSteps([withExt()]).length, 0);
  check(
    'a from-only step survives cleanSteps',
    cleanSteps([withExt({ from: 'png' })]).length,
    1,
  );
  check(
    'the summary reads like the change',
    describeStep(withExt({ from: 'jpeg', to: 'jpg' })),
    '.jpeg → .jpg',
  );
  check(
    'the summary names an open from',
    describeStep(withExt({ to: 'jpg' })),
    'any extension → .jpg',
  );
  check(
    'the summary names removal',
    describeStep(withExt({ from: 'png' })),
    '.png → (no extension)',
  );
  check(
    'a path separator is not an extension',
    firstStepProblem([withExt({ to: 'a/b' })]),
    { index: 1, message: 'An extension cannot contain \\ / : * ? " < > |' },
  );
  check(
    'a second dot is refused',
    firstStepProblem([withExt({ from: '.tar.gz' })]),
    { index: 1, message: 'Use one extension, without dots' },
  );

  const extDir = await makeSandbox('extension');
  await fs.mkdir(path.join(extDir, 'Album.jpg'));
  const extItems = await Renamer.scan(extDir, {
    rules: { files: { kind: 'replace', steps: [withExt({ from: 'jpg', to: 'webp' })] } },
    scope: 'files',
  });
  const converted = extItems.filter((item) => item.status === 'PENDING');
  check('both jpgs become targets', converted.length, 2);
  check(
    'the extension changes and the stem does not',
    converted.every((item) => item.newName === item.oldName.replace(/\.jpg$/, '.webp')),
    true,
  );
  check(
    'files of other types are counted, not offered',
    extItems
      .filter((item) => item.status === 'SKIPPED')
      .map((item) => item.oldName)
      .sort(),
    ['Chapter 3_def456.png', 'normal.txt'],
  );

  const folderExtItems = await Renamer.scan(extDir, {
    scope: 'folders',
    rules: { folders: { kind: 'replace', steps: [withExt({ from: 'jpg', to: 'png' })] } },
  });
  const album = folderExtItems.find((item) => item.oldName === 'Album.jpg');
  check('an extension step never renames a folder', album?.status, 'SKIPPED');
  check('even when the folder name ends in one', album?.newName, 'Album.jpg');

  console.log('\n17g. whitespace steps tidy the name');

  const ws = () => newWhitespaceStep();

  check('spaces at the ends go', applyReplaceSteps('  photo  ', [ws()]), 'photo');
  check('a run of whitespace becomes one space', applyReplaceSteps('a   b\tc', [ws()]), 'a b c');
  check('single spaces stay', applyReplaceSteps('a b', [ws()]), 'a b');
  check(
    'the extension is split off before trimming',
    applyReplaceSteps('  photo  .jpg', [ws()]),
    'photo.jpg',
  );
  check(
    'a paused whitespace step does nothing',
    applyReplaceSteps('  photo  ', [{ ...newWhitespaceStep(), disabled: true }]),
    '  photo  ',
  );
  check('a whitespace step needs no find text', firstStepProblem([ws()]), null);
  check('it survives cleanSteps', cleanSteps([ws()]).length, 1);
  check('the summary says what it does', describeStep(ws()), 'Trim and collapse spaces');

  console.log('\n17h. a removal step strips a literal character set');

  const strip = (patch: Partial<StripStep> = {}) => ({ ...newStripStep(), ...patch });

  check(
    'dots and underscores can go',
    applyReplaceSteps('My.Series_Name.txt', [strip({ characters: '._' })]),
    'MySeriesName.txt',
  );
  check(
    'or become spaces',
    applyReplaceSteps('My.Series_Name.txt', [strip({ characters: '._', replace: ' ' })]),
    'My Series Name.txt',
  );
  check(
    'a folder has no suffix to protect',
    applyReplaceSteps(
      'My.Series.Name',
      [strip({ characters: '.', replace: ' ' })],
      { directory: true },
    ),
    'My Series Name',
  );
  check(
    'the set is literal, not a regex',
    applyReplaceSteps('a*b.c.txt', [strip({ characters: '.*' })]),
    'abc.txt',
  );
  check(
    'duplicates in the set are harmless',
    applyReplaceSteps('a_b_c', [strip({ characters: '__' })]),
    'abc',
  );
  check(
    'only the stem is stripped',
    applyReplaceSteps('a.b.jpeg', [strip({ characters: '.' })]),
    'ab.jpeg',
  );
  check(
    'a character the name does not contain changes nothing',
    applyReplaceSteps('photo', [strip({ characters: '._' })]),
    'photo',
  );
  check(
    'spaces are valid members',
    applyReplaceSteps('a b c', [strip({ characters: ' ' })]),
    'abc',
  );
  check(
    'a replacement is literal, never a capture reference',
    applyReplaceSteps('a_b', [strip({ characters: '_', replace: '$1' })]),
    'a$1b',
  );
  check(
    'a paused removal does nothing',
    applyReplaceSteps('a_b', [strip({ characters: '_', disabled: true })]),
    'a_b',
  );
  check('blank characters are not a rule', cleanSteps([strip()]).length, 0);
  check('a one-character set is a rule', cleanSteps([strip({ characters: ' ' })]).length, 1);
  check('a removal step needs no find text', firstStepProblem([strip({ characters: '_' })]), null);
  check('the summary names the set', describeStep(strip({ characters: '._' })), 'Remove "._"');
  check(
    'and the replacement',
    describeStep(strip({ characters: '._', replace: ' ' })),
    'Remove "._" → " "',
  );
  check(
    'removal then whitespace tidies the gaps it leaves',
    applyReplaceSteps('a._b.txt', [strip({ characters: '._', replace: ' ' }), ws()]),
    'a b.txt',
  );
  check(
    'in the other order the gaps stay double',
    applyReplaceSteps('a._b.txt', [ws(), strip({ characters: '._', replace: ' ' })]),
    'a  b.txt',
  );

  console.log('\n17i. an insert step puts text at a chosen spot');

  const insert = (patch: Partial<InsertStep> = {}) => ({ ...newInsertStep(), ...patch });

  check('text can go at the start', applyReplaceSteps('photo', [insert({ text: 'PRE-' })]), 'PRE-photo');
  check(
    'or at the end',
    applyReplaceSteps('photo', [insert({ text: ' - v2', at: 'end' })]),
    'photo - v2',
  );
  check(
    'or after a character count',
    applyReplaceSteps('photo', [insert({ text: 'X', at: 'after', position: 2 })]),
    'phXoto',
  );
  check(
    'after zero means the start',
    applyReplaceSteps('photo', [insert({ text: 'X', at: 'after', position: 0 })]),
    'Xphoto',
  );
  check(
    'a count past the end appends',
    applyReplaceSteps('photo', [insert({ text: '!', at: 'after', position: 99 })]),
    'photo!',
  );
  check(
    'the extension stays last',
    applyReplaceSteps('photo.jpg', [insert({ text: 'PRE-' })]),
    'PRE-photo.jpg',
  );
  check(
    'a paused insert does nothing',
    applyReplaceSteps('photo', [{ ...newInsertStep(), text: 'X', disabled: true }]),
    'photo',
  );
  check('blank text is not a rule', cleanSteps([insert()]).length, 0);
  check('an insert step needs no find text', firstStepProblem([insert({ text: 'X' })]), null);
  check('the summary describes a prefix', describeStep(insert({ text: 'PRE-' })), 'Start with "PRE-"');
  check(
    'the summary describes a suffix',
    describeStep(insert({ text: ' - v2', at: 'end' })),
    'End with " - v2"',
  );
  check(
    'the summary describes a position',
    describeStep(insert({ text: 'X', at: 'after', position: 4 })),
    'Insert "X" after 4',
  );
  check(
    'counting and inserting run in order',
    applyReplaceSteps('photo', [counter(), insert({ text: 'X', at: 'end' })], { index: 0 }),
    '01 - photoX',
  );
  check(
    'folders can take an insert',
    applyReplaceSteps('Chapter 1', [insert({ text: 'v2 ' })], { directory: true }),
    'v2 Chapter 1',
  );

  const hashInfer = Renamer.inferRule(
    [{ current: 'Chapter 1_bb5ec6', desired: 'Chapter 1' }],
    'pattern',
  );
  check(
    'a hash example still learns the hash pattern',
    hashInfer.ok && hashInfer.rule.kind === 'pattern' ? hashInfer.rule.pattern : null,
    HASH_RULE,
  );

  const affixInfer = Renamer.inferRule([{ current: '[Alpha]', desired: 'Alpha' }], 'pattern');
  check(
    'one plain affix example still asks for more evidence',
    !affixInfer.ok && affixInfer.reason,
    'need-more',
  );

  const differentAffixes = Renamer.inferRule(
    [
      { current: '[Alpha] One', desired: 'One' },
      { current: 'Two (Beta)', desired: 'Two' },
    ],
    'pattern',
  );
  check(
    'different affixes need Replace, not another example',
    !differentAffixes.ok && differentAffixes.reason,
    'cannot-express',
  );

  // Literal and regex steps, including the money-shaped `$` trap.
  check(
    'regex steps can use captures',
    applyReplaceSteps('Ep8', [{ find: 'Ep(\\d)', replace: 'Ep 0$1', regex: true }]),
    'Ep 08',
  );
  check(
    'literal steps keep $ literal',
    applyReplaceSteps('cost $5', [{ find: '$5', replace: '$6', regex: false }]),
    'cost $6',
  );
  check(
    'steps run in order',
    applyReplaceSteps('a b', [
      { find: 'a', replace: 'b', regex: false },
      { find: 'b', replace: 'c', regex: false },
    ]),
    'c c',
  );

  const replaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-replace-'));
  await fs.mkdir(path.join(replaceDir, 'Season 3_abc123'), { recursive: true });
  for (const name of [
    '[Blkom.com] Kusuriya no Hitorigoto 3rd Season Ep8 [720p].mp4',
    '[Blkom.com] Kusuriya no Hitorigoto 3rd Season Ep7 [720p].mp4',
    '[Blkom.com] Kusuriya no Hitorigoto 3rd Season Ep10 [720p].mp4',
    'Kusuriya no Hitorigoto S3 Ep 01.mp4',
  ]) {
    await fs.writeFile(path.join(replaceDir, name), 'x');
  }

  const fileRule = { kind: 'replace' as const, steps: replaceSteps };
  const replaceItems = await Renamer.scan(replaceDir, {
    scope: 'files',
    rules: { files: fileRule },
  });

  const ep10 = replaceItems.find((item) => item.oldName.includes('Ep10'));
  check('replace rules reach the engine', ep10?.status, 'PENDING');
  check('the extension is kept', ep10?.newName.endsWith('.mp4'), true);
  check(
    'a two-digit episode is not over-padded',
    ep10?.newName,
    'Kusuriya no Hitorigoto S3 Ep 10.mp4',
  );

  const already = replaceItems.find((item) => item.oldName.includes('S3 Ep 01'));
  check('an already-correct name is skipped', already?.status, 'SKIPPED');
  check('but it is not an outlier', already?.matched, true);
  check('and it says why', already?.error, 'Rule produces no change');

  const unruledItems = await Renamer.scan(replaceDir, {
    scope: 'both',
    rules: { files: fileRule },
  });
  check(
    'a type with no rule is left out of the scan entirely',
    unruledItems.every((item) => item.type === 'file'),
    true,
  );
  check(
    'and the gap is reported',
    Renamer.missingRules('both', { files: fileRule }),
    ['folders'],
  );

  const bothItems = await Renamer.scan(replaceDir, {
    scope: 'both',
    rules: {
      files: fileRule,
      folders: { kind: 'pattern', pattern: HASH_RULE },
    },
  });
  const folderItem = bothItems.find((item) => item.type === 'directory');
  check('each type uses its own rule', folderItem?.newName, 'Season 3');
  check('and the file rule still applies', ep10?.newName, 'Kusuriya no Hitorigoto S3 Ep 10.mp4');

  const scanError = async (rules: Parameters<typeof Renamer.scan>[1]['rules']) => {
    try {
      await Renamer.scan(replaceDir, { scope: 'files', rules });
      return '';
    } catch (cause) {
      return cause instanceof Error ? cause.message : String(cause);
    }
  };

  check(
    'an invalid regex stops the scan with a reason',
    (await scanError({ files: { kind: 'pattern', pattern: '([' } })).includes(
      'invalid regular expression',
    ),
    true,
  );
  check(
    'a step with no find text is refused',
    (
      await scanError({
        files: { kind: 'replace', steps: [{ find: '', replace: 'x', regex: false }] },
      })
    ).includes('Find text is empty'),
    true,
  );
  check(
    'a regex that can match empty is refused',
    (
      await scanError({
        files: { kind: 'replace', steps: [{ find: 'a*', replace: 'x', regex: true }] },
      })
    ).includes('empty string'),
    true,
  );

  const illegalItems = await Renamer.scan(replaceDir, {
    scope: 'files',
    rules: {
      files: {
        kind: 'replace',
        steps: [{ find: 'Ep8', replace: 'a/b', regex: false }],
      },
    },
  });
  const illegal = illegalItems.find((item) => item.oldName.includes('Ep8'));
  check('a step cannot introduce a path separator', illegal?.status, 'FAILED');
  check('and the row says why', illegal?.error, 'Contains characters Windows forbids');

  const applyItems = await Renamer.scan(replaceDir, {
    scope: 'files',
    rules: { files: fileRule },
  });
  const applyResult = await Renamer.applyRenames(
    applyItems.filter((item) => item.status === 'PENDING'),
    replaceDir,
    'standard',
  );
  check('replace rules reach disk', applyResult.renamedCount, 3);

  const afterApply = await fs.readdir(replaceDir);
  check(
    'the padded name is on disk',
    afterApply.includes('Kusuriya no Hitorigoto S3 Ep 08.mp4'),
    true,
  );
  check(
    'the two-digit name is on disk',
    afterApply.includes('Kusuriya no Hitorigoto S3 Ep 10.mp4'),
    true,
  );

  console.log('\n=== 14. Settings contract ===');

  check('garbage is not settings', sanitizeSettings('nope'), defaultSettings());
  check('an unknown version resets', sanitizeSettings({ version: 99 }), defaultSettings());

  const storedDoc = {
    version: 1,
    lastSession: {
      rootPath: 'C:\\Library',
      scope: 'both',
      depthLevel: 2,
      depthMode: 'only',
      rule: {
        files: {
          mode: 'regex',
          pattern: HASH_RULE,
          patternSource: 'typed',
          examples: [{ current: 'a_abc123', desired: 'a' }],
          steps: [],
          stepsSource: 'typed',
        },
        folders: {
          mode: 'smart',
          pattern: HASH_RULE,
          patternSource: 'inferred',
          examples: [{ current: '', desired: '' }],
          steps: [],
          stepsSource: 'typed',
        },
        sameRule: false,
        active: 'folders',
      },
    },
    recentFolders: ['C:\\A', 'c:\\a', 'C:\\B'],
    presets: [
      {
        id: 'p1',
        name: 'Hash trim',
        createdAt: '2026-01-01',
        scope: 'folders',
        rule: { files: {}, folders: {}, sameRule: true, active: 'files' },
      },
      { id: 'p1', name: 'Duplicate id', createdAt: '', scope: 'both', rule: {} },
      { id: '', name: 'No id', createdAt: '', scope: 'both', rule: {} },
      { id: 'p2', name: '   ', createdAt: '', scope: 'both', rule: {} },
    ],
  };

  const cleanSettings = sanitizeSettings(storedDoc);
  check('a valid document survives', cleanSettings.lastSession?.rootPath, 'C:\\Library');
  check('duplicate recents collapse, case-insensitively', cleanSettings.recentFolders, [
    'C:\\A',
    'C:\\B',
  ]);
  check('presets drop missing ids and blank names', cleanSettings.presets.map((p) => p.id), ['p1']);
  check('a half-filled preset still yields a usable rule', cleanSettings.presets[0].rule.files.mode, 'smart');
  check(
    'a saved session keeps how its depth was chosen',
    sanitizeSettings({
      ...storedDoc,
      lastSession: { ...storedDoc.lastSession, depthSource: 'scan' },
    }).lastSession?.depthSource,
    'scan',
  );
  check(
    'an unknown depth source falls back to manual',
    sanitizeSettings({
      ...storedDoc,
      lastSession: { ...storedDoc.lastSession, depthSource: 'psychic' },
    }).lastSession?.depthSource,
    'manual',
  );

  const numberedDoc = sanitizeSettings({
    version: 1,
    lastSession: {
      rootPath: 'C:\\Library',
      scope: 'files',
      depthLevel: 1,
      depthMode: 'from',
      rule: {
        files: {
          mode: 'replace',
          pattern: '',
          patternSource: 'default',
          examples: [{ current: '', desired: '' }],
          steps: [
            { kind: 'number', at: 'end', padding: 99, start: -5, separator: '_' },
            { find: 'a', replace: 'b', regex: false },
            { kind: 'case', find: '', regex: false, mode: 'upper' },
            { kind: 'case', find: 'x', regex: false, mode: 'sideways' },
            { kind: 'extension', from: '.jpeg', to: 'jpg' },
            { kind: 'whitespace' },
            { kind: 'strip', characters: '._', replace: ' ' },
            { kind: 'insert', text: 'PRE-', at: 'after', position: 999999999 },
            { kind: 'insert', text: 'X', at: 'sideways', position: -3 },
          ],
          stepsSource: 'typed',
        },
        folders: {
          mode: 'smart',
          pattern: '',
          patternSource: 'default',
          examples: [],
          steps: [],
          stepsSource: 'typed',
        },
        sameRule: false,
        active: 'files',
      },
    },
    recentFolders: [],
    presets: [],
  });
  check(
    'a numbering step survives a save',
    numberedDoc.lastSession?.rule.files.steps[0],
    { kind: 'number', at: 'end', padding: 6, start: 0, separator: '_' },
  );
  check(
    'a text step beside it still parses',
    numberedDoc.lastSession?.rule.files.steps[1],
    { find: 'a', replace: 'b', regex: false },
  );
  check(
    'a case step survives a save',
    numberedDoc.lastSession?.rule.files.steps[2],
    { kind: 'case', find: '', regex: false, mode: 'upper' },
  );
  check(
    'an unknown case mode falls back to title',
    numberedDoc.lastSession?.rule.files.steps[3],
    { kind: 'case', find: 'x', regex: false, mode: 'title' },
  );
  check(
    'an extension step survives a save',
    numberedDoc.lastSession?.rule.files.steps[4],
    { kind: 'extension', from: '.jpeg', to: 'jpg' },
  );
  check('a whitespace step survives a save', numberedDoc.lastSession?.rule.files.steps[5], {
    kind: 'whitespace',
  });
  check('a removal step survives a save', numberedDoc.lastSession?.rule.files.steps[6], {
    kind: 'strip',
    characters: '._',
    replace: ' ',
  });
  check(
    'an insert position is clamped',
    numberedDoc.lastSession?.rule.files.steps[7],
    { kind: 'insert', text: 'PRE-', at: 'after', position: 999999 },
  );
  check(
    'an unknown insert position falls back to the start',
    numberedDoc.lastSession?.rule.files.steps[8],
    { kind: 'insert', text: 'X', at: 'start', position: 0 },
  );

  const junkSession = sanitizeSettings({
    version: 1,
    lastSession: { rootPath: '', scope: 'everything', depthLevel: 999, depthMode: 'sideways' },
    recentFolders: 'not-an-array',
    presets: {},
  });
  check('an empty root path drops the session', junkSession.lastSession, null);
  check('unknown shapes become empty lists', [junkSession.recentFolders, junkSession.presets], [[], []]);

  check(
    'a recent folder moves to the front without duplicating',
    withRecentFolder(cleanSettings, 'c:\\b').recentFolders,
    ['c:\\b', 'C:\\A'],
  );
  check(
    'recents are capped',
    sanitizeSettings({
      version: 1,
      recentFolders: Array.from({ length: 12 }, (_, i) => `C:\\F${i}`),
      presets: [],
      lastSession: null,
    }).recentFolders.length,
    10,
  );

  console.log('\n=== 15. Settings store ===');

  const settingsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-settings-'));
  const settingsFile = path.join(settingsDir, 'settings.json');
  const store = createSettingsStore(settingsFile);

  check('a missing file loads defaults', await store.load(), defaultSettings());

  const saved = await store.save(storedDoc);
  check('save returns the sanitized document', saved.recentFolders, ['C:\\A', 'C:\\B']);
  check(
    'save creates a readable file',
    JSON.parse(await fs.readFile(settingsFile, 'utf8')).version,
    1,
  );

  const reopened = createSettingsStore(settingsFile);
  check('a fresh store reads what was written', (await reopened.load()).lastSession?.depthLevel, 2);

  const junkSaved = await store.save({
    version: 1,
    presets: 'x',
    recentFolders: [42, '', 'C:\\Ok'],
  });
  check('save sanitizes whatever it is handed', junkSaved.recentFolders, ['C:\\Ok']);

  const corruptDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-corrupt-'));
  const corruptFile = path.join(corruptDir, 'settings.json');
  await fs.writeFile(corruptFile, '{ not json');
  check(
    'a corrupt file falls back to defaults',
    await createSettingsStore(corruptFile).load(),
    defaultSettings(),
  );
  const backups = (await fs.readdir(corruptDir)).filter((name) => name.includes('.corrupt-'));
  check('the unreadable file is kept for inspection', backups.length, 1);
  check('and the settings name is free again', backups[0].startsWith('settings.json.corrupt-'), true);

  const orderDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-order-'));
  const orderFile = path.join(orderDir, 'settings.json');
  const orderStore = createSettingsStore(orderFile);
  const ordered = [
    orderStore.save({ version: 1, recentFolders: ['C:\\one'], presets: [], lastSession: null }),
    orderStore.save({ version: 1, recentFolders: ['C:\\two'], presets: [], lastSession: null }),
    orderStore.save({ version: 1, recentFolders: ['C:\\three'], presets: [], lastSession: null }),
  ];
  await Promise.all(ordered);
  check(
    'queued writes land in call order',
    (await createSettingsStore(orderFile).load()).recentFolders,
    ['C:\\three'],
  );
  check(
    'no temp file survives a save',
    (await fs.readdir(orderDir)).filter((name) => name.endsWith('.tmp')),
    [],
  );

  console.log('\n=== 16. Rule persistence ===');

  const editorState = initialRuleState();
  editorState.files.mode = 'replace';
  editorState.files.steps = [{ find: 'Ep8', replace: 'Ep 08', regex: false }];
  editorState.files.stepsSource = 'typed';
  editorState.files.inferProblem = { kind: 'need-more', message: 'stale warning' };
  editorState.sameRule = false;
  editorState.active = 'folders';

  const roundTrip = fromSavedRule(toSavedRule(editorState));
  check('the rule mode survives a round trip', roundTrip.files.mode, 'replace');
  check('replace steps survive', roundTrip.files.steps, editorState.files.steps);
  check('a stale inference problem does not', roundTrip.files.inferProblem, null);
  check(
    'separate slots and the active type survive',
    [roundTrip.sameRule, roundTrip.active],
    [false, 'folders'],
  );

  const noExamples = fromSavedRule({
    ...toSavedRule(initialRuleState()),
    files: { ...toSavedRule(initialRuleState()).files, examples: [] },
  });
  check('a restored slot always has an example row', noExamples.files.examples.length, 1);

  console.log('\n18. step regexes are parsed once and cloned per use');
  // The same step runs over many names in a scan; the compiled pattern must
  // behave identically every time, with no `lastIndex` leaking between uses.
  const repeatStep: ReplaceStep = { find: 'a+', replace: 'x', regex: true };
  check(
    'the same regex step gives the same answer twice in a row',
    [
      applyReplaceSteps('baaad', [repeatStep]),
      applyReplaceSteps('baaad', [repeatStep]),
    ],
    ['bxd', 'bxd'],
  );
  check(
    'a case regex step is stable across names',
    [
      applyReplaceSteps('ep.01', [{ kind: 'case', find: 'ep', regex: true, mode: 'upper' }]),
      applyReplaceSteps('ep.02', [{ kind: 'case', find: 'ep', regex: true, mode: 'upper' }]),
    ],
    ['EP.01', 'EP.02'],
  );
  // Two steps sharing one source run in order: after the first rewrites the
  // only `o`, the second finds nothing to do.
  const twin = [
    { find: 'o', replace: '0', regex: true },
    { find: 'o', replace: '1', regex: true },
  ] as ReplaceStep[];
  check('twin regex steps run in order', applyReplaceSteps('foo', twin), 'f00');
  // An invalid pattern throws every time (it must not be cached as working),
  // and the cache bound does not change results.
  const broken: ReplaceStep = { find: '(', replace: 'x', regex: true };
  let threw = 0;
  for (let i = 0; i < 3; i++) {
    try {
      applyReplaceSteps('name', [broken]);
    } catch {
      threw++;
    }
  }
  check('an invalid regex throws every time, not just the first', threw, 3);
  for (let i = 0; i < 250; i++) {
    applyReplaceSteps('baaad', [{ find: `a{${i + 1}}`, replace: 'x', regex: true }]);
  }
  check(
    'results are unchanged after the cache is cleared',
    applyReplaceSteps('baaad', [repeatStep]),
    'bxd',
  );

  console.log('\n21. a scan can be stopped mid-tree');
  const cancelDir = await makeSandbox('cancel');
  const fullItems = await Renamer.scan(cancelDir, { pattern: HASH_RULE, scope: 'both' });
  check('the uncancelled scan is the baseline', fullItems.length > 0, true);

  let stopped = 0;
  const stopAfterTwo = () => ++stopped > 2;
  let cancelled = false;
  try {
    await Renamer.scan(cancelDir, {
      pattern: HASH_RULE,
      scope: 'both',
      shouldStop: stopAfterTwo,
    });
  } catch (err) {
    cancelled = err instanceof ScanCancelledError;
  }
  check('a stop flag thrown mid-tree is a ScanCancelledError', cancelled, true);

  let neverCancelled = false;
  try {
    const partial = await Renamer.scan(cancelDir, {
      pattern: HASH_RULE,
      scope: 'both',
      shouldStop: () => false,
    });
    neverCancelled = partial.length === fullItems.length;
  } catch {
    neverCancelled = false;
  }
  check('a flag that never fires changes nothing', neverCancelled, true);

  console.log('\n22. the run ETA only speaks when it has evidence');
  // 10 items, half done, one second of history: rate 5/s, 5 left -> ~1s.
  check(
    'a steady rate produces a rounded estimate',
    etaLabel({ done: 5, total: 10 }, 0, 1000),
    ' · ~1s left',
  );
  check(
    'minutes are formatted when they appear',
    etaLabel({ done: 5, total: 305 }, 0, 1000),
    ' · ~1m 00s left',
  );
  check('too few items is silence', etaLabel({ done: 2, total: 10 }, 0, 10_000), '');
  check('too little history is silence', etaLabel({ done: 5, total: 10 }, 500, 1000), '');
  check('the last item is silence', etaLabel({ done: 10, total: 10 }, 0, 1000), '');
  check(
    'a sub-second remainder is silence, not 0s',
    etaLabel({ done: 9, total: 10 }, 0, 1000),
    '',
  );

  console.log('\n=== 23. protected names survive the settings sanitizer ===');

  const protectedDoc = (protectedNames: unknown) =>
    sanitizeSettings({ version: 1, recentFolders: [], presets: [], lastSession: null, protectedNames });

  check(
    'duplicates collapse case-insensitively, first casing wins',
    protectedDoc(['Keep Me', '  keep me  ', 'KEEP ME']).protectedNames,
    ['Keep Me'],
  );
  check(
    'entries with Windows-forbidden characters are dropped',
    protectedDoc(['a<b', 'c:d', 'e/f', 'g\\h', 'i|j', 'k?l', 'm*n', 'say "hi"', 'ctrl\x01', 'fine']).protectedNames,
    ['fine'],
  );
  check('empty and whitespace entries are dropped', protectedDoc(['', '   ']).protectedNames, []);
  check('a non-array becomes an empty list', protectedDoc('nope').protectedNames, []);
  check(
    'a missing field defaults to an empty list',
    sanitizeSettings({ version: 1, recentFolders: [], presets: [], lastSession: null }).protectedNames,
    [],
  );
  check(
    'the list is capped at 100',
    protectedDoc(Array.from({ length: 120 }, (_, i) => `name ${i}`)).protectedNames.length,
    100,
  );

  console.log('\n=== 24. target paths and the 260-character Windows limit ===');

  check('the Windows limit is 260', WINDOWS_PATH_LIMIT, 260);
  check('a target joins its parent with a backslash', targetPath('C:\\a\\b\\old.txt', 'new.txt'), 'C:\\a\\b\\new.txt');
  check('a forward slash still joins with a backslash', targetPath('C:/a/old', 'new'), 'C:/a\\new');
  check('a bare name has no parent', targetPath('old', 'new'), 'new');

  // 'C:\root\' + 'a'.repeat(N) + '\old' renamed to 'b' lands on a 10 + N
  // character path: the padding sits in the parent, which survives the cut.
  const longOld = (n: number) => `C:\\root\\${'a'.repeat(n)}\\old`;
  check('a 259-character target fits', describePathProblem(longOld(249), 'b'), null);
  check(
    'a 260-character target is refused',
    describePathProblem(longOld(250), 'b'),
    'Full path would be 260 characters; Windows allows 259. Shorten the name or move the folder closer to the drive root.',
  );
  check('a valid name on a short path is clean', describeTargetProblem('C:\\a\\old', 'new'), null);
  check(
    'a long path is reported through describeTargetProblem',
    describeTargetProblem(longOld(250), 'b'),
    describePathProblem(longOld(250), 'b'),
  );
  check(
    'a name problem wins over a path problem',
    describeTargetProblem(longOld(250), 'b:d'),
    'Contains characters Windows forbids',
  );

  const longItem = (oldPath: string, newName: string) => ({
    oldPath,
    oldName: 'old',
    newName,
    type: 'file' as const,
    status: 'PENDING' as const,
    matched: true,
    depth: 0,
  });
  const longProblems = checkBatch([longItem(longOld(250), 'b')]);
  check('a too-long target is a batch problem', longProblems.map((p) => p.kind), ['path-too-long']);
  check(
    'the batch problem explains the limit',
    longProblems[0]?.detail.includes('Windows allows 259'),
    true,
  );
  check(
    'a row with a bad name AND a long path reports the name only',
    checkBatch([longItem(longOld(250), 'b:d')]).map((p) => p.kind),
    ['invalid-name'],
  );

  console.log('\n=== 25. scan honours skipNames and flags too-long targets ===');

  const skipDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-skip-'));
  await fs.mkdir(path.join(skipDir, 'Chapter 1_aaaaaa'));
  await fs.mkdir(path.join(skipDir, 'Keep Out_aaaaaa'));
  await fs.mkdir(path.join(skipDir, 'Keep Out_aaaaaa', 'Chapter 2_aaaaaa'), { recursive: true });
  await fs.mkdir(path.join(skipDir, '$RECYCLE.BIN', 'Chapter 3_aaaaaa'), { recursive: true });
  await fs.mkdir(path.join(skipDir, '_rename_logs'));

  const skipItems = await Renamer.scan(skipDir, {
    pattern: HASH_RULE,
    scope: 'both',
    skipNames: ['  keep out_AAAAAA  ', '', '   '],
  });
  const skipNames = skipItems.map((i) => i.oldName);
  check('a protected folder is not listed', skipNames.includes('Keep Out_aaaaaa'), false);
  check(
    'a protected folder is not scanned either',
    skipNames.includes('Chapter 2_aaaaaa'),
    false,
  );
  check('the match ignores case and surrounding spaces', skipNames, ['Chapter 1_aaaaaa']);
  check('the built-in recycle bin is still skipped', skipNames.includes('Chapter 3_aaaaaa'), false);
  check('the built-in journal folder is still skipped', skipNames.includes('_rename_logs'), false);

  // A target at 260+ characters would be rejected by the filesystem mid-run,
  // so scan must catch it before the first rename.
  const longDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-long-'));
  const pad = Math.max(0, 262 - longDir.length - 1);
  await fs.mkdir(path.join(longDir, `${'L'.repeat(pad)}_aaaaaa`));
  await fs.mkdir(path.join(longDir, 'Short_aaaaaa'));

  const longItems = await Renamer.scan(longDir, { pattern: HASH_RULE, scope: 'folders' });
  const longRow = longItems.find((i) => i.oldName.includes('LLLL'));
  const shortRow = longItems.find((i) => i.oldName === 'Short_aaaaaa');
  check('the long target is marked FAILED', longRow?.status, 'FAILED');
  check(
    'the long target explains the limit',
    longRow?.error?.includes('Windows allows 259'),
    true,
  );
  check('a short target stays PENDING', shortRow?.status, 'PENDING');

  console.log('\n=== 26. a dry run touches nothing on disk ===');

  const dryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-dry-'));
  await fs.mkdir(path.join(dryDir, 'Chapter 1_aaaaaa'));
  await fs.mkdir(path.join(dryDir, 'Chapter 2_bbbbbb'));
  await fs.mkdir(path.join(dryDir, 'Leave Me Alone'));

  const dryItems = await Renamer.scan(dryDir, { pattern: HASH_RULE, scope: 'folders' });
  const dryResult = await Renamer.applyRenames(dryItems, dryDir, 'standard', undefined, true);
  check('the dry run reports what would rename', dryResult.renamedCount, 2);
  check('nothing fails in the dry run', dryResult.failedCount, 0);
  check('outliers are counted as skipped', dryResult.skippedCount, 1);
  check('the dry run is marked simulated', dryResult.simulated, true);
  check('no journal path is returned', dryResult.logPath, undefined);

  const dryNames = await fs.readdir(dryDir);
  check('the old names are still on disk', dryNames.includes('Chapter 1_aaaaaa'), true);
  check('no new name was created', dryNames.includes('Chapter 1'), false);
  check('no journal folder was written', dryNames.includes('_rename_logs'), false);

  // A dry run still runs every per-item check, so a refused row is counted.
  const dryBad = dryItems.map((i) =>
    i.oldName === 'Chapter 2_bbbbbb'
      ? { ...i, newName: 'CON', status: 'PENDING' as const }
      : i,
  );
  const dryBadResult = await Renamer.applyRenames(dryBad, dryDir, 'standard', undefined, true);
  check('a refused row is counted, not renamed', [dryBadResult.renamedCount, dryBadResult.failedCount], [1, 1]);
  check('the refused dry run is not a success', dryBadResult.success, false);

  // The real run beside it behaves as before: journal written, files moved.
  const realResult = await Renamer.applyRenames(dryItems, dryDir, 'standard');
  check('the real run renames', realResult.renamedCount, 2);
  check('the real run is not marked simulated', realResult.simulated, undefined);
  check('the real run wrote a journal', (await fs.readdir(path.join(dryDir, '_rename_logs'))).length > 0, true);
  check(
    'the real name is on disk afterwards',
    (await fs.readdir(dryDir)).includes('Chapter 1'),
    true,
  );

  console.log('\n=== 27. the revert preview resolves against the disk as it is ===');

  const prevDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-prev-'));
  await fs.mkdir(path.join(prevDir, 'Series 1_aaaaaa', 'Chapter 1_bbbbbb'), { recursive: true });
  await fs.writeFile(path.join(prevDir, 'Series 1_aaaaaa', 'Chapter 1_bbbbbb', 'page.jpg'), 'bytes');
  await fs.mkdir(path.join(prevDir, 'Solo_aaaaaa'));

  const prevItems = await Renamer.scan(prevDir, { pattern: HASH_RULE, scope: 'folders' });
  const prevResult = await Renamer.applyRenames(prevItems, prevDir, 'standard');
  check('the preview tree renamed fully', prevResult.renamedCount, 3);
  await fs.mkdir(path.join(prevDir, 'Solo_aaaaaa')); // occupy the restore name

  const plan = await Renamer.previewRevert(prevResult.logPath!);
  check('the preview carries its log path', plan.logPath, prevResult.logPath);
  check('every landed row is planned', plan.rows.length, 3);
  check('nothing is missing in a clean journal', plan.missing, 0);

  const parentRow = plan.rows.find((r) => r.restoreName === 'Series 1_aaaaaa');
  const childRow = plan.rows.find((r) => r.restoreName === 'Chapter 1_bbbbbb');
  const soloRow = plan.rows.find((r) => r.restoreName === 'Solo_aaaaaa');

  check(
    'a child resolves under its renamed parent',
    childRow?.currentPath,
    path.join(prevDir, 'Series 1', 'Chapter 1'),
  );
  check('the child row is unblocked', childRow?.blocked, undefined);
  check('the child row keeps its journal key', childRow?.key, path.join(prevDir, 'Series 1_aaaaaa', 'Chapter 1_bbbbbb'));
  check('the child row reports its status', childRow?.status, 'OK');

  check(
    'a clean row points at its new path',
    parentRow?.currentPath,
    path.join(prevDir, 'Series 1'),
  );
  check('a clean row is unblocked', parentRow?.blocked, undefined);

  check(
    'an occupied restore name is blocked',
    soloRow?.blocked,
    '"Solo_aaaaaa" already exists',
  );
  check('the blocked row still reports where the item is', soloRow?.currentPath, path.join(prevDir, 'Solo'));

  // A crash-leftover row whose item never landed is not work, it is history.
  const ghostLogs = path.join(prevDir, '_rename_logs');
  const ghostCsv = path.join(ghostLogs, 'renames-ghost.csv');
  const ghostRow = (status: string, oldName: string, newName: string) =>
    [
      new Date().toISOString(),
      status,
      'directory',
      prevDir,
      oldName,
      newName,
      path.join(prevDir, oldName),
      path.join(prevDir, newName),
      '',
    ]
      .map((v) => `"${v.replace(/"/g, '""')}"`)
      .join(',');
  await fs.writeFile(
    ghostCsv,
    [
      'Timestamp,Status,Type,Parent,OldName,NewName,OldFullPath,NewFullPath,Error',
      ghostRow('PENDING', 'Ghost_aaaaaa', 'Ghost'),
      '',
    ].join('\n'),
    'utf8',
  );

  const ghostPlan = await Renamer.previewRevert(ghostCsv);
  check('an unlanded PENDING row is excluded', ghostPlan.rows, []);
  check('an unlanded PENDING row is counted missing', ghostPlan.missing, 1);

  console.log('\n=== 28. a partial revert still resolves through renamed ancestors ===');

  const partDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-part-'));
  await fs.mkdir(path.join(partDir, 'Series 1_aaaaaa', 'Chapter 1_bbbbbb'), { recursive: true });
  await fs.writeFile(path.join(partDir, 'Series 1_aaaaaa', 'Chapter 1_bbbbbb', 'page.jpg'), 'bytes');
  await fs.mkdir(path.join(partDir, 'Solo_aaaaaa'));

  const partItems = await Renamer.scan(partDir, { pattern: HASH_RULE, scope: 'folders' });
  const partResult = await Renamer.applyRenames(partItems, partDir, 'standard');
  check('the partial-revert tree renamed fully', partResult.renamedCount, 3);

  const childKey = path.join(partDir, 'Series 1_aaaaaa', 'Chapter 1_bbbbbb');
  const soloKey = path.join(partDir, 'Solo_aaaaaa');
  const partRevert = await Renamer.revertJournal(partResult.logPath!, [
    childKey,
    soloKey,
    path.join(partDir, 'Never In The Journal'),
  ]);
  check('only the selected rows are reverted', partRevert.renamedCount, 2);
  check('an unknown key is ignored, not an error', partRevert.failedCount, 0);

  check(
    'the selected child came back under its renamed parent',
    await exists(path.join(partDir, 'Series 1', 'Chapter 1_bbbbbb')),
    true,
  );
  check('the unselected parent stayed renamed', await exists(path.join(partDir, 'Series 1')), true);
  check(
    'the unselected parent did not come back',
    await exists(path.join(partDir, 'Series 1_aaaaaa')),
    false,
  );
  check('the selected sibling came back', await exists(path.join(partDir, 'Solo_aaaaaa')), true);
  check(
    'the child content survived the partial round trip',
    await fs.readFile(path.join(partDir, 'Series 1', 'Chapter 1_bbbbbb', 'page.jpg'), 'utf8'),
    'bytes',
  );

  // Omitting `only` reverts everything, as it always has.
  const fullDir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-full-'));
  await fs.mkdir(path.join(fullDir, 'Alpha_aaaaaa'));
  await fs.mkdir(path.join(fullDir, 'Beta_bbbbbb'));
  const wholeItems = await Renamer.scan(fullDir, { pattern: HASH_RULE, scope: 'folders' });
  const fullResult = await Renamer.applyRenames(wholeItems, fullDir, 'standard');
  const fullRevert = await Renamer.revertJournal(fullResult.logPath!);
  check('omitting only reverts every row', fullRevert.renamedCount, 2);
  check('every original name is back', [
    await exists(path.join(fullDir, 'Alpha_aaaaaa')),
    await exists(path.join(fullDir, 'Beta_bbbbbb')),
  ], [true, true]);

  console.log('\n=== 29. inference confidence says how much evidence there is ===');
  {
    const one = Renamer.inferRule(
      [{ current: 'Chapter 1_bb5ec6', desired: 'Chapter 1' }],
      'pattern',
    );
    check('one example succeeds', one.ok, true);
    if (one.ok) {
      check('one example is low confidence', one.confidence?.level, 'low');
      check('one example scores 0.4', one.confidence?.score, 0.4);
      check('the example count is reported', one.confidence?.examples, 1);
    }

    const two = Renamer.inferRule(
      [
        { current: 'Chapter 1_bb5ec6', desired: 'Chapter 1' },
        { current: 'Chapter 2_6ea5c9', desired: 'Chapter 2' },
      ],
      'pattern',
    );
    check('two examples succeed', two.ok, true);
    if (two.ok) {
      check('two examples are medium confidence', two.confidence?.level, 'medium');
      check('two examples score 0.7', two.confidence?.score, 0.7);
    }

    const three = Renamer.inferRule(
      [
        { current: 'Chapter 1_bb5ec6', desired: 'Chapter 1' },
        { current: 'Chapter 2_6ea5c9', desired: 'Chapter 2' },
        { current: 'Chapter 3_def456', desired: 'Chapter 3' },
      ],
      'pattern',
    );
    check('three examples succeed', three.ok, true);
    if (three.ok) {
      check('three examples are high confidence', three.confidence?.level, 'high');
      check('three examples score 0.9', three.confidence?.score, 0.9);
    }
  }

  console.log('\n=== 30. relaxed inference detects a numbering sequence ===');
  {
    // Suffix text changes too, which the strict step learner cannot express.
    const examples = [
      { current: 'Ep1 X', desired: 'Episode 1 Y' },
      { current: 'Ep2 X', desired: 'Episode 2 Y' },
      { current: 'Ep3 X', desired: 'Episode 3 Y' },
    ];
    const strict = Renamer.inferRule(examples, 'replace');
    check('strict inference cannot express the suffix change', strict.ok, false);

    const relaxed = Renamer.inferRule(examples, 'replace', true);
    check('relaxed inference finds the sequence', relaxed.ok, true);
    if (relaxed.ok) {
      check('the answer is a replace rule', relaxed.rule.kind, 'replace');
      check('relaxed success is downgraded', relaxed.confidence?.level, 'medium');
      check('relaxed score is 0.72', relaxed.confidence?.score, 0.72);
      if (relaxed.rule.kind === 'replace') {
        check(
          'the sequence steps reproduce every example',
          examples.map((e) => runStemSteps(e.current, relaxed.rule.kind === 'replace' ? relaxed.rule.steps : [])),
          examples.map((e) => e.desired),
        );
      }
    }

    // Same shape in pattern mode: the relaxed answer is a Replace rule.
    const relaxedPattern = Renamer.inferRule(examples, 'pattern', true);
    check('relaxed pattern inference also finds it', relaxedPattern.ok, true);
    if (relaxedPattern.ok) {
      check('pattern mode crosses over to replace', relaxedPattern.rule.kind, 'replace');
    }

    // No shared literal frame: sequence detection must not fire. (Duplicated
    // identical examples are answered by the strict literal path first, so
    // the guard is exercised through varying suffixes instead.)
    const notASequence = Renamer.inferRule(
      [
        { current: 'Ep1 X', desired: 'Episode 1 Y' },
        { current: 'Ep1 Q', desired: 'Episode 1 W' },
      ],
      'replace',
      true,
    );
    check('a sequence needs a shared literal frame', notASequence.ok, false);
  }

  console.log('\n=== 31. relaxed inference detects a packed date ===');
  {
    const examples = [
      { current: '20250101', desired: '2025-01-01' },
      { current: '20250202', desired: '2025-02-02' },
    ];
    const strict = Renamer.inferRule(examples, 'replace');
    check('strict inference cannot express the date rewrite', strict.ok, false);

    const relaxed = Renamer.inferRule(examples, 'replace', true);
    check('relaxed inference finds the date shape', relaxed.ok, true);
    if (relaxed.ok && relaxed.rule.kind === 'replace') {
      check(
        'the date steps produce ISO dates',
        examples.map((e) => runStemSteps(e.current, relaxed.rule.kind === 'replace' ? relaxed.rule.steps : [])),
        examples.map((e) => e.desired),
      );
    }

    // A date with surrounding literal text keeps that text.
    const wrapped = Renamer.inferRule(
      [
        { current: 'photo_20250101', desired: 'photo_2025-01-01' },
        { current: 'photo_20250202', desired: 'photo_2025-02-02' },
      ],
      'replace',
      true,
    );
    check('a date inside a name is found too', wrapped.ok, true);
    if (wrapped.ok && wrapped.rule.kind === 'replace') {
      check(
        'the surrounding text survives',
        runStemSteps('photo_20250101', wrapped.rule.steps),
        'photo_2025-01-01',
      );
    }
  }

  console.log('\n=== 32. a failing inference names the disagreeing example ===');
  {
    const result = Renamer.inferRule(
      [
        { current: 'Chapter 1_aaaaaa', desired: 'Chapter 1' },
        { current: 'Chapter 2_bbbbbb', desired: 'Chapter 2' },
        { current: 'Other_thing_cccccc', desired: 'Totally Different' },
      ],
      'pattern',
    );
    check('the mismatched triple fails', result.ok, false);
    if (!result.ok) {
      check('a conflict is reported', !!result.conflict, true);
      check('the conflict is the third example', result.conflict?.current, 'Other_thing_cccccc');
      check('the why names the proven pair', result.conflict?.why.includes('Examples 1 and 3'), true);
      check('the other example is the proven one', result.conflict?.otherCurrent, 'Chapter 1_aaaaaa');
    }

    const replaceConflict = Renamer.inferRule(
      [
        { current: 'Ep1', desired: 'Ep 01' },
        { current: 'Ep2', desired: 'Ep 02' },
        { current: 'Ep3', desired: 'Episode 3' },
      ],
      'replace',
    );
    check('the replace triple fails', replaceConflict.ok, false);
    if (!replaceConflict.ok) {
      check('the replace conflict is the third example', replaceConflict.conflict?.current, 'Ep3');
      check('the replace why names the proven pair', replaceConflict.conflict?.why.includes('Examples 1 and 3'), true);
      check('the replace other example is proven', replaceConflict.conflict?.otherCurrent, 'Ep1');
    }

    // Review counterexample: examples 2+3 DO share a rule, so the report must
    // not blame that pair. The genuinely incompatible pair is 1+3.
    const notNearest = Renamer.inferRule(
      [
        { current: 'Y_bbbbbb', desired: 'Y' },
        { current: 'a_aaaaaa', desired: 'a' },
        { current: 'a_aaaaaX', desired: 'X' },
      ],
      'pattern',
    );
    check('the counterexample fails as a set', notNearest.ok, false);
    if (!notNearest.ok) {
      check(
        'a compatible pair can still generate a rule',
        !!Renamer.generateSmartRuleFromExamples([
          { current: 'a_aaaaaa', desired: 'a' },
          { current: 'a_aaaaaX', desired: 'X' },
        ]),
        true,
      );
      check('the blame lands on the incompatible pair', notNearest.conflict?.otherCurrent, 'Y_bbbbbb');
      check('not on the compatible neighbour', notNearest.conflict?.otherCurrent === 'a_aaaaaa', false);
    }
  }

  console.log('\n=== 33. the inference preview dry-runs a supplied name set ===');
  {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'renamer-infer-preview-'));
    await fs.writeFile(path.join(dir, 'Chapter 1_aaaaaa.txt'), 'a');
    await fs.writeFile(path.join(dir, 'Chapter 2_bbbbbb.txt'), 'b');
    await fs.writeFile(path.join(dir, 'plain.txt'), 'c');
    await fs.mkdir(path.join(dir, 'Folder'));
    const items = await Renamer.scan(dir, { pattern: HASH_RULE, scope: 'both' });

    const preview = Renamer.previewInference({ kind: 'pattern', pattern: HASH_RULE }, items);
    check('the preview sees every supplied item', preview.total, 4);
    check('two names would change', preview.matched, 2);
    check('samples show real renames', preview.samples.length, 2);
    check(
      'a sample keeps its extension',
      preview.samples.some((s) => s.oldName === 'Chapter 1_aaaaaa.txt' && s.newName === 'Chapter 1.txt'),
      true,
    );

    const replacePreview = Renamer.previewInference(
      { kind: 'replace', steps: [{ find: 'Chapter', replace: 'Ch', regex: false }] },
      items,
    );
    check('a replace rule renames the two chapters', replacePreview.matched, 2);
    check('non-changing names are unchanged, not matched', replacePreview.unchanged, 2);

    // Per-type: a candidate for the files slot never touches folder items.
    const filesOnly = Renamer.previewInference(
      { kind: 'replace', steps: [{ find: '^(.+)$', replace: 'X$1', regex: true }] },
      items,
      'file',
    );
    check('a per-type preview counts only that type', filesOnly.total, 3);
    check('and renames only files', filesOnly.samples.every((s) => s.oldName !== 'Folder'), true);

    // Empty output is a match with no change, exactly as the scan classifies it.
    const emptyOut = Renamer.previewInference(
      { kind: 'replace', steps: [{ find: '^Folder$', replace: '', regex: true }] },
      items,
    );
    check('an empty rewrite is unchanged, like the scan says', emptyOut.unchanged >= 1, true);
    check('an empty rewrite is not a rename', emptyOut.samples.every((s) => s.oldName !== 'Folder'), true);
    const emptyOutScan = await Renamer.scan(dir, {
      rules: { folders: { kind: 'replace', steps: [{ find: '^Folder$', replace: '', regex: true }] } },
      scope: 'folders',
    });
    check(
      'the scan agrees: matched, no change',
      emptyOutScan.every((i) => i.matched && i.newName === i.oldName),
      true,
    );

    const bad = Renamer.previewInference({ kind: 'pattern', pattern: '(?<base>' }, items);
    check('a broken regex is an error, not a crash', !!bad.error, true);
    check('a broken regex reports zero counts', bad.matched, 0);

    const malformed = Renamer.previewInference(
      { kind: 'replace', steps: [{ kind: 'strip', characters: 1, replace: '' } as never] },
      items,
    );
    check('a malformed step is an error result', !!malformed.error, true);
    check('a malformed step does not throw or count', malformed.matched, 0);

    const empty = Renamer.previewInference({ kind: 'replace', steps: [] }, items);
    check('an empty rule is an error', empty.error, 'The rule is empty.');
  }

  console.log('\n=== 34. relaxed inference still verifies every example ===');
  {
    // A sequence whose numbers change by more than padding must NOT be
    // proposed: relaxation widens the search, never the correctness bar.
    const result = Renamer.inferRule(
      [
        { current: 'Ep1 X', desired: 'Episode 5 Y' },
        { current: 'Ep2 X', desired: 'Episode 9 Y' },
      ],
      'replace',
      true,
    );
    check('renumbering is refused, not guessed', result.ok, false);
  }

  console.log('\n=== 35. copying steps retires the old evidence ===');
  {
    const state = initialRuleState();
    const evidence = { score: 0.9, examples: 3, level: 'high' as const };
    const previewState = { total: 5, matched: 2, unchanged: 1, samples: [] };
    const withEvidence = {
      ...state,
      active: 'files' as const,
      files: {
        ...state.files,
        steps: [{ find: 'a', replace: 'b', regex: false }],
        inferConfidence: evidence,
      },
      folders: {
        ...state.folders,
        inferConfidence: evidence,
        inferPreview: previewState,
      },
    };
    const copied = copyStepsToSlot(withEvidence, 'folders');
    check('the steps really copied', copied.folders.steps.length, 1);
    check('the target confidence is retired', copied.folders.inferConfidence, null);
    check('the target preview is retired', copied.folders.inferPreview, null);
    check('the source evidence is untouched', copied.files.inferConfidence, evidence);
  }

  console.log('\n=== 36. the command palette ranks real commands ===');
  {
    // A subsequence is the minimum bar: "rs" must find "Rescan".
    check('a subsequence matches', fuzzyScore('rs', 'Rescan') !== null, true);
    check('a non-subsequence does not', fuzzyScore('zz', 'Rescan'), null);
    check('an empty query matches everything', fuzzyScore('', 'Rescan'), 0);
    check(
      'a prefix beats a scatter',
      (fuzzyScore('rescan', 'Rescan') ?? 0) > (fuzzyScore('rescan', 'Reapply preset: scan') ?? 0),
      true,
    );

    const ran: string[] = [];
    const commands: Command[] = [
      { id: 'rescan', label: 'Rescan', run: () => ran.push('rescan') },
      { id: 'apply', label: 'Rename selected', run: () => ran.push('apply') },
      { id: 'theme', label: 'Theme: Paper', keywords: 'dark light', run: () => ran.push('theme') },
      { id: 'off', label: 'Clear selection', disabled: true, run: () => ran.push('off') },
    ];
    const ranked = rankCommands(commands, 'resca');
    check('the palette lists only matches', ranked.map((c) => c.id), ['rescan']);
    check('a looser query still ranks the tighter label first', rankCommands(commands, 'res')[0]?.id, 'rescan');
    check('keywords find a command', rankCommands(commands, 'dark').map((c) => c.id), ['theme']);
    check('an empty query lists all, label order', rankCommands(commands, '').length, 4);
  }

  console.log('\n=== 37. a preset suggestion is evidence, not a guess ===');
  {
    const items = [
      { oldPath: 'C:\\lib\\a_000001.mkv', newPath: '', oldName: 'a_000001.mkv', newName: '', type: 'file', depth: 1, status: 'PENDING', matched: true },
      { oldPath: 'C:\\lib\\b_000002.mkv', newPath: '', oldName: 'b_000002.mkv', newName: '', type: 'file', depth: 1, status: 'PENDING', matched: true },
      { oldPath: 'C:\\lib\\notes.txt', newPath: '', oldName: 'notes.txt', newName: '', type: 'file', depth: 1, status: 'PENDING', matched: false },
    ] as never[];
    const preset = (id: string, pattern: string) => ({
      id,
      name: id,
      rule: {
        files: { mode: 'pattern', pattern },
        folders: { mode: 'pattern', pattern: '' },
      },
    });
    const suggestions = Renamer.suggestPresets(
      [preset('fits', '^(?<base>.+)_[0-9]{6}$'), preset('noise', '^zzz$'), preset('broken', '^(')] as never[],
      items,
    );
    check('a fitting preset is suggested', suggestions.map((s) => s.presetId), ['fits', 'noise']);
    check('its evidence counts matches', suggestions[0]?.matched, 2);
    check('against every name the rule saw', suggestions[0]?.total, 3);
    check('an unusable preset is skipped', suggestions.some((s) => s.presetId === 'broken'), false);
  }

  console.log('\n=== 38. a multi-root preview keeps every root honest ===');
  {
    const roots = ['C:\\One', 'C:\\Two'];
    const make = (oldPath: string, newName: string) =>
      ({ oldPath, newPath: '', oldName: oldPath.split('\\').pop(), newName, type: 'file', depth: 1, status: 'PENDING', matched: true }) as never;
    const a = make('C:\\One\\x_1.txt', 'x.txt');
    const b = make('C:\\Two\\x_1.txt', 'y.txt');
    const items = [a, b];

    check('each item resolves to its own root', [rootOf(a, roots), rootOf(b, roots)], roots);

    const tree = buildTree(roots, items);
    check('the forest has one entry per root', tree.length, 2);
    check('the entries carry the roots', tree.map((node) => node.root), roots);

    const rowA = { node: tree[0].children[0], chain: [tree[0], tree[0].children[0]], ancestors: [] } as never;
    check('the old path is the node key', oldPathOf(rowA, roots[0]), 'C:\\One\\x_1.txt');
    check('the new path uses the right root', newPathOf(rowA, roots[0]), 'C:\\One\\x.txt');

    check('parent labels name the root at the top', parentLabelFor(a, roots), 'One');
    check('nested parents stay relative', parentLabelFor(make('C:\\One\\sub\\x_1.txt', 'x.txt'), roots), 'sub');

    const plan = { blocked: new Set<string>(), conflicts: new Map(), collisions: new Set() } as unknown as Plan;
    const groups = buildGroups(items, roots, plan);
    check('status and folder groups exist', groups.map((g) => g.id), ['status-ready', 'folder:One', 'folder:Two']);
    check('a group carries only ready targets', groups[0].targets.length, 2);
  }

  console.log('\n=== 39. a run recipe is sanitized at the trust boundary ===');
  {
    const good = sanitizeRunRecipe({
      version: 1,
      rootPath: 'C:\\lib',
      scope: 'files',
      depthLevel: 3,
      depthMode: 'only',
      rule: { files: { mode: 'pattern', pattern: '^(?<base>.+)_[0-9a-f]{6}$' }, folders: { mode: 'pattern', pattern: '' } },
    });
    check('a valid recipe survives', good?.rootPath, 'C:\\lib');
    check('its scope survives', good?.scope, 'files');
    check('its depth survives', good?.depthLevel, 3);

    check('a relative root is refused', sanitizeRunRecipe({ rootPath: 'lib' }), null);
    check('a non-object is refused', sanitizeRunRecipe('recipe'), null);
    check('null is refused', sanitizeRunRecipe(null), null);

    const junk = sanitizeRunRecipe({ rootPath: 'C:\\lib', scope: 'everything', depthLevel: 999, depthMode: 'sideways', rule: 'nope' });
    check('junk scope falls back, not throws', junk?.scope, 'folders');
    check('junk depth falls back to 1', junk?.depthLevel, 1);
    check('junk depth mode falls back', junk?.depthMode, 'from');
    check('a junk rule sanitizes to the default rule', junk?.rule.files.mode, 'smart');
  }

  console.log('\n=== 40. one containment rule on both sides of the bridge ===');
  {
    check('a child is inside', isInsidePath('C:\\lib', 'C:\\lib\\sub\\x.txt'), true);
    check('the root itself is not inside', isInsidePath('C:\\lib', 'C:\\lib'), false);
    check('a sibling is not inside', isInsidePath('C:\\lib', 'C:\\libx\\x.txt'), false);
    check('a parent is not inside', isInsidePath('C:\\lib\\sub', 'C:\\lib\\x.txt'), false);
    check('an escape is not inside', isInsidePath('C:\\lib', 'C:\\other\\x.txt'), false);
    check('case does not decide', isInsidePath('C:\\Lib', 'c:\\lib\\x.txt'), true);
    check('forward slashes normalize', isInsidePath('C:/lib', 'C:\\lib\\x.txt'), true);
    check('a trailing slash on the root is trimmed', isInsidePath('C:\\lib\\', 'C:\\lib\\x.txt'), true);
  }

  console.log('\n=== 41. main refuses oversized patterns outright ===');
  {
    const longPattern = `^(?<base>${'a'.repeat(1200)})$`;
    let message = '';
    try {
      await Renamer.scan('C:\\nowhere', { pattern: longPattern });
    } catch (cause) {
      message = cause instanceof Error ? cause.message : String(cause);
    }
    check('the refusal names the limit', message.includes('too long'), true);
  }

  console.log(`\n${failures === 0 ? 'ALL TESTS PASSED' : `${failures} TEST(S) FAILED`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
