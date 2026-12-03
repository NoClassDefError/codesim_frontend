import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { SignalSidebar } from './SignalSidebar';
import type {
  CurveElement,
  CurveRequest,
  SignalDescriptor,
  SystemSnapshot,
} from '../model/types';
import { evaluateFormula, type CompiledFormula } from '../model/signalFormula';
import {
  defaultPlots,
  elementKey,
  elementPlots,
  initialPlots,
  matchesModel,
  plotsEverything,
  withAngleUnit,
  withCurves,
  type PlotDefinition,
  type SignalModelFilter,
} from '../model/signalModel';
import {
  arrayStats,
  decimateIndices,
  visibleIndexRange,
  type NumericRange,
} from '../model/chartMath';

// Drawing width until the chart is measured, and the narrowest one drawn.
const initialWidth = 1000;
const minimumWidth = 280;
// Below this width the time axis gets fewer ticks.
const narrowWidth = 480;
const height = 224;
const margin = { left: 60, right: 72, top: 20, bottom: 28 };
// Time slots per trace; each keeps up to four samples (first/min/max/last).
const plotBuckets = 600;

interface DerivedSignalDefinition {
  id: string;
  formula: CompiledFormula;
}

interface ChartSeries {
  signal: SignalDescriptor;
  label: string;
  color: string;
  dashed?: boolean;
}

interface PlotPanelProps {
  plotId: string;
  active: boolean;
  title: string;
  series: ChartSeries[];
  xRange: NumericRange;
  rightSeries?: ChartSeries[];
  rightLabel?: string;
  /** Shown when there is no curve to draw. */
  emptyText: string;
  selectedSignalId: string;
  onSelect: (plotId: string) => void;
  onClose: (plotId: string) => void;
  onRemoveSignal: (plotId: string, signalId: string) => void;
  onZoomRange: (range: NumericRange) => void;
}

interface MarqueeSelection {
  pointerId: number;
  startX: number;
  currentX: number;
}

const noSeries: ChartSeries[] = [];

function finiteExtent(series: ChartSeries[], xRange: NumericRange): NumericRange {
  let minimum = Number.POSITIVE_INFINITY;
  let maximum = Number.NEGATIVE_INFINITY;
  for (const item of series) {
    const { time, values } = item.signal;
    const count = Math.min(time.length, values.length);
    const timeStats = arrayStats(time);
    if (xRange[0] <= timeStats.minimum && xRange[1] >= timeStats.maximum) {
      const valueStats = arrayStats(values);
      minimum = Math.min(minimum, valueStats.minimum);
      maximum = Math.max(maximum, valueStats.maximum);
      continue;
    }
    const [start, end] = visibleIndexRange(time, count, xRange[0], xRange[1]);
    for (let index = start; index < end; index += 1) {
      const value = values[index];
      if (Number.isFinite(value)) {
        minimum = Math.min(minimum, value);
        maximum = Math.max(maximum, value);
      }
    }
  }
  if (!Number.isFinite(minimum) || !Number.isFinite(maximum)) {
    return [0, 1];
  }
  // Rounding noise around zero (an angle relative to itself) is a constant zero.
  if (Math.max(Math.abs(minimum), Math.abs(maximum)) < 1e-12) {
    minimum = 0;
    maximum = 0;
  }
  if (minimum === maximum) {
    const padding = Math.max(Math.abs(minimum) * 0.05, 0.05);
    minimum -= padding;
    maximum += padding;
  } else {
    const padding = (maximum - minimum) * 0.08;
    minimum -= padding;
    maximum += padding;
  }
  return [minimum, maximum];
}

function timeExtent(signals: SignalDescriptor[]): NumericRange {
  let minimum = Number.POSITIVE_INFINITY;
  let maximum = Number.NEGATIVE_INFINITY;
  for (const signal of signals) {
    const stats = arrayStats(signal.time);
    minimum = Math.min(minimum, stats.minimum);
    maximum = Math.max(maximum, stats.maximum);
  }
  return Number.isFinite(minimum) && Number.isFinite(maximum) && minimum !== maximum
    ? [minimum, maximum]
    : [0, 1];
}

