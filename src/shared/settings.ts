/**
 * Persisted application settings.
 *
 * This module is pure: it defines the on-disk shape and a sanitizer that turns
 * anything (a hand-edited file, an older version, a corrupted write) into a
 * valid settings object. Main owns the file; the renderer owns the meaning of
 * the rule slots. Keeping the shape here means both agree on what is stored.
 */
import type {
  DepthMode,
  DepthSource,
  ItemScope,
  ReplaceStep,
  RuleSpec,
  RuleType,
  SmartRuleRequest,
  TypeRules,
} from './types';
import { MAX_PADDING, MAX_START, cleanSteps } from './replace.ts';

/** One rule slot as stored: no transient editor state (problems, notes). */
export interface SavedSlot {
  mode: 'smart' | 'regex' | 'replace';
  pattern: string;
  patternSource: 'default' | 'typed' | 'inferred';
  examples: SmartRuleRequest[];
  steps: ReplaceStep[];
  stepsSource: 'typed' | 'inferred';
}

export interface SavedRule {
  files: SavedSlot;
  folders: SavedSlot;
  sameRule: boolean;
  active: RuleType;
}

export interface Preset {
  id: string;
  name: string;
  createdAt: string;
  scope: ItemScope;
  rule: SavedRule;
}

export interface LastSession {
  rootPath: string;
  scope: ItemScope;
  depthLevel: number;
  depthMode: DepthMode;
  /** How the level was chosen, so a manual decision survives a restart. */
  depthSource: DepthSource;
  rule: SavedRule;
}

export interface AppSettings {
  version: 1;
  lastSession: LastSession | null;
  /** Most recent first, deduplicated, capped. */
  recentFolders: string[];
  presets: Preset[];
  /** Row height in the preview. Comfortable is the default. */
  density: 'comfortable' | 'compact';
  /**
   * Names the scan must never offer to rename. The built-in list (recycle bin,
   * system folders, the journal folder) is always on; these are the user's
   * additions. Matched case-insensitively, like the built-ins.
   */
  protectedNames: string[];
}

export const DEFAULT_RULE_PATTERN = '^(?<base>.+)_[0-9a-f]{6}$';

export function defaultSlot(): SavedSlot {
  return {
    mode: 'smart',
    pattern: DEFAULT_RULE_PATTERN,
    patternSource: 'default',
    examples: [{ current: '', desired: '' }],
    steps: [],
    stepsSource: 'typed',
  };
}

export function defaultRule(): SavedRule {
  return {
    files: defaultSlot(),
    folders: defaultSlot(),
    sameRule: true,
    active: 'files',
  };
}

export function defaultSettings(): AppSettings {
  return {
    version: 1,
    lastSession: null,
    recentFolders: [],
    presets: [],
    density: 'comfortable',
    protectedNames: [],
  };
}

const MODES = new Set(['smart', 'regex', 'replace']);
const SOURCES = new Set(['default', 'typed', 'inferred']);
const STEP_SOURCES = new Set(['typed', 'inferred']);
const SCOPES = new Set(['files', 'folders', 'both']);
const DEPTH_MODES = new Set(['from', 'only']);
const DEPTH_SOURCES = new Set(['auto', 'scan', 'example', 'manual', 'unclear']);
const RULE_TYPES = new Set(['files', 'folders']);

const MAX_EXAMPLES = 10;
const MAX_STEPS = 20;
const MAX_RECENT = 10;
const MAX_PRESETS = 50;
const MAX_PROTECTED = 100;
const MAX_NAME = 80;
const MAX_PATH = 1024;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asString = (value: unknown, max = MAX_PATH): string =>
  typeof value === 'string' ? value.slice(0, max) : '';

const asInt = (value: unknown, min: number, max: number, fallback: number): number => {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(max, Math.max(min, number));
};

function sanitizeExamples(raw: unknown): SmartRuleRequest[] {
  if (!Array.isArray(raw)) return [{ current: '', desired: '' }];
  const examples = raw
    .filter(isObject)
    .map((example) => ({
      current: asString(example.current, MAX_NAME * 4),
      desired: asString(example.desired, MAX_NAME * 4),
    }))
    .slice(0, MAX_EXAMPLES);
  return examples.length > 0 ? examples : [{ current: '', desired: '' }];
}

function sanitizeSteps(raw: unknown): ReplaceStep[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(isObject)
    .map((step): ReplaceStep => {
      if (step.kind === 'number') {
        return {
          kind: 'number',
          at: step.at === 'end' ? 'end' : 'start',
          padding: asInt(step.padding, 1, MAX_PADDING, 2),
          start: asInt(step.start, 0, MAX_START, 1),
          separator: asString(step.separator, MAX_NAME),
          ...(step.disabled === true ? { disabled: true } : {}),
        };
      }
      if (step.kind === 'case') {
        return {
          kind: 'case',
          find: asString(step.find, MAX_NAME * 4),
          regex: step.regex === true,
          mode: step.mode === 'upper' || step.mode === 'lower' ? step.mode : 'title',
          ...(step.disabled === true ? { disabled: true } : {}),
        };
      }
      if (step.kind === 'extension') {
        return {
          kind: 'extension',
          from: asString(step.from, MAX_NAME),
          to: asString(step.to, MAX_NAME),
          ...(step.disabled === true ? { disabled: true } : {}),
        };
      }
      if (step.kind === 'whitespace') {
        return {
          kind: 'whitespace',
          ...(step.disabled === true ? { disabled: true } : {}),
        };
      }
      if (step.kind === 'strip') {
        return {
          kind: 'strip',
          characters: asString(step.characters, MAX_NAME),
          replace: asString(step.replace, MAX_NAME),
          ...(step.disabled === true ? { disabled: true } : {}),
        };
      }
      if (step.kind === 'insert') {
        return {
          kind: 'insert',
          text: asString(step.text, MAX_NAME * 4),
          at: step.at === 'end' || step.at === 'after' ? step.at : 'start',
          position: asInt(step.position, 0, MAX_START, 0),
          ...(step.disabled === true ? { disabled: true } : {}),
        };
      }
      return {
        find: asString(step.find, MAX_NAME * 4),
        replace: asString(step.replace, MAX_NAME * 4),
        regex: step.regex === true,
        ...(step.disabled === true ? { disabled: true } : {}),
      };
    })
    .slice(0, MAX_STEPS);
}

