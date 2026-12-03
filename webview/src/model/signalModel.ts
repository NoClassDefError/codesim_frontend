import { isGroundBus } from './displayGraph';
import type {
  CurveElement,
  RMSSimulationDescriptor,
  SignalDescriptor,
  SystemSnapshot,
} from './types';

const rmsSuffix = ' [RMS]';
const rmsDeltaSuffix = ' [RMS+Δ]';

/**
 * RMS signals ready to sit next to the EMT ones. The backend serializes them
 * with the EMT ids and labels; plain RMS traces get a `-rms` id and `[RMS]`
 * label suffix here (RMS+Δ traces already carry their own).
 */
export function rmsPlotSignals(rms: RMSSimulationDescriptor | undefined): SignalDescriptor[] {
  if (!rms?.available) {
    return [];
  }
  return rms.signals.map((signal) => (
    signal.label.endsWith(rmsDeltaSuffix)
      ? { ...signal, model: 'RMS' }
      : { ...signal, model: 'RMS', id: `${signal.id}-rms`, label: `${signal.label}${rmsSuffix}` }
  ));
}

const angleName = /(^|[._])(theta|θ|angle)(?=$|[^a-zα-ω])/i;

/**
 * Backends send internal angles (theta states, angle outputs) in radians and
 * without a unit, unlike bus angles, which are marked `deg`. Netlist probes
 * have any name and unit, so they are left alone.
 */
export function withAngleUnit(signal: SignalDescriptor): SignalDescriptor {
  const isProbe = signal.ownerKind === 'system' && signal.category !== 'state';
  return !signal.unit && !isProbe && angleName.test(signal.label)
    ? { ...signal, unit: 'rad' }
    : signal;
}

export interface PlotDefinition {
  id: string;
  title: string;
  signalIds: string[];
}

type DefaultPlotKind = 'voltage' | 'current' | 'power' | 'angle';

function signalKind(signal: SignalDescriptor): DefaultPlotKind | undefined {
  if (signal.category === 'state') {
    return undefined;
  }

  const id = signal.id.toLowerCase();
  const labelPrefix = signal.label.trim().toLowerCase().split('-', 1)[0].trim();
  if (
    labelPrefix === '|v|' ||
    id.includes('busvoltagemagnitude') ||
    id.includes('nodevoltage') ||
    id.includes('pccvoltage')
  ) {
    return 'voltage';
  }
  if (
    labelPrefix === 'i' ||
    id.includes('linecurrentmagnitude') ||
    id.includes('line-current') ||
    id.includes('branchcurrent')
  ) {
    return 'current';
  }
  if (
    labelPrefix === 'p' ||
    labelPrefix === 'q' ||
    id.includes('activepower') ||
    id.includes('reactivepower')
  ) {
    return 'power';
  }
  if (
    labelPrefix === 'theta' ||
    labelPrefix === 'θ' ||
    id.includes('busvoltageangledeg')
  ) {
    return 'angle';
  }
  return undefined;
}

export function defaultPlots(signals: SignalDescriptor[]): PlotDefinition[] {
  const idsFor = (kind: DefaultPlotKind) => signals
    .filter((signal) => signalKind(signal) === kind)
    .map((signal) => signal.id);

  return [
    {
      id: 'plot-voltage',
      title: 'Voltage',
      signalIds: idsFor('voltage'),
    },
    {
      id: 'plot-current',
      title: 'Current',
      signalIds: idsFor('current'),
    },
    {
      id: 'plot-power',
      title: 'Power',
      signalIds: idsFor('power'),
    },
    {
      id: 'plot-angle',
      title: 'Angle',
      signalIds: idsFor('angle'),
    },
  ];
}

/** Which simulation the plots show. */
export type SignalModelFilter = 'both' | 'EMT' | 'RMS';

export function matchesModel(signal: SignalDescriptor, filter: SignalModelFilter): boolean {
  return filter === 'both' || signal.model === 'mixed' || (signal.model ?? 'EMT') === filter;
}

/** With more buses than this the plots start empty; curves are picked on the topology. */
const maximumDefaultBuses = 10;

type Topology = Pick<SystemSnapshot, 'components' | 'connections'>;

export function plotsEverything(topology: Topology): boolean {
  return topology.components.filter((item) => item.kind === 'bus').length <= maximumDefaultBuses;
}

/** The four fixed figures, filled only for systems small enough to read them. */
export function initialPlots(snapshot: SystemSnapshot): PlotDefinition[] {
  return defaultPlots(plotsEverything(snapshot) ? snapshot.signals : []);
}

export function elementKey(element: CurveElement): string {
  return `${element.kind}:${element.id}`;
}

/**
 * Curves of the given elements, sorted into the four fixed figures plus one
 * for outputs of any other quantity. States are left to the signal list.
 *
 * Besides its own signals a device shows the voltage and angle of its bus, the
 * current of its terminal, and the power of its bus when it has none itself
 * (the backend reports single-device power per bus). A terminal wire stands
 * for its device.
 */
