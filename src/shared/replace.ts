/**
 * Replace rules: an ordered list of find → replace steps.
 *
 * This is the second rule language. A Pattern rule can only keep one
 * contiguous piece of a name; a Replace rule can rewrite it. Both end in the
 * same `newName`, so the preview, batch checks, journal and undo are unchanged.
 *
 * Safety rules, shared by the engine and the editor so they cannot disagree:
 * - a step must have find text;
 * - a regex step must compile;
 * - a regex step must not match the empty string (that would insert text
 *   between every character).
 */
import type {
  CaseMode,
  CaseStep,
  ExtensionStep,
  InsertStep,
  NumberingStep,
  ReplaceStep,
  StripStep,
  WhitespaceStep,
} from './types';

/** Counter settings the editor and sanitizer share. */
export const MAX_PADDING = 6;
export const MAX_START = 999999;

/** What a freshly added numbering step does: `01 - name`. */
export function newNumberingStep(): NumberingStep {
  return { kind: 'number', at: 'start', padding: 2, start: 1, separator: ' - ' };
}

/** What a freshly added case step does: Title Case the whole name. */
export function newCaseStep(): CaseStep {
  return { kind: 'case', find: '', regex: false, mode: 'title' };
}

/** What a freshly added extension step does: `.jpeg` → `.jpg`. */
export function newExtensionStep(): ExtensionStep {
  return { kind: 'extension', from: '', to: '' };
}

/** What a freshly added whitespace step does: trim and collapse spaces. */
export function newWhitespaceStep(): WhitespaceStep {
  return { kind: 'whitespace' };
}

/** What a freshly added character-removal step does: nothing until typed. */
export function newStripStep(): StripStep {
  return { kind: 'strip', characters: '', replace: '' };
}

/** What a freshly added insert step does: nothing until typed. */
export function newInsertStep(): InsertStep {
  return { kind: 'insert', text: '', at: 'start', position: 0 };
}

/**
 * Splits `photo.jpg` into `{ stem: 'photo', ext: '.jpg' }`.
 *
 * A leading dot belongs to the name (`.gitignore` is not an extension), and a
 * trailing dot is not one either. This lives here, not in `path`, because the
 * renderer's tester must split names exactly like the engine does.
 */
export function splitExtension(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return { stem: name, ext: '' };
  return { stem: name.slice(0, dot), ext: name.slice(dot) };
}

/** Extension text as it is compared and stored: no leading dots, no spaces. */
export function normalizeExtension(value: string): string {
  return value.trim().replace(/^\.+/, '');
}

/** Keeps a counter readable even if a hand-edited settings file is wild. */
export function numberValue(step: NumberingStep, index: number): string {
  const padding = Math.min(MAX_PADDING, Math.max(1, Math.trunc(step.padding) || 1));
  const start = Math.min(MAX_START, Math.max(0, Math.trunc(step.start) || 0));
  return String(start + Math.max(0, Math.trunc(index))).padStart(padding, '0');
}

/**
 * Steps the editor left blank are not a rule. A row with find text is kept
 * even when its replacement is empty: deleting text is the common case.
 * Counters and whitespace steps are meaningful with no text; an extension
 * step only is when it names a from or a to, a character-removal step when
 * it names characters, and an insert step when it names text. A case step
 * without find text transforms the whole name, except as a regex - a blank
 * regex can never match, so it is dropped here rather than blocked later.
 */
export function cleanSteps(steps: readonly ReplaceStep[]): ReplaceStep[] {
  return steps.filter((step) => {
    if (step.kind === 'number' || step.kind === 'whitespace') return true;
    if (step.kind === 'case') return step.find !== '' || !step.regex;
    if (step.kind === 'extension') {
      return normalizeExtension(step.from) !== '' || normalizeExtension(step.to) !== '';
    }
    if (step.kind === 'strip') return step.characters !== '';
    if (step.kind === 'insert') return step.text !== '';
    return step.find !== '' || step.replace !== '';
  });
}

/**
 * Move one step to another position, shifting the rest. Out-of-range or
 * no-op moves return the same list; the order of steps is the order they
 * run in, so this is the single source of truth for drag and keyboard.
 */
