import type { ReactNode } from 'react';
import type {
  DepthMode,
  DepthSource,
  ItemScope,
  SmartRuleRequest,
  VerificationLevel,
} from '../../../shared/types';
import { MAX_LEVEL } from '../../../shared/depth';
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

export function Rail({
  scope,
  onScope,
  ruleMode,
  onRuleMode,
  pattern,
  onPattern,
  examples,
  onExamples,
  onInfer,
  inferred,
  ambiguous,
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
  ruleMode: 'smart' | 'regex';
  onRuleMode: (next: 'smart' | 'regex') => void;
  pattern: string;
  onPattern: (next: string) => void;
  examples: SmartRuleRequest[];
  onExamples: (next: SmartRuleRequest[]) => void;
  onInfer: () => void;
  inferred: string | null;
  ambiguous: boolean;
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
  const setExample = (index: number, patch: Partial<SmartRuleRequest>) => {
    onExamples(examples.map((example, i) => (i === index ? { ...example, ...patch } : example)));
  };

  const first = examples[0] ?? { current: '', desired: '' };
  const firstComplete = first.current.trim().length > 0 && first.desired.trim().length > 0;
  const filled = examples.filter((e) => e.current.trim() && e.desired.trim()).length;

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
      </RailSection>

      <RailSection title="Rule" hint="Show one rename; Renamer works out the pattern.">
        <div className="modes" role="tablist" aria-label="Rule input">
          <button
            type="button"
            role="tab"
            aria-selected={ruleMode === 'smart'}
            onClick={() => onRuleMode('smart')}
          >
            From examples
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={ruleMode === 'regex'}
            onClick={() => onRuleMode('regex')}
          >
            Regex
          </button>
        </div>

        {ruleMode === 'smart' ? (
          <>
            {examples.map((example, index) => (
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
                    if (event.key === 'Enter' && firstComplete && !busy) onInfer();
                  }}
                />
              </div>
            ))}

            {examples.length < 3 && (
              <button
                type="button"
                className="add"
                disabled={busy}
                onClick={() => onExamples([...examples, { current: '', desired: '' }])}
              >
                <PlusIcon /> Add example
              </button>
            )}

            {ambiguous && (
              <p className="depth-note warn">
                That example can be explained more than one way. Add a second and third so the app
                can pin the rule down.
              </p>
            )}

            <button
              type="button"
              className="quiet"
              style={{ width: '100%', marginTop: 10, padding: '6px 9px' }}
              disabled={!firstComplete || busy}
              onClick={onInfer}
            >
              {ambiguous ? 'Try with all examples' : 'Work out the rule'}
            </button>
          </>
        ) : (
          <>
            <div style={{ marginTop: 10 }}>
              <input
                className="field"
                style={{ fontFamily: 'var(--mono)' }}
                value={pattern}
                disabled={busy}
                spellCheck={false}
                aria-label="Regular expression"
                onChange={(event) => onPattern(event.target.value)}
              />
            </div>
            <p className="depth-note">
              Needs a named group <code>(?&lt;base&gt;…)</code> — that is the part kept as the new
              name.
            </p>
          </>
        )}

        <div className="pattern">
          <div className="label">
            {inferred && inferred === pattern && ruleMode === 'smart' ? (
              <>
                <CheckIcon /> Learned from {filled === 1 ? '1 example' : `${filled} examples`}
              </>
            ) : (
              'Rule in use'
            )}
          </div>
          <code>
            {pattern || (
              <span style={{ color: 'var(--muted)' }}>
                no pattern — names are listed for manual edit
              </span>
            )}
          </code>
        </div>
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
