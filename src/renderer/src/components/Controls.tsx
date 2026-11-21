import type { ReactNode } from 'react';
import type { ItemScope, VerificationLevel } from '../../../shared/types';

export function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/50 p-3.5">
      <h2 className="text-[11px] font-semibold uppercase tracking-[0.16em] text-slate-400">
        {title}
      </h2>
      {hint && <p className="mt-1 text-[11px] leading-4 text-slate-500">{hint}</p>}
      <div className="mt-2.5">{children}</div>
    </section>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled,
}: {
  value: T;
  options: Array<{ value: T; label: string; hint?: string }>;
  onChange: (next: T) => void;
  disabled?: boolean;
}) {
  return (
    <div
      role="radiogroup"
      className="grid gap-1 rounded-lg bg-slate-950/60 p-1 ring-1 ring-slate-800"
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={option.hint}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={[
              'rounded-md px-2 py-1.5 text-[12px] font-medium transition-colors',
              'focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70',
              active
                ? 'bg-emerald-500/15 text-emerald-200 ring-1 ring-emerald-500/40'
                : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-200',
              disabled ? 'cursor-not-allowed opacity-50' : '',
            ].join(' ')}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function ScopePicker({
  value,
  onChange,
  disabled,
}: {
  value: ItemScope;
  onChange: (next: ItemScope) => void;
  disabled?: boolean;
}) {
  return (
    <Section title="What to rename" hint="Files inside subfolders are always found.">
      <Segmented<ItemScope>
        value={value}
        onChange={onChange}
        disabled={disabled}
        options={[
          { value: 'folders', label: 'Folders', hint: 'Rename folders only' },
          { value: 'files', label: 'Files', hint: 'Rename files only' },
          { value: 'both', label: 'Both', hint: 'Rename files and folders' },
        ]}
      />
    </Section>
  );
}

export function LevelPicker({
  value,
  onChange,
  disabled,
}: {
  value: VerificationLevel;
  onChange: (next: VerificationLevel) => void;
  disabled?: boolean;
}) {
  const hint =
    value === 'standard'
      ? 'Fastest. Renames and writes the undo journal.'
      : value === 'verification'
        ? 'Confirms every target exists with the same size afterwards.'
        : 'MD5-hashes every file before and after. Slow, but proves contents.';

  return (
    <Section title="Safety level" hint={hint}>
      <Segmented<VerificationLevel>
        value={value}
        onChange={onChange}
        disabled={disabled}
        options={[
          { value: 'standard', label: 'Standard' },
          { value: 'verification', label: 'Verify' },
          { value: 'deep', label: 'Deep MD5' },
        ]}
      />
    </Section>
  );
}
