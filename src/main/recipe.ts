import { isAbsolute } from 'path';
import type { ItemScope, RunRecipe } from '../shared/types';
import { sanitizeRule } from '../shared/settings.ts';

const SCOPES: ReadonlySet<string> = new Set(['files', 'folders', 'both']);
const DEPTH_MODES: ReadonlySet<string> = new Set(['from', 'only']);

/**
 * Feature 62: turns anything a renderer (or a hand-edited sidecar) claims is a
 * run recipe into a valid one, or null.
 *
 * Lives in its own module, free of Electron, so the engine tests can grade the
 * trust boundary directly. The rule goes through the same sanitizer settings
 * use, so a malformed payload can at worst drop the recipe, never corrupt the
 * journal folder.
 */
export function sanitizeRunRecipe(raw: unknown): RunRecipe | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const rootPath = typeof record.rootPath === 'string' ? record.rootPath : '';
  if (!rootPath || !isAbsolute(rootPath)) return null;
  const scope = SCOPES.has(String(record.scope)) ? (record.scope as ItemScope) : 'folders';
  const depthMode = DEPTH_MODES.has(String(record.depthMode))
    ? (record.depthMode as RunRecipe['depthMode'])
    : 'from';
  const level = Number(record.depthLevel);
  return {
    version: 1,
    rootPath,
    scope,
    depthLevel: Number.isInteger(level) && level >= 1 && level <= 64 ? level : 1,
    depthMode,
    rule: sanitizeRule(record.rule),
  };
}
