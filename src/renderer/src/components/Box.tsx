import { useEffect, useRef } from 'react';
import type { BoxState } from '../lib/preview';

/**
 * A tri-state checkbox.
 *
 * `checked` is true for both "on" and "part" so the visual stays filled; the
 * `data-state` attribute is what draws the bar instead of the tick. The native
 * `indeterminate` flag is set too, so assistive technology hears "mixed".
 */
export function Box({
  state,
  onToggle,
  label,
  disabled,
}: {
  state: BoxState;
  onToggle: () => void;
  label: string;
  disabled?: boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === 'part';
  }, [state]);

  return (
    <input
      ref={ref}
      type="checkbox"
      className="box"
      data-state={state}
      checked={state !== 'off'}
      disabled={disabled}
      aria-label={label}
      onChange={onToggle}
      onClick={(event) => event.stopPropagation()}
    />
  );
}
