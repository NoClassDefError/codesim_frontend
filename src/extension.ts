import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { LineReader } from './lineReader';
import { compactChunk } from './compactChunk';
import { netlistCompletionProvider, netlistLanguageId, netlistTemplate } from './netlist';
import { readDevices, readNetlist, type NetlistDevice, type NetlistTopology } from './netlistTopology';
import { isNetworkRemote, SignalTransfer } from './signalTransfer';

const extensionNamespace = 'codesim-frontend';
const viewerCommandId = `${extensionNamespace}.openViewer`;
const signalsCommandId = `${extensionNamespace}.openSignals`;
const selectBackendCommandId = `${extensionNamespace}.selectBackendDirectory`;
const selectUserWorkspaceCommandId = `${extensionNamespace}.selectUserWorkspace`;
const newNetlistCommandId = `${extensionNamespace}.newNetlist`;
const userWorkspaceSetting = 'userWorkspace';
/** Package of the selected interpreter to run; empty uses a source checkout. */
const installedBackendSetting = 'installedBackend';
/** Deprecated: true means installedBackend = codesimpy. */
const useInstalledBackendSetting = 'useInstalledBackend';
/** Wait this long after the last keystroke before a .cir file is drawn again. */
const netlistRenderDelay_ms = 150;
/** At most one progress line per running simulation in this time. */
const progressInterval_ms = 2000;
const netlistLayoutsKey = 'netlistLayouts';
/** Wait this long after the last .py or .cir change before rescanning the user workspace. */
const workspaceRescanDelay_ms = 500;
const viewerViewId = `${extensionNamespace}.viewer`;
const backendStatusColorId = 'codesim.backendRunningForeground';
const defaultSystem = 'SMIB__GFM_A_C_LC';
const pythonExtensionId = 'ms-python.python';

type AnalysisKind = 'compile' | 'powerFlow' | 'simulation' | 'smallSignal' | 'interaction' | 'rms';
// 'viewer' is the topology sidebar, 'signals' the results panel.
type WebviewRole = 'viewer' | 'signals';
type SnapshotReason = 'load' | 'analysis' | 'request' | 'edit';

// Results the topology viewer never reads. Simulation traces alone can be
// hundreds of MB of JSON for large systems, so they are not sent to it.
const viewerOmittedSnapshotFields = [
	'signals',
	'simulationData',
	'smallSignal',
	'interactionAnalysis',
	'rmsSimulation',
];

