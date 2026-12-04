import type {
  CurveRequest,
  ParameterValue,
  SignalDescriptor,
  SnapshotLayout,
  SourceReference,
  SystemSnapshot,
} from '../model/types';

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

/** One streamed signal: its samples at the chunk's shared `time`. */
export type ChunkSignal = Omit<SignalDescriptor, 'time' | 'values'> & {
  values: ArrayLike<number>;
};

/**
 * Streamed samples of every signal. The host sends one shared `time` and
 * Float64Arrays (binary, which crosses Remote-SSH far cheaper than JSON).
 */
export interface SimulationChunk {
  requestId: number;
  sequence: number;
  time: ArrayLike<number>;
  signals: ChunkSignal[];
}

declare global {
  interface Window {
    acquireVsCodeApi?: () => VsCodeApi;
  }
}

const vscode = window.acquireVsCodeApi?.();

export function isInsideVsCode(): boolean {
  return Boolean(vscode);
}

export function requestSystemSnapshot(): void {
  vscode?.postMessage({ type: 'requestSystemSnapshot' });
}

/** Ask for the stored results the host held back (see WithheldSignals). */
export function loadSignals(): void {
  vscode?.postMessage({ type: 'loadSignals' });
}

export function requestBackendInfo(): void {
  vscode?.postMessage({ type: 'requestBackendInfo' });
}

export function startBackend(): void {
  vscode?.postMessage({ type: 'startBackend' });
}

export function stopBackend(): void {
  vscode?.postMessage({ type: 'stopBackend' });
}

/** Ask the host to pick the CodeSim backend (codesimpy) directory. */
export function selectBackendDirectory(): void {
  vscode?.postMessage({ type: 'selectBackendDirectory' });
}

/** Ask the host to pick the folder scanned for user @system classes. */
export function selectUserWorkspace(): void {
  vscode?.postMessage({ type: 'selectUserWorkspace' });
}

/** Ask the host to create a .cir netlist template in the user workspace. */
export function newNetlist(): void {
  vscode?.postMessage({ type: 'newNetlist' });
}

export function loadSystemDescriptor(systemName: string): void {
  vscode?.postMessage({ type: 'loadSystemDescriptor', systemName });
}

export function runAnalysis(
  analysis: 'compile' | 'powerFlow' | 'simulation' | 'smallSignal' | 'interaction',
  systemName: string,
): void {
  vscode?.postMessage({ type: 'runAnalysis', analysis, systemName });
}

export interface RMSRunOptions {
  /** Also compute the first-order RMS+Δ correction. */
  correction: boolean;
  /** Modal cutoff of the correction (Hz). */
  cutoff_Hz?: number;
  /** Maximum integrator step for the slow states (s); backend default when omitted. */
  maxStep_s?: number;
}

export function runRMS(systemName: string, options: RMSRunOptions): void {
  vscode?.postMessage({ type: 'runRMS', systemName, ...options });
}

/** Stop the running task; finished samples and finished compile steps are kept. */
export function stopSimulation(): void {
  vscode?.postMessage({ type: 'stopSimulation' });
}

export function updateSystemParameter(name: string, value: ParameterValue): void {
  vscode?.postMessage({ type: 'updateSystemParameter', parameterName: name, parameterValue: value });
}

export function openSignalsView(): void {
  vscode?.postMessage({ type: 'openSignalsView' });
}

/** Show the curves of topology elements in the Signals panel, opening it if needed. */
export function showCurves(request: CurveRequest): void {
  if (vscode) {
    vscode.postMessage({ type: 'showCurves', ...request });
  } else {
    console.info('Show curves:', request);
  }
}

export function onShowCurves(listener: (request: CurveRequest) => void): () => void {
  const handler = (event: MessageEvent) => {
    if (event.data?.type === 'showCurves') {
      listener({ elements: event.data.elements, mode: event.data.mode });
    }
  };
  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}

export function openSource(reference?: SourceReference): void {
  if (!reference) {
    return;
  }

  if (vscode) {
    vscode.postMessage({ type: 'openSource', reference });
  } else {
    console.info('Open source:', reference);
  }
}

