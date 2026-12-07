import { useEffect, useMemo, useRef, useState } from 'react';
import { rankCommands, type Command } from '../lib/commands';

/**
 * Feature 69: Ctrl+K runs any action by name.
 *
 * The palette owns only the overlay: the command list is handed in from App,
 * so every action stays exactly where it is wired today. Keyboard-first —
 * arrows move, Enter runs, Escape closes — and the mouse works too.
 */
export function CommandPalette({
  commands,
  onClose,
}: {
  commands: Command[];
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const matches = useMemo(() => rankCommands(commands, query), [commands, query]);

  // A new query can shrink the list past the cursor; keep the cursor real.
  const cursor = Math.min(active, Math.max(0, matches.length - 1));

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    setActive(0);
  }, [query]);

  // Keep the active row in view while the arrows move it.
  useEffect(() => {
    const row = listRef.current?.children[cursor] as HTMLElement | undefined;
    row?.scrollIntoView({ block: 'nearest' });
  }, [cursor]);

  const run = (command: Command | undefined) => {
    if (!command || command.disabled) return;
    onClose();
    command.run();
  };

  return (
    <div
      className="palette-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="palette" role="dialog" aria-label="Command palette">
        <input
          ref={inputRef}
          className="palette-input"
          type="text"
          placeholder="Type a command…"
          aria-label="Search commands"
          spellCheck={false}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              onClose();
            } else if (event.key === 'ArrowDown') {
              event.preventDefault();
              setActive((current) => Math.min(current + 1, matches.length - 1));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActive((current) => Math.max(current - 1, 0));
            } else if (event.key === 'Enter') {
              event.preventDefault();
              run(matches[cursor]);
            }
          }}
        />

        {matches.length === 0 ? (
          <p className="palette-empty">No command matches that.</p>
        ) : (
          <ul className="palette-list" ref={listRef}>
            {matches.map((command, index) => (
              <li key={command.id}>
                <button
                  type="button"
                  className={`palette-item${index === cursor ? ' active' : ''}`}
                  disabled={command.disabled}
                  aria-current={index === cursor}
                  onMouseMove={() => setActive(index)}
                  onClick={() => run(command)}
                >
                  <span className="palette-label">{command.label}</span>
                  {command.hint && <span className="palette-hint">{command.hint}</span>}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