/** RMS descriptor shown while an RMS run streams; chunks fill its signals. */
function liveRMSPlaceholder(): Record<string, unknown> {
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

/** Local wall-clock time with milliseconds, e.g. 14:03:07.512. */
function timestamp(): string {
	const now = new Date();
	const pad = (value: number, width = 2) => String(value).padStart(width, '0');
	return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
}

function formatDuration(start_ms: number): string {
	const elapsed_ms = Date.now() - start_ms;
	return elapsed_ms < 1000 ? `${elapsed_ms} ms` : `${(elapsed_ms / 1000).toFixed(2)} s`;
}

/** Short JSON for logs; long values are cut so one line stays readable. */
function brief(value: unknown, limit = 300): string {
	let text: string;
	try {
		text = JSON.stringify(value) ?? String(value);
	} catch {
		text = String(value);
	}
	return text.length > limit ? `${text.slice(0, limit)}… (${text.length} chars)` : text;
}

function appendInPlace(target: unknown[], source: unknown): void {
	if (!Array.isArray(source)) {
		return;
	}
	for (const value of source) {
		target.push(value);
	}
}

/** Whether a backend descriptor left `field` out (listed in `omittedFields`). */
function omits(descriptor: unknown, field: string): boolean {
	if (!descriptor || typeof descriptor !== 'object') {
		return false;
	}
	const omitted = (descriptor as Record<string, unknown>).omittedFields;
	return Array.isArray(omitted) && omitted.includes(field);
}

interface Backend {
	cwd: string;
	module: string;
	pythonPath?: string;
}

type PackageName = 'codesimpy' | 'peslite' | 'pandapower';

interface PackageBackend {
	label: string;
	/** Module started with `python -m`; pandapower's is bundled in python/. */
	module: string;
	/** File the package must contain to serve the viewer. */
	entry: string;
	install: string;
}

/** Backends that run a Python package of the selected interpreter. */
const packageBackends: Record<PackageName, PackageBackend> = {
	codesimpy: {
		label: 'codesim',
		module: 'codesimpy.api.cli',
		entry: 'api/cli.py',
		install: 'python -m pip install git+https://github.com/NoClassDefError/codesimpy.git',
	},
	peslite: {
		label: 'peslite',
		module: 'peslite.gui',
		entry: 'gui/service.py',
		install: 'python -m pip install --upgrade peslite',
	},
	pandapower: {
		label: 'pandapower',
		module: 'codesim_pandapower',
		entry: '__init__.py',
		install: 'python -m pip install pandapower',
	},
};
const packageNames = Object.keys(packageBackends) as PackageName[];

interface InstalledPackage {
	directory: string;
	version: string;
	/** The package contains its entry file. */
	usable: boolean;
}

type InstalledPackages = Partial<Record<PackageName, InstalledPackage>>;

/** Why `name` cannot run in `executable`, and how to install it. */
function packageProblem(name: PackageName, executable: string, found: InstalledPackage | undefined): string {
	const { entry, install } = packageBackends[name];
	return found
		? `${name} ${found.version} in ${executable} has no viewer backend (${name}/${entry}). Install a version that does, or select a source folder on your own.`
		: `${name} is not installed in ${executable}. Install it with "${install}" or select another interpreter.`;
}

function isDirectory(candidate: string): boolean {
	try {
		return fs.statSync(candidate).isDirectory();
	} catch {
		return false;
	}
}

/** A codesim checkout (or its codesimpy package), or a PESLite checkout. */
function detectBackend(directory: string): Backend | undefined {
	if (fs.existsSync(path.join(directory, 'codesimpy', 'core', 'system.py'))) {
		return { cwd: directory, module: 'codesimpy.api.cli' };
	}
	if (fs.existsSync(path.join(directory, 'core', 'system.py'))) {
		return { cwd: path.dirname(directory), module: 'codesimpy.api.cli' };
	}
	if (fs.existsSync(path.join(directory, 'src', 'peslite', 'gui', 'service.py'))) {
		return { cwd: directory, module: 'peslite.gui', pythonPath: path.join(directory, 'src') };
	}
	return undefined;
}

/** The folder a user recognises as the backend: the codesimpy package, or a PESLite checkout. */
function backendDisplayDirectory(backend: Backend): string {
	return backend.module.startsWith('codesimpy.') ? path.join(backend.cwd, 'codesimpy') : backend.cwd;
}

interface SourceReference {
	file: string;
	line?: number;
	column?: number;
}

interface WebviewMessage {
	type?: string;
	reference?: SourceReference;
	layout?: unknown;
	systemName?: string;
	analysis?: AnalysisKind;
	parameterName?: string;
	parameterValue?: unknown;
	correction?: boolean;
	cutoff_Hz?: number;
	maxStep_s?: number;
	elements?: unknown;
	mode?: unknown;
}

interface BackendResponse {
	id?: number;
	ok?: boolean;
	result?: Record<string, unknown> | string[];
	error?: string;
	type?: string;
	requestId?: number;
	[key: string]: unknown;
}

/** One user file that failed to load, as reported by `workspace.set`. */
interface WorkspaceLoadError {
	file: string;
	line?: number;
	error: string;
	traceback?: string;
}

interface WorkspaceScan {
	workspace: string | null;
	systems: Array<{ id: string; source: string; file?: string }>;
	errors: WorkspaceLoadError[];
}

interface PythonEnvironmentPath {
	readonly path: string;
}

interface ResolvedPythonEnvironment {
	readonly executable: {
		readonly uri: vscode.Uri | undefined;
	};
}

interface PythonExtensionApi {
	readonly environments: {
		getActiveEnvironmentPath(
			resource?: vscode.Uri | vscode.WorkspaceFolder,
		): PythonEnvironmentPath | undefined;
		resolveEnvironment(
			environment: PythonEnvironmentPath | string,
		): Promise<ResolvedPythonEnvironment | undefined>;
	};
}

export function activate(context: vscode.ExtensionContext): void {
	const host = new CodeSimHost(context);
	const viewerProvider = new CodeSimViewerProvider(context, host);

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(viewerViewId, viewerProvider, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
		vscode.commands.registerCommand(viewerCommandId, async () => {
			await vscode.commands.executeCommand(`${viewerViewId}.focus`);
		}),
		vscode.commands.registerCommand(signalsCommandId, () => {
			SignalsPanel.createOrShow(context, host);
		}),
		vscode.commands.registerCommand(selectBackendCommandId, () => host.selectBackendDirectory()),
		vscode.commands.registerCommand(selectUserWorkspaceCommandId, () => host.selectUserWorkspace()),
		vscode.commands.registerCommand(newNetlistCommandId, (folder?: vscode.Uri) => host.createNetlist(folder)),
		vscode.languages.registerCompletionItemProvider(
			{ language: netlistLanguageId }, netlistCompletionProvider, '.', '@', '[', '{', ' ', '=',
		),
	);
}

class CodeSimHost {
	private readonly webviews = new Map<vscode.Webview, WebviewRole>();
	private readonly signalTransfer = new SignalTransfer();
	/** Signals webviews whose scripts listen, and curve requests waiting for one. */
	private readonly readySignals = new Set<vscode.Webview>();
	private pendingCurves: unknown[] = [];
	private readonly output: vscode.OutputChannel;
	private readonly backendStatus: vscode.StatusBarItem;
	private currentSnapshotUri: vscode.Uri | undefined;
	private currentSnapshot: unknown;
	private selectedSystem = defaultSystem;
	private parameterOverrides: Record<string, unknown> = {};
	private backendProcess: ChildProcessWithoutNullStreams | undefined;
	private backendStart: Promise<void> | undefined;
	private readonly backendLines = new LineReader();
	private readonly backendErrorLines = new LineReader();
	/** The .cir file drawn (or of the drawn system) and the files it includes. */
	private netlistFile: string | undefined;
	private netlistFiles = new Set<string>();
	private netlistTimer: ReturnType<typeof setTimeout> | undefined;
	/** The .cir file that changed while a task was running. */
	private pendingNetlist: string | undefined;
	private pendingRescan = false;
	private netlistIssues = '';
	private netlistDevices: Map<string, NetlistDevice> | undefined;
	/** .cir files of the systems the backend lists. */
	private systemFiles = new Map<string, string>();
	/** Last snapshot from the backend, and the netlist contents it belongs to. */
	private backendSnapshot: Record<string, unknown> | undefined;
	private backendNetlist: { structure: string; values: string } | undefined;
	/** System whose signals and RMS result this host holds for `omittedFields`. */
	private heldSystem: string | undefined;
	private compiled = false;
	private streamTotal = 0;
	private streamStarted_ms = 0;
	private streamLogged_ms = 0;
	private backendMessageQueue: Promise<void> = Promise.resolve();
	private nextRequestId = 1;
	private activeAction: string | undefined;
	/** Chunk and sample counts of the current streaming run, for the log. */
	private streamChunks = 0;
	private streamSamples = 0;
	/** The folder the backend last scanned for @system classes, and how many files failed. */
	private appliedWorkspace: string | undefined;
	private workspaceErrors = 0;
	private workspaceWatcher: vscode.FileSystemWatcher | undefined;
	/** Directory the running backend was loaded from (checkout or installed package). */
	private runningBackendDirectory: string | undefined;
	private workspaceRescanTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly pendingRequests = new Map<number, {
		resolve: (value: Record<string, unknown> | string[]) => void;
		reject: (error: Error) => void;
	}>();

	/** Append a timestamped, scoped line to the CodeSim output channel. */
	private log(scope: string, message: string): void {
		this.output.appendLine(`[${timestamp()}] [${scope}] ${message}`);
	}

	constructor(private readonly context: vscode.ExtensionContext) {
		this.output = vscode.window.createOutputChannel('CodeSim');
		this.backendStatus = vscode.window.createStatusBarItem(
			`${extensionNamespace}.backendStatus`,
			vscode.StatusBarAlignment.Left,
			10,
		);
		this.backendStatus.name = 'CodeSim Python backend';
		this.backendStatus.command = viewerCommandId;
		this.setBackendStatus(false);
		this.backendStatus.show();
		context.subscriptions.push(
			this.output,
			this.backendStatus,
			{ dispose: () => { void this.stopBackend(); } },
			{ dispose: () => this.disposeWorkspaceWatcher() },
			{ dispose: () => clearTimeout(this.netlistTimer) },
			// .cir files are drawn while they are edited, without the backend.
			vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
				if (document.uri.scheme === 'file' && contentChanges.length) {
					const file = document.uri.fsPath;
					if (path.extname(file).toLowerCase() === '.cir' && !this.netlistFiles.has(file)) {
						this.scheduleNetlist(file);
					} else if (this.netlistFile && this.netlistFiles.has(file)) {
						this.scheduleNetlist(this.netlistFile);
					}
				}
			}),
			vscode.workspace.onDidSaveTextDocument((document) => {
				if (document.uri.fsPath.endsWith('.py')) {
					this.netlistDevices = undefined;
				}
			}),
			vscode.window.onDidChangeActiveTextEditor((editor) => {
				const file = editor?.document.uri.scheme === 'file' ? editor.document.uri.fsPath : '';
				// Looking at another netlist does not discard the results on display; editing it does.
				const signals = (this.currentSnapshot as Record<string, unknown> | undefined)?.signals;
				if (path.extname(file).toLowerCase() === '.cir' && file !== this.netlistFile
					&& !(Array.isArray(signals) && signals.length)) {
					this.scheduleNetlist(file);
				}
			}),
			vscode.workspace.onDidChangeWorkspaceFolders(() => { void this.refreshUserWorkspace(); }),
			vscode.workspace.onDidGrantWorkspaceTrust(() => { void this.refreshUserWorkspace(); }),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration(`${extensionNamespace}.${userWorkspaceSetting}`)) {
					void this.refreshUserWorkspace();
				} else if (
					event.affectsConfiguration(`${extensionNamespace}.backendPath`)
					|| event.affectsConfiguration(`${extensionNamespace}.${useInstalledBackendSetting}`)
					|| event.affectsConfiguration(`${extensionNamespace}.${installedBackendSetting}`)
				) {
					void this.sendBackendInfo();
				}
			}),
		);
	}

	/** Draw `file` soon; while a task runs, after it. */
	private scheduleNetlist(file: string): void {
		clearTimeout(this.netlistTimer);
		this.netlistTimer = setTimeout(() => {
			if (this.activeAction) {
				this.pendingNetlist = file;
			} else {
				void this.renderNetlist(file, 'edit');
			}
		}, netlistRenderDelay_ms);
	}

	/** Read a netlist from the editors (unsaved text included) or from disk. */
	private async readNetlistFile(
		file: string, name: string, overrides: Record<string, unknown>,
	): Promise<NetlistTopology | undefined> {
		if (!this.netlistDevices) {
			const python = await vscode.workspace.findFiles('**/*.py', '**/{node_modules,.venv,venv,site-packages}/**', 2000);
			this.netlistDevices = readDevices(python.map(({ fsPath }) => {
				try {
					return fs.readFileSync(fsPath, 'utf8');
				} catch {
					return '';
				}
			}));
		}
		const read = (target: string): string | undefined => {
			const open = vscode.workspace.textDocuments.find(({ uri }) => uri.scheme === 'file' && uri.fsPath === target);
			if (open) {
				return open.getText();
			}
			try {
				return fs.readFileSync(target, 'utf8');
			} catch {
				return undefined;
			}
		};
		const source = read(file);
		return source === undefined
			? undefined
			: readNetlist(file, source, read, { devices: this.netlistDevices, overrides, name });
	}

	/**
	 * What of a netlist decides the equations (`structure`) and the solution (`values`). The
	 * backend substitutes new values into a compiled model; a new structure is compiled again.
	 */
	private netlistKeys(snapshot: Record<string, unknown>): { structure: string; values: string } {
		const components = snapshot.components as Array<Record<string, unknown>>;
		const connections = snapshot.connections as Array<Record<string, unknown>>;
		const structure = JSON.stringify([
			components.map((item) => [item.id, item.className]),
			connections.map((item) => [item.id, item.source, item.target,
				(item.parameters as Array<{ value: unknown }>).map(({ value }) => value === 0)]),
		]);
		const system = snapshot.system as Record<string, unknown>;
		return {
			structure,
			values: structure + JSON.stringify([
				system.parameters, components.map((item) => item.parameters), connections.map((item) => item.parameters),
			]),
		};
	}

	/** Draw a .cir file without the backend. Results of the same system stay on display. */
	private async renderNetlist(file: string, reason: 'load' | 'edit'): Promise<void> {
		const started_ms = Date.now();
		const listed = [...this.systemFiles].find(([, systemFile]) => path.resolve(systemFile) === path.resolve(file))?.[0];
		const name = listed ?? path.basename(file, path.extname(file));
		const sameSystem = name === this.selectedSystem;
		const topology = await this.readNetlistFile(file, name, sameSystem ? this.parameterOverrides : {});
		if (!topology || this.activeAction) {
			this.pendingNetlist = this.activeAction ? file : undefined;
			return;
		}
		const switched = file !== this.netlistFile;
		this.netlistFile = file;
		this.netlistFiles = new Set(topology.files);
		const issues = JSON.stringify([file, topology.issues]);
		if (issues !== this.netlistIssues) {
			this.netlistIssues = issues;
			for (const item of topology.issues) {
				this.log('netlist', `${item.file}:${item.line} ${item.message}`);
			}
			if (!topology.issues.length) {
				this.log('netlist', `${path.basename(file)}: no issues`);
			}
		}
		if (switched || reason === 'load') {
			this.log('netlist', `drew ${file} without the backend (${formatDuration(started_ms)}): ` +
				`${(topology.snapshot.components as unknown[]).length} component(s), ` +
				`${(topology.snapshot.connections as unknown[]).length} connection(s)`);
		}
		if (!sameSystem) {
			// The backend can only run systems it lists.
			if (listed || !this.backendProcess) {
				this.selectedSystem = name;
				this.parameterOverrides = {};
			}
		}
		const id = (topology.snapshot.system as Record<string, unknown>).id;
		const current = this.isSystemSnapshot(this.currentSnapshot)
			? this.currentSnapshot as Record<string, unknown> : undefined;
		const sameResults = current !== undefined && (current.system as Record<string, unknown>).id === id;
		const keys = this.netlistKeys(topology.snapshot);
		const backend = this.backendSnapshot && (this.backendSnapshot.system as Record<string, unknown>).id === id
			? this.backendSnapshot : undefined;
		let snapshot: Record<string, unknown>;
		if (backend && sameResults && keys.values === this.backendNetlist?.values) {
			// Back to what the backend solved: its power flow is valid again.
			snapshot = { ...backend, signals: current.signals, rmsSimulation: current.rmsSimulation };
		} else {
			snapshot = { ...topology.snapshot };
			if (sameResults) {
				for (const field of [...viewerOmittedSnapshotFields, 'measurements', 'layout']) {
					snapshot[field] = current[field];
				}
				// The backend also knows the default parameters and the class of a device.
				const known = new Map((backend?.components as Array<Record<string, unknown>> | undefined ?? [])
					.map((item) => [item.id, item]));
				snapshot.components = (topology.snapshot.components as Array<Record<string, unknown>>).map((item) => {
					const previous = known.get(item.id);
					if (!previous || previous.kind === 'bus') {
						return item;
					}
					const given = new Map((item.parameters as Array<Record<string, unknown>>)
						.map((parameter) => [String(parameter.id).toLowerCase(), parameter.value]));
					return {
						...item, className: previous.className, classSource: previous.classSource,
						parameters: (previous.parameters as Array<Record<string, unknown>>).map((parameter) => {
							const value = given.get(String(parameter.id).toLowerCase());
							return typeof value === 'number' ? { ...parameter, value } : parameter;
						}),
					};
				});
			}
		}
		const layouts = this.context.workspaceState.get<Record<string, unknown>>(netlistLayoutsKey, {});
		snapshot.layout = layouts[file] ?? snapshot.layout;
		if (!sameResults) {
			this.heldSystem = undefined;
			this.currentSnapshotUri = undefined;
		}
		this.compiled = this.compiled && sameResults && keys.structure === this.backendNetlist?.structure;
		this.currentSnapshot = snapshot;
		for (const [webview, role] of this.webviews) {
			// The Signals panel only needs to know when its results are gone.
			if (role === 'viewer' || !sameResults) {
				await this.postSnapshot(snapshot, reason, webview);
			}
		}
		await this.postToWebviews({
			type: 'modelState', compiled: this.compiled, selectedSystem: this.selectedSystem,
		});
	}

	/**
	 * The folder scanned for user @system classes: the configured
	 * `userWorkspace`, else the first VS Code workspace folder. User code is
	 * never executed in an untrusted workspace.
	 */
	private userWorkspace(): string | undefined {
		if (!vscode.workspace.isTrusted) {
			return undefined;
		}
		const firstFolder = vscode.workspace.workspaceFolders?.[0]?.uri;
		const configured = vscode.workspace
			.getConfiguration(extensionNamespace, firstFolder)
			.get<string>(userWorkspaceSetting, '')
			.trim();
		if (configured) {
			return path.isAbsolute(configured)
				? configured
				: path.resolve(firstFolder?.fsPath ?? '', configured);
		}
		return firstFolder?.fsPath;
	}

	/**
	 * Write a runnable netlist template into `folder` (Explorer context menu) or
	 * the user workspace, and open it. The file name is the system id.
	 */
	async createNetlist(folder?: vscode.Uri): Promise<void> {
		const directory = folder?.fsPath ?? this.userWorkspace();
		if (!directory) {
			void vscode.window.showErrorMessage(
				'CodeSim: open a trusted folder or select a user workspace folder first.',
			);
			return;
		}
		const name = await vscode.window.showInputBox({
			title: 'New CodeSim netlist system',
			prompt: `File name in ${directory}; it becomes the system id`,
			value: 'MyNetlistSystem',
			validateInput: (value) => {
				if (!/^[A-Za-z_]\w*$/.test(value)) {
					return 'Use letters, digits and _ (not starting with a digit).';
				}
				return fs.existsSync(path.join(directory, `${value}.cir`)) ? `${value}.cir already exists.` : undefined;
			},
		});
		if (!name) {
			return;
		}
		const file = path.join(directory, `${name}.cir`);
		await fs.promises.writeFile(file, netlistTemplate.replace('${title}', name), { flag: 'wx' });
		await vscode.window.showTextDocument(vscode.Uri.file(file));
		this.log('workspace', `created netlist ${file}`);
	}

	async selectUserWorkspace(): Promise<void> {
		const firstFolder = vscode.workspace.workspaceFolders?.[0]?.uri;
		const current = this.userWorkspace();
		const selected = await vscode.window.showOpenDialog({
			canSelectFiles: false,
			canSelectFolders: true,
			canSelectMany: false,
			defaultUri: current ? vscode.Uri.file(current) : firstFolder,
			openLabel: 'Use this folder',
			title: 'Select the folder with your @system classes',
		});
		if (!selected?.[0]) {
			return;
		}
		const configuration = vscode.workspace.getConfiguration(extensionNamespace, firstFolder);
		// Without an open workspace there is no workspace settings file to write to.
		const target = firstFolder ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
		// The configuration listener rescans the backend.
		await configuration.update(userWorkspaceSetting, selected[0].fsPath, target);
		if (!vscode.workspace.isTrusted) {
			void vscode.window.showWarningMessage(
				'CodeSim loads user systems only in a trusted workspace. Trust this workspace to use them.',
			);
		}
	}

	/** Rescan the user workspace in a running backend and refresh the system list. */
	private async refreshUserWorkspace(): Promise<void> {
		this.watchUserWorkspace();
		if (!this.backendProcess || this.activeAction) {
			await this.sendBackendInfo();
			return;
		}
		await this.applyUserWorkspace();
		if (await this.sendBackendInfo()) {
			await this.runDescriptor(this.selectedSystem);
		}
	}

	/** Tell the backend which folder to scan; load errors go to the output channel. */
	private async applyUserWorkspace(): Promise<void> {
		const workspace = this.userWorkspace();
		let scan: WorkspaceScan;
		try {
			scan = await this.request<Record<string, unknown>>(
				'workspace.set', { path: workspace ?? null },
			) as unknown as WorkspaceScan;
		} catch (error) {
			// e.g. a PESLite backend, which has no user workspace.
			const detail = error instanceof Error ? error.message : String(error);
			this.log('workspace', `${detail}`);
			this.appliedWorkspace = undefined;
			this.workspaceErrors = 0;
			this.systemFiles = new Map();
			return;
		}
		this.systemFiles = new Map(scan.systems
			.filter((entry) => entry.file && path.extname(entry.file).toLowerCase() === '.cir')
			.map((entry) => [entry.id, entry.file as string]));
		this.appliedWorkspace = scan.workspace ?? undefined;
		this.workspaceErrors = scan.errors.length;
		const userSystems = scan.systems.filter((entry) => entry.source === 'workspace');
		this.log(
			'workspace',
			`${scan.workspace ?? '(none)'}: ` +
			`${userSystems.length} user system(s)` +
			(userSystems.length ? ` (${userSystems.map((entry) => entry.id).join(', ')})` : ''),
		);
		for (const failure of scan.errors) {
			this.log('workspace', `${failure.file}:${failure.line ?? 0} ${failure.error}`);
			if (failure.traceback) {
				this.output.appendLine(failure.traceback);
			}
		}
		if (scan.errors.length) {
			const first = scan.errors[0];
			const openFile = 'Open file';
			void vscode.window.showWarningMessage(
				`CodeSim could not load ${scan.errors.length} user file(s): ${first.error}`,
				openFile,
				'Show output',
			).then((choice) => {
				if (choice === openFile) {
					void this.openSource({ file: first.file, line: first.line || 1 });
				} else if (choice) {
					this.output.show(true);
				}
			});
		}
	}

	/** Rescan on .py and .cir changes in the user workspace (debounced, only while idle). */
	private watchUserWorkspace(): void {
		this.disposeWorkspaceWatcher();
		const workspace = this.userWorkspace();
		if (!workspace) {
			return;
		}
		const watcher = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(
				vscode.Uri.file(workspace),
				this.runningBackendDirectory === 'pandapower' ? '**/*.{py,json}' : '**/*.{py,cir}',
			),
		);
		const schedule = () => {
			if (this.workspaceRescanTimer) {
				clearTimeout(this.workspaceRescanTimer);
			}
			this.workspaceRescanTimer = setTimeout(() => {
				this.workspaceRescanTimer = undefined;
				if (this.backendProcess && !this.activeAction) {
					void this.refreshUserWorkspace();
				} else {
					this.pendingRescan = Boolean(this.backendProcess);
				}
			}, workspaceRescanDelay_ms);
		};
		watcher.onDidChange(schedule);
		watcher.onDidCreate(schedule);
		watcher.onDidDelete(schedule);
		this.workspaceWatcher = watcher;
	}

	private disposeWorkspaceWatcher(): void {
		if (this.workspaceRescanTimer) {
			clearTimeout(this.workspaceRescanTimer);
			this.workspaceRescanTimer = undefined;
		}
		this.workspaceWatcher?.dispose();
		this.workspaceWatcher = undefined;
	}

	private setBackendStatus(running: boolean): void {
		this.backendStatus.text = running
			? '$(vm-running) CodeSim: Running'
			: '$(circle-slash) CodeSim: Stopped';
		this.backendStatus.tooltip = running
			? 'CodeSim Python backend is running. Click to open the System Viewer.'
			: 'CodeSim Python backend is stopped. Click to open the System Viewer.';
		this.backendStatus.color = running
			? new vscode.ThemeColor(backendStatusColorId)
			: undefined;
		this.backendStatus.accessibilityInformation = {
			label: running
				? 'CodeSim Python backend is running'
				: 'CodeSim Python backend is stopped',
		};
	}

	registerWebview(webview: vscode.Webview, role: WebviewRole): () => void {
		this.webviews.set(webview, role);
		return () => {
			this.webviews.delete(webview);
			this.readySignals.delete(webview);
			if (role === 'signals') {
				this.pendingCurves = [];
			}
		};
	}

	/** The package backend chosen in the settings, if any. */
	private selectedPackage(): PackageName | undefined {
		const configuration = vscode.workspace.getConfiguration(
			extensionNamespace, vscode.workspace.workspaceFolders?.[0]?.uri,
		);
		const selected = configuration.get<string>(installedBackendSetting, '');
		return packageNames.find((name) => name === selected)
			?? (configuration.get<boolean>(useInstalledBackendSetting, false) ? 'codesimpy' : undefined);
	}

	/** Choose the backend: a folder, or a package installed in the selected interpreter. */
	async selectBackendDirectory(): Promise<void> {
		const workspaceUri = vscode.workspace.workspaceFolders?.[0]?.uri;
		const configuration = vscode.workspace.getConfiguration(extensionNamespace, workspaceUri);
		const configured = configuration.get<string>('backendPath', '').trim();
		const current = this.selectedPackage();
		type BackendChoice = vscode.QuickPickItem & { choice: 'directory' | PackageName };
		let executable: string | undefined;
		let installed: InstalledPackages = {};
		// Probing the interpreter takes a moment; the quick pick shows a busy state meanwhile.
		const items = (async (): Promise<BackendChoice[]> => {
			try {
				executable = await this.pythonExecutable();
				installed = await this.findInstalledPackages(executable, this.existingWorkingDirectory());
			} catch (error) {
				this.log('backend', error instanceof Error ? error.message : String(error));
			}
			return [
				{
					choice: 'directory',
					label: '$(folder) Select on your own…',
					description: !current && configured ? 'current' : undefined,
					detail: configured || 'Choose a codesim or PESLite source folder',
				},
				...packageNames.map((name): BackendChoice => {
					const found = installed[name];
					return {
						choice: name,
						label: `$(package) ${packageBackends[name].label}`,
						description: [found?.version, current === name ? 'current' : ''].filter(Boolean).join(' · '),
						detail: !executable
							? 'No Python interpreter selected'
							: found?.usable ? found.directory : packageProblem(name, executable, found),
					};
				}),
			];
		})();
		const picked = await vscode.window.showQuickPick(items, {
			title: 'Select the CodeSim backend',
			placeHolder: 'A source folder, or a package installed (pip) in the selected interpreter',
		});
		if (!picked) {
			return;
		}
		// Without an open workspace there is no workspace settings file to write to.
		const target = workspaceUri ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
		let summary: string;
		if (picked.choice === 'directory') {
			const selected = await vscode.window.showOpenDialog({
				canSelectFiles: false,
				canSelectFolders: true,
				canSelectMany: false,
				defaultUri: configured
					? vscode.Uri.file(path.isAbsolute(configured)
						? configured
						: path.resolve(workspaceUri?.fsPath ?? '', configured))
					: workspaceUri,
				openLabel: 'Use this directory',
				title: 'Select the CodeSim backend directory',
			});
			if (!selected?.[0]) {
				return;
			}
			const backend = detectBackend(selected[0].fsPath)?.cwd;
			if (!backend) {
				void vscode.window.showErrorMessage(
					'Select a codesim project (or its codesimpy directory) or a PESLite checkout.',
				);
				return;
			}
			await configuration.update('backendPath', backend, target);
			await configuration.update(installedBackendSetting, '', target);
			summary = backend;
		} else {
			const found = installed[picked.choice];
			if (!executable || !found?.usable) {
				const selectInterpreter = 'Select Interpreter';
				const choice = await vscode.window.showWarningMessage(
					executable
						? packageProblem(picked.choice, executable, found)
						: 'Select a Python interpreter first.',
					selectInterpreter,
				);
				if (choice === selectInterpreter) {
					await vscode.commands.executeCommand('python.setInterpreter');
				}
				return;
			}
			await configuration.update(installedBackendSetting, picked.choice, target);
			summary = `installed ${picked.choice} (${found.directory})`;
		}
		// The deprecated setting would select codesimpy again.
		if (configuration.get<boolean>(useInstalledBackendSetting, false)) {
			await configuration.update(useInstalledBackendSetting, false, target);
		}
		this.log('backend', `backend set to ${summary}`);
		await this.sendBackendInfo();
		if (!this.backendProcess) {
			return;
		}
		const restart = 'Restart backend';
		const choice = await vscode.window.showInformationMessage(
			`CodeSim backend: ${summary}. Restart the backend to apply it.`,
			restart,
		);
		if (choice === restart) {
			await this.restartBackend();
		}
	}

	/** Stop the running backend, wait for it to exit, and start it again. */
	private async restartBackend(): Promise<void> {
		const process = this.backendProcess;
		if (process) {
			const exited = new Promise<void>((resolve) => process.once('close', () => resolve()));
			await this.stopBackend();
			await exited;
		}
		await this.startBackendFromUi();
	}

	/**
	 * The backend directory shown next to the start button: where the running
	 * backend was loaded from, else the source checkout it would use now.
	 */
	private backendDirectory(): string | undefined {
		if (this.backendProcess) {
			return this.runningBackendDirectory;
		}
		const selected = this.selectedPackage();
		if (selected) {
			return selected === 'pandapower' ? selected : `pip-installed ${selected}`;
		}
		const { backend } = this.findBackendCheckout();
		return backend ? backendDisplayDirectory(backend) : undefined;
	}

	async handleMessage(message: WebviewMessage, source?: vscode.Webview): Promise<void> {
		switch (message.type) {
			case 'requestBackendInfo':
				await this.sendBackendInfo();
				break;
			case 'startBackend':
				await this.startBackendFromUi();
				break;
			case 'stopBackend':
				await this.stopBackend();
				break;
			case 'requestSystemSnapshot':
				// Answer only the webview that asked: opening the Signals panel
				// must not re-send (and re-lay out) the snapshot in the viewer.
				if (this.currentSnapshot) {
					await this.postSnapshot(this.currentSnapshot, 'request', source);
				}
				if (source && this.webviews.get(source) === 'signals') {
					this.readySignals.add(source);
					const pending = this.pendingCurves;
					this.pendingCurves = [];
					for (const request of pending) {
						await source.postMessage(request);
					}
				}
				break;
			case 'showCurves': {
				const request = { type: 'showCurves', elements: message.elements, mode: message.mode };
				// Keep the focus on the topology, so selecting can go on.
				SignalsPanel.createOrShow(this.context, this, true);
				if (this.readySignals.size > 0) {
					await this.postToWebviews(request, 'signals');
				} else {
					// A newly opened panel asks for the snapshot once it listens.
					this.pendingCurves.push(request);
				}
				break;
			}
			case 'loadSignals':
				if (this.isSystemSnapshot(this.currentSnapshot)) {
					this.signalTransfer.approve(this.currentSnapshot as Record<string, unknown>);
					await this.postSnapshot(this.currentSnapshot, 'request', source);
				}
				break;
			case 'loadSystemDescriptor':
				await this.runDescriptor(message.systemName);
				break;
			case 'runAnalysis':
				await this.runAnalysis(message.analysis, message.systemName);
				break;
			case 'runRMS':
				await this.runRMS(message);
				break;
			case 'stopSimulation':
				// The backend cuts the run at the last finished sample and answers the
				// running request normally, so runBackend completes as usual.
				if (this.activeAction && this.activeAction !== 'descriptor') {
					this.log('run', this.activeAction === 'compile'
						? 'stop requested; compiling ends after the current step' : 'stop requested');
					this.request('simulation.stop', {}).catch((error: unknown) => {
						this.log('run', `stop failed: ${error instanceof Error ? error.message : String(error)}`);
					});
				}
				break;
			case 'updateSystemParameter':
				this.updateSystemParameter(message.parameterName, message.parameterValue);
				break;
			case 'openSignalsView':
				SignalsPanel.createOrShow(this.context, this);
				break;
			case 'openSource':
				await this.openSource(message.reference);
				break;
			case 'saveLayout':
				await this.saveLayout(message.layout);
				break;
			case 'selectUserWorkspace':
				await this.selectUserWorkspace();
				break;
			case 'selectBackendDirectory':
				await this.selectBackendDirectory();
				break;
			case 'newNetlist':
				await this.createNetlist();
				break;
		}
	}

	/** Publish the backend state; true when the selection fell back to the first system. */
	private async sendBackendInfo(): Promise<boolean> {
		let systems: string[] = [];
		if (this.backendProcess) {
			try {
				systems = await this.request<string[]>('getSystems', {});
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				this.log('backend', `${detail}`);
			}
		}
		// Backends list different systems (codesim classes, PESLite files): keep the
		// selection only when this backend offers it.
		const fellBack = systems.length > 0 && !systems.includes(this.selectedSystem);
		if (fellBack) {
			this.selectedSystem = systems[0];
		}
		await this.postToWebviews({
			type: 'backendInfo',
			systems,
			selectedSystem: this.selectedSystem,
			backendRunning: Boolean(this.backendProcess),
			running: Boolean(this.activeAction),
			compiled: this.compiled,
			userWorkspace: this.backendProcess ? this.appliedWorkspace : this.userWorkspace(),
			workspaceErrors: this.backendProcess ? this.workspaceErrors : 0,
			backendDirectory: this.backendDirectory(),
		});
		return fellBack;
	}

	private async startBackendFromUi(): Promise<void> {
		try {
			await this.startBackend();
			this.watchUserWorkspace();
			await this.applyUserWorkspace();
			// Selecting the system already shown in the dropdown fires no change event, so
			// load a fallback selection here; a backend offering the default keeps the old flow.
			if (await this.sendBackendInfo()) {
				await this.runDescriptor(this.selectedSystem);
			}
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			void vscode.window.showErrorMessage(`Unable to start CodeSim backend: ${detail}`);
			await this.sendBackendInfo();
		}
	}

	private async runDescriptor(systemName: string | undefined): Promise<void> {
		const selected = await this.validateSystemName(systemName);
		if (selected) {
			this.parameterOverrides = {};
			this.compiled = false;
			const file = this.systemFiles.get(selected);
			if (file && fs.existsSync(file)) {
				await this.renderNetlist(file, 'load');
				return;
			}
			this.netlistFile = undefined;
			this.netlistFiles = new Set();
			await this.runBackend('descriptor', selected);
		}
	}

	private updateSystemParameter(name: string | undefined, value: unknown): void {
		if (name) {
			this.parameterOverrides[name] = value;
			this.log(
				'parameters',
				`${name} = ${brief(value)} (${Object.keys(this.parameterOverrides).length} override(s) pending); `
				+ 'substituted at the next run, the compiled model is kept',
			);
			if (this.netlistFile) {
				this.scheduleNetlist(this.netlistFile);
			} else if (this.isSystemSnapshot(this.currentSnapshot)) {
				// The power flow on display was solved with the previous value.
				const snapshot = this.currentSnapshot as Record<string, unknown>;
				const system = snapshot.system as Record<string, unknown>;
				const parameters = Array.isArray(system.parameters) ? system.parameters as Array<Record<string, unknown>> : [];
				this.currentSnapshot = {
					...snapshot, powerFlow: { available: false },
					system: { ...system, parameters: parameters.map((item) => (item.id === name ? { ...item, value } : item)) },
				};
				for (const [webview, role] of this.webviews) {
					if (role === 'viewer') {
						void this.postSnapshot(this.currentSnapshot, 'edit', webview);
					}
				}
			}
		}
	}

	private async runAnalysis(
		analysis: AnalysisKind | undefined,
		systemName: string | undefined,
	): Promise<void> {
		if (!analysis) {
			return;
		}
		const selected = await this.validateSystemName(systemName);
		if (!selected) {
			return;
		}
		await this.runBackend(analysis, selected);
	}

	private async runRMS(message: WebviewMessage): Promise<void> {
		const selected = await this.validateSystemName(message.systemName);
		if (!selected) {
			return;
		}
		const finite = (value: unknown) => (
			typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
		);
		await this.runBackend('rms', selected, {
			correction: message.correction === true,
			cutoff_Hz: finite(message.cutoff_Hz),
			maxStep_s: finite(message.maxStep_s),
		});
	}

	private async validateSystemName(systemName: string | undefined): Promise<string | undefined> {
		try {
			const systems = await this.request<string[]>('getSystems', {});
			const selected = systemName?.trim();
			if (!selected || !systems.includes(selected)) {
				const detail = `Unknown system "${selected ?? ''}". Select one of: ${systems.join(', ')}.`;
				this.log('backend', `${detail}`);
				void vscode.window.showErrorMessage(detail);
				return undefined;
			}
			this.selectedSystem = selected;
			return selected;
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			void vscode.window.showErrorMessage(detail);
			return undefined;
		}
	}

	/**
	 * Locate the backend: the package chosen in the settings. Without one, a source
	 * checkout (configured path or workspace folder) wins, so local edits are used;
	 * otherwise fall back to the installed `codesimpy`.
	 */
	private async resolveBackend(executable: string): Promise<Backend> {
		const selected = this.selectedPackage();
		if (selected) {
			const cwd = this.existingWorkingDirectory();
			const found = (await this.findInstalledPackages(executable, cwd))[selected];
			if (!found?.usable) {
				throw new Error(packageProblem(selected, executable, found));
			}
			return this.packageBackend(selected, found, cwd);
		}
		const { backend, candidates, configuredPaths } = this.findBackendCheckout();
		if (backend) {
			this.log('backend', `using source checkout: ${backend.cwd}`);
			this.runningBackendDirectory = backendDisplayDirectory(backend);
			return backend;
		}
		this.log('backend', `no source checkout in: ${candidates.join(' | ') || '(no folders)'}; probing installed package`);
		// Run outside any checkout so the import resolves to site-packages, and in
		// the user workspace so relative output paths land there.
		const cwd = this.existingWorkingDirectory();
		const installed = (await this.findInstalledPackages(executable, cwd)).codesimpy;
		if (installed?.usable) {
			return this.packageBackend('codesimpy', installed, cwd);
		}
		this.log('backend', `checked: ${candidates.join(' | ') || '(no folders)'}`);
		this.log('backend', `codesimpy.api.cli is not importable by ${executable}`);
		throw new Error(
			'Cannot find the CodeSim backend. Install it into the selected Python interpreter ' +
			'(pip install codesimpy), select another interpreter with "Python: Select Interpreter", ' +
			'or run "CodeSim: Select Backend" to use a source checkout. ' +
			`backendPath: ${[...configuredPaths].join(' | ') || '(empty)'}.`,
		);
	}

	private packageBackend(name: PackageName, found: InstalledPackage, cwd: string): Backend {
		this.log('backend', `using installed ${name} ${found.version}: ${found.directory}`);
		this.runningBackendDirectory = name === 'pandapower' ? name : found.directory;
		return {
			cwd,
			module: packageBackends[name].module,
			pythonPath: name === 'pandapower' ? path.join(this.context.extensionPath, 'python') : undefined,
		};
	}

	/**
	 * A working directory that exists. Node reports a missing `cwd` as
	 * "spawn <python> ENOENT", which looks like a missing interpreter, so a stale
	 * `userWorkspace` setting (e.g. synced from another machine) must not reach spawn.
	 */
	private existingWorkingDirectory(): string {
		const userWorkspace = this.userWorkspace();
		const candidates = [
			userWorkspace,
			...(vscode.workspace.workspaceFolders ?? []).map(({ uri }) => uri.fsPath),
			os.homedir(),
		];
		const cwd = candidates.find((candidate) => candidate && isDirectory(candidate)) ?? os.tmpdir();
		if (userWorkspace && cwd !== userWorkspace) {
			this.log(
				'backend',
				`user workspace folder does not exist: ${userWorkspace}; running in ${cwd}. ` +
				`Fix the ${extensionNamespace}.${userWorkspaceSetting} setting or run "CodeSim: Select User Workspace Folder".`,
			);
		}
		return cwd;
	}

	/** Ask the interpreter which backend packages it has, without importing them. */
	private findInstalledPackages(executable: string, cwd: string): Promise<InstalledPackages> {
		const entries = Object.fromEntries(packageNames.map((name) => [name, packageBackends[name].entry]));
		const probe =
			'import importlib.metadata, importlib.util, json, os, sys\n' +
			'found = {}\n' +
			'for name, entry in json.loads(sys.argv[1]).items():\n' +
			'    spec = importlib.util.find_spec(name)\n' +
			'    if spec is None or not spec.submodule_search_locations:\n' +
			'        continue\n' +
			'    directory = list(spec.submodule_search_locations)[0]\n' +
			'    usable = os.path.isfile(os.path.join(directory, entry))\n' +
			// A plain folder of that name (no __init__.py) is not the package.
			'    if spec.origin is None and not usable:\n' +
			'        continue\n' +
			'    try:\n' +
			'        version = importlib.metadata.version(name)\n' +
			'    except importlib.metadata.PackageNotFoundError:\n' +
			'        version = ""\n' +
			'    found[name] = {"directory": directory, "version": version, "usable": usable}\n' +
			'print(json.dumps(found))\n';
		return new Promise((resolve) => {
			execFile(
				executable, ['-c', probe, JSON.stringify(entries)],
				{
					cwd,
					timeout: 30_000,
					windowsHide: true,
					env: { ...globalThis.process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
				},
				(error, stdout, stderr) => {
					if (error) {
						this.log('backend', `probe failed (cwd ${cwd}): ${(stderr || error.message).trim()}`);
						resolve({});
						return;
					}
					try {
						resolve(JSON.parse(stdout) as InstalledPackages);
					} catch {
						this.log('backend', `unexpected probe output: ${stdout.trim()}`);
						resolve({});
					}
				},
			);
		});
	}

	private findBackendCheckout(): {
		backend?: Backend;
		candidates: string[];
		configuredPaths: Set<string>;
	} {
		const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
		const configuredPaths = new Set<string>();
		for (const uri of [undefined, ...workspaceFolders.map(({ uri }) => uri)]) {
			const configured = vscode.workspace
				.getConfiguration(extensionNamespace, uri)
				.get<string>('backendPath', '')
				.trim();
			if (configured) {
				configuredPaths.add(configured);
			}
		}
		const candidates: string[] = [];
		for (const configured of configuredPaths) {
			if (path.isAbsolute(configured)) {
				candidates.push(configured);
			} else {
				for (const { uri } of workspaceFolders) {
					candidates.push(path.resolve(uri.fsPath, configured));
				}
			}
		}
		for (const { uri } of workspaceFolders) {
			candidates.push(uri.fsPath, path.join(uri.fsPath, 'codesim'));
		}
		for (const candidate of candidates) {
			const backend = candidate ? detectBackend(candidate) : undefined;
			if (backend) {
				return { backend, candidates, configuredPaths };
			}
		}
		return { candidates, configuredPaths };
	}

	private async runBackend(
		action: 'descriptor' | AnalysisKind,
		systemName: string,
		analysisParameters: Record<string, unknown> = {},
	): Promise<void> {
		if (this.activeAction) {
			void vscode.window.showWarningMessage('A CodeSim Python task is already running.');
			return;
		}

		let failure: string | undefined;
		const started_ms = Date.now();
		let rescan = false;
		try {
			this.activeAction = action;
			// The backend reads files: save the netlist, then let it read the new text.
			const netlist = this.systemFiles.get(systemName);
			const netlistFiles = new Set(netlist ? [netlist, ...(netlist === this.netlistFile ? this.netlistFiles : [])] : []);
			for (const document of vscode.workspace.textDocuments) {
				if (document.isDirty && netlistFiles.has(document.uri.fsPath)) {
					this.log('run', `saving ${document.uri.fsPath}`);
					if (!await document.save()) {
						throw new Error(`Cannot save ${document.uri.fsPath}.`);
					}
					rescan = true;
				}
			}
			if (rescan || this.workspaceRescanTimer) {
				clearTimeout(this.workspaceRescanTimer);
				this.workspaceRescanTimer = undefined;
				await this.applyUserWorkspace();
			}
			this.output.show(true);
			this.output.appendLine('');
			this.output.appendLine(`=== ${systemName} · ${action} · started ${new Date().toLocaleString()} ===`);
			const overrides = Object.entries(this.parameterOverrides);
			this.log('run', overrides.length
				? `parameter overrides (${overrides.length}): ` +
					overrides.map(([key, value]) => `${key}=${brief(value, 80)}`).join(', ')
				: 'parameter overrides: none (model defaults)');
			const options = Object.entries(analysisParameters).filter(([, value]) => value !== undefined);
			if (options.length) {
				this.log('run', `options: ${options.map(([key, value]) => `${key}=${brief(value, 80)}`).join(', ')}`);
			}
			await this.postToWebviews({
				type: 'backendStatus',
				running: true,
				action,
				selectedSystem: systemName,
			});
			const method = {
				descriptor: 'model.load', compile: 'model.compile', powerFlow: 'powerFlow.run',
				simulation: 'simulation.start', smallSignal: 'smallSignal.run',
				interaction: 'interaction.run', rms: 'rms.run',
			}[action];
			const params = {
				systemName,
				parameters: this.parameterOverrides,
				options: {},
				// The backend leaves out results it sent before; ask for them if they are not held here.
				resend: this.heldSystem !== systemName,
				...analysisParameters,
			};
			let result: Record<string, unknown>;
			try {
				result = await this.request<Record<string, unknown>>(method, params);
			} catch (error) {
				// A backend without separate stages (PESLite, an older codesimpy) builds everything on load.
				if ((action !== 'compile' && action !== 'powerFlow') || !/unknown method/i.test(String(error))) {
					throw error;
				}
				this.log('run', `the backend has no ${method}; using model.load`);
				result = { compiled: true, ...await this.request<Record<string, unknown>>('model.load', params) };
			}
			if (typeof result.compiled === 'boolean') {
				this.compiled = result.compiled;
			}
			if (result.stopped === true) {
				this.output.appendLine(`=== stopped after ${formatDuration(started_ms)} ===`);
				return;
			}
			if (typeof result.snapshotFile === 'string' && result.snapshotFile) {
				this.currentSnapshotUri = vscode.Uri.file(result.snapshotFile);
				this.log('run', `snapshot file: ${result.snapshotFile}`);
			}
			const reason: SnapshotReason = action === 'descriptor' ? 'load' : 'analysis';
			if (!(await this.acceptSnapshot(result.descriptor, reason))) {
				throw new Error('Python returned an invalid System descriptor.');
			}
			this.heldSystem = systemName;
			if (netlist) {
				const topology = await this.readNetlistFile(netlist, systemName, this.parameterOverrides);
				this.backendNetlist = topology ? this.netlistKeys(topology.snapshot) : undefined;
				this.netlistFile = netlist;
				this.netlistFiles = new Set(topology?.files ?? [netlist]);
			}
			this.logSnapshotSummary(this.currentSnapshot);
			this.output.appendLine(`=== completed in ${formatDuration(started_ms)} ===`);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			failure = detail;
			this.output.appendLine(`=== failed after ${formatDuration(started_ms)} · ${detail} ===`);
			void vscode.window.showErrorMessage(`CodeSim backend failed: ${detail}`);
		} finally {
			this.activeAction = undefined;
			await this.postToWebviews({
				type: 'backendStatus',
				running: false,
				finishedAction: action,
				error: failure,
				compiled: this.compiled,
				selectedSystem: this.selectedSystem,
			});
			if (this.pendingNetlist) {
				const file = this.pendingNetlist;
				this.pendingNetlist = undefined;
				this.scheduleNetlist(file);
			}
			if (this.pendingRescan) {
				this.pendingRescan = false;
				void this.refreshUserWorkspace();
			}
		}
	}

	private async request<T extends Record<string, unknown> | string[]>(
		method: string,
		params: Record<string, unknown>,
	): Promise<T> {
		if (!this.backendProcess) {
			throw new Error('Start the CodeSim backend first.');
		}
		const id = this.nextRequestId++;
		const started_ms = Date.now();
		this.log('request', `#${id} → ${method}`);
		return await new Promise<T>((resolve, reject) => {
			this.pendingRequests.set(id, {
				resolve: (value) => {
					this.log('request', `#${id} ← ${method} ok (${formatDuration(started_ms)})`);
					resolve(value as T);
				},
				reject: (error) => {
					this.log('request', `#${id} ← ${method} failed (${formatDuration(started_ms)}): ${error.message}`);
					reject(error);
				},
			});
			this.backendProcess?.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
		});
	}

	private async startBackend(): Promise<void> {
		if (this.backendProcess) {
			return;
		}
		if (this.backendStart) {
			return await this.backendStart;
		}
		this.backendStart = this.launchBackend().catch((error: unknown) => {
			this.backendStart = undefined;
			throw error;
		});
		return await this.backendStart;
	}

	private async launchBackend(): Promise<void> {
		// Startup messages and failures appear here; the focus stays where it is.
		this.output.show(true);
		const executable = await this.pythonExecutable();
		this.log('backend', `Python executable: ${executable}`);
		const backend = await this.resolveBackend(executable);
		this.log('backend', `module: ${backend.module}`);
		this.log('backend', `working directory: ${backend.cwd}`);
		await new Promise<void>((resolve, reject) => {
			// The backend protocol is UTF-8 JSON lines; never use the locale encoding (e.g. GBK).
			const env: NodeJS.ProcessEnv = {
				...globalThis.process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1',
			};
			// Keep bytecode caches out of site-packages: with a user workspace they go
			// to <workspace>/codegen/__pycache__, like the generated snapshots.
			const userWorkspace = this.userWorkspace();
			if (userWorkspace) {
				env.PYTHONPYCACHEPREFIX = path.join(userWorkspace, 'codegen', '__pycache__');
			}
			if (backend.pythonPath) {
				env.PYTHONPATH = [backend.pythonPath, env.PYTHONPATH].filter(Boolean).join(path.delimiter);
				this.log('backend', `PYTHONPATH: ${env.PYTHONPATH}`);
			}
			if (env.PYTHONPYCACHEPREFIX) {
				this.log('backend', `bytecode cache: ${env.PYTHONPYCACHEPREFIX}`);
			}
			this.log('backend', `user workspace: ${userWorkspace ?? '(none)'}`);
			const process = spawn(executable, ['-u', '-m', backend.module], {
				cwd: backend.cwd, env, windowsHide: true, stdio: 'pipe',
			});
			this.backendProcess = process;
			this.backendLines.reset();
			process.stdout.setEncoding('utf8');
			process.stderr.setEncoding('utf8');
			process.stdout.on('data', (chunk: string) => this.readBackendOutput(chunk));
			this.backendErrorLines.reset();
			process.stderr.on('data', (chunk: string) => {
				for (const line of this.backendErrorLines.push(chunk)) {
					this.output.appendLine(`[${timestamp()}] ${line.trimEnd()}`);
				}
			});
			process.once('spawn', () => {
				this.log('backend', `started (pid ${process.pid})`);
				this.setBackendStatus(true);
				resolve();
			});
			process.once('error', (error) => {
				this.log('backend', `failed to start: ${error.message}`);
				this.backendProcess = undefined;
				this.backendStart = undefined;
				this.setBackendStatus(false);
				reject(error);
			});
			process.once('close', (code, signal) => {
				const aborted = this.pendingRequests.size;
				this.log(
					'backend',
					`exited (code ${code ?? 'none'}${signal ? `, signal ${signal}` : ''}` +
					`${aborted ? `, ${aborted} request(s) aborted` : ''})`,
				);
				if (this.backendProcess === process) {
					this.backendProcess = undefined;
				}
				this.backendStart = undefined;
				this.activeAction = undefined;
				this.compiled = false;
				this.heldSystem = undefined;
				this.setBackendStatus(false);
				const error = new Error(`CodeSim Python backend exited with code ${code}.`);
				for (const pending of this.pendingRequests.values()) {
					pending.reject(error);
				}
				this.pendingRequests.clear();
				void this.postToWebviews({
					type: 'backendInfo',
					systems: [],
					selectedSystem: this.selectedSystem,
					backendRunning: false,
					running: false,
					userWorkspace: this.userWorkspace(),
					workspaceErrors: 0,
					backendDirectory: this.backendDirectory(),
				});
			});
		});
	}

	private async pythonExecutable(): Promise<string> {
		const extension = vscode.extensions.getExtension<PythonExtensionApi>(pythonExtensionId);
		if (!extension) {
			throw new Error(
				'Install and enable the Microsoft Python extension, then run "Python: Select Interpreter".',
			);
		}
		const pythonApi = extension.isActive ? extension.exports : await extension.activate();
		const workspace = vscode.workspace.workspaceFolders?.[0];
		const activeEnvironment = pythonApi?.environments
			.getActiveEnvironmentPath(workspace);
		if (!activeEnvironment) {
			throw new Error('Run "Python: Select Interpreter" before starting the CodeSim backend.');
		}
		const resolvedEnvironment = await pythonApi.environments
			.resolveEnvironment(activeEnvironment);
		const executable = resolvedEnvironment?.executable.uri?.fsPath;
		if (!executable || !fs.existsSync(executable)) {
			throw new Error(
				'The interpreter selected by the Microsoft Python extension is unavailable. ' +
				'Run "Python: Select Interpreter" and choose a valid environment.',
			);
		}
		return executable;
	}

	private readBackendOutput(chunk: string): void {
		for (const line of this.backendLines.push(chunk)) {
			if (!line.trim()) {
				continue;
			}
			try {
				const message = JSON.parse(line) as BackendResponse;
				this.backendMessageQueue = this.backendMessageQueue
					.then(() => this.handleBackendMessage(message))
					.catch((error) => {
						this.log('backend message', `${String(error)}`);
					});
			} catch {
				this.log('backend stdout', `${line}`);
			}
		}
	}

	private async handleBackendMessage(message: BackendResponse): Promise<void> {
		if (message.type) {
			this.logStreamEvent(message);
			// Warnings raised while the backend built a model (e.g. buses reduced by local DAE->ODE).
			if (message.type === 'model.warnings') {
				const items = Array.isArray(message.warnings) ? message.warnings.map(String) : [];
				for (const item of items) {
					this.output.appendLine(`[warning] ${String(message.systemName ?? '')}: ${item}`);
				}
				if (items.length) {
					const summary = items.length === 1 ? items[0] : `${items.length} warnings: ${items.join(' | ')}`;
					void vscode.window.showWarningMessage(`CodeSim ${String(message.systemName ?? '')}: ${summary}`);
				}
				return;
			}
			if (message.type === 'simulation.started' && this.isSystemSnapshot(this.currentSnapshot)) {
				(this.currentSnapshot as Record<string, unknown>).signals = [];
			}
			if (message.type === 'simulation.chunk' && this.isSystemSnapshot(this.currentSnapshot)) {
				this.appendSimulationChunk(
					this.currentSnapshot as Record<string, unknown>,
					message.signals,
				);
			}
			// A streaming RMS run replaces the previous RMS result with a live
			// placeholder; the final descriptor arrives with the response.
			if (message.type === 'rms.started' && this.isSystemSnapshot(this.currentSnapshot)) {
				(this.currentSnapshot as Record<string, unknown>).rmsSimulation = liveRMSPlaceholder();
			}
			// The RMS+Δ correction finishes after the response of its RMS run; it is only
			// taken over while no other task runs (a new run ends it in the backend).
			if (message.type === 'rms.corrected') {
				const corrected = (message.descriptor as Record<string, unknown> | undefined)?.system as Record<string, unknown> | undefined;
				const shown = (this.currentSnapshot as Record<string, unknown> | undefined)?.system as Record<string, unknown> | undefined;
				if (!this.activeAction && corrected?.id === shown?.id
					&& await this.acceptSnapshot(message.descriptor, 'analysis')) {
					this.logSnapshotSummary(this.currentSnapshot);
					if (this.netlistFile) {
						this.scheduleNetlist(this.netlistFile); // it may have been edited meanwhile
					}
				}
				return;
			}
			if (message.type === 'rms.chunk' && this.isSystemSnapshot(this.currentSnapshot)) {
				const snapshot = this.currentSnapshot as Record<string, unknown>;
				const rms = snapshot.rmsSimulation as Record<string, unknown> | undefined;
				if (rms?.streaming) {
					this.appendSimulationChunk(rms, message.signals);
				}
			}
			// Chunks go out without waiting for delivery: over Remote-SSH each
			// webview message crosses the network, and awaiting every one held
			// back the run's response. postMessage keeps their order.
			if (message.type.endsWith('.chunk')) {
				void this.postToWebviews(compactChunk(message), 'signals').catch((error) => {
					this.log('webview', `chunk not delivered: ${String(error)}`);
				});
				return;
			}
			// Streaming events only matter to the Signals panel.
			await this.postToWebviews(
				message,
				message.type.startsWith('simulation.') || message.type.startsWith('rms.')
					? 'signals'
					: undefined,
			);
			return;
		}
		if (typeof message.id !== 'number') {
			return;
		}
		const pending = this.pendingRequests.get(message.id);
		if (!pending) {
			return;
		}
		this.pendingRequests.delete(message.id);
		if (message.ok) {
			pending.resolve(message.result ?? {});
		} else {
			pending.reject(new Error(message.error ?? 'Python backend request failed.'));
		}
	}

	private async stopBackend(): Promise<void> {
		const process = this.backendProcess;
		if (!process) {
			await this.sendBackendInfo();
			return;
		}
		const id = this.nextRequestId++;
		this.log('backend', `stopping (pid ${process.pid})`);
		process.stdin.write(`${JSON.stringify({ id, method: 'server.shutdown', params: {} })}\n`);
		setTimeout(() => {
			if (this.backendProcess === process) {
				process.kill();
			}
		}, 500).unref();
	}

	/**
	 * Fold one streamed chunk into the cached snapshot.
	 *
	 * Each trace keeps one array that grows in place; rebuilding the arrays
	 * per chunk ([...old, ...chunk]) made a run with N samples cost O(N²).
	 */
	private appendSimulationChunk(snapshot: Record<string, unknown>, incoming: unknown): void {
		if (!Array.isArray(incoming)) {
			return;
		}
		const signals = snapshot.signals as Array<Record<string, unknown>>;
		const byId = new Map(signals.map((signal) => [signal.id, signal]));
		for (const signal of incoming as Array<Record<string, unknown>>) {
			const existing = byId.get(signal.id);
			if (existing && Array.isArray(existing.time) && Array.isArray(existing.values)) {
				appendInPlace(existing.time, signal.time);
				appendInPlace(existing.values, signal.values);
			} else if (!existing) {
				// Copy so the cached trace never aliases the message being posted.
				const copy = {
					...signal,
					time: Array.isArray(signal.time) ? [...signal.time] : [],
					values: Array.isArray(signal.values) ? [...signal.values] : [],
				};
				signals.push(copy);
				byId.set(signal.id, copy);
			}
		}
	}

	private async postToWebviews(message: unknown, role?: WebviewRole): Promise<void> {
		await Promise.all(Array.from(this.webviews)
			.filter(([, webviewRole]) => !role || webviewRole === role)
			.map(([webview]) => webview.postMessage(message)));
	}

	/**
	 * Send a snapshot; the topology viewer gets it without analysis results.
	 *
	 * With `signalsRetained`, the Signals panel already holds these signals
	 * (streamed as chunks, or unchanged since the last snapshot), so they are
	 * left out rather than sent across again; `rmsSignalsRetained` likewise for
	 * the RMS waveforms.
	 */
	private async postSnapshot(
		snapshot: unknown,
		reason: SnapshotReason,
		only?: vscode.Webview,
		signalsRetained = false,
		rmsSignalsRetained = false,
	): Promise<void> {
		let viewerMessage: unknown;
		await Promise.all(Array.from(this.webviews)
			.filter(([webview]) => !only || webview === only)
			.map(([webview, role]) => {
				if (role === 'viewer') {
					viewerMessage ??= {
						type: 'systemSnapshot',
						reason,
						snapshot: this.viewerSnapshot(snapshot),
					};
					return webview.postMessage(viewerMessage);
				}
				// Over a remote connection the panel asks before large stored results are sent.
				const prepared = this.signalTransfer.prepare(
					snapshot as Record<string, unknown>, reason,
					isNetworkRemote(vscode.env.remoteName), signalsRetained, rmsSignalsRetained,
				);
				let sent = signalsRetained ? { ...prepared.snapshot, signals: [] } : prepared.snapshot;
				if (rmsSignalsRetained && sent.rmsSimulation) {
					sent = { ...sent, rmsSimulation: { ...sent.rmsSimulation as Record<string, unknown>, signals: [] } };
				}
				return webview.postMessage({
					type: 'systemSnapshot',
					reason,
					snapshot: sent,
					signalsRetained,
					rmsSignalsRetained,
					signalsWithheld: prepared.withheld,
				});
			}));
	}

	private viewerSnapshot(snapshot: unknown): unknown {
		if (!snapshot || typeof snapshot !== 'object') {
			return snapshot;
		}
		const trimmed: Record<string, unknown> = { ...snapshot as Record<string, unknown> };
		for (const field of viewerOmittedSnapshotFields) {
			delete trimmed[field];
		}
		trimmed.signals = [];
		return trimmed;
	}

	private async acceptSnapshot(value: unknown, reason: SnapshotReason): Promise<boolean> {
		try {
			const unwrapped = this.unwrapSnapshot(value);
			// The backend left the signals out because the extension (and so the
			// Signals panel) already holds them; the panel keeps its copy.
			const signalsRetained = omits(unwrapped, 'signals')
				&& this.isSystemSnapshot(this.currentSnapshot);
			// The same for the RMS waveforms (streamed as rms.chunk), kept in the RMS result.
			const rmsSignalsRetained = omits(unwrapped, 'rmsSignals')
				&& this.isSystemSnapshot(this.currentSnapshot);
			const snapshot = this.restoreOmittedFields(unwrapped);
			if (!this.isSystemSnapshot(snapshot)) {
				throw new Error(
					'The backend response does not contain system, components, connections, and signals.',
				);
			}
			// The backend sends the RMS waveforms apart from the RMS result (`rmsSignals`).
			const record = snapshot as Record<string, unknown>;
			const rms = record.rmsSimulation as Record<string, unknown> | undefined;
			if (rms?.available) {
				const previous = (this.currentSnapshot as Record<string, unknown> | undefined)
					?.rmsSimulation as Record<string, unknown> | undefined;
				record.rmsSimulation = {
					...rms,
					signals: (rmsSignalsRetained ? previous?.signals : record.rmsSignals) ?? [],
				};
			}
			delete record.rmsSignals;
			const layout = this.netlistFile
				? this.context.workspaceState.get<Record<string, unknown>>(netlistLayoutsKey, {})[this.netlistFile] : undefined;
			if (layout) {
				(snapshot as Record<string, unknown>).layout = layout;
			}
			this.currentSnapshot = snapshot;
			this.backendSnapshot = { ...snapshot as Record<string, unknown> };
			await this.postSnapshot(snapshot, reason, undefined, signalsRetained, rmsSignalsRetained);
			return true;
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			void vscode.window.showErrorMessage(`Unable to load the CodeSim model: ${detail}`);
			return false;
		}
	}

	/** Log one line per streaming milestone; chunks are only counted. */
	private logStreamEvent(message: BackendResponse): void {
		const type = message.type ?? '';
		if (type.endsWith('.chunk')) {
			this.streamChunks += 1;
			const signals = Array.isArray(message.signals)
				? message.signals as Array<Record<string, unknown>>
				: [];
			this.streamSamples += signals.reduce(
				(max, signal) => Math.max(max, Array.isArray(signal.time) ? signal.time.length : 0),
				0,
			);
			if (Date.now() - this.streamLogged_ms >= progressInterval_ms) {
				this.streamLogged_ms = Date.now();
				const times = signals.find((signal) => Array.isArray(signal.time) && signal.time.length)?.time as number[] | undefined;
				const share = this.streamTotal ? `${Math.round(100 * this.streamSamples / this.streamTotal)} % · ` : '';
				this.log('progress', `${share}t = ${times?.at(-1)?.toPrecision(5) ?? '?'} s · ` +
					`${this.streamSamples}${this.streamTotal ? ` of ${this.streamTotal}` : ''} samples · ${formatDuration(this.streamStarted_ms)}`);
			}
			return;
		}
		if (type.endsWith('.started')) {
			this.streamChunks = 0;
			this.streamSamples = 0;
			this.streamTotal = typeof message.sampleCount === 'number' ? message.sampleCount : 0;
			this.streamStarted_ms = this.streamLogged_ms = Date.now();
		}
		const extra = Object.entries(message)
			.filter(([key]) => key !== 'type' && key !== 'signals' && key !== 'descriptor')
			.map(([key, value]) => `${key}=${brief(value, 80)}`)
			.join(', ');
		const progress = this.streamChunks
			? ` · ${this.streamChunks} chunk(s), ${this.streamSamples} sample(s) so far`
			: '';
		this.log('stream', `${type}${extra ? ` ${extra}` : ''}${progress}`);
	}

	/** Summarize what a loaded snapshot contains. */
	private logSnapshotSummary(snapshot: unknown): void {
		if (!this.isSystemSnapshot(snapshot)) {
			return;
		}
		const record = snapshot as Record<string, unknown>;
		const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);
		const system = record.system as Record<string, unknown> | undefined;
		const name = typeof system?.name === 'string'
			? system.name
			: typeof system?.id === 'string' ? system.id : undefined;
		this.log(
			'result',
			`${name ? `${name}: ` : ''}${count(record.components)} component(s), ` +
			`${count(record.connections)} connection(s), ${count(record.signals)} signal(s)`,
		);
		const results = viewerOmittedSnapshotFields
			.filter((field) => field !== 'signals' && record[field] !== undefined && record[field] !== null);
		if (results.length) {
			this.log('result', `analysis results: ${results.join(', ')}`);
		}
		// Netlist .meas results, one per line as in the LTspice log (null: the measurement failed).
		const measurements = record.measurements as Record<string, unknown> | undefined;
		for (const [measure, value] of Object.entries(measurements ?? {})) {
			this.log('meas', `${measure} = ${typeof value === 'number' ? value.toPrecision(6) : 'FAILED'}`);
		}
	}

	private async saveLayout(layout: unknown): Promise<void> {
		if (!layout || typeof layout !== 'object') {
			void vscode.window.showErrorMessage('Unable to save the layout: invalid layout data.');
			return;
		}
		if (this.netlistFile) {
			// Kept by the extension, so that a netlist has its layout without the backend.
			const layouts = this.context.workspaceState.get<Record<string, unknown>>(netlistLayoutsKey, {});
			await this.context.workspaceState.update(netlistLayoutsKey, { ...layouts, [this.netlistFile]: layout });
			if (this.isSystemSnapshot(this.currentSnapshot)) {
				(this.currentSnapshot as Record<string, unknown>).layout = layout;
			}
			this.log('layout', `saved the topology layout of ${this.netlistFile} in this workspace`);
			void vscode.window.showInformationMessage(`Saved the topology layout of ${path.basename(this.netlistFile)}.`);
			return;
		}
		const snapshotUri = this.currentSnapshotUri;
		if (!snapshotUri) {
			this.log('layout', 'save skipped: no snapshot file is loaded');
			void vscode.window.showWarningMessage(
				'Load a System descriptor before saving the topology layout.',
			);
			return;
		}

		// The snapshot is a MATLAB v7.3 file: the backend writes the layout into it.
		try {
			const result = await this.request<Record<string, unknown>>('layout.save', { layout });
			const savedUri = typeof result.snapshotFile === 'string'
				? vscode.Uri.file(result.snapshotFile)
				: snapshotUri;
			this.currentSnapshotUri = savedUri;
			const savedPath = savedUri.fsPath;
			this.log('layout', `saved topology layout to ${savedPath}`);
			const reveal = 'Reveal in file explorer';
			const copyPath = 'Copy path';
			void vscode.window.showInformationMessage(
				`Saved topology layout to ${savedPath}`,
				reveal,
				copyPath,
			).then(async (choice) => {
				if (choice === reveal) {
					await vscode.commands.executeCommand('revealFileInOS', savedUri);
				} else if (choice === copyPath) {
					await vscode.env.clipboard.writeText(savedPath);
				}
			});
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			this.log('layout', `failed to save to ${snapshotUri.fsPath}: ${detail}`);
			void vscode.window.showErrorMessage(
				`Unable to save the topology layout to ${snapshotUri.fsPath}: ${detail}`,
			);
		}
	}

	/**
	 * The backend leaves out heavy fields (signals, RMS result) that are
	 * unchanged since its previous response and lists them in `omittedFields`;
	 * take them from the cached snapshot.
	 */
	private restoreOmittedFields(value: unknown): unknown {
		if (!value || typeof value !== 'object') {
			return value;
		}
		const record = value as Record<string, unknown>;
		if (!Array.isArray(record.omittedFields)) {
			return value;
		}
		const previous = this.isSystemSnapshot(this.currentSnapshot)
			? this.currentSnapshot as Record<string, unknown>
			: undefined;
		const restored: Record<string, unknown> = { ...record };
		delete restored.omittedFields;
		for (const field of record.omittedFields) {
			if (typeof field === 'string' && previous && field in previous) {
				restored[field] = previous[field];
			}
		}
		return restored;
	}

	private unwrapSnapshot(value: unknown): unknown {
		if (!value || typeof value !== 'object') {
			return value;
		}
		const record = value as Record<string, unknown>;
		return record.frontendDescriptor ?? value;
	}

	private isSystemSnapshot(value: unknown): boolean {
		if (!value || typeof value !== 'object') {
			return false;
		}
		const record = value as Record<string, unknown>;
		return Boolean(record.system) &&
			Array.isArray(record.components) &&
			Array.isArray(record.connections) &&
			Array.isArray(record.signals);
	}

	private async openSource(reference: SourceReference | undefined): Promise<void> {
		if (!reference || typeof reference.file !== 'string') {
			return;
		}
		try {
			const document = await vscode.workspace.openTextDocument(vscode.Uri.file(reference.file));
			const editor = await vscode.window.showTextDocument(document);
			const line = Math.max(0, (reference.line ?? 1) - 1);
			const column = Math.max(0, (reference.column ?? 1) - 1);
			const position = new vscode.Position(line, column);
			editor.selection = new vscode.Selection(position, position);
			editor.revealRange(
				new vscode.Range(position, position),
				vscode.TextEditorRevealType.InCenter,
			);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			void vscode.window.showErrorMessage(`Unable to open source file: ${detail}`);
		}
	}
}

