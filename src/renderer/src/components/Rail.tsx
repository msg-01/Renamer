import { useState, type ReactNode } from 'react';
import type {
  CaseStep,
  DepthMode,
  DepthSource,
  ExtensionStep,
  InsertStep,
  ItemScope,
  NumberingStep,
  PresetSuggestion,
  ReplaceStep,
  ReplaceTextStep,
  RuleType,
  SmartRuleRequest,
  StripStep,
  VerificationLevel,
} from '../../../shared/types';
import type { Preset } from '../../../shared/settings';
import { MAX_LEVEL } from '../../../shared/depth';
import {
  MAX_PADDING,
  MAX_START,
  activeSteps,
  applyReplaceSteps,
  cleanSteps,
  describeStep,
  describeStepProblem,
  firstStepProblem,
  moveStep,
  newCaseStep,
  newExtensionStep,
  newInsertStep,
  newNumberingStep,
  newStripStep,
  newWhitespaceStep,
  splitExtension,
} from '../../../shared/replace';
import {
  MAX_EXAMPLES,
  slotTypeFor,
  type RuleSlot,
  type RuleState,
} from '../lib/rules';
import { CheckIcon, PlusIcon } from './Icons';

function RailSection({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section>
      <h2>{title}</h2>
      {hint && <p className="hint">{hint}</p>}
      {children}
    </section>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled,
  label,
}: {
  value: T;
  options: Array<{ value: T; label: string; hint?: string }>;
  onChange: (next: T) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          title={option.hint}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

const TYPE_LABEL: Record<RuleType, string> = { files: 'Files', folders: 'Folders' };

/** One line that says what a preset would restore. */
function presetDetail(preset: Preset): string {
  const scope =
    preset.scope === 'both'
      ? 'Files + folders'
      : preset.scope === 'files'
        ? 'Files'
        : 'Folders';
  const rule = preset.rule;
  const slot =
    preset.scope === 'both'
      ? rule[rule.active]
      : rule[preset.scope === 'files' ? 'files' : 'folders'];
  const steps = activeSteps(slot.steps).length;
  const how =
    slot.mode === 'replace'
      ? `${steps} step${steps === 1 ? '' : 's'}`
      : slot.patternSource === 'inferred'
        ? 'learned rule'
        : slot.patternSource === 'default'
          ? 'default rule'
          : 'regex';
  return `${scope} · ${how}`;
}

export function Rail({
  scope,
  onScope,
  rule,
  onSlot,
  onSameRule,
  onActiveType,
  onCopySteps,
  onInfer,
  ruleGaps,
  presets,
  presetSuggestions,
  onSavePreset,
  onApplyPreset,
  onDeletePreset,
  onRescan,
  depthMode,
  depthLevel,
  depthSource,
  onDepthMode,
  onDepthStep,
  safety,
  onSafety,
  outlierMode,
  onOutlierMode,
  busy,
  depthLocked,
}: {
  scope: ItemScope;
  onScope: (next: ItemScope) => void;
  rule: RuleState;
  onSlot: (patch: Partial<RuleSlot>) => void;
  onSameRule: (next: boolean) => void;
  onActiveType: (next: RuleType) => void;
  /** Copy the shown slot's steps into the other type's rule. */
  onCopySteps: (target: RuleType) => void;
  onInfer: (relaxed?: boolean) => void;
  ruleGaps: RuleType[];
  presets: Preset[];
  onSavePreset: (name: string) => void;
  onApplyPreset: (id: string) => void;
  /** Feature 17: presets that fit the names just scanned, best evidence first. */
  presetSuggestions: PresetSuggestion[];
  onDeletePreset: (id: string) => void;
  /** Rescan with the current rule: used after a change that must not wait for typing. */
  onRescan: () => void;
  depthMode: DepthMode;
  depthLevel: number;
  depthSource: DepthSource;
  onDepthMode: (next: DepthMode) => void;
  onDepthStep: (delta: number) => void;
  safety: VerificationLevel;
  onSafety: (next: VerificationLevel) => void;
  outlierMode: 'bucket' | 'inline';
  onOutlierMode: (next: 'bucket' | 'inline') => void;
  busy: boolean;
  depthLocked: boolean;
}) {
  const slotType = slotTypeFor(scope, rule);
  const slot = rule[slotType];
  const otherType: RuleType = slotType === 'files' ? 'folders' : 'files';
  const [presetName, setPresetName] = useState('');
  const [sampleName, setSampleName] = useState('');
  /** Index of the step row a dragged grip is currently over, if any. */
  const [dragOver, setDragOver] = useState<number | null>(null);

  const setExample = (index: number, patch: Partial<SmartRuleRequest>) => {
    onSlot({
      examples: slot.examples.map((example, i) =>
        i === index ? { ...example, ...patch } : example,
      ),
      inferProblem: null,
    });
  };

  /**
   * Patches one step. Callers only send fields that belong to the step's kind,
   * so merging keeps the discriminant and the shape valid.
   */
  const setStep = (
    index: number,
    patch:
      | Partial<ReplaceTextStep>
      | Partial<NumberingStep>
      | Partial<CaseStep>
      | Partial<ExtensionStep>
      | Partial<StripStep>
      | Partial<InsertStep>,
  ) => {
    onSlot({
      steps: slot.steps.map((step, i) =>
        i === index ? ({ ...step, ...patch } as ReplaceStep) : step,
      ),
      stepsSource: 'typed',
      inferProblem: null,
    });
  };

  /** Steps run in order, so reordering changes what the rule does. */
  const reorderSteps = (from: number, to: number) => {
    const next = moveStep(slot.steps, from, to);
    if (next === slot.steps) return;
    onSlot({ steps: next, stepsSource: 'typed', inferProblem: null });
  };

  const dragStep = (from: number, to: number) => {
    setDragOver(null);
    reorderSteps(from, to);
  };

  const filled = slot.examples.filter((e) => e.current.trim() && e.desired.trim()).length;
  /** Any complete pair can teach a rule; it need not be the first row. */
  const canInfer = filled > 0;
  const allSteps = cleanSteps(slot.steps);
  const stepsInUse = activeSteps(slot.steps);
  const stepProblem = firstStepProblem(stepsInUse);

  // "Both" with the link off is the only mode where an empty slot means
  // "this type is left alone". In single-rule mode an empty rule deliberately
  // lists names for manual edit, so the copy must not be shared.
  const perType = scope === 'both' && !rule.sameRule;
  // A paused rule is still a rule: the scan leaves those names untouched.
  const hasRule = slot.mode === 'replace' ? allSteps.length > 0 : slot.pattern.trim() !== '';

  const ruleHint =
    scope === 'both' && !rule.sameRule
      ? `${TYPE_LABEL[slotType]} get their own rule.`
      : scope === 'files'
        ? 'Files only. Show one rename; Renamer works out the pattern.'
        : scope === 'folders'
          ? 'Folders only. Show one rename; Renamer works out the pattern.'
          : 'One rule for files and folders.';

  const depthHint =
    depthSource === 'example'
      ? `Learned from your example: targets ${depthMode === 'only' ? 'sit' : 'start'} at level ${depthLevel}.`
      : depthSource === 'scan'
        ? `Learned from this scan: most matches sit at level ${depthLevel}.`
        : depthSource === 'manual'
          ? 'Set by hand — use − / + to adjust.'
          : depthSource === 'unclear'
            ? 'No clear level in this scan — set one with − / +.'
            : 'Auto — the app learns the level from the first scan.';

  const depthNote =
    depthMode === 'only'
      ? `Only level ${depthLevel} is renamed; anything deeper is left alone.`
      : depthLevel === 1
        ? 'Every level is a target.'
        : `Levels 1–${depthLevel - 1} are containers and are never renamed.`;

  return (
    <aside className="rail">
      <RailSection title="What to rename" hint="Files in subfolders are always found.">
        <div className="body-gap" />
        <Segmented<ItemScope>
          label="What to rename"
          value={scope}
          onChange={onScope}
          disabled={busy}
          options={[
            { value: 'folders', label: 'Folders', hint: 'Rename folders only' },
            { value: 'files', label: 'Files', hint: 'Rename files only' },
            { value: 'both', label: 'Both', hint: 'Rename files and folders' },
          ]}
        />

        {scope === 'both' && (
          <>
            <div className="same-rule">
              <button
                type="button"
                role="switch"
                aria-checked={rule.sameRule}
                aria-label="Same rule for files and folders"
                className="link-switch"
                disabled={busy}
                onClick={() => onSameRule(!rule.sameRule)}
              >
                <span className="knob" aria-hidden="true" />
              </button>
              <span>
                <b>Same rule for both</b>
                <small>
                  {rule.sameRule
                    ? 'Files and folders follow one rule.'
                    : 'Files and folders have their own rule.'}
                </small>
              </span>
            </div>

            {!rule.sameRule && (
              <div style={{ marginTop: 8 }}>
                <Segmented<RuleType>
                  label="Rule for"
                  value={slotType}
                  onChange={onActiveType}
                  disabled={busy}
                  options={[
                    { value: 'folders', label: 'Folders' },
                    { value: 'files', label: 'Files' },
                  ]}
                />
                {perType && (
                  <button
                    type="button"
                    className="quiet copy-steps"
                    disabled={busy || allSteps.length === 0}
                    title={`Copy the ${TYPE_LABEL[slotType]} steps into the ${TYPE_LABEL[otherType]} rule`}
                    onClick={() => onCopySteps(otherType)}
                  >
                    Copy steps to {TYPE_LABEL[otherType]}
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </RailSection>

      <RailSection title="Rule" hint={ruleHint}>
        {ruleGaps.length > 0 && (
          <p className="depth-note warn">
            No rule for {ruleGaps.map((type) => TYPE_LABEL[type]).join(' and ')} — left alone.
            Nothing of {ruleGaps.length === 1 ? 'that type' : 'those types'} will be renamed.
          </p>
        )}

        <div className="modes" role="tablist" aria-label="Rule input">
          <button
            type="button"
            role="tab"
            aria-selected={slot.mode === 'smart'}
            onClick={() => onSlot({ mode: 'smart', inferProblem: null })}
          >
            From examples
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={slot.mode === 'regex'}
            onClick={() => onSlot({ mode: 'regex', inferProblem: null })}
          >
            Regex
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={slot.mode === 'replace'}
            onClick={() => onSlot({ mode: 'replace', inferProblem: null })}
          >
            Replace
          </button>
        </div>

        {slot.mode !== 'regex' && (
          <>
            {slot.examples.map((example, index) => (
              <div className="example" key={index}>
                <input
                  className="field"
                  value={example.current}
                  disabled={busy}
                  spellCheck={false}
                  aria-label={index === 0 ? 'Current name' : `Current name, example ${index + 1}`}
                  placeholder={index === 0 ? 'Chapter 1_bb5ec6' : 'Chapter 2_6ea5c9'}
                  onChange={(event) => setExample(index, { current: event.target.value })}
                />
                <span className="arrow" aria-hidden="true">
                  →
                </span>
                <input
                  className="field"
                  value={example.desired}
                  disabled={busy}
                  spellCheck={false}
                  aria-label={index === 0 ? 'Desired name' : `Desired name, example ${index + 1}`}
                  placeholder={index === 0 ? 'Chapter 1' : 'Chapter 2'}
                  onChange={(event) => setExample(index, { desired: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && canInfer && !busy) onInfer();
                  }}
                />
              </div>
            ))}

            {slot.examples.length < MAX_EXAMPLES && (
              <button
                type="button"
                className="add"
                disabled={busy}
                onClick={() => onSlot({ examples: [...slot.examples, { current: '', desired: '' }] })}
              >
                <PlusIcon /> Add example
              </button>
            )}

            <button
              type="button"
              className="quiet"
              style={{ width: '100%', marginTop: 10, padding: '6px 9px' }}
              disabled={!canInfer || busy}
              onClick={() => onInfer()}
            >
              {slot.mode === 'replace'
                ? 'Work out steps'
                : slot.inferProblem
                  ? 'Try with all examples'
                  : 'Work out the rule'}
            </button>
          </>
        )}

        {slot.mode === 'regex' && (
          <div style={{ marginTop: 10 }}>
            <input
              className="field"
              style={{ fontFamily: 'var(--mono)' }}
              value={slot.pattern}
              disabled={busy}
              spellCheck={false}
              aria-label="Regular expression"
              onChange={(event) =>
                onSlot({
                  pattern: event.target.value,
                  patternSource: 'typed',
                  inferProblem: null,
                })
              }
            />
            <p className="depth-note">
              Needs a named group <code>(?&lt;base&gt;…)</code> — that is the part kept as the
              new name.
            </p>
          </div>
        )}

        {slot.inferProblem && (
          <>
            <p className="depth-note warn">{slot.inferProblem.message}</p>
            {slot.inferProblem.conflict && (
              <div className="depth-note warn" data-testid="infer-conflict">
                <p style={{ margin: 0 }}>{slot.inferProblem.conflict.why}</p>
                <p style={{ margin: '4px 0 0' }}>
                  <code>{slot.inferProblem.conflict.current}</code>
                  {' → '}
                  <code>{slot.inferProblem.conflict.desired}</code>
                </p>
                {slot.inferProblem.conflict.otherCurrent !== undefined && (
                  <p style={{ margin: '4px 0 0' }}>
                    disagrees with{' '}
                    <code>{slot.inferProblem.conflict.otherCurrent}</code>
                    {' → '}
                    <code>{slot.inferProblem.conflict.otherDesired}</code>
                  </p>
                )}
              </div>
            )}
            {slot.inferProblem.kind === 'cannot-express' && (
              <button
                type="button"
                className="add"
                disabled={busy}
                onClick={() => onInfer(true)}
              >
                Try again with looser rules
              </button>
            )}
            {slot.inferProblem.kind === 'cannot-express' && slot.mode !== 'replace' && (
              <button
                type="button"
                className="add"
                disabled={busy}
                onClick={() =>
                  onSlot({
                    mode: 'replace',
                    inferProblem: null,
                    note: 'Describe the changes as find → replace steps, then press Work out steps.',
                  })
                }
              >
                Switch to Replace →
              </button>
            )}
          </>
        )}

        {slot.mode === 'replace' && (
          <>
            {slot.steps.length === 0 ? (
              <p className="depth-note">
                Steps run in order. Extension steps change the suffix; every other step works on
                the name without it.
              </p>
            ) : (
              slot.steps.map((step, index) => (
                <div
                  className={
                    dragOver === index
                      ? 'step-edit drag-over'
                      : step.disabled
                        ? 'step-edit step-off'
                        : 'step-edit'
                  }
                  key={index}
                  onDragOver={(event) => {
                    event.preventDefault();
                    setDragOver(index);
                  }}
                  onDragLeave={() => setDragOver((current) => (current === index ? null : current))}
                  onDrop={(event) => {
                    event.preventDefault();
                    const from = Number(event.dataTransfer.getData('text/step'));
                    if (Number.isInteger(from)) dragStep(from, index);
                    else setDragOver(null);
                  }}
                >
                  <span
                    className="step-grip"
                    draggable
                    title="Drag to reorder, or Alt + Arrow keys"
                    aria-label={`Reorder step ${index + 1}`}
                    onDragStart={(event) => {
                      event.dataTransfer.setData('text/step', String(index));
                      event.dataTransfer.effectAllowed = 'move';
                    }}
                    onDragEnd={() => setDragOver(null)}
                    onKeyDown={(event) => {
                      if (event.altKey && event.key === 'ArrowUp' && index > 0) {
                        event.preventDefault();
                        dragStep(index, index - 1);
                      }
                      if (
                        event.altKey &&
                        event.key === 'ArrowDown' &&
                        index < slot.steps.length - 1
                      ) {
                        event.preventDefault();
                        dragStep(index, index + 1);
                      }
                    }}
                  >
                    ⠿
                  </span>
                  <div
                    className={
                      step.kind === 'number'
                        ? 'step-line step-number'
                        : step.kind === 'case'
                          ? 'step-line step-case'
                          : step.kind === 'insert'
                            ? 'step-line step-insert'
                            : step.kind === 'whitespace'
                              ? 'step-line step-note'
                              : 'step-line'
                    }
                  >
                    {step.kind === 'number' ? (
                      <>
                        <select
                          className="field"
                          value={step.at}
                          disabled={busy}
                          aria-label={`Step ${index + 1} position`}
                          onChange={(event) =>
                            setStep(index, {
                              at: event.target.value === 'end' ? 'end' : 'start',
                            })
                          }
                        >
                          <option value="start">Start</option>
                          <option value="end">End</option>
                        </select>
                        <label className="step-mini">
                          digits
                          <select
                            className="field"
                            value={step.padding}
                            disabled={busy}
                            aria-label={`Step ${index + 1} digits`}
                            onChange={(event) =>
                              setStep(index, { padding: Number(event.target.value) })
                            }
                          >
                            {Array.from({ length: MAX_PADDING }, (_, n) => n + 1).map((n) => (
                              <option key={n} value={n}>
                                {n}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="step-mini">
                          from
                          <input
                            className="field"
                            type="number"
                            min={0}
                            max={MAX_START}
                            value={step.start}
                            disabled={busy}
                            aria-label={`Step ${index + 1} start`}
                            onChange={(event) => {
                              const value = Number(event.target.value);
                              if (Number.isFinite(value)) {
                                setStep(index, {
                                  start: Math.max(0, Math.min(MAX_START, Math.trunc(value))),
                                });
                              }
                            }}
                          />
                        </label>
                        <input
                          className="field step-sep"
                          value={step.separator}
                          disabled={busy}
                          spellCheck={false}
                          aria-label={`Step ${index + 1} separator`}
                          placeholder="separator"
                          onChange={(event) =>
                            setStep(index, { separator: event.target.value })
                          }
                        />
                      </>
                    ) : step.kind === 'case' ? (
                      <>
                        <input
                          className="field"
                          value={step.find}
                          disabled={busy}
                          spellCheck={false}
                          aria-label={`Step ${index + 1} find`}
                          placeholder="Find (blank = whole name)"
                          onChange={(event) => setStep(index, { find: event.target.value })}
                        />
                        <select
                          className="field"
                          value={step.mode}
                          disabled={busy}
                          aria-label={`Step ${index + 1} case`}
                          onChange={(event) =>
                            setStep(index, {
                              mode:
                                event.target.value === 'upper'
                                  ? 'upper'
                                  : event.target.value === 'lower'
                                    ? 'lower'
                                    : 'title',
                            })
                          }
                        >
                          <option value="title">Title Case</option>
                          <option value="upper">UPPER</option>
                          <option value="lower">lower</option>
                        </select>
                      </>
                    ) : step.kind === 'extension' ? (
                      <>
                        <input
                          className="field"
                          value={step.from}
                          disabled={busy}
                          spellCheck={false}
                          aria-label={`Step ${index + 1} from`}
                          placeholder="any ext"
                          onChange={(event) => setStep(index, { from: event.target.value })}
                        />
                        <span className="arrow" aria-hidden="true">
                          →
                        </span>
                        <input
                          className="field"
                          value={step.to}
                          disabled={busy}
                          spellCheck={false}
                          aria-label={`Step ${index + 1} to`}
                          placeholder="(none)"
                          onChange={(event) => setStep(index, { to: event.target.value })}
                        />
                      </>
                    ) : step.kind === 'whitespace' ? (
                      <span className="step-static">Trim ends · collapse repeated spaces</span>
                    ) : step.kind === 'strip' ? (
                      <>
                        <input
                          className="field"
                          value={step.characters}
                          disabled={busy}
                          spellCheck={false}
                          aria-label={`Step ${index + 1} characters`}
                          placeholder="characters to remove"
                          onChange={(event) =>
                            setStep(index, { characters: event.target.value })
                          }
                        />
                        <span className="arrow" aria-hidden="true">
                          →
                        </span>
                        <input
                          className="field"
                          value={step.replace}
                          disabled={busy}
                          spellCheck={false}
                          aria-label={`Step ${index + 1} replacement`}
                          placeholder="(remove)"
                          onChange={(event) => setStep(index, { replace: event.target.value })}
                        />
                      </>
                    ) : step.kind === 'insert' ? (
                      <>
                        <input
                          className="field step-text"
                          value={step.text}
                          disabled={busy}
                          spellCheck={false}
                          aria-label={`Step ${index + 1} text`}
                          placeholder="Text to insert"
                          onChange={(event) => setStep(index, { text: event.target.value })}
                        />
                        <select
                          className="field"
                          value={step.at}
                          disabled={busy}
                          aria-label={`Step ${index + 1} insert at`}
                          onChange={(event) =>
                            setStep(index, {
                              at:
                                event.target.value === 'end'
                                  ? 'end'
                                  : event.target.value === 'after'
                                    ? 'after'
                                    : 'start',
                            })
                          }
                        >
                          <option value="start">Start</option>
                          <option value="end">End</option>
                          <option value="after">After</option>
                        </select>
                        {step.at === 'after' && (
                          <label className="step-mini">
                            chars
                            <input
                              className="field"
                              type="number"
                              min={0}
                              max={MAX_START}
                              value={step.position}
                              disabled={busy}
                              aria-label={`Step ${index + 1} after`}
                              onChange={(event) => {
                                const value = Number(event.target.value);
                                if (Number.isFinite(value)) {
                                  setStep(index, {
                                    position: Math.max(
                                      0,
                                      Math.min(MAX_START, Math.trunc(value)),
                                    ),
                                  });
                                }
                              }}
                            />
                          </label>
                        )}
                      </>
                    ) : (
                      <>
                        <input
                          className="field"
                          value={step.find}
                          disabled={busy}
                          spellCheck={false}
                          aria-label={`Step ${index + 1} find`}
                          placeholder="Find"
                          onChange={(event) => setStep(index, { find: event.target.value })}
                        />
                        <span className="arrow" aria-hidden="true">
                          →
                        </span>
                        <input
                          className="field"
                          value={step.replace}
                          disabled={busy}
                          spellCheck={false}
                          aria-label={`Step ${index + 1} replace`}
                          placeholder="(remove)"
                          onChange={(event) => setStep(index, { replace: event.target.value })}
                        />
                      </>
                    )}
                  </div>
                  <div className="step-tools">
                    {(step.kind === undefined ||
                      step.kind === 'replace' ||
                      step.kind === 'case') && (
                      <button
                        type="button"
                        className="chip"
                        aria-pressed={step.regex}
                        title={
                          step.kind === 'case'
                            ? 'Treat Find as a regular expression; every match changes case'
                            : 'Treat Find as a regular expression; $1… are allowed in Replace'
                        }
                        disabled={busy}
                        onClick={() => setStep(index, { regex: !step.regex })}
                      >
                        .* regex
                      </button>
                    )}
                    <button
                      type="button"
                      className="chip"
                      aria-pressed={step.disabled === true}
                      title="Keep the step in the editor without running it"
                      disabled={busy}
                      onClick={() => {
                        setStep(index, { disabled: !step.disabled });
                        onRescan();
                      }}
                    >
                      skip
                    </button>
                    <span className="step-n">Step {index + 1}</span>
                    <button
                      type="button"
                      className="chip"
                      aria-label={`Remove step ${index + 1}`}
                      disabled={busy}
                      onClick={() =>
                        onSlot({
                          steps: slot.steps.filter((_, i) => i !== index),
                          stepsSource: 'typed',
                          inferProblem: null,
                        })
                      }
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))
            )}

            <div className="step-add-row">
              <button
                type="button"
                className="add"
                disabled={busy}
                onClick={() =>
                  onSlot({
                    steps: [...slot.steps, { find: '', replace: '', regex: false }],
                    stepsSource: 'typed',
                    inferProblem: null,
                  })
                }
              >
                <PlusIcon /> Add step
              </button>
              <button
                type="button"
                className="add"
                disabled={busy}
                title="Number the items in scan order"
                onClick={() =>
                  onSlot({
                    steps: [...slot.steps, newNumberingStep()],
                    stepsSource: 'typed',
                    inferProblem: null,
                  })
                }
              >
                <PlusIcon /> Add numbering
              </button>
              <button
                type="button"
                className="add"
                disabled={busy}
                title="Change the case of the whole name or of every match"
                onClick={() =>
                  onSlot({
                    steps: [...slot.steps, newCaseStep()],
                    stepsSource: 'typed',
                    inferProblem: null,
                  })
                }
              >
                <PlusIcon /> Add case
              </button>
              {slotType !== 'folders' && (
                <button
                  type="button"
                  className="add"
                  disabled={busy}
                  title="Change a file's extension without touching its name"
                  onClick={() =>
                    onSlot({
                      steps: [...slot.steps, newExtensionStep()],
                      stepsSource: 'typed',
                      inferProblem: null,
                    })
                  }
                >
                  <PlusIcon /> Add extension
                </button>
              )}
              <button
                type="button"
                className="add"
                disabled={busy}
                title="Trim the ends and collapse repeated spaces"
                onClick={() =>
                  onSlot({
                    steps: [...slot.steps, newWhitespaceStep()],
                    stepsSource: 'typed',
                    inferProblem: null,
                  })
                }
              >
                <PlusIcon /> Add whitespace
              </button>
              <button
                type="button"
                className="add"
                disabled={busy}
                title="Remove chosen characters, or turn them into something else"
                onClick={() =>
                  onSlot({
                    steps: [...slot.steps, newStripStep()],
                    stepsSource: 'typed',
                    inferProblem: null,
                  })
                }
              >
                <PlusIcon /> Add removal
              </button>
              <button
                type="button"
                className="add"
                disabled={busy}
                title="Put text at the start, the end, or after a character count"
                onClick={() =>
                  onSlot({
                    steps: [...slot.steps, newInsertStep()],
                    stepsSource: 'typed',
                    inferProblem: null,
                  })
                }
              >
                <PlusIcon /> Add insert
              </button>
            </div>

            {stepProblem && (
              <p className="depth-note warn">
                Step {stepProblem.index}: {stepProblem.message}.
              </p>
            )}

            <div className="step-tester">
              <input
                className="field"
                value={sampleName}
                disabled={busy}
                spellCheck={false}
                aria-label="Sample name"
                placeholder="Try a name, e.g. Chapter 3_def456"
                onChange={(event) => setSampleName(event.target.value)}
              />
              {sampleName.trim() !== '' && (
                <p className="tester-result" aria-live="polite">
                  {(() => {
                    const initialExt = splitExtension(sampleName).ext;
                    let current = sampleName;
                    return (
                      <>
                        {stepsInUse.map((step, index) => {
                          // A half-typed regex must never reach the engine
                          // from a render. The scan blocks it; the tester
                          // shows that instead of throwing.
                          const problem = describeStepProblem(step);
                          const next = problem
                            ? current
                            : applyReplaceSteps(current, [step], {
                                directory: slotType === 'folders',
                              });
                          const changed = next !== current;
                          const line = (
                            <span className="tester-step" key={index}>
                              <code>{current}</code>
                              <span className="arrow" aria-hidden="true">
                                →
                              </span>
                              <code className={changed ? 'hit' : undefined}>{next}</code>
                              {problem && <small className="tester-note"> · cannot run</small>}
                            </span>
                          );
                          current = next;
                          return line;
                        })}
                        <span className="tester-final">
                          <code className="hit">{current}</code>
                          {initialExt && splitExtension(current).ext === initialExt && (
                            <small> · extension kept</small>
                          )}
                        </span>
                        {stepsInUse.some((step) => step.kind === 'number') && (
                          <span className="tester-note">
                            Counters show the first item's number.
                          </span>
                        )}
                      </>
                    );
                  })()}
                </p>
              )}
            </div>
          </>
        )}

        <div className={!hasRule && perType ? 'pattern warn' : 'pattern'}>
          <div className="label">
            {!hasRule && perType ? (
              'No rule'
            ) : slot.mode === 'replace' ? (
              stepsInUse.length === 0
                ? 'All steps skipped'
                : `${stepsInUse.length} step${stepsInUse.length === 1 ? '' : 's'} in use`
            ) : slot.patternSource === 'inferred' ? (
              <>
                <CheckIcon /> Learned from {filled} {filled === 1 ? 'example' : 'examples'}
              </>
            ) : slot.patternSource === 'default' ? (
              'Default rule'
            ) : (
              'Rule in use'
            )}
          </div>

          {!hasRule && perType ? (
            <span className="muted">
              {TYPE_LABEL[slotType]} are left alone until you add a rule
            </span>
          ) : slot.mode === 'replace' ? (
            stepsInUse.length === 0 ? (
              allSteps.length > 0 ? (
                <span className="muted">Every step is skipped - names stay as they are</span>
              ) : (
                <span className="muted">No steps - names are listed for manual edit</span>
              )
            ) : (
              <ol className="step-summary">
                {stepsInUse.slice(0, 4).map((step, index) => (
                  <li key={index}>
                    <code>{describeStep(step)}</code>
                  </li>
                ))}
                {stepsInUse.length > 4 && <li>+{stepsInUse.length - 4} more</li>}
              </ol>
            )
          ) : (
            <code>
              {slot.pattern || (
                <span className="muted">no pattern — names are listed for manual edit</span>
              )}
            </code>
          )}

          {slot.mode !== 'replace' && slot.patternSource === 'default' && filled > 0 && (
            <p className="pattern-note">
              This is the starting rule, not something learned from your examples.
            </p>
          )}

          {slot.note && <p className="pattern-note">{slot.note}</p>}

          {slot.inferConfidence && (
            <p className="pattern-note" data-testid="infer-confidence">
              Confidence: {slot.inferConfidence.level} — {slot.inferConfidence.examples}{' '}
              {slot.inferConfidence.examples === 1 ? 'example' : 'examples'} support this rule.
            </p>
          )}

          {slot.inferPreview && !slot.inferPreview.error && slot.inferPreview.total > 0 && (
            <div className="pattern-note" data-testid="infer-preview">
              <p style={{ margin: 0 }}>
                Against the scanned names: {slot.inferPreview.matched} of {slot.inferPreview.total}{' '}
                would change
                {slot.inferPreview.unchanged > 0 &&
                  `, ${slot.inferPreview.unchanged} already correct`}
                {slot.inferPreview.total - slot.inferPreview.matched - slot.inferPreview.unchanged >
                  0 &&
                  `, ${slot.inferPreview.total - slot.inferPreview.matched - slot.inferPreview.unchanged} not matched`}
                .
              </p>
              {slot.inferPreview.samples.length > 0 && (
                <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontFamily: 'var(--mono)' }}>
                  {slot.inferPreview.samples.map((sample, i) => (
                    <li key={i}>
                      {sample.oldName} → {sample.newName}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </RailSection>

      <RailSection title="Presets" hint="Save the current rule and scope, then reuse them.">
        {(() => {
          // Feature 17: only real evidence is offered. A preset must match at
          // least two scanned names AND half of them; one lucky match is a
          // coincidence, not a convention.
          const suggested = presetSuggestions
            .map((entry) => ({
              entry,
              preset: presets.find((candidate) => candidate.id === entry.presetId),
            }))
            .filter(
              (candidate): candidate is { entry: PresetSuggestion; preset: Preset } =>
                candidate.preset !== undefined &&
                candidate.entry.matched >= 2 &&
                candidate.entry.matched * 2 >= candidate.entry.total,
            )
            .sort(
              (a, b) =>
                b.entry.matched / b.entry.total - a.entry.matched / a.entry.total ||
                b.entry.matched - a.entry.matched,
            )
            .slice(0, 3);

          if (suggested.length === 0) return null;
          return (
            <div className="preset-suggest" data-testid="preset-suggest">
              <p className="preset-suggest-title">Fits this folder</p>
              <ul>
                {suggested.map(({ entry, preset }) => (
                  <li key={preset.id}>
                    <button
                      type="button"
                      className="preset-apply"
                      disabled={busy}
                      title={`Apply “${preset.name}”`}
                      onClick={() => onApplyPreset(preset.id)}
                    >
                      <b>{preset.name}</b>
                      <small>
                        {entry.matched} of {entry.total} names fit
                      </small>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          );
        })()}
        <div className="preset-save">
          <input
            className="field"
            value={presetName}
            disabled={busy}
            spellCheck={false}
            aria-label="Preset name"
            placeholder="Name this rule"
            onChange={(event) => setPresetName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && presetName.trim() && !busy) {
                onSavePreset(presetName);
                setPresetName('');
              }
            }}
          />
          <button
            type="button"
            className="quiet"
            disabled={busy || !presetName.trim()}
            onClick={() => {
              onSavePreset(presetName);
              setPresetName('');
            }}
          >
            Save
          </button>
        </div>

        {presets.length === 0 ? (
          <p className="depth-note">No presets yet — name the current rule to keep it.</p>
        ) : (
          <ul className="preset-list">
            {presets.map((preset) => (
              <li key={preset.id}>
                <button
                  type="button"
                  className="preset-apply"
                  title={`Apply "${preset.name}"`}
                  disabled={busy}
                  onClick={() => onApplyPreset(preset.id)}
                >
                  <b>{preset.name}</b>
                  <small>{presetDetail(preset)}</small>
                </button>
                <button
                  type="button"
                  className="chip"
                  aria-label={`Delete preset ${preset.name}`}
                  disabled={busy}
                  onClick={() => onDeletePreset(preset.id)}
                >
                  Delete
                </button>
              </li>
            ))}
          </ul>
        )}
      </RailSection>

      <RailSection title="Depth" hint={depthHint}>
        <div className="body-gap" />
        <Segmented<DepthMode>
          label="Depth mode"
          value={depthMode}
          onChange={onDepthMode}
          disabled={depthLocked}
          options={[
            { value: 'from', label: 'From level', hint: 'Rename this level and everything below' },
            { value: 'only', label: 'Only level', hint: 'Rename exactly this level' },
          ]}
        />

        <div className="stepper">
          <button
            type="button"
            className="step"
            aria-label="Previous level"
            disabled={depthLocked || depthLevel <= 1}
            onClick={() => onDepthStep(-1)}
          >
            −
          </button>
          <span className="lvl" aria-live="polite">
            <small>Level</small>
            <b>{depthLevel}</b>
          </span>
          <button
            type="button"
            className="step"
            aria-label="Next level"
            disabled={depthLocked || depthLevel >= MAX_LEVEL}
            onClick={() => onDepthStep(1)}
          >
            +
          </button>
        </div>

        <p className="depth-note">{depthNote}</p>
      </RailSection>

      <RailSection title="Safety level" hint="What Renamer proves before it reports success.">
        <div className="levels" role="radiogroup" aria-label="Safety level">
          {(
            [
              ['standard', 'Standard', 'Rename and write the undo journal.'],
              ['verification', 'Verify', 'Check every target exists with the same size.'],
              ['deep', 'Deep MD5', 'Hash contents before and after. Slowest.'],
            ] as const
          ).map(([value, label, description]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={safety === value}
              className="level"
              disabled={busy}
              onClick={() => onSafety(value)}
            >
              <span className="dot" aria-hidden="true" />
              <span>
                <b>{label}</b>
                <small>{description}</small>
              </span>
            </button>
          ))}
        </div>
      </RailSection>

      <RailSection title="Non-matching items" hint="Never renamed unless you edit them.">
        <div className="body-gap" />
        <Segmented<'bucket' | 'inline'>
          label="Non-matching items"
          value={outlierMode}
          onChange={onOutlierMode}
          disabled={busy}
          options={[
            { value: 'bucket', label: 'Bucket', hint: 'List them below the preview' },
            { value: 'inline', label: 'Inline', hint: 'Show them inside the preview' },
          ]}
        />
      </RailSection>
    </aside>
  );
}