function sanitizeSlot(raw: unknown, fallback: SavedSlot): SavedSlot {
  if (!isObject(raw)) return fallback;
  const mode = MODES.has(String(raw.mode)) ? (raw.mode as SavedSlot['mode']) : fallback.mode;
  const patternSource = SOURCES.has(String(raw.patternSource))
    ? (raw.patternSource as SavedSlot['patternSource'])
    : 'typed';
  const stepsSource = STEP_SOURCES.has(String(raw.stepsSource))
    ? (raw.stepsSource as SavedSlot['stepsSource'])
    : 'typed';
  return {
    mode,
    pattern: asString(raw.pattern, 500),
    patternSource,
    examples: sanitizeExamples(raw.examples),
    steps: sanitizeSteps(raw.steps),
    stepsSource,
  };
}

export function sanitizeRule(raw: unknown): SavedRule {
  const fallback = defaultRule();
  if (!isObject(raw)) return fallback;
  return {
    files: sanitizeSlot(raw.files, fallback.files),
    folders: sanitizeSlot(raw.folders, fallback.folders),
    sameRule: raw.sameRule !== false,
    active: RULE_TYPES.has(String(raw.active)) ? (raw.active as RuleType) : 'files',
  };
}

function sanitizeSession(raw: unknown): LastSession | null {
  if (!isObject(raw)) return null;
  const rootPath = asString(raw.rootPath);
  if (!rootPath) return null;
  const scope = SCOPES.has(String(raw.scope)) ? (raw.scope as ItemScope) : 'folders';
  const depthMode = DEPTH_MODES.has(String(raw.depthMode))
    ? (raw.depthMode as DepthMode)
    : 'from';
  const depthSource = DEPTH_SOURCES.has(String(raw.depthSource))
    ? (raw.depthSource as DepthSource)
    : 'manual';
  const level = Number(raw.depthLevel);
  return {
    rootPath,
    scope,
    depthLevel: Number.isInteger(level) && level >= 1 && level <= 64 ? level : 1,
    depthMode,
    depthSource,
    rule: sanitizeRule(raw.rule),
  };
}

function sanitizeRecent(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const value = asString(entry);
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= MAX_RECENT) break;
  }
  return out;
}

/**
 * The user's protected names, trimmed and deduplicated case-insensitively.
 * An entry that cannot be a Windows name is dropped: it could never match an
 * entry on disk, and keeping it would make the list look meaningful when it is
 * not.
 */
function sanitizeProtected(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const value = asString(entry, MAX_NAME).trim();
    if (!value || /[<>:"/\\|?*\u0000-\u001F]/.test(value)) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= MAX_PROTECTED) break;
  }
  return out;
}

function sanitizePresets(raw: unknown): Preset[] {
  if (!Array.isArray(raw)) return [];
  const out: Preset[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isObject(entry)) continue;
    const id = asString(entry.id, 64);
    const name = asString(entry.name, MAX_NAME).trim();
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name,
      createdAt: asString(entry.createdAt, 40),
      scope: SCOPES.has(String(entry.scope)) ? (entry.scope as ItemScope) : 'both',
      rule: sanitizeRule(entry.rule),
    });
    if (out.length >= MAX_PRESETS) break;
  }
  return out;
}

/** Turns any parsed JSON into valid settings. Never throws. */
export function sanitizeSettings(raw: unknown): AppSettings {
  if (!isObject(raw) || Number(raw.version) !== 1) return defaultSettings();
  return {
    version: 1,
    lastSession: sanitizeSession(raw.lastSession),
    recentFolders: sanitizeRecent(raw.recentFolders),
    presets: sanitizePresets(raw.presets),
    density: raw.density === 'compact' ? 'compact' : 'comfortable',
    protectedNames: sanitizeProtected(raw.protectedNames),
  };
}

/**
 * The rule one saved slot expresses, or undefined when it has none.
 *
 * This is the persisted-slot twin of the editor's `ruleSpecOf`: presets are
 * saved rules, so the engine must be able to evaluate them without dragging
 * editor-only state (problems, notes) into the question.
 */
export function savedSlotSpec(slot: SavedSlot): RuleSpec | undefined {
  if (slot.mode === 'replace') {
    const steps = cleanSteps(slot.steps);
    return steps.length > 0 ? { kind: 'replace', steps } : undefined;
  }
  const pattern = slot.pattern.trim();
  return pattern ? { kind: 'pattern', pattern } : undefined;
}

/** Both of a saved rule's per-type specs, either possibly absent. */
export function savedRuleSpecs(rule: SavedRule): TypeRules {
  return {
    files: savedSlotSpec(rule.files),
    folders: savedSlotSpec(rule.folders),
  };
}

/** Adds a folder to the front of the recent list, deduplicated and capped. */
export function withRecentFolder(settings: AppSettings, folder: string): AppSettings {
  const trimmed = folder.trim();
  if (!trimmed) return settings;
  const next = [trimmed, ...settings.recentFolders.filter((f) => f.toLowerCase() !== trimmed.toLowerCase())];
  return { ...settings, recentFolders: next.slice(0, MAX_RECENT) };
}