class CodeSimViewerProvider implements vscode.WebviewViewProvider {
	constructor(
		private readonly context: vscode.ExtensionContext,
		private readonly host: CodeSimHost,
	) {}

	resolveWebviewView(view: vscode.WebviewView): void {
		const distUri = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
		view.webview.options = {
			enableScripts: true,
			localResourceRoots: [distUri],
		};
		view.webview.html = getHtml(this.context, view.webview, 'viewer');
		const unregister = this.host.registerWebview(view.webview, 'viewer');
		const messageSubscription = view.webview.onDidReceiveMessage(
			(message: WebviewMessage) => this.host.handleMessage(message, view.webview),
		);
		view.onDidDispose(() => {
			unregister();
			messageSubscription.dispose();
		});
	}
}

class SignalsPanel {
	private static current: SignalsPanel | undefined;
	private readonly disposables: vscode.Disposable[] = [];
	private readonly unregisterWebview: () => void;

	private constructor(
		private readonly panel: vscode.WebviewPanel,
		context: vscode.ExtensionContext,
		host: CodeSimHost,
	) {
		this.panel.webview.html = getHtml(context, this.panel.webview, 'signals');
		this.unregisterWebview = host.registerWebview(this.panel.webview, 'signals');
		this.panel.onDidDispose(() => this.dispose(), undefined, this.disposables);
		this.panel.webview.onDidReceiveMessage(
			(message: WebviewMessage) => host.handleMessage(message, this.panel.webview),
			undefined,
			this.disposables,
		);
	}

