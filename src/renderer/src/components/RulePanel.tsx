import { Segmented, Section } from './Controls';
import type { SmartRuleRequest } from '../../../shared/types';

const inputClass =
  'w-full rounded-md border border-slate-700 bg-slate-950/70 px-2 py-1.5 text-[12px] text-slate-100 placeholder:text-slate-600 focus:border-emerald-500/60 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/30 disabled:opacity-50';

export function RulePanel({
  mode,
  onMode,
  pattern,
  onPattern,
  examples,
  onExamples,
  onInfer,
  inferred,
  ambiguous,
  busy,
}: {
  mode: 'smart' | 'regex';
  onMode: (next: 'smart' | 'regex') => void;
  pattern: string;
  onPattern: (next: string) => void;
  examples: SmartRuleRequest[];
  onExamples: (next: SmartRuleRequest[]) => void;
  onInfer: () => void;
  inferred: string | null;
  ambiguous: boolean;
  busy: boolean;
}) {
  const setExample = (index: number, patch: Partial<SmartRuleRequest>) => {
    const next = examples.map((example, i) => (i === index ? { ...example, ...patch } : example));
    onExamples(next);
  };

  const first = examples[0] ?? { current: '', desired: '' };
  const firstComplete = first.current.trim().length > 0 && first.desired.trim().length > 0;

  return (
    <Section
      title="Rename rule"
      hint="Show the app one rename; it works out the pattern for everything else."
    >
      <Segmented<'smart' | 'regex'>
        value={mode}
        onChange={onMode}
        disabled={busy}
        options={[
          { value: 'smart', label: 'Example' },
          { value: 'regex', label: 'Regex' },
        ]}
      />

      {mode === 'smart' ? (
        <div className="mt-2.5 space-y-2">
          {examples.map((example, index) => (
            <div
              key={index}
              className="grid grid-cols-[1fr_auto_1fr] items-center gap-1.5"
              aria-label={index === 0 ? 'Example rename' : `Example ${index + 1}`}
            >
              <input
                className={inputClass}
                value={example.current}
                disabled={busy}
                spellCheck={false}
                placeholder={index === 0 ? 'Chapter 1_bb5ec6' : 'Chapter 2_6ea5c9'}
                onChange={(event) => setExample(index, { current: event.target.value })}
              />
              <span className="text-[11px] text-slate-500">to</span>
              <input
                className={inputClass}
                value={example.desired}
                disabled={busy}
                spellCheck={false}
                placeholder={index === 0 ? 'Chapter 1' : 'Chapter 2'}
                onChange={(event) => setExample(index, { desired: event.target.value })}
              />
            </div>
          ))}

          {ambiguous && examples.length < 3 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onExamples([...examples, { current: '', desired: '' }])}
              className="text-[11px] font-medium text-emerald-300 underline-offset-2 hover:underline"
            >
              + Add another example
            </button>
          )}

          <button
            type="button"
            disabled={!firstComplete || busy}
            onClick={onInfer}
            className="w-full rounded-md bg-emerald-500 px-2 py-1.5 text-[12px] font-semibold text-slate-950 transition-colors hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400"
          >
            {ambiguous ? 'Try with all examples' : 'Work out the rule'}
          </button>

          {ambiguous && (
            <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] leading-4 text-amber-200">
              That example can be explained more than one way. Add a second and third so the
              app can pin the rule down.
            </p>
          )}
        </div>
      ) : (
        <div className="mt-2.5">
          <input
            className={`${inputClass} font-mono`}
            value={pattern}
            disabled={busy}
            spellCheck={false}
            onChange={(event) => onPattern(event.target.value)}
            aria-label="Regular expression"
          />
          <p className="mt-1.5 text-[11px] leading-4 text-slate-500">
            Needs a named group <code className="text-slate-300">(?&lt;base&gt;…)</code> — that is the
            part kept as the new name.
          </p>
        </div>
      )}

      <div className="mt-2.5 border-t border-slate-800 pt-2">
        <p className="text-[10px] uppercase tracking-[0.14em] text-slate-500">Rule in use</p>
        <p className="mt-1 break-all font-mono text-[11px] leading-4 text-emerald-300/90">
          {pattern || <span className="text-slate-600">no pattern — names listed for manual edit</span>}
        </p>
        {inferred && mode === 'smart' && inferred === pattern && (
          <p className="mt-1 text-[11px] text-slate-500">Inferred from your examples.</p>
        )}
      </div>
    </Section>
  );
}
