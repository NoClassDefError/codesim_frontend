import { useState } from 'react';
import { elementKey } from '../model/signalModel';
import type { CurveElement, Selection, SystemSnapshot } from '../model/types';
import { kindLabels } from '../model/flowModel';
import { SystemParameterEditor } from './SystemParameterEditor';

/** Longer lists are cut and get a search box. */
const MAX_ROWS = 300;

interface Props {
  snapshot: SystemSnapshot;
  selected: CurveElement[];
  /** `toggle` adds the element to the selection or takes it out (Ctrl/Cmd+click). */
  onSelect: (selection: Selection, toggle?: boolean) => void;
}

export function SystemTree({ snapshot, selected, onSelect }: Props) {
  const [filter, setFilter] = useState('');
  const long = Math.max(snapshot.components.length, snapshot.connections.length) > MAX_ROWS;
  const query = long ? filter.trim().toLowerCase() : '';
  const components = query
    ? snapshot.components.filter((item) => item.name.toLowerCase().includes(query))
    : snapshot.components;
  const connections = query
    ? snapshot.connections.filter((item) => (
      `${item.name} ${item.source} ${item.target}`.toLowerCase().includes(query)))
    : snapshot.connections;
  const more = (count: number) => (count > MAX_ROWS
    ? <small className="tree-more">{count - MAX_ROWS} more: search by name</small>
    : null);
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

      {long && (
        <input
          className="tree-filter"
          type="search"
          placeholder="Search by name"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      )}

      <details className="tree-group" open>
        <summary className="tree-section">
          <span>Components</span>
          <small>{snapshot.components.length}</small>
        </summary>
        {components.slice(0, MAX_ROWS).map((component) => (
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
        {more(components.length)}
      </details>

      <details className="tree-group" open>
        <summary className="tree-section">
          <span>Connections</span>
          <small>{snapshot.connections.length}</small>
        </summary>
        {connections.slice(0, MAX_ROWS).map((connection) => (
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
        {more(connections.length)}
      </details>
    </aside>
  );
}