	static createOrShow(context: vscode.ExtensionContext, host: CodeSimHost, preserveFocus = false): void {
		if (SignalsPanel.current) {
			SignalsPanel.current.panel.reveal(undefined, preserveFocus);
			return;
		}
		const distUri = vscode.Uri.joinPath(context.extensionUri, 'dist');
		const panel = vscode.window.createWebviewPanel(
			'CodeSimSignals',
			'CodeSim Signals',
			{
				viewColumn: vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One,
				preserveFocus,
			},
			{
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [distUri],
			},
		);
		panel.iconPath = {
			light: vscode.Uri.joinPath(context.extensionUri, 'media', 'signals-light.svg'),
			dark: vscode.Uri.joinPath(context.extensionUri, 'media', 'signals-dark.svg'),
		};
		SignalsPanel.current = new SignalsPanel(panel, context, host);
	}

	private dispose(): void {
		SignalsPanel.current = undefined;
		this.unregisterWebview();
		while (this.disposables.length > 0) {
			this.disposables.pop()?.dispose();
		}
	}
}

function getHtml(
	context: vscode.ExtensionContext,
	webview: vscode.Webview,
	mode: 'viewer' | 'signals',
): string {
	const distUri = vscode.Uri.joinPath(context.extensionUri, 'dist');
	const indexUri = vscode.Uri.joinPath(distUri, 'index.html');
	if (!fs.existsSync(indexUri.fsPath)) {
		return '<!doctype html><html><body><h1>CodeSim</h1><p>The webview has not been built. Run <code>npm run build</code>.</p></body></html>';
	}

	const csp = [
		"default-src 'none'",
		`img-src ${webview.cspSource} data:`,
		`style-src ${webview.cspSource} 'unsafe-inline'`,
		`font-src ${webview.cspSource}`,
		`script-src ${webview.cspSource}`,
	].join('; ');

	return fs
		.readFileSync(indexUri.fsPath, 'utf8')
		.replace('<body>', `<body data-view="${mode}">`)
		.replace(
			/(src|href)="\.\/([^"#?]+)([^"]*)"/g,
			(_match, attribute: string, resource: string, suffix: string) => {
				const resourceUri = vscode.Uri.joinPath(distUri, ...resource.split('/'));
				return `${attribute}="${webview.asWebviewUri(resourceUri)}${suffix}"`;
			},
		)
		.replace('</head>', `<meta http-equiv="Content-Security-Policy" content="${csp}"></head>`);
}

export function deactivate(): void {}
