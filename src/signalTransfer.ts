/** Decides which stored waveforms are held back from the Signals panel on slow connections. */

/** Remotes whose webview messages cross a real network (unlike e.g. WSL). */
const networkRemotes = new Set(['ssh-remote', 'tunnel', 'codespaces']);
/** Stored results smaller than this are sent without asking. */
export const askThreshold_bytes = 5 * 1024 * 1024;

export interface WithheldSignals {
	count: number;
	/** Estimated size of the JSON message. */
	bytes: number;
}

type Signal = Record<string, unknown>;

export function isNetworkRemote(remoteName: string | undefined): boolean {
	return remoteName !== undefined && networkRemotes.has(remoteName);
}

function signalArray(value: unknown): Signal[] {
	return Array.isArray(value) ? value as Signal[] : [];
}

function rmsSignals(snapshot: Record<string, unknown>): Signal[] {
	const rms = snapshot.rmsSimulation as Record<string, unknown> | undefined | null;
	return signalArray(rms?.signals);
}

/** Estimated JSON size, from the text length of one signal (serializing all would be slow). */
export function estimateBytes(signals: Signal[]): number {
	const samples = (signal: Signal) => signalArray(signal.time).length + signalArray(signal.values).length;
	const total = signals.reduce((sum, signal) => sum + samples(signal), 0);
	const example = signals.find((signal) => samples(signal) > 0);
	return example ? Math.round(JSON.stringify(example).length / samples(example) * total) : 0;
}

/** Remembers, per signal array, whether the user asked for it or it was held back. */
export class SignalTransfer {
	private readonly approved = new WeakSet<object>();
	private readonly withheld = new WeakSet<object>();

	/** The user asked for the stored results of this snapshot. */
	approve(snapshot: Record<string, unknown>): void {
		for (const signals of [signalArray(snapshot.signals), rmsSignals(snapshot)]) {
			this.approved.add(signals);
			this.withheld.delete(signals);
		}
	}

	/**
	 * The snapshot for the Signals panel, without the waveforms to ask about.
	 *
	 * Results are asked about when they are restored ('load') or the panel opens
	 * ('request'); what was held back then stays so until approved. Results of a
	 * run ('analysis') are never newly held back: the panel is already showing them.
	 */
	prepare(
		snapshot: Record<string, unknown>,
		reason: 'load' | 'analysis' | 'request' | 'edit',
		network: boolean,
		signalsRetained = false,
		rmsSignalsRetained = false,
	): { snapshot: Record<string, unknown>; withheld?: WithheldSignals } {
		const signals = signalArray(snapshot.signals);
		const rms = rmsSignals(snapshot);
		// Retained signals are not sent in this message anyway, so they are not asked about anew.
		const candidates = [signalsRetained ? [] : signals, rmsSignalsRetained ? [] : rms]
			.filter((list) => list.length > 0 && !this.approved.has(list));
		const bytes = candidates.reduce((sum, list) => sum + estimateBytes(list), 0);
		if (network && reason !== 'analysis' && bytes >= askThreshold_bytes) {
			candidates.forEach((list) => this.withheld.add(list));
		}
		const held = [signals, rms].filter((list) => this.withheld.has(list));
		if (!held.length) {
			return { snapshot };
		}
		return {
			snapshot: {
				...snapshot,
				...(this.withheld.has(signals) ? { signals: [] } : {}),
				...(this.withheld.has(rms)
					? { rmsSimulation: { ...snapshot.rmsSimulation as Record<string, unknown>, signals: [] } }
					: {}),
			},
			withheld: {
				count: held.reduce((sum, list) => sum + list.length, 0),
				bytes: held.reduce((sum, list) => sum + estimateBytes(list), 0),
			},
		};
	}
}
