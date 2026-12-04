import type {
  InferConfidence,
  InferConflict,
  InferPreviewResult,
  ItemScope,
  ReplaceStep,
  RuleSpec,
  RuleType,
  ScanRequest,
  SmartRuleRequest,
  TypeRules,
} from '../../../shared/types';
import type { SavedRule, SavedSlot } from '../../../shared/settings';
import { cleanSteps } from '../../../shared/replace.ts';

/** The starting rule: the downloader's hash suffix. */
export const DEFAULT_RULE = '^(?<base>.+)_[0-9a-f]{6}$';

export type RuleEditorMode = 'smart' | 'regex' | 'replace';

/** Why inference failed, and what the user should do about it. */
export interface InferProblem {
  kind: 'need-more' | 'cannot-express';
  message: string;
  /** The disagreeing example pair, when the engine could pin one down. */
  conflict?: InferConflict;
}

/**
 * One editable rule slot. "Both" can have two of these, so a folder
 * convention and a file convention can live side by side.
 */
export interface RuleSlot {
  mode: RuleEditorMode;
  /** The Pattern rule. Used in smart and regex modes. */
  pattern: string;
  patternSource: 'default' | 'typed' | 'inferred';
  examples: SmartRuleRequest[];
  steps: ReplaceStep[];
  stepsSource: 'typed' | 'inferred';
  inferProblem: InferProblem | null;
  /** A short note about what inference did, if anything. */
  note: string | null;
  /** Evidence strength behind the last inferred rule; cleared on edits. */
  inferConfidence: InferConfidence | null;
  /** Last dry-run of an inferred rule over the scanned names; cleared on edits. */
  inferPreview: InferPreviewResult | null;
}

/** Hard cap on example rows (feature 31: 5–10 examples are welcome). */
export const MAX_EXAMPLES = 10;

export interface RuleState {
  files: RuleSlot;
  folders: RuleSlot;
  /** One rule for both types (the default). */
  sameRule: boolean;
  /** Which slot the editor shows when the types are separate. */
  active: RuleType;
}

export function emptySlot(): RuleSlot {
  return {
    mode: 'smart',
    pattern: DEFAULT_RULE,
    patternSource: 'default',
    examples: [{ current: '', desired: '' }],
    steps: [],
    stepsSource: 'typed',
    inferProblem: null,
    note: null,
    inferConfidence: null,
    inferPreview: null,
  };
}

export function initialRuleState(): RuleState {
  return {
    files: emptySlot(),
    folders: emptySlot(),
    sameRule: true,
    active: 'files',
  };
}

/** The rule a slot currently expresses, or undefined when it has none. */
export function ruleSpecOf(slot: RuleSlot): RuleSpec | undefined {
  if (slot.mode === 'replace') {
    const steps = cleanSteps(slot.steps);
    return steps.length > 0 ? { kind: 'replace', steps } : undefined;
  }

  const pattern = slot.pattern.trim();
  return pattern ? { kind: 'pattern', pattern } : undefined;
}

/**
 * The request fields that carry the current rules to main.
 *
 * A Replace rule cannot be expressed as `pattern`, and separate slots need the
 * type map even when both are patterns. Everything else keeps the single
 * `pattern` shape, including the deliberate "empty rule lists names for manual
 * edit" behaviour.
 */
export function scanRule(
  state: RuleState,
  scope: ItemScope,
): Pick<ScanRequest, 'pattern' | 'rules'> {
  const types: RuleType[] =
    scope === 'both' ? ['files', 'folders'] : [scope === 'files' ? 'files' : 'folders'];

  const specs: Record<RuleType, RuleSpec | undefined> = {
    files: ruleSpecOf(state.files),
    folders: ruleSpecOf(state.folders),
  };

  const anyReplace = types.some((type) => specs[type]?.kind === 'replace');
  if (anyReplace || (scope === 'both' && !state.sameRule)) {
    const rules: TypeRules = {};
    for (const type of types) {
      const spec = specs[type];
      if (spec) rules[type] = spec;
    }
    return { rules };
  }

  const single = specs[types[0]];
  return { pattern: single?.kind === 'pattern' ? single.pattern : undefined };
}

/** Which slot the interface should show for this scope. */
export function slotTypeFor(scope: ItemScope, state: RuleState): RuleType {
  if (scope === 'both') return state.active;
  return scope === 'files' ? 'files' : 'folders';
}

/**
 * Copies the active slot's steps into the other type's slot.
 *
 * The target switches to Replace: steps only run in that language, so copying
 * them into a slot that kept another mode would silently do nothing. The
 * source is left exactly as it was, and each copied step is a new object so
 * editing one slot cannot reach into the other.
 */
export function copyStepsToSlot(state: RuleState, target: RuleType): RuleState {
  return {
    ...state,
    [target]: {
      ...state[target],
      mode: 'replace',
      steps: state[state.active].steps.map((step) => ({ ...step })),
      stepsSource: 'typed',
      inferProblem: null,
      note: null,
      // The copied steps are a different rule: the old evidence is not about it.
      inferConfidence: null,
      inferPreview: null,
    },
  };
}

/**
 * The persisted shape of a rule.
 *
 * Editor-only state (`inferProblem`, `note`) is deliberately dropped: it
 * describes the last interaction, not the rule, and restoring it would show a
 * stale warning next to a rule that is now fine.
 */
export function toSavedRule(state: RuleState): SavedRule {
  const slot = (source: RuleSlot): SavedSlot => ({
    mode: source.mode,
    pattern: source.pattern,
    patternSource: source.patternSource,
    examples: source.examples,
    steps: source.steps,
    stepsSource: source.stepsSource,
  });

  return {
    files: slot(state.files),
    folders: slot(state.folders),
    sameRule: state.sameRule,
    active: state.active,
  };
}

/** Rebuilds editor state from a saved rule, always with a usable example row. */
export function fromSavedRule(saved: SavedRule): RuleState {
  const slot = (source: SavedSlot): RuleSlot => ({
    mode: source.mode,
    pattern: source.pattern,
    patternSource: source.patternSource,
    examples:
      source.examples.length > 0 ? source.examples : [{ current: '', desired: '' }],
    steps: source.steps,
    stepsSource: source.stepsSource,
    inferProblem: null,
    note: null,
    inferConfidence: null,
    inferPreview: null,
  });

  return {
    files: slot(saved.files),
    folders: slot(saved.folders),
    sameRule: saved.sameRule,
    active: saved.active,
  };
}