function tickLabel(value: number): string {
  const magnitude = Math.abs(value);
  if (!Number.isFinite(value)) {
    return String(value);
  }
  if ((magnitude > 0 && magnitude < 0.001) || magnitude >= 1000) {
    return value.toExponential(1);
  }
  return value.toFixed(magnitude < 10 ? 2 : 1).replace(/\.00$/, '');
}

interface AxisLabels {
  labels: string[];
  /** Power of ten shared by all ticks, such as "×e-3"; empty for e0. */
  multiplier: string;
}

/**
 * Tick labels with two significant digits and one power of ten for the axis.
 * A narrow range (such as 0.999 to 1.001) gets the fewest extra digits that
 * keep its ticks distinct.
 */
function axisLabels(ticks: number[]): AxisLabels {
  const maximum = Math.max(...ticks.map(Math.abs));
  if (!Number.isFinite(maximum) || maximum === 0) {
    return { labels: ticks.map(String), multiplier: '' };
  }
  const exponent = Number(maximum.toExponential(1).split('e')[1]);
  // Ticks that miss zero only by rounding noise are zero.
  const mantissas = ticks.map((tick) =>
    Math.abs(tick) < maximum * 1e-9 ? 0 : tick / 10 ** exponent);
  const format = (digits: number) => mantissas.map((value) =>
    value === 0 ? '0' : value.toPrecision(digits));
  let labels = format(2);
  for (let digits = 3; digits <= 8 && new Set(labels).size < labels.length; digits += 1) {
    labels = format(digits);
  }
  return {
    labels,
    multiplier: exponent === 0 ? '' : `×e${exponent}`,
  };
}

interface PointsCacheEntry {
  time: readonly number[];
  key: string;
  points: string;
}

// One entry per trace: re-rendering a plot whose data and axes did not
// change (selection, legend clicks, other plots updating) reuses the string.
const pointsCache = new WeakMap<readonly number[], PointsCacheEntry>();