export function moveStep(
  steps: readonly ReplaceStep[],
  from: number,
  to: number,
): ReplaceStep[] {
  if (from === to) return [...steps];
  if (from < 0 || from >= steps.length) return [...steps];
  if (to < 0 || to >= steps.length) return [...steps];
  const next = [...steps];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** Why an extension value cannot be used, or null when it can. */
function extensionProblem(value: string): string | null {
  const cleaned = normalizeExtension(value);
  if (/[\\/:*?"<>|]/.test(cleaned)) {
    return 'An extension cannot contain \\ / : * ? " < > |';
  }
  if (cleaned.includes('.')) return 'Use one extension, without dots';
  return null;
}

/** Why this step cannot run, or null when it can. */
export function describeStepProblem(step: ReplaceStep): string | null {
  if (
    step.kind === 'number' ||
    step.kind === 'whitespace' ||
    step.kind === 'strip' ||
    step.kind === 'insert'
  ) {
    return null;
  }

  if (step.kind === 'extension') {
    return extensionProblem(step.from) ?? extensionProblem(step.to);
  }

  // A case step with no find text transforms the whole name. A regex still
  // needs something to match, so a blank one is an error there.
  if (!step.find && !(step.kind === 'case' && !step.regex)) {
    return 'Find text is empty';
  }

  if (!step.regex) return null;

  let regex: RegExp;
  try {
    regex = new RegExp(step.find, 'g');
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return `Invalid regex: ${detail}`;
  }

  // A global replace of an empty match inserts the replacement between every
  // character. It is never what someone meant, and it can produce huge names.
  regex.lastIndex = 0;
  if (regex.test('')) return 'This regex can match an empty string';

  return null;
}

/** The first unusable step, with its 1-based position. Disabled steps cannot block. */
export function firstStepProblem(
  steps: readonly ReplaceStep[],
): { index: number; message: string } | null {
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].disabled) continue;
    const message = describeStepProblem(steps[i]);
    if (message) return { index: i + 1, message };
  }
  return null;
}

/** The steps that actually run: present, non-blank, and not disabled. */
export function activeSteps(steps: readonly ReplaceStep[]): ReplaceStep[] {
  return cleanSteps(steps).filter((step) => !step.disabled);
}

/**
 * Compiled step patterns, keyed by source. Parsing a pattern is far more
 * expensive than matching it, and a scan runs the same step once per name,
 * so the pattern is parsed once here and cloned per use - cloning a RegExp
 * skips the parse. The cache is bounded because the editor produces a new
 * source on every keystroke.
 */
const stepRegexCache = new Map<string, RegExp>();
const STEP_REGEX_CACHE_MAX = 200;

export function stepRegex(source: string): RegExp {
  let compiled = stepRegexCache.get(source);
  if (!compiled) {
    if (stepRegexCache.size >= STEP_REGEX_CACHE_MAX) stepRegexCache.clear();
    compiled = new RegExp(source, 'g');
    stepRegexCache.set(source, compiled);
  }
  // A fresh clone per call: global regexes carry `lastIndex` state, and a
  // shared instance would leak it between names.
  return new RegExp(compiled, compiled.flags);
}

/**
 * Title Case: lowercase everything, then capitalize the first letter of each
 * word. Word boundaries are any non-alphanumeric character, so `my.file_name`
 * becomes `My.File_Name` and digits keep their neighbours alone.
 */
function titleCase(text: string): string {
  return text
    .toLowerCase()
    .replace(
      /(^|[^\p{L}\p{N}])(\p{L})/gu,
      (_match, separator: string, letter: string) => separator + letter.toUpperCase(),
    );
}

function transformCase(text: string, mode: CaseMode): string {
  if (mode === 'upper') return text.toUpperCase();
  if (mode === 'lower') return text.toLowerCase();
  return titleCase(text);
}

/**
 * Rewrites the case of what the step matches. A blank find transforms the
 * whole name; otherwise every occurrence (or every regex match) is rewritten
 * in place, so the surrounding name is untouched.
 */
function applyCaseStep(name: string, step: CaseStep): string {
  const transform = (text: string) => transformCase(text, step.mode);
  // A blank find means "the whole name" only for a literal step. A blank
  // regex is invalid, and an invalid step must not run.
  if (!step.find) return step.regex ? name : transform(name);
  if (step.regex) return name.replace(stepRegex(step.find), transform);
  return name.split(step.find).join(transform(step.find));
}

/** Extra facts a step may need beyond the name itself. */
export interface StepContext {
  /**
   * The item's 0-based position among the items this rule runs on. It only
   * matters to numbering steps; every other step is per-name.
   */
  index?: number;
  /** True for folders: they have no extension, so extension steps do nothing. */
  directory?: boolean;
}

/**
 * Rewrites the extension and nothing else. `ext` arrives with its leading
 * dot (or empty for a file with none). A blank `from` matches every file,
 * including files with no extension; a blank `to` removes the extension.
 */
