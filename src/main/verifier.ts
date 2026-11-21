import { promises as fs, createReadStream } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type {
  ItemType,
  VerificationLevel,
  VerificationReport,
} from '../shared/types';

interface EntryState {
  /** Path relative to the renamed item. Empty string for the item itself. */
  relativePath: string;
  size: number;
  /** Only populated for 'deep'. */
  md5?: string;
}

export interface ItemSnapshot {
  entries: Map<string, EntryState>;
  totalBytes: number;
}

function md5File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('md5');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/**
 * Proves that a rename moved bytes without changing them.
 *
 * Snapshots are keyed by path *relative to the renamed item*, so the same keys
 * exist before and after the item's own name changes.
 */
export class Verifier {
  static async snapshot(
    targetPath: string,
    type: ItemType,
    level: VerificationLevel,
  ): Promise<ItemSnapshot> {
    const entries = new Map<string, EntryState>();
    let totalBytes = 0;

    const addFile = async (filePath: string, relativePath: string): Promise<void> => {
      const stat = await fs.stat(filePath);
      entries.set(relativePath, {
        relativePath,
        size: stat.size,
        md5: level === 'deep' ? await md5File(filePath) : undefined,
      });
      totalBytes += stat.size;
    };

    if (type === 'file') {
      await addFile(targetPath, '');
      return { entries, totalBytes };
    }

    // Explicit stack, not recursion: folder trees can be very deep, and this
    // also lets us skip symlinks/junctions instead of following them.
    const stack: Array<{ dir: string; prefix: string }> = [{ dir: targetPath, prefix: '' }];

    while (stack.length > 0) {
      const { dir, prefix } = stack.pop()!;

      let items;
      try {
        items = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of items) {
        const fullPath = path.join(dir, entry.name);
        const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;

        const stat = await fs.lstat(fullPath);
        if (stat.isSymbolicLink()) continue;

        if (stat.isDirectory()) {
          stack.push({ dir: fullPath, prefix: relativePath });
        } else if (stat.isFile()) {
          await addFile(fullPath, relativePath);
        }
      }
    }

    return { entries, totalBytes };
  }

  /**
   * Returns a list of human-readable problems; empty means verified.
   *
   * `ignoreRelativePrefixes` skips subtrees that were themselves renamed: their
   * keys necessarily changed, and they are verified as their own items.
   */
  static async verify(
    newPath: string,
    type: ItemType,
    before: ItemSnapshot,
    level: VerificationLevel,
    ignoreRelativePrefixes: string[] = [],
  ): Promise<string[]> {
    const problems: string[] = [];

    const after = await this.snapshot(newPath, type, level);

    const ignored = (key: string): boolean =>
      ignoreRelativePrefixes.some((prefix) => {
        const candidate = key.toLowerCase();
        const wanted = prefix.toLowerCase();
        return candidate === wanted || candidate.startsWith(`${wanted}/`);
      });

    for (const [key, was] of before.entries) {
      if (ignored(key)) continue;

      const now = after.entries.get(key);
      if (!now) {
        problems.push(`missing: ${key || path.basename(newPath)}`);
        continue;
      }
      if (now.size !== was.size) {
        problems.push(`size changed: ${key || path.basename(newPath)} (${was.size} -> ${now.size} bytes)`);
        continue;
      }
      if (level === 'deep' && was.md5 !== now.md5) {
        problems.push(`content changed: ${key || path.basename(newPath)}`);
      }
    }

    return problems;
  }

  static report(
    level: VerificationLevel,
    checked: number,
    problems: string[],
  ): VerificationReport {
    return { level, checked, problems, ok: problems.length === 0 };
  }
}
