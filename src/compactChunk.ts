type Signal = Record<string, unknown>;

function numbers(source: unknown): unknown[] {
	return Array.isArray(source) ? source : [];
}

/**
 * A streamed chunk in the form sent to the Signals panel.
 *
 * The backend repeats the time array in every signal and writes numbers as
 * JSON text. Over Remote-SSH every webview message crosses the network, so
 * the panel gets one shared `time` per chunk and binary Float64Arrays, which
 * VS Code transfers without turning them into JSON.
 *
 * All arrays are views of ONE buffer: VS Code passes every distinct buffer of a
 * message as its own RPC argument and counts the arguments in a single byte, so
 * a message with more than about 250 buffers is truncated and never arrives.
 */
export function compactChunk(message: object): Record<string, unknown> {
	const source = (message as { signals?: unknown }).signals;
	const signals = Array.isArray(source) ? source as Signal[] : [];
	const time = numbers(signals[0]?.time);
	const total = signals.reduce((sum, signal) => sum + numbers(signal.values).length, time.length);
	const buffer = new Float64Array(total);
	let offset = 0;
	/** Copy numbers into the shared buffer; JSON null (a non-finite sample) becomes NaN. */
	const pack = (values: unknown[]): Float64Array => {
		const view = buffer.subarray(offset, offset + values.length);
		for (let index = 0; index < values.length; index += 1) {
			const value = values[index];
			view[index] = typeof value === 'number' ? value : Number.NaN;
		}
		offset += values.length;
		return view;
	};
	return {
		...message,
		time: pack(time),
		signals: signals.map((signal) => {
			const rest: Signal = { ...signal, values: pack(numbers(signal.values)) };
			delete rest.time;
			return rest;
		}),
	};
}
