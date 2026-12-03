import { memo, useMemo, useState } from 'react';
import { elementKey } from '../model/signalModel';
import type {
  ComponentDescriptor,
  ConnectionDescriptor,
  CurveElement,
  SignalDescriptor,
  SignalOperation,
} from '../model/types';

interface Props {
  systemName: string;
  components: ComponentDescriptor[];
  connections: ConnectionDescriptor[];
  signals: SignalDescriptor[];
  /** Elements picked on the topology: listed first and expanded. */
  focused: CurveElement[];
  selectedSignalId: string;
  assignedSignalIds: Set<string>;
  targetLabel: string;
  onSelect: (signal: SignalDescriptor) => void;
  onCalculate: (leftId: string, rightId: string, operation: SignalOperation) => void;
}

interface SignalGroup {
  id: string;
  label: string;
  signals: SignalDescriptor[];
}

/** Up to this many groups, or search matches, are listed expanded. */
const maximumOpenGroups = 8;
const maximumOpenMatches = 200;

export const SignalSidebar = memo(function SignalSidebar({
  systemName,
  components,
  connections,
  signals,
  focused,
  selectedSignalId,
  assignedSignalIds,
  targetLabel,
  onSelect,
  onCalculate,
}: Props) {
  const [selectedLeftId, setSelectedLeftId] = useState('');
  const [selectedRightId, setSelectedRightId] = useState('');
  const [query, setQuery] = useState('');
  // Groups the user opened or closed; the others follow the defaults below.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [operation, setOperation] = useState<SignalOperation>('magnitude');
  const signalIds = useMemo(() => new Set(signals.map((signal) => signal.id)), [signals]);
  const leftId = signalIds.has(selectedLeftId)
    ? selectedLeftId
    : signals[0]?.id ?? '';
  const rightId = signalIds.has(selectedRightId)
    ? selectedRightId
    : signals[1]?.id ?? signals[0]?.id ?? '';
  const formula = operation === 'magnitude'
    ? '√(A² + B²)'
    : operation === 'power' ? 'A × B' : 'A − B';
  const groups = useMemo(() => {
    const componentNames = new Map(components.map((item) => [item.id, item.name]));
    const connectionNames = new Map(connections.map((item) => [item.id, item.name]));
    const grouped = new Map<string, SignalGroup>();
    for (const signal of signals) {
      const ownerId = signal.ownerId ?? signal.componentId ?? 'system';
      const ownerKind = signal.ownerKind ?? 'component';
      const label = ownerKind === 'system'
        ? systemName
        : componentNames.get(ownerId) ?? connectionNames.get(ownerId) ?? 'System';
      const key = `${ownerKind}:${ownerId}`;
      const group = grouped.get(key) ?? { id: key, label, signals: [] };
      group.signals.push(signal);
      grouped.set(key, group);
    }
    return Array.from(grouped.values());
  }, [components, connections, signals, systemName]);
  const focusedKeys = useMemo(() => new Set(focused.map(elementKey)), [focused]);
  const listedGroups = useMemo(() => {
    const text = query.trim().toLowerCase();
    const matching = text
      ? groups
        .map((group) => (group.label.toLowerCase().includes(text) ? group : {
          ...group,
          signals: group.signals.filter((signal) => signal.label.toLowerCase().includes(text)),
        }))
        .filter((group) => group.signals.length > 0)
      : groups;
    return [
      ...matching.filter((group) => focusedKeys.has(group.id)),
      ...matching.filter((group) => !focusedKeys.has(group.id)),
    ];
  }, [focusedKeys, groups, query]);
  const matchCount = listedGroups.reduce((sum, group) => sum + group.signals.length, 0);
  const openByDefault = query.trim()
    ? matchCount <= maximumOpenMatches
    : groups.length <= maximumOpenGroups;
  const isOpen = (group: SignalGroup) => (
    toggled[group.id] ?? (openByDefault || focusedKeys.has(group.id))
  );
  const signalOptions = useMemo(() => signals.map((signal) => (
    <option key={signal.id} value={signal.id}>
      {signal.label}{signal.unit ? ` [${signal.unit}]` : ''}
    </option>
  )), [signals]);

  return (
    <aside className="panel signal-panel">
      <div className="signal-panel-heading">
        <div className="panel-title">Signals</div>
        <span>{signals.length}</span>
      </div>
      <div className="signal-target">Add to: <strong>{targetLabel}</strong></div>
      <section className="signal-calculator">
        <div className="signal-calculator-heading">
          <strong>Calculated signal</strong>
          <code>{formula}</code>
        </div>
        <label>
          <span>A</span>
          <select value={leftId} onChange={(event) => setSelectedLeftId(event.target.value)}>
            {signalOptions}
          </select>
        </label>
        <label>
          <span>f</span>
          <select
            value={operation}
            onChange={(event) => setOperation(event.target.value as SignalOperation)}
          >
            <option value="magnitude">Magnitude</option>
            <option value="power">Power</option>
            <option value="error">Error</option>
          </select>
        </label>
        <label>
          <span>B</span>
          <select value={rightId} onChange={(event) => setSelectedRightId(event.target.value)}>
            {signalOptions}
          </select>
        </label>
        <button
          type="button"
          disabled={signals.length < 2}
          onClick={() => onCalculate(leftId, rightId, operation)}
          title={`Create ${formula} and add it to ${targetLabel}`}
        >
          Create &amp; add
        </button>
      </section>
      {groups.length === 0 && <div className="empty-note">No simulation signals loaded.</div>}
      {groups.length > 0 && (
        <input
          type="search"
          className="signal-search"
          value={query}
          placeholder="Search signals or elements"
          aria-label="Search signals or elements"
          onChange={(event) => {
            setQuery(event.target.value);
            setToggled({});
          }}
        />
      )}
      {groups.length > 0 && listedGroups.length === 0 && (
        <div className="empty-note">No matching signals.</div>
      )}
      {listedGroups.map((group) => (
        <section className="signal-group" key={group.id}>
          <button
            type="button"
            className="signal-group-title"
            aria-expanded={isOpen(group)}
            onClick={() => setToggled((current) => ({ ...current, [group.id]: !isOpen(group) }))}
          >
            <span>{isOpen(group) ? '▾' : '▸'} {group.label}</span>
            <small>{group.signals.length}</small>
          </button>
          {isOpen(group) && group.signals.map((signal) => (
            <button
              type="button"
              key={signal.id}
              className={signal.id === selectedSignalId ? 'signal-item active' : 'signal-item'}
              onClick={() => onSelect(signal)}
              title={`Add ${signal.label} to ${targetLabel}`}
            >
              <span>{signal.label}</span>
              <small>{assignedSignalIds.has(signal.id) ? '✓' : '+'} {signal.unit}</small>
            </button>
          ))}
        </section>
      ))}
    </aside>
  );
});
