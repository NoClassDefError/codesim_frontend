import { elementKey } from '../model/signalModel';
import type { CurveElement, Selection, SystemSnapshot } from '../model/types';
import { kindLabels } from '../model/flowModel';
import { SystemParameterEditor } from './SystemParameterEditor';

interface Props {
  snapshot: SystemSnapshot;
  selected: CurveElement[];
  /** `toggle` adds the element to the selection or takes it out (Ctrl/Cmd+click). */
  onSelect: (selection: Selection, toggle?: boolean) => void;
}

export function SystemTree({ snapshot, selected, onSelect }: Props) {
  const selectedKeys = new Set(selected.map(elementKey));
  return (
    <aside className="panel tree-panel">
      <div className="panel-title">System</div>
      <button
        className="tree-system"
        type="button"
        onClick={() => onSelect(null)}
      >
        {snapshot.system.name}
      </button>

      <details className="tree-group" open>
        <summary className="tree-section">
          <span>System parameters</span>
          <small>{snapshot.system.parameters?.length ?? 0}</small>
        </summary>
        <SystemParameterEditor parameters={snapshot.system.parameters ?? []} />
      </details>

      <details className="tree-group" open>
        <summary className="tree-section">
          <span>Components</span>
          <small>{snapshot.components.length}</small>
        </summary>
        {snapshot.components.map((component) => (
          <button
            type="button"
            key={component.id}
            className={
              selectedKeys.has(`component:${component.id}`)
                ? 'tree-item active'
                : 'tree-item'
            }
            onClick={(event) => onSelect(
              { kind: 'component', id: component.id }, event.ctrlKey || event.metaKey,
            )}
          >
            <span>{component.name}</span>
            <small>{kindLabels[component.kind]}</small>
          </button>
        ))}
      </details>

      <details className="tree-group" open>
        <summary className="tree-section">
          <span>Connections</span>
          <small>{snapshot.connections.length}</small>
        </summary>
        {snapshot.connections.map((connection) => (
          <button
            type="button"
            key={connection.id}
            className={
              selectedKeys.has(`connection:${connection.id}`)
                ? 'tree-item active'
                : 'tree-item'
            }
            onClick={(event) => onSelect(
              { kind: 'connection', id: connection.id }, event.ctrlKey || event.metaKey,
            )}
          >
            <span>{connection.name}</span>
            <small>{connection.source} → {connection.target}</small>
          </button>
        ))}
      </details>
    </aside>
  );
}
