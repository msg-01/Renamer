/**
 * Durable settings file: load, sanitize, save atomically.
 *
 * Deliberately free of Electron imports so the engine tests can exercise it
 * against a real temporary directory. `main/index.ts` supplies the user-data
 * path; nothing else knows where settings live.
 *
 * Writes are serialized and atomic: the new document is written to a temp file
 * in the same directory and renamed over the old one. A crash mid-write can
 * therefore lose the newest change but can never leave a half-written file
 * that the next launch would fail to parse.
 */
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  defaultSettings,
  sanitizeSettings,
  type AppSettings,
} from '../shared/settings.ts';

export interface SettingsStore {
  /** Never rejects: a missing, unreadable, or corrupt file yields defaults. */
  load(): Promise<AppSettings>;
  /** Sanitizes, then resolves with exactly what was written. */
  save(settings: unknown): Promise<AppSettings>;
  /** Resolves when every queued write has hit the disk. */
  flush(): Promise<void>;
  readonly filePath: string;
}

export function createSettingsStore(filePath: string): SettingsStore {
  let cache: AppSettings | null = null;
  let queue: Promise<void> = Promise.resolve();

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const read = async (): Promise<AppSettings> => {
    if (cache) return cache;

    let text: string;
    try {
      text = await fs.readFile(filePath, 'utf8');
    } catch {
      // No file yet (first launch) or unreadable: start from defaults.
      cache = defaultSettings();
      return cache;
    }

    try {
      cache = sanitizeSettings(JSON.parse(text));
    } catch {
      // Keep the unreadable document for inspection instead of silently
      // overwriting it, then start clean so the app still opens.
      const backup = `${filePath}.corrupt-${Date.now()}.json`;
      await fs.rename(filePath, backup).catch(() => undefined);
      cache = defaultSettings();
    }
    return cache;
  };

  const write = async (raw: unknown): Promise<AppSettings> => {
    const clean = sanitizeSettings(raw);
    const dir = dirname(filePath);
    await fs.mkdir(dir, { recursive: true });

    const temp = join(dir, `.${basename(filePath)}.${process.pid}.tmp`);
    await fs.writeFile(temp, `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
    // Same volume, so this is an atomic replace (MoveFileEx on Windows).
    await fs.rename(temp, filePath);

    cache = clean;
    return clean;
  };

  return {
    filePath,
    load: () => enqueue(read),
    save: (settings) => enqueue(() => write(settings)),
    flush: () => queue,
  };
}
