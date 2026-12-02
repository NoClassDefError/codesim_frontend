/**
 * Splits a text stream into lines in linear time.
 *
 * A reply can be a single line of many MB that arrives in a thousand chunks, so
 * the unfinished line is kept as pieces and joined only once it is complete.
 * Re-splitting the growing text for every chunk blocked the extension host.
 */
export class LineReader {
	private pieces: string[] = [];

	/** Add a chunk and return the lines it completes, without line ends. */
	push(chunk: string): string[] {
		const lines: string[] = [];
		let start = 0;
		for (let end = chunk.indexOf('\n'); end >= 0; end = chunk.indexOf('\n', start)) {
			this.pieces.push(chunk.slice(start, end));
			const line = this.pieces.join('');
			this.pieces = [];
			lines.push(line.endsWith('\r') ? line.slice(0, -1) : line);
			start = end + 1;
		}
		if (start < chunk.length) {
			this.pieces.push(chunk.slice(start));
		}
		return lines;
	}

	/** Drop an unfinished line, e.g. when the process ended. */
	reset(): void {
		this.pieces = [];
	}
}