export function elementPlots(
  topology: Topology,
  signals: SignalDescriptor[],
  elements: CurveElement[],
): PlotDefinition[] {
  const components = new Map(topology.components.map((item) => [item.id, item]));
  const byOwner = new Map<string, SignalDescriptor[]>();
  for (const signal of signals) {
    if (signal.category === 'state' || signal.ownerKind === 'system') {
      continue;
    }
    const owner = signal.ownerId ?? signal.componentId ?? '';
    const key = `${signal.ownerKind ?? 'component'}:${owner}`;
    const owned = byOwner.get(key);
    if (owned) {
      owned.push(signal);
    } else {
      byOwner.set(key, [signal]);
    }
  }

  const picked = new Set<SignalDescriptor>();
  const pick = (key: string) => byOwner.get(key)?.forEach((signal) => picked.add(signal));
  const isBus = (id: string) => components.get(id)?.kind === 'bus';
  const pickDevice = (id: string) => {
    pick(`component:${id}`);
    const hasPower = byOwner.get(`component:${id}`)?.some((signal) => signalKind(signal) === 'power');
    for (const connection of topology.connections) {
      if (connection.source !== id && connection.target !== id) {
        continue;
      }
      pick(`connection:${connection.id}`);
      const bus = components.get(connection.source === id ? connection.target : connection.source);
      if (bus?.kind !== 'bus' || isGroundBus(bus)) {
        continue;
      }
      for (const signal of byOwner.get(`component:${bus.id}`) ?? []) {
        const kind = signalKind(signal);
        if (kind === 'voltage' || kind === 'angle' || (kind === 'power' && !hasPower)) {
          picked.add(signal);
        }
      }
    }
  };

  for (const element of elements) {
    if (element.kind === 'component') {
      if (isBus(element.id)) {
        pick(elementKey(element));
      } else {
        pickDevice(element.id);
      }
      continue;
    }
    pick(elementKey(element));
    const connection = topology.connections.find((item) => item.id === element.id);
    for (const end of connection ? [connection.source, connection.target] : []) {
      if (components.has(end) && !isBus(end)) {
        pickDevice(end);
      }
    }
  }

  const curves = [...picked];
  return [
    ...defaultPlots(curves),
    {
      id: 'plot-other',
      title: 'Other outputs',
      signalIds: curves.filter((signal) => !signalKind(signal)).map((signal) => signal.id),
    },
  ];
}

/**
 * Put curves into the figures. Fixed figures always come first, in their fixed
 * order, and are reopened when closed and needed; custom plots are untouched.
 */
export function withCurves(
  current: PlotDefinition[],
  curves: PlotDefinition[],
  mode: 'replace' | 'add',
): PlotDefinition[] {
  const fixedIds = new Set(curves.map((plot) => plot.id));
  const fixed = curves.flatMap((plot) => {
    const open = current.find((item) => item.id === plot.id);
    const signalIds = mode === 'add' && open
      ? [...new Set([...open.signalIds, ...plot.signalIds])]
      : plot.signalIds;
    const keep = signalIds.length > 0 || (open && plot.id !== 'plot-other');
    return keep ? [{ ...plot, signalIds }] : [];
  });
  return [...fixed, ...current.filter((plot) => !fixedIds.has(plot.id))];
}

function appendInPlace(target: number[], source: ArrayLike<number>): void {
  for (let index = 0; index < source.length; index += 1) {
    target.push(source[index]);
  }
}

/**
 * One streamed signal: either a full descriptor (snapshot seed) or chunk
 * samples whose time is the chunk's shared `time`.
 */
export type IncomingSignal = Omit<SignalDescriptor, 'time' | 'values'> & {
  time?: ArrayLike<number>;
  values: ArrayLike<number>;
};

/**
 * Accumulates streamed simulation chunks.
 *
 * Copying every trace on every chunk ([...old, ...chunk]) makes a run with N
 * samples cost O(N²) and allocates a fresh copy of every array per chunk.
 * Here each trace owns one array that grows in place, so a chunk costs only
 * its own length. React state receives new descriptor objects on each flush
 * (so memoized views notice the change) that share those growing arrays.
 */
export class SimulationSignalBuffer {
  private signals = new Map<string, SignalDescriptor>();
  private dirty = false;

  reset(initial: readonly SignalDescriptor[] = []): void {
    this.signals = new Map();
    this.append(initial, false);
    // A supplied snapshot is already displayed; only later chunks need a flush.
    this.dirty = false;
  }

  /**
   * Add samples. `sharedTime` is the chunk's time axis, used for every signal
   * that does not carry its own `time`. Stored traces are always plain arrays.
   */
  append(
    incoming: readonly IncomingSignal[],
    reset: boolean,
    sharedTime?: ArrayLike<number>,
  ): void {
    if (reset) {
      this.signals = new Map();
    }
    for (const signal of incoming) {
      const time = signal.time ?? sharedTime ?? [];
      const existing = this.signals.get(signal.id);
      if (existing) {
        appendInPlace(existing.time, time);
        appendInPlace(existing.values, signal.values);
      } else {
        const created: SignalDescriptor = { ...signal, time: [], values: [] };
        appendInPlace(created.time, time);
        appendInPlace(created.values, signal.values);
        this.signals.set(signal.id, created);
      }
    }
    this.dirty = true;
  }

  get pending(): boolean {
    return this.dirty;
  }

  /** All signals accumulated so far, whether or not they changed since `take`. */
  current(): SignalDescriptor[] {
    this.dirty = false;
    return Array.from(this.signals.values(), (signal) => ({ ...signal }));
  }

  /** Signals accumulated so far, or undefined when nothing changed since the last call. */
  take(): SignalDescriptor[] | undefined {
    if (!this.dirty) {
      return undefined;
    }
    this.dirty = false;
    return Array.from(this.signals.values(), (signal) => ({ ...signal }));
  }
}
