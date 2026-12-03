import { useEffect, useRef, useState } from 'react';
import { kindLabels } from '../model/flowModel';
import type { TopologyGraph } from '../model/largeSystem';
import { createTopologyLayout, type TopologyLayout } from '../model/topologyLayout';

interface Props {
  graph: TopologyGraph;
  /** Last opened bus, marked on the overview. */
  focusId?: string;
  onOpenBus: (busId: string) => void;
}

interface View {
  scale: number;
  x: number;
  y: number;
}

interface OverviewState {
  layout: TopologyLayout;
  /** Finished refinement steps. */
  done: number;
  /** Set once the user zoomed or panned; otherwise the view fits the system. */
  view?: View;
}

// Layouts are kept while the panel is open, so returning from a bus is immediate.
const states = new WeakMap<TopologyGraph, OverviewState>();

/** The hover box lists at most this many devices. */
const MAX_HINT_DEVICES = 12;

/** Buses and lines of a large system on one canvas. Click a bus to open its surroundings. */
export function TopologyOverview({ graph, focusId, onOpenBus }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fitRef = useRef<() => void>(() => {});
  const openRef = useRef(onOpenBus);
  const [hint, setHint] = useState<{ bus: number; x: number; y: number }>();
  useEffect(() => {
    openRef.current = onOpenBus;
  }, [onOpenBus]);

  useEffect(() => {
    const canvas = canvasRef.current!;
    const context = canvas.getContext('2d')!;
    const state = states.get(graph) ?? { layout: createTopologyLayout(graph), done: 0 };
    states.set(graph, state);
    const { layout } = state;
    const { x, y } = layout;
    const focus = focusId === undefined ? -1 : graph.indexOf.get(focusId) ?? -1;
    let view: View = state.view ?? { scale: 1, x: 0, y: 0 };
    let hovered = -1;
    let frame = 0;

    const px = (i: number) => view.x + view.scale * x[i];
    const py = (i: number) => view.y + view.scale * y[i];
    const minRadius = x.length > 1000 ? 1.3 : 3;
    const radius = () => Math.min(6, Math.max(minRadius, 5 * view.scale));

    const fit = () => {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < x.length; i += 1) {
        minX = Math.min(minX, x[i]);
        maxX = Math.max(maxX, x[i]);
        minY = Math.min(minY, y[i]);
        maxY = Math.max(maxY, y[i]);
      }
      const { clientWidth: width, clientHeight: height } = canvas;
      const scale = Math.min(width / (maxX - minX + 60), height / (maxY - minY + 60), 3);
      view = {
        scale,
        x: width / 2 - scale * (minX + maxX) / 2,
        y: height / 2 - scale * (minY + maxY) / 2,
      };
    };

    const draw = () => {
      const ratio = window.devicePixelRatio || 1;
      const { clientWidth: width, clientHeight: height } = canvas;
      if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
      }
      const style = getComputedStyle(canvas);
      const accent = style.getPropertyValue('--vscode-focusBorder').trim() || '#4aa8ff';
      const r = radius();
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);

      context.strokeStyle = style.color;
      context.globalAlpha = 0.45;
      context.lineWidth = Math.min(1.4, Math.max(0.4, view.scale));
      for (const open of graph.openEdges.size > 0 ? [false, true] : [false]) {
        context.setLineDash(open ? [4, 4] : []);
        context.beginPath();
        graph.edges.forEach(([a, b], index) => {
          if (graph.openEdges.has(index) === open) {
            context.moveTo(px(a), py(a));
            context.lineTo(px(b), py(b));
          }
        });
        context.stroke();
      }
      context.setLineDash([]);
      context.globalAlpha = 1;

      const visible: number[] = [];
      for (let i = 0; i < x.length; i += 1) {
        if (px(i) > -50 && py(i) > -20 && px(i) < width + 50 && py(i) < height + 20) {
          visible.push(i);
        }
      }
      const dots = (buses: number[], size: number, color: string) => {
        context.fillStyle = color;
        context.beginPath();
        for (const i of buses) {
          context.moveTo(px(i) + size, py(i));
          context.arc(px(i), py(i), size, 0, 2 * Math.PI);
        }
        context.fill();
      };
      const activeColor = style.getPropertyValue('--vscode-charts-orange').trim() || '#ffa657';
      dots(visible.filter((i) => !graph.active[i]), r, style.color);
      dots([focus, hovered].filter((i) => i >= 0), r + 3, accent);
      dots(visible.filter((i) => graph.active[i]), r + 1, activeColor);

      // Bus names only once there is room for them.
      if (view.scale > 0.75) {
        context.fillStyle = style.color;
        context.font = `11px ${style.fontFamily}`;
        for (const i of visible) {
          context.fillText(graph.names[i], px(i) + r + 2, py(i) - r);
        }
      }
    };

    // Refine the layout for a few milliseconds per frame until it is finished.
    const tick = () => {
      const until = performance.now() + 25;
      while (state.done < layout.steps && performance.now() < until) {
        layout.step(state.done / layout.steps);
        state.done += 1;
      }
      if (!state.view) {
        fit();
      }
      draw();
      if (state.done < layout.steps) {
        frame = requestAnimationFrame(tick);
      }
    };
    const redraw = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(tick);
    };
    const setView = (next: View) => {
      view = next;
      state.view = next;
      setHint(undefined);
      redraw();
    };
    fitRef.current = () => {
      state.view = undefined;
      redraw();
    };

    const positionOf = (event: MouseEvent) => {
      const box = canvas.getBoundingClientRect();
      return { x: event.clientX - box.left, y: event.clientY - box.top };
    };
    const busAt = (position: { x: number; y: number }): number => {
      let best = -1;
      let bestDistance = radius() + 6;
      for (let i = 0; i < x.length; i += 1) {
        const distance = Math.hypot(px(i) - position.x, py(i) - position.y);
        if (distance < bestDistance) {
          best = i;
          bestDistance = distance;
        }
      }
      return best;
    };

    let press: { x: number; y: number; view: View; dragged: boolean } | undefined;
    const onDown = (event: PointerEvent) => {
      if (event.button === 0) {
        press = { ...positionOf(event), view, dragged: false };
        canvas.setPointerCapture(event.pointerId);
      }
    };
    const onMove = (event: PointerEvent) => {
      const position = positionOf(event);
      if (press) {
        const dx = position.x - press.x;
        const dy = position.y - press.y;
        press.dragged ||= Math.hypot(dx, dy) > 4;
        if (press.dragged) {
          setView({ ...press.view, x: press.view.x + dx, y: press.view.y + dy });
        }
        return;
      }
      const bus = busAt(position);
      if (bus !== hovered) {
        hovered = bus;
        canvas.style.cursor = bus >= 0 ? 'pointer' : '';
        setHint(bus >= 0 ? { bus, ...position } : undefined);
        redraw();
      }
    };
    const onUp = (event: PointerEvent) => {
      const bus = press && !press.dragged ? busAt(positionOf(event)) : -1;
      press = undefined;
      if (bus >= 0) {
        openRef.current(graph.ids[bus]);
      }
    };
    const onCancel = () => {
      press = undefined;
    };
    const onLeave = () => {
      hovered = -1;
      setHint(undefined);
      redraw();
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const position = positionOf(event);
      const scale = Math.min(8, Math.max(0.005, view.scale * Math.exp(-event.deltaY * 0.0015)));
      const zoom = scale / view.scale;
      setView({
        scale,
        x: position.x - (position.x - view.x) * zoom,
        y: position.y - (position.y - view.y) * zoom,
      });
    };

    const observer = new ResizeObserver(redraw);
    observer.observe(canvas);
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onCancel);
    canvas.addEventListener('pointerleave', onLeave);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    redraw();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerup', onUp);
      canvas.removeEventListener('pointercancel', onCancel);
      canvas.removeEventListener('pointerleave', onLeave);
      canvas.removeEventListener('wheel', onWheel);
    };
  }, [graph, focusId]);

  return (
    <div className="topology-overview">
      <canvas ref={canvasRef} aria-label="Topology overview" />
      <div className="overview-bar">
        <span>{graph.ids.length} buses · {graph.edges.length} lines · click a bus to see its surroundings</span>
        <span className="overview-legend" title="Buses with a generator, converter, grid or other active device">
          <i /> active device
        </span>
        <button type="button" onClick={() => fitRef.current()} title="Show the whole system">Fit</button>
      </div>
      {hint && (
        <div className="overview-hint" style={{ left: hint.x + 12, top: hint.y + 12 }}>
          <strong>{graph.names[hint.bus]}</strong>
          {graph.devices[hint.bus].slice(0, MAX_HINT_DEVICES).map((device) => (
            <div key={device.id}>
              {device.name}{' '}
              <span className="overview-hint-device">
                {kindLabels[device.kind]}{device.outOfService ? ', out of service' : ''}
              </span>
            </div>
          ))}
          {graph.devices[hint.bus].length > MAX_HINT_DEVICES && (
            <div className="overview-hint-device">+{graph.devices[hint.bus].length - MAX_HINT_DEVICES} more</div>
          )}
        </div>
      )}
    </div>
  );
}
