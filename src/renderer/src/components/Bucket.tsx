import { useState } from 'react';
import type { RenameItem } from '../../../shared/types';
import { InlineName } from './InlineName';

/**
 * Outliers, listed below the preview.
 *
 * Nothing here is ever renamed by accident: an item leaves this list only when
 * the user types a name for it, at which point it becomes a normal target.
 */
export function Bucket({
  items,
  busy,
  onEdit,
}: {
  items: RenameItem[];
  busy: boolean;
  onEdit: (item: RenameItem, newName: string) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);

  if (items.length === 0) return null;

  return (
    <div className="bucket">
      <div className="bucket-head">
        <h3>Needs attention</h3>
        <span>
          {items.length} {items.length === 1 ? 'item' : 'items'} the rule cannot explain — left
          exactly as {items.length === 1 ? 'it is' : 'they are'}
        </span>
      </div>

      {items.map((item) => (
        <div className="bucket-row" key={item.oldPath}>
          <div>
            <div className="name" title={item.oldPath}>
              {item.oldName}
            </div>
            <div className="why">{item.error ?? 'Does not match the rule'}</div>
          </div>
          <div className="acts">
            {editing === item.oldPath ? (
              <div className="edit">
                <InlineName
                  item={item}
                  autoFocus
                  onCommit={(next) => {
                    onEdit(item, next);
                    setEditing(null);
                  }}
                />
              </div>
            ) : (
              <button
                type="button"
                className="link"
                disabled={busy}
                onClick={() => setEditing(item.oldPath)}
              >
                Edit name
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