export function saveLayout(layout: SnapshotLayout): void {
  vscode?.postMessage({ type: 'saveLayout', layout });
}

/**
 * Why the host sent a snapshot: 'load' after a model (re)load, 'analysis'
 * after an analysis finished, 'request' in reply to requestSystemSnapshot, 'edit'
 * while a netlist or a parameter is edited.
 */
export type SnapshotReason = 'load' | 'analysis' | 'request' | 'edit';

/** Stored results the host did not send because the remote connection may be slow. */
export interface WithheldSignals {
  count: number;
  /** Estimated download size. */
  bytes: number;
}

/**
 * `signalsRetained`: the host left the signals out because this panel already
 * holds them (streamed as chunks or unchanged); keep the current ones.
 * `rmsSignalsRetained`: the same for the waveforms of the RMS result.
 */
export function onSystemSnapshot(
  listener: (
    snapshot: SystemSnapshot,
    reason: SnapshotReason,
    signalsRetained: boolean,
    withheld: WithheldSignals | undefined,
    rmsSignalsRetained: boolean,
  ) => void,
): () => void {
  const handler = (event: MessageEvent) => {
    if (event.data?.type === 'systemSnapshot') {
      listener(
        event.data.snapshot as SystemSnapshot,
        (event.data.reason as SnapshotReason | undefined) ?? 'load',
        event.data.signalsRetained === true,
        event.data.signalsWithheld as WithheldSignals | undefined,
        event.data.rmsSignalsRetained === true,
      );
    }
  };

  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}

export function onSimulationStarted(listener: () => void): () => void {
  const handler = (event: MessageEvent) => {
    if (event.data?.type === 'simulation.started') {
      listener();
    }
  };
  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}

export function onSimulationChunk(
  listener: (chunk: SimulationChunk) => void,
): () => void {
  const handler = (event: MessageEvent) => {
    if (event.data?.type === 'simulation.chunk') {
      listener(event.data as SimulationChunk);
    }
  };
  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}

export function onRMSStarted(listener: () => void): () => void {
  const handler = (event: MessageEvent) => {
    if (event.data?.type === 'rms.started') {
      listener();
    }
  };
  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}

/** Streamed RMS samples; signals use the EMT ids and labels. */
export function onRMSChunk(
  listener: (chunk: SimulationChunk) => void,
): () => void {
  const handler = (event: MessageEvent) => {
    if (event.data?.type === 'rms.chunk') {
      listener(event.data as SimulationChunk);
    }
  };
  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}

export interface BackendInfo {
  systems: string[];
  selectedSystem: string;
  backendRunning: boolean;
  running: boolean;
  /** The selected system has a compiled model in the backend. */
  compiled?: boolean;
  /** Folder scanned for user @system classes, if any. */
  userWorkspace?: string;
  /** User files that failed to load in the last scan. */
  workspaceErrors?: number;
  /** Backend directory in use (running) or that would be used (stopped). */
  backendDirectory?: string;
}

export interface BackendStatus {
  backendRunning?: boolean;
  running: boolean;
  action?: string;
  /** On the final status of a run: which action finished, and its error if it failed. */
  finishedAction?: string;
  error?: string;
  compiled?: boolean;
  selectedSystem?: string;
}

/** Sent when a netlist was drawn without the backend. */
export interface ModelState {
  compiled: boolean;
  selectedSystem: string;
}

export function onModelState(listener: (state: ModelState) => void): () => void {
  const handler = (event: MessageEvent) => {
    if (event.data?.type === 'modelState') {
      listener(event.data as ModelState);
    }
  };
  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}

export function onBackendInfo(listener: (info: BackendInfo) => void): () => void {
  const handler = (event: MessageEvent) => {
    if (event.data?.type === 'backendInfo') {
      listener(event.data as BackendInfo);
    }
  };
  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}

export function onBackendStatus(
  listener: (status: BackendStatus) => void,
): () => void {
  const handler = (event: MessageEvent) => {
    if (event.data?.type === 'backendStatus') {
      listener(event.data as BackendStatus);
    }
  };
  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}
