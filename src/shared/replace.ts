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
import type { CaseMode, CaseStep, NumberingStep, ReplaceStep } from './types';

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

/** Keeps a counter readable even if a hand-edited settings file is wild. */
export function numberValue(step: NumberingStep, index: number): string {
  const padding = Math.min(MAX_PADDING, Math.max(1, Math.trunc(step.padding) || 1));
  const start = Math.min(MAX_START, Math.max(0, Math.trunc(step.start) || 0));
  return String(start + Math.max(0, Math.trunc(index))).padStart(padding, '0');
}

/**
 * Steps the editor left blank are not a rule. A row with find text is kept
 * even when its replacement is empty: deleting text is the common case.
 * Counters and case steps are meaningful with no find text.
 */
export function cleanSteps(steps: readonly ReplaceStep[]): ReplaceStep[] {
  return steps.filter((step) => {
    if (step.kind === 'number' || step.kind === 'case') return true;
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

/** Why this step cannot run, or null when it can. */
export function describeStepProblem(step: ReplaceStep): string | null {
  if (step.kind === 'number') return null;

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
  if (step.regex) return name.replace(new RegExp(step.find, 'g'), transform);
  return name.split(step.find).join(transform(step.find));
}

/**
 * Runs every step in order. The caller validates first; a blank find is
 * skipped here so a half-typed editor can never loop.
 *
 * `index` is the item's 0-based position among the items this rule runs on.
 * It only matters to numbering steps; every other step is per-name.
 */
export function applyReplaceSteps(
  name: string,
  steps: readonly ReplaceStep[],
  context: { index?: number } = {},
): string {
  const index = context.index ?? 0;
  let out = name;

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

    if (!step.find) continue;

    if (step.regex) {
      out = out.replace(new RegExp(step.find, 'g'), step.replace);
    } else {
      // split/join keeps `$1` literal in a non-regex step.
      out = out.split(step.find).join(step.replace);
    }
  }

  return out;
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
  const find = step.regex ? `/${step.find}/` : step.find;
  const replace = step.replace === '' ? '(remove)' : step.replace;
  return `${find} → ${replace}`;
}
