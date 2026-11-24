/**
 * Recreates the two fixtures the bridge suite expects, so `npm run e2e` is
 * repeatable instead of depending on state left on disk.
 *
 * Prints the paths it used as JSON.
 */
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const sandbox = process.env.RENAMER_SANDBOX ?? path.join(os.tmpdir(), 'renamer-e2e');
const nested = process.env.RENAMER_NESTED ?? path.join(os.tmpdir(), 'renamer-e2e-nested');

await rm(sandbox, { recursive: true, force: true });
await rm(nested, { recursive: true, force: true });

// 7 items, 4 matched, 3 outliers: the shape the suite asserts on.
for (const dir of [
  'Chapter 1_bb5ec6',
  'Chapter 2_6ea5c9',
  'For Sale_ Fallen Lady',
  'Is This The Way that You Do It_',
]) {
  await mkdir(path.join(sandbox, dir), { recursive: true });
}
await writeFile(path.join(sandbox, 'photo_abc123.jpg'), 'jpg');
await writeFile(path.join(sandbox, 'Chapter 3_def456.png'), 'png');
await writeFile(path.join(sandbox, 'normal.txt'), 'plain');

// A parent and a child both rename, with an untouched folder between them.
const inner = path.join(nested, 'OUTER_a1b2c3', 'keep', 'INNER_d4e5f6');
await mkdir(inner, { recursive: true });
await writeFile(path.join(inner, 'inside.txt'), 'x');

console.log(JSON.stringify({ sandbox, nested }));
