import { useEffect, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  isInsideVsCode,
  loadSignals,
  onRMSChunk,
  onRMSStarted,
  onShowCurves,
  onSimulationChunk,
  onSimulationStarted,
  onSystemSnapshot,
  requestSystemSnapshot,
  type WithheldSignals,
} from './bridge/vscode';
import { InteractionAnalysisPanel } from './components/InteractionAnalysisPanel';
import { SmallSignalPanel } from './components/SmallSignalPanel';
import { Toolbar } from './components/Toolbar';
import { WaveformPanel } from './components/WaveformPanel';
import { mockSystem } from './model/mockSystem';
import { rmsPlotSignals, SimulationSignalBuffer } from './model/signalModel';
import type { CurveRequest, RMSSimulationDescriptor, SystemSnapshot } from './model/types';

// Live plots are refreshed at most this often while a simulation streams.
// The interval grows with the measured render cost (render ≤ ~20 % of the
// time) so large systems stay responsive instead of re-rendering per chunk.
const minimumFlushInterval = 100;
const maximumFlushInterval = 1000;

/** RMS descriptor shown while an RMS run streams; chunks fill its signals. */
function liveRMSPlaceholder(): RMSSimulationDescriptor {
  return {
    available: true,
    streaming: true,
    model: 'RMS',
    differentialStateNames: [],
    algebraicStateNames: [],
    time_s: [],
    algebraicResidual: [],
    maxAlgebraicResidual: 0,
    signals: [],
  };
}