function pointsFor(
  signal: SignalDescriptor,
  xRange: NumericRange,
  yRange: NumericRange,
  width: number,
): string {
  const count = Math.min(signal.time.length, signal.values.length);
  if (count === 0) {
    return '';
  }
  const key = `${width}|${count}|${xRange[0]}|${xRange[1]}|${yRange[0]}|${yRange[1]}`;
  const cached = pointsCache.get(signal.values);
  if (cached && cached.time === signal.time && cached.key === key) {
    return cached.points;
  }

  const plotWidth = width - margin.left - margin.right;
  const plotHeight = height - margin.top - margin.bottom;
  const xSpan = Math.max(xRange[1] - xRange[0], 1e-12);
  const ySpan = Math.max(yRange[1] - yRange[0], 1e-12);
  const [start, end] = visibleIndexRange(signal.time, count, xRange[0], xRange[1]);
  const parts: string[] = [];
  for (const index of decimateIndices(signal.time, signal.values, start, end, plotBuckets)) {
    if (index < 0) {
      continue;
    }
    const x = margin.left + ((signal.time[index] - xRange[0]) / xSpan) * plotWidth;
    const y = margin.top + (1 - (signal.values[index] - yRange[0]) / ySpan) * plotHeight;
    parts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  const points = parts.join(' ');
  pointsCache.set(signal.values, { time: signal.time, key, points });
  return points;
}

const PlotPanel = memo(function PlotPanel({
  plotId,
  active,
  title,
  series,
  xRange,
  rightSeries = noSeries,
  rightLabel,
  emptyText,
  selectedSignalId,
  onSelect,
  onClose,
  onRemoveSignal,
  onZoomRange,
}: PlotPanelProps) {
  // The chart is drawn 1:1 at the width it is shown, so it fills the space up to the signal pane.
  const [width, setWidth] = useState(initialWidth);
  const measureChart = useCallback((svg: SVGSVGElement) => {
    const apply = (measured: number) => {
      // Zero while the panel is hidden: keep the last width.
      if (measured > 0) {
        setWidth(Math.max(minimumWidth, Math.round(measured)));
      }
    };
    apply(svg.getBoundingClientRect().width);
    const observer = new ResizeObserver(([entry]) => apply(entry.contentRect.width));
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);
  const dragRef = useRef<MarqueeSelection | null>(null);
  const [marquee, setMarquee] = useState<MarqueeSelection | null>(null);
  const allSeries = [...series, ...rightSeries];
  const leftRange = finiteExtent(series, xRange);
  const rightRange = finiteExtent(rightSeries, xRange);
  const xTickSteps = width < narrowWidth ? 2 : 4;
  const xTicks = Array.from({ length: xTickSteps + 1 }, (_, index) =>
    xRange[0] + ((xRange[1] - xRange[0]) * index) / xTickSteps,
  );
  const yTicks = Array.from({ length: 5 }, (_, index) =>
    leftRange[0] + ((leftRange[1] - leftRange[0]) * index) / 4,
  );
  const rightTicks = Array.from({ length: 5 }, (_, index) =>
    rightRange[0] + ((rightRange[1] - rightRange[0]) * index) / 4,
  );
  const xAxis = axisLabels(xTicks);
  const yAxis = axisLabels(yTicks);
  const rightAxis = axisLabels(rightTicks);
  const plotWidth = width - margin.left - margin.right;
  const plotHeight = height - margin.top - margin.bottom;

  const pointerPosition = (
    svg: SVGSVGElement,
    clientX: number,
    clientY: number,
  ) => {
    const bounds = svg.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) {
      return null;
    }
    return {
      x: ((clientX - bounds.left) / bounds.width) * width,
      y: ((clientY - bounds.top) / bounds.height) * height,
    };
  };

  const handlePointerDown = (event: React.PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) {
      return;
    }
    const point = pointerPosition(event.currentTarget, event.clientX, event.clientY);
    if (
      !point
      || point.x < margin.left
      || point.x > width - margin.right
      || point.y < margin.top
      || point.y > height - margin.bottom
    ) {
      return;
    }
    const selection = {
      pointerId: event.pointerId,
      startX: point.x,
      currentX: point.x,
    };
    dragRef.current = selection;
    setMarquee(selection);
    onSelect(plotId);
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };

  const handlePointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
    const selection = dragRef.current;
    if (!selection || selection.pointerId !== event.pointerId) {
      return;
    }
    const point = pointerPosition(event.currentTarget, event.clientX, event.clientY);
    if (!point) {
      return;
    }
    const next = {
      ...selection,
      currentX: Math.min(width - margin.right, Math.max(margin.left, point.x)),
    };
    dragRef.current = next;
    setMarquee(next);
    event.preventDefault();
  };

  const finishMarquee = (
    event: React.PointerEvent<SVGSVGElement>,
    applyZoom: boolean,
  ) => {
    const selection = dragRef.current;
    if (!selection || selection.pointerId !== event.pointerId) {
      return;
    }
    const point = pointerPosition(event.currentTarget, event.clientX, event.clientY);
    const endX = point
      ? Math.min(width - margin.right, Math.max(margin.left, point.x))
      : selection.currentX;
    dragRef.current = null;
    setMarquee(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (applyZoom && Math.abs(endX - selection.startX) >= 8) {
      const lowX = Math.min(selection.startX, endX);
      const highX = Math.max(selection.startX, endX);
      const span = xRange[1] - xRange[0];
      onZoomRange([
        xRange[0] + ((lowX - margin.left) / plotWidth) * span,
        xRange[0] + ((highX - margin.left) / plotWidth) * span,
      ]);
    }
    event.preventDefault();
  };

  return (
    <section
      className={active ? 'plot-card active' : 'plot-card'}
      onClick={() => onSelect(plotId)}
    >
      <div className="plot-heading">
        <div className="plot-title">
          <span>{title}</span>
          <button
            type="button"
            className="plot-close"
            onClick={(event) => {
              event.stopPropagation();
              onClose(plotId);
            }}
            title={`Close ${title}`}
            aria-label={`Close ${title}`}
          >
            ×
          </button>
        </div>
        <div className="plot-legend">
          {allSeries.map((item) => (
            <button
              type="button"
              key={item.signal.id}
              className={item.signal.id === selectedSignalId ? 'selected' : ''}
              onClick={(event) => {
                event.stopPropagation();
                onRemoveSignal(plotId, item.signal.id);
              }}
              title={`Remove ${item.label} from ${title}`}
            >
              <i
                style={{
                  color: item.color,
                  borderStyle: item.dashed ? 'dashed' : 'solid',
                }}
              />
              {item.label}
              <b>×</b>
            </button>
          ))}
        </div>
      </div>
      {allSeries.length === 0 ? (
        <div className="plot-empty">{emptyText}</div>
      ) : (
        <svg
          ref={measureChart}
          className="signal-chart"
          viewBox={`0 0 ${width} ${height}`}
          aria-label={`${title}. Drag horizontally across the plot to zoom.`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(event) => finishMarquee(event, true)}
          onPointerCancel={(event) => finishMarquee(event, false)}
        >
          <rect
            className="chart-background"
            x={margin.left}
            y={margin.top}
            width={plotWidth}
            height={plotHeight}
          />
          {yTicks.map((tick, index) => {
            const y = margin.top + plotHeight - (plotHeight * index) / 4;
            return (
              <g key={`y-${tick}`}>
                <line
                  className="chart-grid"
                  x1={margin.left}
                  y1={y}
                  x2={width - margin.right}
                  y2={y}
                />
                <text className="chart-tick" x={margin.left - 10} y={y + 4} textAnchor="end">
                  {yAxis.labels[index]}
                </text>
              </g>
            );
          })}
          {xTicks.map((tick, index) => {
            const x = margin.left + (plotWidth * index) / xTickSteps;
            return (
              <g key={`x-${tick}`}>
                <line
                  className="chart-grid chart-grid-vertical"
                  x1={x}
                  y1={margin.top}
                  x2={x}
                  y2={height - margin.bottom}
                />
                <text className="chart-tick" x={x} y={height - 9} textAnchor="middle">
                  {xAxis.labels[index]}
                </text>
              </g>
            );
          })}
          {/* Powers of ten: right end of the time axis, top of the value axes. */}
          <text className="chart-tick" x={width - 6} y={height - 9} textAnchor="end">
            {`${xAxis.multiplier} s`.trim()}
          </text>
          {series.length > 0 && (
            <text className="chart-tick" x={margin.left} y={margin.top - 6}>
              {yAxis.multiplier}
            </text>
          )}
          {rightSeries.length > 0 && (
            <text className="chart-tick" x={width - margin.right} y={margin.top - 6} textAnchor="end">
              {rightAxis.multiplier}
            </text>
          )}
          <line
            className="chart-axis"
            x1={margin.left}
            y1={height - margin.bottom}
            x2={width - margin.right}
            y2={height - margin.bottom}
          />
          <line
            className="chart-axis"
            x1={margin.left}
            y1={margin.top}
            x2={margin.left}
            y2={height - margin.bottom}
          />
          {rightSeries.length > 0 && (
            <>
              <line
                className="chart-axis"
                x1={width - margin.right}
                y1={margin.top}
                x2={width - margin.right}
                y2={height - margin.bottom}
              />
              {rightTicks.map((tick, index) => {
                const y = margin.top + plotHeight - (plotHeight * index) / 4;
                return (
                  <text
                    className="chart-tick chart-tick-right"
                    key={`right-${tick}`}
                    x={width - margin.right + 10}
                    y={y + 4}
                  >
                    {rightAxis.labels[index]}
                  </text>
                );
              })}
            </>
          )}
          {series.map((item) => (
            <polyline
              key={item.signal.id}
              points={pointsFor(item.signal, xRange, leftRange, width)}
              className={item.signal.id === selectedSignalId ? 'chart-line selected' : 'chart-line'}
              style={{ stroke: item.color }}
              strokeDasharray={item.dashed ? '9 6' : undefined}
            />
          ))}
          {rightSeries.map((item) => (
            <polyline
              key={item.signal.id}
              points={pointsFor(item.signal, xRange, rightRange, width)}
              className={item.signal.id === selectedSignalId ? 'chart-line selected' : 'chart-line'}
              style={{ stroke: item.color }}
              strokeDasharray={item.dashed ? '9 6' : undefined}
            />
          ))}
          {marquee && (
            <rect
              className="chart-marquee"
              x={Math.min(marquee.startX, marquee.currentX)}
              y={margin.top}
              width={Math.abs(marquee.currentX - marquee.startX)}
              height={plotHeight}
            />
          )}
          {rightLabel && rightSeries.length > 0 && (
            <text
              className="chart-label chart-label-right"
              x={width - 15}
              y={height / 2}
              textAnchor="middle"
              transform={`rotate(90 ${width - 15} ${height / 2})`}
            >
              {rightLabel}
            </text>
          )}
        </svg>
      )}
    </section>
  );
});

