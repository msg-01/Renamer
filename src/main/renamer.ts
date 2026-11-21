import { promises as fs } from 'fs';
import path from 'path';
import type {
  RenameItem,
  RenameResult,
  SmartRuleRequest,
  ItemScope,
} from '../shared/types';

/** Characters Windows forbids in a file or folder name. */
const ILLEGAL_NAME = /[<>:"/\\|?*\u0000-\u001F]/;

/** Names Windows reserves and cannot create. */
const RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

/** The downloader's hash suffix: `Chapter 1_bb5ec6`. */
const HASH_SUFFIX = /^(?<base>.+)_[0-9a-f]{6}$/i;

interface PatternHit {
  base: string;
  /** True when the pattern matched the name without its extension. */
  viaStem: boolean;
}

/** Splits `photo.jpg` into `{ stem: 'photo', ext: '.jpg' }`. */
function splitExt(name: string): { stem: string; ext: string } {
  const ext = path.extname(name);
  return ext ? { stem: name.slice(0, -ext.length), ext } : { stem: name, ext: '' };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Given the renames that succeeded (old path -> new name), returns where a
 * path now lives.
 *
 * Needed because renaming a parent moves its children: after
 * `Series 1_aaaaaa` becomes `Series 1`, the journal's old path for the child
 * `...\Series 1_aaaaaa\Chapter 1_bbbbbb` is stale. Resolving the ancestor
 * chain gives the real current location, which is what undo must target.
 */
function resolveRenamedPath(target: string, renamed: Map<string, string>): string {
  const newName = renamed.get(target.toLowerCase());
  if (newName === undefined) return target;
  return path.join(resolveRenamedPath(path.dirname(target), renamed), newName);
}

interface Affix {
  prefix: string;
  suffix: string;
}

/**
 * Every way `desired` can be carved out of `current`: the text before it and
 * the text after it.
 *
 * Affixes must sit *outside* the desired name. Taking the plain common prefix
 * and suffix of the inputs is wrong: `[Alpha]` and `[Beta]` share the trailing
 * "a]", which would cut a letter off the base name.
 */
function affixCandidates(current: string, desired: string): Affix[] {
  const out: Affix[] = [];
  for (let i = current.indexOf(desired); i !== -1; i = current.indexOf(desired, i + 1)) {
    out.push({
      prefix: current.slice(0, i),
      suffix: current.slice(i + desired.length),
    });
  }
  return out;
}

export class Renamer {
  /**
   * Recursively scans a directory for files and/or folders.
   *
   * Scope controls which items are *candidates for renaming*; directories are
   * always traversed so files in subfolders are still reachable.
   *
   * Every in-scope item is returned. Items the pattern did not match come back
   * with `matched: false` and are left at their current name - the caller
   * decides whether to bucket or inline them. Dropping them here would make
   * "Needs Attention" impossible to build.
   *
   * Junctions / symlinks are never entered or renamed - this prevents infinite
   * loops (e.g. C:\Documents and Settings) and accidental cross-volume edits.
   */
  static async scan(
    root: string,
    options: { pattern?: string; scope: ItemScope },
  ): Promise<RenameItem[]> {
    const items: RenameItem[] = [];
    const stack: string[] = [root];
    const regex = options.pattern ? new RegExp(options.pattern) : null;

    while (stack.length > 0) {
      const current = stack.pop()!;

      let entries;
      try {
        entries = await fs.readdir(current, { withFileTypes: true });
      } catch (err) {
        // Access denied / path too long: skip this folder, keep going.
        console.warn(`Cannot read ${current}: ${(err as Error).message}`);
        continue;
      }

      for (const entry of entries) {
        const fullPath = path.join(current, entry.name);

        // Never touch the recycle bin, system metadata, or our own journal.
        if (
          entry.name === '$RECYCLE.BIN' ||
          entry.name === 'System Volume Information' ||
          entry.name === '_rename_logs'
        ) {
          continue;
        }

        let stats;
        try {
          stats = await fs.lstat(fullPath);
        } catch {
          continue;
        }
        if (stats.isSymbolicLink()) continue;

        const isDir = entry.isDirectory();
        const type = isDir ? 'directory' : 'file';

        // Directories are always traversed, even in 'files' mode.
        if (isDir) stack.push(fullPath);

        const inScope = isDir ? options.scope !== 'files' : options.scope !== 'folders';
        if (!inScope) continue;

        // No pattern: list everything at its current name for manual editing.
        if (!regex) {
          items.push({
            oldPath: fullPath,
            oldName: entry.name,
            newName: entry.name,
            type,
            status: 'PENDING',
            matched: true,
          });
          continue;
        }

        const hit = this.matchName(entry.name, !isDir, regex);

        // Outlier: keep it, mark it, never rename it unattended.
        if (!hit) {
          items.push({
            oldPath: fullPath,
            oldName: entry.name,
            newName: entry.name,
            type,
            status: 'SKIPPED',
            matched: false,
            error: 'Does not match the rule',
          });
          continue;
        }

        const ext = isDir ? '' : path.extname(entry.name);
        const newName = hit.viaStem ? hit.base + ext : hit.base;

        // Matched, but the rule produces no change: nothing to do.
        if (!newName || newName === entry.name) {
          items.push({
            oldPath: fullPath,
            oldName: entry.name,
            newName: entry.name,
            type,
            status: 'SKIPPED',
            matched: true,
            error: 'Rule produces no change',
          });
          continue;
        }

        if (ILLEGAL_NAME.test(newName)) {
          items.push({
            oldPath: fullPath,
            oldName: entry.name,
            newName,
            type,
            status: 'FAILED',
            matched: true,
            error: 'Resulting name contains characters Windows forbids',
          });
          continue;
        }

        if (RESERVED_NAMES.has(splitExt(newName).stem.toUpperCase())) {
          items.push({
            oldPath: fullPath,
            oldName: entry.name,
            newName,
            type,
            status: 'FAILED',
            matched: true,
            error: 'Resulting name is reserved by Windows',
          });
          continue;
        }

        items.push({
          oldPath: fullPath,
          oldName: entry.name,
          newName,
          type,
          status: 'PENDING',
          matched: true,
        });
      }
    }

    return items;
  }

  /**
   * Tests a name against the pattern.
   * Files are tried twice: once as-is, then without their extension, so a
   * pattern written for folder names also works on "photo_abc123.jpg".
   */
  private static matchName(name: string, isFile: boolean, regex: RegExp): PatternHit | null {
    // Never let a global/sticky regex keep state between calls.
    regex.lastIndex = 0;
    const full = regex.exec(name);
    if (full?.groups?.base) {
      return { base: full.groups.base.trim(), viaStem: false };
    }

    if (isFile) {
      const { stem, ext } = splitExt(name);
      if (ext) {
        const m = regex.exec(stem);
        if (m?.groups?.base) {
          return { base: m.groups.base.trim(), viaStem: true };
        }
      }
    }

    return null;
  }

  /**
   * Derives a regex pattern from a single "current -> desired" example.
   * Extensions are ignored during comparison so files behave like folders.
   *
   * Returns null when the example is ambiguous and the user must provide more.
   */
  static generateSmartRule(request: SmartRuleRequest): string | null {
    const { current, desired } = request;
    if (!current || !desired) return null;

    const currentStem = splitExt(current).stem;
    const desiredStem = splitExt(desired).stem;

    if (!currentStem || !desiredStem) return null;
    if (currentStem === desiredStem) return null;

    // 1. Downloader hash suffix:  Chapter 1_bb5ec6  ->  Chapter 1
    const hash = HASH_SUFFIX.exec(currentStem);
    if (hash && hash.groups?.base === desiredStem) {
      return '^(?<base>.+)_[0-9a-f]{6}$';
    }

    // 2. Numeric prefix:  01 - Title  ->  Title
    const prefix = /^(\d+[_.\s-]+)(.*)$/.exec(currentStem);
    if (prefix && prefix[2] === desiredStem) {
      return '^(?:\\d+[_.\\s-]+)(?<base>.+)$';
    }

    // 3. Whole-string replacement:  the desired name appears verbatim in the
    //    current name, so keep the surrounding remainder fixed.
    const idx = currentStem.indexOf(desiredStem);
    if (idx >= 0) {
      const before = currentStem.slice(0, idx);
      const after = currentStem.slice(idx + desiredStem.length);
      return `^${escapeRegex(before)}(?<base>${escapeRegex(desiredStem)})${escapeRegex(after)}$`;
    }

    return null;
  }

  /**
   * Derives a rule that satisfies *every* example at once.
   *
   * This is what backs the "that's ambiguous - give me 3 examples" flow: one
   * example may be explainable in several ways, but three rarely are.
   * Returns null if no single pattern explains all of them.
   */
  static generateSmartRuleFromExamples(examples: SmartRuleRequest[]): string | null {
    const valid = examples.filter((e) => e?.current && e?.desired);
    if (valid.length === 0) return null;
    if (valid.length === 1) return this.generateSmartRule(valid[0]);

    const pairs = valid.map((e) => ({
      current: splitExt(e.current).stem,
      desired: splitExt(e.desired).stem,
    }));

    if (pairs.some((p) => !p.current || !p.desired)) return null;

    // Try the named strategies first: they produce readable, stable rules.
    const candidates: Array<{ pattern: string; test: (s: string, d: string) => boolean }> = [
      {
        pattern: '^(?<base>.+)_[0-9a-f]{6}$',
        test: (s, d) => {
          const m = HASH_SUFFIX.exec(s);
          return !!m && m.groups?.base === d;
        },
      },
      {
        pattern: '^(?:\\d+[_.\\s-]+)(?<base>.+)$',
        test: (s, d) => {
          const m = /^(\d+[_.\s-]+)(.*)$/.exec(s);
          return !!m && m[2] === d;
        },
      },
    ];

    for (const candidate of candidates) {
      if (pairs.every((p) => candidate.test(p.current, p.desired))) {
        return candidate.pattern;
      }
    }

    // General fallback: a literal prefix and suffix around the desired name.
    // Keep only affixes that hold for every example, then take the most
    // specific one (longest literal text).
    let shared = affixCandidates(pairs[0].current, pairs[0].desired);

    for (let k = 1; k < pairs.length && shared.length > 0; k++) {
      const next = affixCandidates(pairs[k].current, pairs[k].desired);
      shared = shared.filter((a) =>
        next.some((b) => b.prefix === a.prefix && b.suffix === a.suffix),
      );
    }

    if (shared.length === 0) return null;

    const best = shared.reduce((a, b) =>
      b.prefix.length + b.suffix.length > a.prefix.length + a.suffix.length ? b : a,
    );

    // Nothing literal to anchor on: the rule would just be "anything".
    if (!best.prefix && !best.suffix) return null;

    const suffixPart = best.suffix ? escapeRegex(best.suffix) : '';
    return `^${escapeRegex(best.prefix)}(?<base>.+?)${suffixPart}$`;
  }

  /**
   * Detects duplicate target names within the same parent.
   * Case-insensitive, because NTFS is.
   */
  static checkCollisions(items: RenameItem[]): {
    collisions: RenameItem[];
    existing: RenameItem[];
  } {
    const seen = new Map<string, string>();
    const collisions: RenameItem[] = [];

    for (const item of items) {
      if (item.status !== 'PENDING' || !item.matched) continue;

      const parent = path.dirname(item.oldPath);
      const key = `${parent.toLowerCase()}|${item.newName.toLowerCase()}`;

      if (seen.has(key)) {
        collisions.push(item);
      } else {
        seen.set(key, item.oldPath);
      }
    }

    return { collisions, existing: [] };
  }

  /**
   * Finds items whose target path already exists on disk and is not itself
   * being renamed away in this same batch. This is the "pre-existing target
   * check" - it must run before the user is told a run is safe.
   */
  static async findExistingTargets(items: RenameItem[]): Promise<RenameItem[]> {
    const vacating = new Set(
      items
        .filter((i) => i.status === 'PENDING' && i.matched)
        .map((i) => i.oldPath.toLowerCase()),
    );

    const hits: RenameItem[] = [];

    for (const item of items) {
      if (item.status !== 'PENDING' || !item.matched) continue;

      const parent = path.dirname(item.oldPath);
      const target = path.join(parent, item.newName);
      if (target.toLowerCase() === item.oldPath.toLowerCase()) continue;
      if (vacating.has(target.toLowerCase())) continue;

      const exists = await fs.lstat(target).then(() => true).catch(() => false);
      if (exists) hits.push(item);
    }

    return hits;
  }

  /**
   * Applies renames deepest-first so that renaming a parent folder never
   * invalidates a child's recorded path.
   */
  static async applyRenames(
    items: RenameItem[],
    rootPath: string,
    verification: string,
  ): Promise<Omit<RenameResult, 'verification'>> {
    void verification;
    const outcome = await this.performRenames(items);
    const { logPath, undoPath } = await this.writeJournal(outcome.results, rootPath);

    return {
      success: outcome.failed === 0,
      renamedCount: outcome.ok,
      failedCount: outcome.failed,
      skippedCount: outcome.skipped,
      logPath,
      undoPath,
    };
  }

  /**
   * Reverts one journal: every row that succeeded is renamed back.
   * Runs deepest-first for the same reason apply does.
   */
  static async revertJournal(logPath: string): Promise<RenameResult> {
    const rows = await this.readJournal(logPath);
    const succeeded = rows.filter((r) => r.status === 'OK');

    // old path -> new name, for every row that actually moved.
    const renamed = new Map<string, string>();
    for (const row of succeeded) {
      renamed.set(row.oldPath.toLowerCase(), row.newName);
    }

    const reversed: RenameItem[] = succeeded.map((r) => ({
      // Where the item actually is now — its ancestors may have moved too.
      oldPath: resolveRenamedPath(r.oldPath, renamed),
      oldName: r.newName,
      newName: r.oldName,
      type: r.type,
      status: 'PENDING',
      matched: true,
    }));

    const outcome = await this.performRenames(reversed);
    const logDir = path.dirname(logPath);
    const { logPath: revertLog } = await this.writeJournal(
      outcome.results,
      path.dirname(logDir),
      'reverts',
    );

    return {
      success: outcome.failed === 0,
      renamedCount: outcome.ok,
      failedCount: outcome.failed,
      skippedCount: outcome.skipped,
      logPath: revertLog,
    };
  }

  /** The rename loop itself: no journalling, so apply and revert can share it. */
  private static async performRenames(items: RenameItem[]): Promise<{
    results: RenameItem[];
    ok: number;
    failed: number;
    skipped: number;
  }> {
    const sorted = [...items]
      .filter((i) => i.status === 'PENDING' && i.matched && i.newName !== i.oldName)
      .sort((a, b) => b.oldPath.length - a.oldPath.length);

    const results: RenameItem[] = [];
    let ok = 0;
    let fail = 0;
    let skipped = items.length - sorted.length;

    for (const item of sorted) {
      const parent = path.dirname(item.oldPath);
      const targetPath = path.join(parent, item.newName);

      try {
        // Re-check immediately before renaming: nothing changed underneath us?
        const current = await fs.lstat(item.oldPath);
        if (current.isSymbolicLink()) {
          results.push({ ...item, status: 'SKIPPED', error: 'Became a symlink' });
          skipped++;
          continue;
        }

        // Only case changes are allowed to match an existing entry (NTFS).
        const caseOnly = targetPath.toLowerCase() === item.oldPath.toLowerCase();
        if (!caseOnly) {
          const exists = await fs.lstat(targetPath).then(() => true).catch(() => false);
          if (exists) {
            results.push({ ...item, status: 'SKIPPED', error: 'Target already exists' });
            skipped++;
            continue;
          }
        }

        // Two-step case-only rename: Windows won't rename `Foo` -> `FOO` in
        // one hop on some filesystems.
        if (caseOnly) {
          const temp = path.join(parent, `~renamer-${Date.now()}-${ok}`);
          await fs.rename(item.oldPath, temp);
          await fs.rename(temp, targetPath);
        } else {
          await fs.rename(item.oldPath, targetPath);
        }

        results.push({ ...item, status: 'OK' });
        ok++;
      } catch (err) {
        results.push({ ...item, status: 'FAILED', error: (err as Error).message });
        fail++;
      }
    }

    return { results, ok, failed: fail, skipped };
  }

  private static async writeJournal(
    results: RenameItem[],
    rootPath: string,
    prefix = 'renames',
  ): Promise<{ logPath: string; undoPath: string }> {
    const logDir = path.join(rootPath, '_rename_logs');
    await fs.mkdir(logDir, { recursive: true });

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logPath = path.join(logDir, `${prefix}-${stamp}.csv`);
    const undoPath = path.join(logDir, `undo-${stamp}.ps1`);

    const header =
      'Timestamp,Status,Type,Parent,OldName,NewName,OldFullPath,NewFullPath,Error\n';

    // Where each row ended up, accounting for renamed ancestors.
    const moved = new Map<string, string>();
    for (const row of results) {
      if (row.status === 'OK') moved.set(row.oldPath.toLowerCase(), row.newName);
    }

    const rows = results
      .map((r) => {
        const parent = path.dirname(r.oldPath);
        return [
          new Date().toISOString(),
          r.status,
          r.type,
          parent,
          r.oldName,
          r.newName,
          r.oldPath,
          resolveRenamedPath(r.oldPath, moved),
          r.error ?? '',
        ]
          .map((v) => `"${String(v).replace(/"/g, '""')}"`)
          .join(',');
      })
      .join('\n');

    await fs.writeFile(logPath, `${header}${rows}\n`, 'utf8');

    const psCsv = logPath.replace(/\\/g, '\\\\').replace(/'/g, "''");
    const undoContent = `# Auto-generated undo script - reverts one Renamer run.
# Deepest paths are restored first so parents still exist.
$csv = '${psCsv}'
if (-not (Test-Path -LiteralPath $csv)) { throw "Log not found: $csv" }
$rows = Import-Csv -LiteralPath $csv | Where-Object { $_.Status -eq 'OK' }
Write-Host "Rows to revert: $($rows.Count)"
# Longest paths first = children before their parents.
$rows = $rows | Sort-Object { $_.NewFullPath.Length } -Descending
$done = 0
$failed = 0
foreach ($r in $rows) {
    if (-not (Test-Path -LiteralPath $r.NewFullPath)) {
        Write-Host "  MISSING  $($r.NewFullPath)"; $failed++; continue
    }
    if (Test-Path -LiteralPath $r.OldFullPath) {
        Write-Host "  CONFLICT $($r.OldFullPath) already exists"; $failed++; continue
    }
    try {
        Rename-Item -LiteralPath $r.NewFullPath -NewName $r.OldName -ErrorAction Stop
        Write-Host "  reverted $($r.NewName) -> $($r.OldName)"
        $done++
    } catch {
        Write-Host "  FAILED   $($r.NewFullPath): $($_.Exception.Message)"
        $failed++
    }
}
Write-Host "Reverted $done, failed $failed."`;
    await fs.writeFile(undoPath, undoContent, 'utf8');

    return { logPath, undoPath };
  }

  /** Parses a Renamer CSV journal back into items (used by the Undo browser). */
  static async readJournal(csvPath: string): Promise<RenameItem[]> {
    const text = await fs.readFile(csvPath, 'utf8');
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) return [];

    const parseLine = (line: string): string[] => {
      const out: string[] = [];
      let field = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQuotes) {
          if (ch === '"' && line[i + 1] === '"') {
            field += '"';
            i++;
          } else if (ch === '"') {
            inQuotes = false;
          } else {
            field += ch;
          }
        } else if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          out.push(field);
          field = '';
        } else {
          field += ch;
        }
      }
      out.push(field);
      return out;
    };

    const rows = lines.slice(1).map(parseLine);

    return rows
      .filter((r) => r.length >= 8)
      .map((r) => ({
        oldPath: r[6],
        oldName: r[4],
        newName: r[5],
        type: r[2] === 'directory' ? ('directory' as const) : ('file' as const),
        status: (r[1] as RenameItem['status']) ?? 'PENDING',
        matched: true,
        error: r[8] || undefined,
      }));
  }
}