export function SignalsApp() {
  const [snapshot, setSnapshot] = useState<SystemSnapshot>(() => (
    isInsideVsCode() ? { ...mockSystem, signals: [] } : mockSystem
  ));
  // Stored results waiting for the user's decision to download them.
  const [withheld, setWithheld] = useState<WithheldSignals>();
  const [loadingSignals, setLoadingSignals] = useState(false);
  const [activeTab, setActiveTab] = useState<'time' | 'small-signal' | 'interaction'>('time');

  // Every request from the topology so far; the plots apply the ones they have not seen.
  const [curveRequests, setCurveRequests] = useState<CurveRequest[]>([]);

  useEffect(() => {
    // EMT and RMS runs stream into separate buffers that share one throttle.
    const buffer = new SimulationSignalBuffer();
    const rmsBuffer = new SimulationSignalBuffer();
    let timer: number | undefined;
    let interval = minimumFlushInterval;

    const cancelFlush = () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    };
    const flush = () => {
      timer = undefined;
      if (document.hidden) {
        // Nothing is painted while the panel is hidden; catch up when shown.
        return;
      }
      const signals = buffer.take();
      const rmsSignals = rmsBuffer.take();
      if (!signals && !rmsSignals) {
        return;
      }
      const started = performance.now();
      flushSync(() => setSnapshot((current) => ({
        ...current,
        ...(signals ? { signals } : {}),
        ...(rmsSignals ? {
          rmsSimulation: { ...(current.rmsSimulation ?? liveRMSPlaceholder()), signals: rmsSignals },
        } : {}),
      })));
      const cost = performance.now() - started;
      interval = Math.min(maximumFlushInterval, Math.max(minimumFlushInterval, cost * 4));
    };
    const scheduleFlush = () => {
      if (timer === undefined) {
        timer = window.setTimeout(flush, interval);
      }
    };
    const onVisibilityChange = () => {
      if (!document.hidden && (buffer.pending || rmsBuffer.pending)) {
        cancelFlush();
        flush();
      }
    };

    const unsubscribeSnapshot = onSystemSnapshot((received, _reason, signalsRetained, nextWithheld, rmsSignalsRetained) => {
      cancelFlush();
      setWithheld(nextWithheld);
      setLoadingSignals(false);
      let next = received;
      if (rmsSignalsRetained && next.rmsSimulation) {
        // The host left the RMS waveforms out: this panel already has them (streamed chunks).
        next = { ...next, rmsSimulation: { ...next.rmsSimulation, signals: rmsBuffer.current() } };
      } else {
        rmsBuffer.reset(next.rmsSimulation?.streaming ? next.rmsSimulation.signals : []);
      }
      if (signalsRetained) {
        // The host left the signals out: this panel already has them (streamed
        // chunks, or the previous snapshot), so keep the buffered ones.
        setSnapshot({ ...next, signals: buffer.current() });
        return;
      }
      // Seed the buffers so later chunks extend the snapshot when reopening mid-run.
      buffer.reset(next.signals);
      setSnapshot(next);
    });
    const unsubscribeStarted = onSimulationStarted(() => {
      cancelFlush();
      setWithheld(undefined);
      buffer.reset();
      interval = minimumFlushInterval;
      setActiveTab('time');
      setSnapshot((current) => ({ ...current, signals: [] }));
    });
    const unsubscribeChunk = onSimulationChunk((chunk) => {
      buffer.append(chunk.signals, chunk.sequence === 0, chunk.time);
      scheduleFlush();
    });
    // RMS waveforms stream into the time-domain plots like EMT ones.
    const unsubscribeRMSStarted = onRMSStarted(() => {
      cancelFlush();
      rmsBuffer.reset();
      interval = minimumFlushInterval;
      setActiveTab('time');
      setSnapshot((current) => ({ ...current, rmsSimulation: liveRMSPlaceholder() }));
    });
    const unsubscribeRMSChunk = onRMSChunk((chunk) => {
      rmsBuffer.append(chunk.signals, chunk.sequence === 0, chunk.time);
      scheduleFlush();
    });
    const unsubscribeCurves = onShowCurves((request) => {
      setActiveTab('time');
      setCurveRequests((current) => [...current, request]);
    });
    document.addEventListener('visibilitychange', onVisibilityChange);
    requestSystemSnapshot();
    return () => {
      cancelFlush();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unsubscribeSnapshot();
      unsubscribeStarted();
      unsubscribeChunk();
      unsubscribeRMSStarted();
      unsubscribeRMSChunk();
      unsubscribeCurves();
    };
  }, []);

  // EMT and RMS traces share the time-domain plots.
  const rmsSignals = useMemo(
    () => rmsPlotSignals(snapshot.rmsSimulation),
    [snapshot.rmsSimulation],
  );
  const timeDomainSnapshot = useMemo(
    () => (rmsSignals.length > 0
      ? { ...snapshot, signals: [...snapshot.signals, ...rmsSignals] }
      : snapshot),
    [rmsSignals, snapshot],
  );

  return (
    <main className="app-shell signals-shell">
      <Toolbar
        systemName={snapshot.system.name}
        capabilities={snapshot.capabilities}
        view="signals"
        rmsResult={snapshot.rmsSimulation?.available && !snapshot.rmsSimulation.streaming
          ? snapshot.rmsSimulation
          : undefined}
      />
      {withheld && (
        <div className="signals-prompt" role="status">
          <span>
            {`Stored results: ${withheld.count} signals, about ${Math.max(1, Math.round(withheld.bytes / 1048576))} MB. `}
            {loadingSignals ? 'Downloading…' : 'Downloading them over the remote connection may be slow. Load them?'}
          </span>
          {!loadingSignals && (
            <>
              <button
                type="button"
                onClick={() => {
                  setLoadingSignals(true);
                  loadSignals();
                }}
              >
                Load
              </button>
              <button type="button" onClick={() => setWithheld(undefined)}>Not now</button>
            </>
          )}
        </div>
      )}
      <section className="results-body">
        <nav className="results-tabs" aria-label="Analysis views">
          <button
            type="button"
            className={activeTab === 'time' ? 'active' : ''}
            onClick={() => setActiveTab('time')}
          >
            Time domain
          </button>
          <button
            type="button"
            className={activeTab === 'small-signal' ? 'active' : ''}
            onClick={() => setActiveTab('small-signal')}
          >
            Small signal
          </button>
          <button
            type="button"
            className={activeTab === 'interaction' ? 'active' : ''}
            onClick={() => setActiveTab('interaction')}
          >
            Interaction analysis
          </button>
        </nav>
        {/* Stays mounted: its figures and curves are picked by the user. */}
        <div style={{ display: activeTab === 'time' ? 'contents' : 'none' }}>
          <WaveformPanel snapshot={timeDomainSnapshot} curveRequests={curveRequests} />
        </div>
        {activeTab === 'small-signal' && <SmallSignalPanel snapshot={snapshot} />}
        {activeTab === 'interaction' && <InteractionAnalysisPanel snapshot={snapshot} />}
      </section>
    </main>
  );
}