function asSeries(
  signals: SignalDescriptor[],
  label: (signal: SignalDescriptor, index: number) => string,
): ChartSeries[] {
  return signals.map((signal, index) => ({
    signal,
    label: label(signal, index),
    color: `hsl(${(index * 137.508 + 198) % 360} 72% 64%)`,
  }));
}

const modelFilters: Array<{ value: SignalModelFilter; label: string; title: string }> = [
  { value: 'both', label: 'Both', title: 'Show EMT and RMS curves' },
  { value: 'EMT', label: 'EMT', title: 'Show EMT curves only' },
  { value: 'RMS', label: 'RMS', title: 'Show RMS curves only' },
];
const noElements: CurveElement[] = [];

interface Props {
  snapshot: SystemSnapshot;
  /** Requests from the topology so far, oldest first. */
  curveRequests: CurveRequest[];
}

export function WaveformPanel({ snapshot, curveRequests }: Props) {
  const [plots, setPlots] = useState<PlotDefinition[]>(() => initialPlots(snapshot));
  const [modelFilter, setModelFilter] = useState<SignalModelFilter>('both');
  // Elements picked on the topology: signals that arrive later (a new run) join
  // them. 'default' fills the four figures with the whole system if it is small.
  const [shown, setShown] = useState<CurveElement[] | 'default'>('default');
  const [selectedPlotId, setSelectedPlotId] = useState('plot-voltage');
  const [selectedSignalId, setSelectedSignalId] = useState('');
  const [sidebarWidth, setSidebarWidth] = useState(260);
  const [derivedDefinitions, setDerivedDefinitions] = useState<DerivedSignalDefinition[]>([]);
  const [layoutSystemId, setLayoutSystemId] = useState(snapshot.system.id);
  const plotCounter = useRef(5);
  const calculationCounter = useRef(1);

  const allSignals = useMemo(() => {
    const signals = snapshot.signals.map(withAngleUnit);
    const signalsById = new Map(signals.map((signal) => [signal.id, signal]));
    for (const definition of derivedDefinitions) {
      const result = evaluateFormula(definition.formula, signalsById);
      if (!result) {
        continue;
      }
      const signal: SignalDescriptor = {
        id: definition.id,
        ownerId: snapshot.system.id,
        ownerKind: 'system',
        category: 'output',
        label: definition.formula.label,
        ...result,
      };
      signals.push(signal);
      signalsById.set(signal.id, signal);
    }
    return signals;
  }, [derivedDefinitions, snapshot.signals, snapshot.system.id]);
  const visibleSignals = useMemo(
    () => allSignals.filter((signal) => matchesModel(signal, modelFilter)),
    [allSignals, modelFilter],
  );
  const fullTimeRange = useMemo(() => timeExtent(visibleSignals), [visibleSignals]);
  // null follows the full range, so a streaming run keeps growing on screen
  // without a state update (and an extra render) for every flush.
  const [zoomWindow, setZoomWindow] = useState<NumericRange | null>(null);
  const visibleTimeRange = useMemo<NumericRange>(() => {
    if (!zoomWindow) {
      return fullTimeRange;
    }
    const start = Math.max(zoomWindow[0], fullTimeRange[0]);
    const end = Math.min(zoomWindow[1], fullTimeRange[1]);
    return start < end ? [start, end] : fullTimeRange;
  }, [fullTimeRange, zoomWindow]);

  // Signal ids the plot layout has already seen. Signals that appear later
  // (an RMS run next to an EMT one, or the reverse) join their fixed figure;
  // a repeated run has the same ids, so it keeps the user's figures and curves.
  const knownSignalIds = useRef(new Set(snapshot.signals.map((signal) => signal.id)));

  useEffect(() => {
    if (snapshot.system.id !== layoutSystemId) {
      knownSignalIds.current = new Set(snapshot.signals.map((signal) => signal.id));
      setPlots(initialPlots(snapshot));
      setShown('default');
      setModelFilter('both');
      setSelectedPlotId('plot-voltage');
      setSelectedSignalId('');
      setDerivedDefinitions([]);
      setZoomWindow(null);
      setLayoutSystemId(snapshot.system.id);
      calculationCounter.current = 1;
    } else if (snapshot.signals.length === 0) {
      setZoomWindow(null);
    } else {
      const known = knownSignalIds.current;
      const added = snapshot.signals.filter((signal) => !known.has(signal.id));
      if (added.length === 0) {
        return;
      }
      added.forEach((signal) => known.add(signal.id));
      if (shown !== 'default') {
        const addedIds = new Set(added.map((signal) => signal.id));
        const curves = elementPlots(snapshot, snapshot.signals, shown).map((plot) => (
          { ...plot, signalIds: plot.signalIds.filter((id) => addedIds.has(id)) }
        ));
        setPlots((current) => withCurves(current, curves, 'add'));
        return;
      }
      if (!plotsEverything(snapshot)) {
        return;
      }
      const additions = new Map(
        defaultPlots(added).map((plot) => [plot.id, plot.signalIds]),
      );
      setPlots((current) => current.map((plot) => {
        const ids = additions.get(plot.id)?.filter((id) => !plot.signalIds.includes(id));
        return ids && ids.length > 0 ? { ...plot, signalIds: [...plot.signalIds, ...ids] } : plot;
      }));
    }
  }, [layoutSystemId, shown, snapshot]);

  // Declared after the layout effect: a request that arrives together with a new
  // system applies to that system's fresh layout.
  const appliedRequests = useRef(0);
  useEffect(() => {
    const requests = curveRequests.slice(appliedRequests.current);
    appliedRequests.current = curveRequests.length;
    for (const { elements, mode } of requests) {
      const curves = elementPlots(snapshot, snapshot.signals, elements);
      setPlots((current) => withCurves(current, curves, mode));
      setShown((current) => {
        if (mode === 'add' && current === 'default' && plotsEverything(snapshot)) {
          return current;
        }
        const kept = mode === 'add' && current !== 'default' ? current : noElements;
        const keys = new Set(kept.map(elementKey));
        return [...kept, ...elements.filter((element) => !keys.has(elementKey(element)))];
      });
    }
  }, [curveRequests, snapshot]);

  const signalsById = useMemo(
    () => new Map(allSignals.map((signal) => [signal.id, signal])),
    [allSignals],
  );
  // The sidebar only lists ids, labels, units and owners. Keep one array for
  // as long as those are unchanged so the list is not re-rendered for every
  // streamed flush (the descriptor objects change, the catalog does not).
  const signalCatalogKey = visibleSignals
    .map((signal) => [
      signal.id,
      signal.label,
      signal.unit,
      signal.ownerKind ?? '',
      signal.ownerId ?? signal.componentId ?? '',
    ].join('\u0001'))
    .join('\u0002');
  const signalCatalog = useMemo(() => visibleSignals, [signalCatalogKey]);
  // Closing the selected plot falls back to the first remaining plot.
  const selectedPlot = plots.find((plot) => plot.id === selectedPlotId) ?? plots[0];
  const activePlotId = selectedPlot?.id ?? '';
  const assignedSignalIds = useMemo(
    () => new Set(selectedPlot?.signalIds ?? []),
    [selectedPlot],
  );

  const plotViews = useMemo(() => plots.map((plot) => {
    const plotSignals = plot.signalIds
      .map((id) => signalsById.get(id))
      .filter((signal): signal is SignalDescriptor => Boolean(signal));
    // Colors follow the unfiltered list, so switching EMT/RMS does not recolor curves.
    const series = asSeries(plotSignals, (signal) => signal.label)
      .filter((item) => matchesModel(item.signal, modelFilter));
    const units = new Set(series.map((item) => item.signal.unit).filter(Boolean));
    return {
      plot,
      title: units.size > 0 ? `${plot.title} (${[...units].join(', ')})` : plot.title,
      series,
      emptyText: plotSignals.length > 0
        ? `No ${modelFilter} curves here. Switch to Both to see the others.`
        : 'No curves. Select devices, nodes or lines in the System Viewer, or add them from the signal list.',
    };
  }), [modelFilter, plots, signalsById]);

  const addPlot = () => {
    const id = `plot-custom-${plotCounter.current}`;
    const next = { id, title: `Plot ${plotCounter.current}`, signalIds: [] };
    plotCounter.current += 1;
    setPlots((current) => [...current, next]);
    setSelectedPlotId(id);
  };

  const closePlot = useCallback((plotId: string) => {
    setPlots((current) => current.filter((plot) => plot.id !== plotId));
  }, []);

  const closeAll = () => {
    setPlots([]);
    setShown(noElements);
    setSelectedSignalId('');
  };

  const openFixedFigures = () => {
    setPlots(initialPlots(snapshot));
    setShown('default');
    setSelectedPlotId('plot-voltage');
  };

  const addSignal = useCallback((signal: SignalDescriptor) => {
    setSelectedSignalId(signal.id);
    if (!activePlotId) {
      const id = `plot-custom-${plotCounter.current}`;
      plotCounter.current += 1;
      setPlots((current) => [...current, { id, title: 'New plot', signalIds: [signal.id] }]);
      setSelectedPlotId(id);
      return;
    }
    setPlots((current) => current.map((plot) =>
      plot.id === activePlotId && !plot.signalIds.includes(signal.id)
        ? { ...plot, signalIds: [...plot.signalIds, signal.id] }
        : plot,
    ));
  }, [activePlotId]);

  const removeSignal = useCallback((plotId: string, signalId: string) => {
    setPlots((current) => current.map((plot) =>
      plot.id === plotId
        ? { ...plot, signalIds: plot.signalIds.filter((id) => id !== signalId) }
        : plot,
    ));
    setSelectedSignalId((current) => (current === signalId ? '' : current));
  }, []);

  const calculateSignal = useCallback((formula: CompiledFormula) => {
    const id = `calculated-${calculationCounter.current}`;
    calculationCounter.current += 1;
    setDerivedDefinitions((current) => [...current, { id, formula }]);
    setSelectedSignalId(id);
    if (!activePlotId) {
      const plotId = `plot-custom-${plotCounter.current}`;
      plotCounter.current += 1;
      setPlots((current) => [...current, { id: plotId, title: 'New plot', signalIds: [id] }]);
      setSelectedPlotId(plotId);
      return;
    }
    setPlots((current) => current.map((plot) =>
      plot.id === activePlotId
        ? { ...plot, signalIds: [...plot.signalIds, id] }
        : plot,
    ));
  }, [activePlotId]);

  const fullSpan = fullTimeRange[1] - fullTimeRange[0];
  const visibleSpan = visibleTimeRange[1] - visibleTimeRange[0];
  const availablePan = Math.max(0, fullSpan - visibleSpan);
  const panPosition = availablePan > 0
    ? ((visibleTimeRange[0] - fullTimeRange[0]) / availablePan) * 1000
    : 0;

  const zoomTime = (scale: number) => {
    const [start, end] = visibleTimeRange;
    const minimumSpan = Math.max(fullSpan / 500, Number.EPSILON);
    const nextSpan = Math.min(fullSpan, Math.max(minimumSpan, (end - start) * scale));
    if (nextSpan >= fullSpan) {
      setZoomWindow(null);
      return;
    }
    const center = (start + end) / 2;
    const nextStart = Math.min(
      fullTimeRange[1] - nextSpan,
      Math.max(fullTimeRange[0], center - nextSpan / 2),
    );
    setZoomWindow([nextStart, nextStart + nextSpan]);
  };

  const panTime = (position: number) => {
    const start = fullTimeRange[0] + (availablePan * position) / 1000;
    setZoomWindow([start, start + visibleSpan]);
  };

  const zoomToRange = useCallback((range: NumericRange) => {
    setZoomWindow(range);
  }, []);

  return (
    <section
      className="signals-workspace"
      style={{ '--signal-sidebar-width': `${sidebarWidth}px` } as CSSProperties}
    >
      <section className="waveform-panel" aria-label="Simulation plots">
        <div className="waveform-header" role="toolbar" aria-label="Plot and time controls">
          <div className="plot-controls">
            <div className="control-group">
              <button
                type="button"
                onClick={addPlot}
                title="Create a new empty plot"
                aria-label="Create a new empty plot"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
              <button
                type="button"
                onClick={closeAll}
                disabled={plots.length === 0}
                title="Close all figures"
                aria-label="Close all figures"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13" />
                </svg>
              </button>
            </div>
            <div className="control-group model-switch" role="group" aria-label="Simulation shown">
              {modelFilters.map((item) => (
                <button
                  type="button"
                  key={item.value}
                  className={item.value === modelFilter ? 'active' : ''}
                  aria-pressed={item.value === modelFilter}
                  onClick={() => setModelFilter(item.value)}
                  title={item.title}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
          <div className="time-controls">
            <div className="control-group">
              <button
                type="button"
                onClick={() => zoomTime(2)}
                disabled={visibleSpan >= fullSpan}
                title="Zoom out horizontally"
                aria-label="Zoom out horizontally"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="10.5" cy="10.5" r="6.5" /><path d="m15.5 15.5 5 5M7.5 10.5h6" />
                </svg>
              </button>
              <button
                type="button"
                onClick={() => zoomTime(0.5)}
                disabled={visibleSpan <= fullSpan / 500}
                title="Zoom in horizontally"
                aria-label="Zoom in horizontally"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <circle cx="10.5" cy="10.5" r="6.5" /><path d="m15.5 15.5 5 5M7.5 10.5h6M10.5 7.5v6" />
                </svg>
              </button>
              <button
                type="button"
                onClick={() => setZoomWindow(null)}
                disabled={visibleSpan >= fullSpan}
                title="Show the full time range"
                aria-label="Show the full time range"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 5v14M20 5v14M7.5 12h9M10 9l-3 3 3 3M14 9l3 3-3 3" />
                </svg>
              </button>
            </div>
            <input
              type="range"
              min="0"
              max="1000"
              step="1"
              value={panPosition}
              onChange={(event) => panTime(Number(event.target.value))}
              disabled={availablePan <= 0}
              aria-label="Pan visible time window"
              title="Pan visible time window"
            />
            <output>
              {tickLabel(visibleTimeRange[0])}–{tickLabel(visibleTimeRange[1])} s
            </output>
          </div>
        </div>
        <div className="plot-stack">
          {plots.length === 0 && (
            <div className="plot-layout-empty">
              <span>No plots in the layout.</span>
              <button type="button" onClick={openFixedFigures}>Open voltage, current, power and angle</button>
              <button type="button" onClick={addPlot}>Create plot</button>
            </div>
          )}
          {plotViews.map(({ plot, title, series, emptyText }) => (
            <PlotPanel
              key={plot.id}
              plotId={plot.id}
              active={plot.id === activePlotId}
              title={title}
              series={series}
              xRange={visibleTimeRange}
              emptyText={emptyText}
              selectedSignalId={selectedSignalId}
              onSelect={setSelectedPlotId}
              onClose={closePlot}
              onRemoveSignal={removeSignal}
              onZoomRange={zoomToRange}
            />
          ))}
        </div>
      </section>
      <div
        className="panel-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the signal list"
        title="Drag to resize · double-click to reset"
        onDoubleClick={() => setSidebarWidth(260)}
        onPointerDown={(event) => {
          event.preventDefault();
          const startX = event.clientX;
          const startWidth = sidebarWidth;
          // The sidebar is on the right: dragging left widens it.
          const move = (moveEvent: PointerEvent) => setSidebarWidth(
            Math.round(Math.min(700, Math.max(160, startWidth - (moveEvent.clientX - startX)))),
          );
          const stop = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', stop);
            document.body.classList.remove('panel-resizing');
          };
          window.addEventListener('pointermove', move);
          window.addEventListener('pointerup', stop);
          document.body.classList.add('panel-resizing');
        }}
      />
      <SignalSidebar
        systemName={snapshot.system.name}
        components={snapshot.components}
        connections={snapshot.connections}
        signals={signalCatalog}
        focused={shown === 'default' ? noElements : shown}
        selectedSignalId={selectedSignalId}
        assignedSignalIds={assignedSignalIds}
        targetLabel={selectedPlot?.title ?? 'a new plot'}
        onSelect={addSignal}
        onCalculate={calculateSignal}
      />
    </section>
  );
}
