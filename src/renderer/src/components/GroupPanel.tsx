import type { RenameItem } from '../../../shared/types';
import type { ApplyGroup } from '../lib/preview';
import { count } from '../lib/format';

/**
 * Feature 70: apply a subset as a group.
 *
 * The panel lists folder and status groups over the rows currently visible.
 * Select puts the group's ready rows into the main selection; Apply commits
 * exactly those rows without disturbing anything else the user had ticked.
 */
export function GroupPanel({
  groups,
  busy,
  onSelect,
  onApply,
}: {
  groups: ApplyGroup[];
  busy: boolean;
  onSelect: (items: RenameItem[]) => void;
  onApply: (items: RenameItem[]) => void;
}) {
  const applicable = groups.filter((group) => group.targets.length > 0);

  if (applicable.length === 0) {
    return (
      <div className="group-panel">
        <p className="group-empty">No group here can be applied yet.</p>
      </div>
    );
  }

  return (
    <div className="group-panel">
      <div className="group-head">
        <strong>Apply a group</strong>
        <span>Per folder and per status, over the rows on screen.</span>
      </div>
      <ul className="group-list">
        {applicable.map((group) => (
          <li key={group.id} className={group.kind === 'status' ? 'status-group' : undefined}>
            <span className="group-name" title={group.kind === 'folder' ? group.label : undefined}>
              {group.label}
            </span>
            <span className="group-count">
              {count(group.targets.length)} of {count(group.items.length)} ready
            </span>
            <button
              type="button"
              className="quiet"
              disabled={busy}
              onClick={() => onSelect(group.targets)}
            >
              Select
            </button>
            <button
              type="button"
              className="quiet"
              disabled={busy}
              onClick={() => onApply(group.targets)}
            >
              Apply
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
