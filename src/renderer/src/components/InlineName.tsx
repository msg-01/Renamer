import { useEffect, useRef, useState } from 'react';
import type { RenameItem } from '../../../shared/types';

/**
 * The only place a non-matching name becomes a target: the user types a new
 * name, and the item starts matching only when that name differs.
 */
export function InlineName({
  item,
  onCommit,
  autoFocus,
  className,
}: {
  item: RenameItem;
  onCommit: (newName: string) => void;
  autoFocus?: boolean;
  className?: string;
}) {
  const [draft, setDraft] = useState(item.newName);
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setDraft(item.newName);
  }, [item.newName]);

  useEffect(() => {
    if (autoFocus) {
      ref.current?.focus();
      ref.current?.select();
    }
  }, [autoFocus]);

  const commit = () => {
    const next = draft.trim();
    if (!next) {
      setDraft(item.newName);
      return;
    }
    if (next !== item.newName) onCommit(next);
  };

  return (
    <input
      ref={ref}
      value={draft}
      spellCheck={false}
      aria-label={`New name for ${item.oldName}`}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape') {
          setDraft(item.newName);
          event.currentTarget.blur();
        }
      }}
      className={['inline-input', className].filter(Boolean).join(' ')}
    />
  );
}