function applyExtensionStep(ext: string, step: ExtensionStep): string {
  const from = normalizeExtension(step.from);
  const to = normalizeExtension(step.to);
  if (from === '' && to === '') return ext;

  const current = ext.startsWith('.') ? ext.slice(1) : ext;
  if (from !== '' && current.toLowerCase() !== from.toLowerCase()) return ext;
  return to === '' ? '' : `.${to}`;
}

/**
 * Runs the stem steps (text, case, numbering) over a stem.
 *
 * Inference thinks in stems, and a stem may contain dots (`[Blkom.com] …`),
 * so this is deliberately separate from the full-name entry point below.
 * The caller validates first; a blank find is skipped so a half-typed
 * editor can never loop.
 */
export function runStemSteps(
  stem: string,
  steps: readonly ReplaceStep[],
  index = 0,
): string {
  let out = stem;

  for (const step of steps) {
    if (step.disabled) continue;

    if (step.kind === 'number') {
      const value = numberValue(step, index);
      out = step.at === 'end' ? out + step.separator + value : value + step.separator + out;
      continue;
    }

    if (step.kind === 'case') {
      out = applyCaseStep(out, step);
      continue;
    }

    if (step.kind === 'extension') continue;

    if (step.kind === 'whitespace') {
      out = out.trim().replace(/\s+/g, ' ');
      continue;
    }

    if (step.kind === 'strip') {
      // Literal set semantics: no regex, duplicates are harmless, and an
      // empty replacement deletes the character. A space is a valid member.
      for (const character of new Set(step.characters)) {
        out = out.split(character).join(step.replace);
      }
      continue;
    }

    if (step.kind === 'insert') {
      if (!step.text) continue;
      const at = Math.min(
        out.length,
        Math.max(0, Math.trunc(step.position) || 0),
      );
      out =
        step.at === 'start'
          ? step.text + out
          : step.at === 'end'
            ? out + step.text
            : out.slice(0, at) + step.text + out.slice(at);
      continue;
    }

    if (!step.find) continue;

    if (step.regex) {
      out = out.replace(stepRegex(step.find), step.replace);
    } else {
      // split/join keeps `$1` literal in a non-regex step.
      out = out.split(step.find).join(step.replace);
    }
  }

  return out;
}

/**
 * Runs every step in order over a full file or folder name. The caller
 * validates first.
 *
 * The name is split once: text, case and numbering steps work on the stem,
 * extension steps work on the extension. The two never meet, so their order
 * in the list does not change what the other kind sees.
 */
export function applyReplaceSteps(
  name: string,
  steps: readonly ReplaceStep[],
  context: StepContext = {},
): string {
  const { stem, ext } = context.directory ? { stem: name, ext: '' } : splitExtension(name);
  const outStem = runStemSteps(stem, steps, context.index ?? 0);

  let outExt = ext;
  if (!context.directory) {
    for (const step of steps) {
      if (step.disabled || step.kind !== 'extension') continue;
      outExt = applyExtensionStep(outExt, step);
    }
  }

  return outStem + outExt;
}

/** A short, human-readable description of a step, for summaries. */
export function describeStep(step: ReplaceStep): string {
  if (step.kind === 'number') {
    const value = numberValue(step, 0);
    return step.at === 'end'
      ? `name${step.separator}${value}`
      : `${value}${step.separator}name`;
  }
  if (step.kind === 'case') {
    const mode = step.mode === 'upper' ? 'UPPER' : step.mode === 'lower' ? 'lower' : 'Title';
    if (!step.find) return `${mode} the whole name`;
    return `${mode} ${step.regex ? `/${step.find}/` : `"${step.find}"`}`;
  }
  if (step.kind === 'extension') {
    const from = normalizeExtension(step.from);
    const to = normalizeExtension(step.to);
    const fromLabel = from === '' ? 'any extension' : `.${from}`;
    const toLabel = to === '' ? '(no extension)' : `.${to}`;
    return `${fromLabel} → ${toLabel}`;
  }
  if (step.kind === 'whitespace') return 'Trim and collapse spaces';
  if (step.kind === 'strip') {
    return step.replace === ''
      ? `Remove "${step.characters}"`
      : `Remove "${step.characters}" → "${step.replace}"`;
  }
  if (step.kind === 'insert') {
    if (step.at === 'start') return `Start with "${step.text}"`;
    if (step.at === 'end') return `End with "${step.text}"`;
    return `Insert "${step.text}" after ${step.position}`;
  }
  const find = step.regex ? `/${step.find}/` : step.find;
  const replace = step.replace === '' ? '(remove)' : step.replace;
  return `${find} → ${replace}`;
}
