import { isGroundBus } from './displayGraph';
import type { ComponentDescriptor, Selection, SystemSnapshot } from './types';

/**
 * Display of large systems. Above this number of buses the canvas shows the
 * topology only (buses and lines); the one-line diagram with devices and
 * loads is drawn for the neighborhood of one bus at a time.
 */
export const LARGE_SYSTEM_BUSES = 50;

/** A neighborhood stops growing at this many buses (hubs of meshed networks). */
const MAX_NEIGHBORHOOD_BUSES = 60;

type Network = Pick<SystemSnapshot, 'components' | 'connections'>;

export interface TopologyGraph {
  ids: string[];
  names: string[];
  indexOf: Map<string, number>;
  neighbors: number[][];
  /** Pairs of bus indices; parallel lines appear once. */
  edges: Array<[number, number]>;
  /** Indices into `edges` of lines that are out of service or opened by a switch. */
  openEdges: Set<number>;
  /** Devices connected to each bus. */
  devices: ComponentDescriptor[][];
  /** Buses with an active device: any but loads and capacitors (SG, converter, grid, ...). */
  active: boolean[];
}

export function isLargeSystem(network: Network): boolean {
  let count = 0;
  for (const component of network.components) {
    if (component.kind === 'bus' && !isGroundBus(component)) {
      count += 1;
    }
  }
  return count > LARGE_SYSTEM_BUSES;
}

/** Buses (without ground) and the lines between them. */
export function buildTopologyGraph(network: Network): TopologyGraph {
  const buses = network.components.filter((item) => item.kind === 'bus' && !isGroundBus(item));
  const ids = buses.map((bus) => bus.id);
  const indexOf = new Map(ids.map((id, index) => [id, index]));
  const linked = ids.map(() => new Set<number>());
  const edges: Array<[number, number]> = [];
  const openEdges = new Set<number>();
  const devices = ids.map((): ComponentDescriptor[] => []);
  const deviceById = new Map(network.components
    .filter((item) => item.kind !== 'bus' && item.kind !== 'ground')
    .map((item) => [item.id, item]));
  // Lines in service first: a pair of buses is open only if all its lines are.
  const ordered = [...network.connections]
    .sort((left, right) => Number(left.outOfService ?? false) - Number(right.outOfService ?? false));
  for (const connection of ordered) {
    const a = indexOf.get(connection.source);
    const b = indexOf.get(connection.target);
    const device = deviceById.get(a === undefined ? connection.source : connection.target);
    if (device && (a === undefined) !== (b === undefined)) {
      devices[a ?? b!].push(device);
      continue;
    }
    if (a === undefined || b === undefined || a === b || linked[a].has(b)) {
      continue;
    }
    linked[a].add(b);
    linked[b].add(a);
    if (connection.outOfService) {
      openEdges.add(edges.length);
    }
    edges.push([a, b]);
  }
  return {
    ids,
    names: buses.map((bus) => bus.name),
    indexOf,
    neighbors: linked.map((set) => [...set]),
    edges,
    openEdges,
    devices,
    active: devices.map((items) => items.some(
      (item) => item.kind !== 'load' && item.kind !== 'capacitor' && !item.outOfService,
    )),
  };
}

/** Buses at most `hops` lines away from a bus, nearest first. */
export function neighborhoodOf(graph: TopologyGraph, busId: string, hops: number): string[] {
  const start = graph.indexOf.get(busId);
  if (start === undefined) {
    return [];
  }
  const depth = new Map([[start, 0]]);
  const queue = [start];
  for (let head = 0; head < queue.length; head += 1) {
    const next = depth.get(queue[head])! + 1;
    if (next > hops) {
      break;
    }
    for (const neighbor of graph.neighbors[queue[head]]) {
      if (!depth.has(neighbor) && depth.size < MAX_NEIGHBORHOOD_BUSES) {
        depth.set(neighbor, next);
        queue.push(neighbor);
      }
    }
  }
  return queue.map((index) => graph.ids[index]);
}

/**
 * The part of a system to draw around a bus: the given buses with their
 * devices, loads and the lines between them. A bus with lines that leave this
 * part is named "name (+n)".
 */
export function subsystem(snapshot: SystemSnapshot, busIds: string[]): SystemSnapshot {
  const shown = new Set(busIds);
  const normalBuses = new Set(snapshot.components
    .filter((item) => item.kind === 'bus' && !isGroundBus(item))
    .map((item) => item.id));
  const attached = new Set<string>(); // devices, and the ground node of loads
  const outside = new Map<string, number>();
  const connections = snapshot.connections.filter(({ source, target }) => {
    if (shown.has(source) && shown.has(target)) {
      return true;
    }
    if (!shown.has(source) && !shown.has(target)) {
      return false;
    }
    const [inner, other] = shown.has(source) ? [source, target] : [target, source];
    if (normalBuses.has(other)) {
      outside.set(inner, (outside.get(inner) ?? 0) + 1);
      return false;
    }
    attached.add(other);
    return true;
  });
  return {
    ...snapshot,
    components: snapshot.components
      .filter((item) => shown.has(item.id) || attached.has(item.id))
      .map((item) => (outside.has(item.id)
        ? { ...item, name: `${item.name} (+${outside.get(item.id)})` }
        : item)),
    connections,
    signals: [],
    layout: undefined,
  };
}

/** The bus an element belongs to, if it is drawn on the topology. */
export function busOfElement(
  network: Network,
  graph: TopologyGraph,
  element: Selection,
): string | undefined {
  if (!element) {
    return undefined;
  }
  if (element.kind === 'component' && graph.indexOf.has(element.id)) {
    return element.id;
  }
  const connection = network.connections.find((item) => (element.kind === 'connection'
    ? item.id === element.id
    : item.source === element.id || item.target === element.id));
  return [connection?.source, connection?.target]
    .find((id) => id !== undefined && graph.indexOf.has(id));
}
