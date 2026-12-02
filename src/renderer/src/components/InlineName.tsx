import { useEffect, useRef, useState } from 'react';
import type { RenameItem } from '../../../shared/types';

/**
 * The only place a non-matching name becomes a target: the user types a new
 * name, and the item starts matching only when that name differs.
 *
 * The draft is local, but it must survive the row being virtualized away
 * mid-edit: removing a focused input does not fire blur, so an unmount
 * cleanup commits what was typed instead of dropping it.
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
  // Mirrors for the unmount cleanup: it runs outside any render.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const itemRef = useRef(item);
  itemRef.current = item;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const focused = useRef(false);

  useEffect(() => {
    setDraft(item.newName);
  }, [item.newName]);

  useEffect(() => {
    if (autoFocus) {
      ref.current?.focus();
      ref.current?.select();
    }
  }, [autoFocus]);

  useEffect(
    () => () => {
      if (!focused.current) return;
      const next = draftRef.current.trim();
      if (next && next !== itemRef.current.newName) onCommitRef.current(next);
    },
    [],
  );

  const commit = () => {
    focused.current = false;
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
      onFocus={() => {
        focused.current = true;
      }}
      onBlur={commit}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape') {
          focused.current = false;
          setDraft(item.newName);
          event.currentTarget.blur();
        }
      }}
      className={['inline-input', className].filter(Boolean).join(' ')}
    />
  );
}
