import * as path from 'node:path';

/**
 * Topology of a CodeSim `.cir` netlist, read without the Python backend, so a netlist can be
 * drawn while it is edited. Follows codesimpy core/netlist_system.py (cards, .include / .lib,
 * .subckt, .model, .param and .func expressions) and OutputJsonFactory.getDescriptor (ids, names
 * and order), so positions, selections and curves keep fitting the backend's descriptor.
 *
 * The backend stops at the first error; here a bad card is skipped and listed in `issues`.
 * Waveforms, `.meas`, `.probe` and solver options are not evaluated.
 */

export interface NetlistDevice {
	/** Class name as written in Python. */
	name: string;
	port: 'Voltage' | 'Current';
}

export interface NetlistIssue {
	file: string;
	line: number;
	message: string;
}

export interface NetlistTopology {
	snapshot: Record<string, unknown>;
	issues: NetlistIssue[];
	/** Files read: the netlist and what it includes. */
	files: string[];
}

export interface NetlistOptions {
	/** Device classes by lower-case model name (built-in and user); an unknown one is drawn as a current device. */
	devices?: ReadonlyMap<string, NetlistDevice>;
	/** `.param` values that replace those of the file. */
	overrides?: Readonly<Record<string, unknown>>;
	/** System name; default: the file name without extension. */
	name?: string;
}

const builtinDevices: ReadonlyMap<string, NetlistDevice> = new Map<string, NetlistDevice>([
	['infbus', { name: 'Infbus', port: 'Voltage' }],
	['capacitor', { name: 'Capacitor', port: 'Voltage' }],
	['zerocurrent', { name: 'ZeroCurrent', port: 'Current' }],
	['gfm_a_c_lc', { name: 'GFM_A_C_LC', port: 'Voltage' }],
	['gfm_a_c_l', { name: 'GFM_A_C_L', port: 'Current' }],
	['gfl_c_f_l', { name: 'GFL_C_F_L', port: 'Current' }],
	['sg', { name: 'SG', port: 'Current' }],
]);

const suffixes: Record<string, number> = {
	t: 1e12, g: 1e9, k: 1e3, m: 1e-3, u: 1e-6, n: 1e-9, p: 1e-12, f: 1e-15,
};
const constants: Record<string, number> = {
	pi: Math.PI, boltz: 1.3806503e-23, echarge: 1.602176462e-19, planck: 6.62620e-34,
	kelvin: -273.15, gmin: 1e-12,
};
const truth = (value: number) => value > 0.5;
const roundHalfEven = (x: number) => {
	const nearest = Math.round(x);
	return Math.abs(x % 1) === 0.5 && nearest % 2 !== 0 ? nearest - 1 : nearest;
};
const functions: Record<string, (...x: number[]) => number> = {
	sqrt: Math.sqrt, exp: Math.exp, log: Math.log, ln: Math.log, log10: Math.log10,
	sin: Math.sin, cos: Math.cos, tan: Math.tan, atan: Math.atan, atan2: Math.atan2,
	asin: Math.asin, acos: Math.acos, sinh: Math.sinh, cosh: Math.cosh, tanh: Math.tanh,
	abs: Math.abs, min: (a, b) => Math.min(a, b), max: (a, b) => Math.max(a, b),
	pow: Math.pow, hypot: (a, b) => Math.hypot(a, b), cbrt: Math.cbrt,
	pwr: (x, y) => Math.abs(x) ** y, pwrs: (x, y) => Math.sign(x) * Math.abs(x) ** y,
	limit: (x, a, b) => Math.min(Math.max(x, Math.min(a, b)), Math.max(a, b)),
	u: (x) => (x > 0 ? 1 : 0), uramp: (x) => Math.max(x, 0), sgn: Math.sign,
	floor: Math.floor, ceil: Math.ceil, int: Math.trunc, round: roundHalfEven,
	mod: (a, b) => a % b, buf: (x) => (truth(x) ? 1 : 0), inv: (x) => (truth(x) ? 0 : 1),
	xor: (a, b) => (truth(a) !== truth(b) ? 1 : 0),
	table: (x, ...pairs) => {
		const last = pairs.length - 2;
		if (x <= pairs[0]) {
			return pairs[1];
		}
		for (let i = 2; i <= last; i += 2) {
			if (x <= pairs[i]) {
				return pairs[i - 1] + (pairs[i + 1] - pairs[i - 1]) * (x - pairs[i - 2]) / (pairs[i] - pairs[i - 2]);
			}
		}
		return pairs[last + 1];
	},
	wrap: (x) => x + Math.PI - 2 * Math.PI * Math.floor((x + Math.PI) / (2 * Math.PI)) - Math.PI,
	real: (x) => x, imag: () => 0, angle: (x) => (x < 0 ? Math.PI : 0),
	if: (c, a, b) => (truth(c) ? a : b),
};

/** A name that is not defined (yet): `.param` values may be written in any order. */
class UnknownName extends Error {}

interface Func {
	parameters: string[];
	body: string;
}

const tokenPattern = /\s*(?:((?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z]+\d*)?|([a-z_]\w*)|(\*\*|==|!=|<=|>=|&&|\|\||[-+*/%^<>!~&|?:(),{}]))/y;

/** Value of a SPICE expression; grammar and precedence of `_toPython` in netlist_system.py. */
function evaluate(source: string, env: ReadonlyMap<string, number>, funcs: ReadonlyMap<string, Func>, depth = 0): number {
	let text = source.trim().toLowerCase();
	if (/^(\{[\s\S]*\}|'[\s\S]*')$/.test(text)) {
		text = text.slice(1, -1);
	}
	if (depth > 50) {
		throw new Error('functions call each other without end');
	}
	const tokens: Array<{ kind: 'value' | 'name' | 'op'; text: string; value: number }> = [];
	tokenPattern.lastIndex = 0;
	let end = 0;
	while (end < text.trimEnd().length) {
		const match = tokenPattern.exec(text);
		if (!match) {
			throw new Error(`unexpected '${text.slice(end, end + 12)}'`);
		}
		end = tokenPattern.lastIndex;
		if (match[1] !== undefined) {
			const tail = match[2] ?? '';
			const letters = tail.replace(/\d+$/, '');
			const scale = letters.startsWith('meg') ? 1e6 : letters.startsWith('mil') ? 25.4e-6 : suffixes[letters[0]] ?? 1;
			const digits = tail.slice(letters.length);
			// 6k34 = 6.34k
			const number = digits && scale !== 1 && /^\d+$/.test(match[1]) ? `${match[1]}.${digits}` : match[1];
			tokens.push({ kind: 'value', text: number, value: Number(number) * scale });
		} else if (match[3] !== undefined) {
			tokens.push({ kind: 'name', text: match[3], value: 0 });
		} else {
			const op = match[4];
			tokens.push({ kind: 'op', text: op === '{' ? '(' : op === '}' ? ')' : op === '&&' ? '&' : op === '||' ? '|' : op, value: 0 });
		}
	}
	let index = 0;
	const peek = () => (tokens[index]?.kind === 'op' ? tokens[index].text : undefined);
	const expect = (op: string) => {
		if (peek() !== op) {
			throw new Error(`expected '${op}' in '${text}'`);
		}
		index += 1;
	};
	const ternary = (): number => {
		const condition = logic();
		if (peek() !== '?') {
			return condition;
		}
		index += 1;
		const whenTrue = ternary();
		expect(':');
		const whenFalse = ternary();
		return truth(condition) ? whenTrue : whenFalse;
	};
	const logic = (): number => {
		let left = compare();
		for (let op = peek(); op === '&' || op === '|'; op = peek()) {
			index += 1;
			const right = compare();
			left = (op === '&' ? truth(left) && truth(right) : truth(left) || truth(right)) ? 1 : 0;
		}
		return left;
	};
	const compare = (): number => {
		let left = additive();
		for (let op = peek(); op && ['==', '!=', '<', '>', '<=', '>='].includes(op); op = peek()) {
			index += 1;
			const right = additive();
			left = (op === '==' ? left === right : op === '!=' ? left !== right : op === '<' ? left < right
				: op === '>' ? left > right : op === '<=' ? left <= right : left >= right) ? 1 : 0;
		}
		return left;
	};
	const additive = (): number => {
		let left = term();
		for (let op = peek(); op === '+' || op === '-'; op = peek()) {
			index += 1;
			const right = term();
			left = op === '+' ? left + right : left - right;
		}
		return left;
	};
	const term = (): number => {
		let left = unary();
		for (let op = peek(); op === '*' || op === '/' || op === '%'; op = peek()) {
			index += 1;
			const right = unary();
			left = op === '*' ? left * right : op === '/' ? left / right : left % right;
		}
		return left;
	};
	const unary = (): number => {
		const op = peek();
		if (op === '-' || op === '+') {
			index += 1;
			const value = unary();
			return op === '-' ? -value : value;
		}
		if (op === '!' || op === '~') {
			index += 1;
			return truth(unary()) ? 0 : 1;
		}
		const base = primary();
		if (peek() === '**' || peek() === '^') {
			index += 1;
			return base ** unary();
		}
		return base;
	};
	const primary = (): number => {
		const token = tokens[index];
		if (!token) {
			throw new Error(`unexpected end of '${text}'`);
		}
		index += 1;
		if (token.kind === 'value') {
			return token.value;
		}
		if (token.kind === 'op') {
			if (token.text !== '(') {
				throw new Error(`unexpected '${token.text}' in '${text}'`);
			}
			const inner = ternary();
			expect(')');
			return inner;
		}
		if (peek() !== '(') {
			const value = env.get(token.text) ?? constants[token.text];
			if (value === undefined) {
				throw new UnknownName(`unknown name: ${token.text}`);
			}
			return value;
		}
		index += 1;
		const values: number[] = [];
		if (peek() !== ')') {
			values.push(ternary());
			while (peek() === ',') {
				index += 1;
				values.push(ternary());
			}
		}
		expect(')');
		const user = funcs.get(token.text);
		if (user) {
			const scope = new Map(env);
			user.parameters.forEach((parameter, i) => scope.set(parameter, values[i]));
			return evaluate(user.body, scope, funcs, depth + 1);
		}
		const builtin = Object.hasOwn(functions, token.text) ? functions[token.text] : undefined;
		if (!builtin) {
			throw new UnknownName(`unknown name: ${token.text}`);
		}
		return builtin(...values);
	};
	const result = ternary();
	if (index < tokens.length) {
		throw new Error(`unexpected '${tokens[index].text}' in '${text}'`);
	}
	return result;
}

/** Split a card into words; quotes and brackets keep their content together, `=` is a word. */
function splitCard(text: string): string[] | undefined {
	const tokens: string[] = [];
	let word = '';
	let depth = 0;
	let quoted = false;
	for (const char of `${text} `) {
		if (char === "'") {
			quoted = !quoted;
		} else if (!quoted && '({['.includes(char)) {
			depth += 1;
		} else if (!quoted && ')}]'.includes(char)) {
			depth -= 1;
		}
		if (quoted || depth !== 0 || char === "'" || !' \t,='.includes(char)) {
			word += char;
			continue;
		}
		if (word) {
			tokens.push(word);
			word = '';
		}
		if (char === '=') {
			tokens.push('=');
		}
	}
	return quoted || depth !== 0 ? undefined : tokens;
}

interface Card {
	file: string;
	line: number;
	text: string;
	libOnly: boolean;
}

interface Element {
	kind: 'r' | 'l' | 'c' | 'x';
	name: string;
	nodes: string[];
	value: string;
	series?: string;
	model: string;
	params: Map<string, [string, string]>;
	file: string;
	line: number;
}

interface Subckt {
	name: string;
	file: string;
	line: number;
	pins: string[];
	defaults: Map<string, string>;
	body: Card[];
}

interface DeviceModel {
	base: string;
	params: Map<string, [string, string]>;
}

/** Frontend kind and icon of a device class (OutputJsonFactory.deviceAppearance). */
function appearance(className: string): [string, string] {
	const name = className.toLowerCase();
	if (name === 'infbus') {
		return ['grid', 'grid'];
	}
	if (name.includes('vsg') || name.includes('gfm')) {
		return ['gfm', 'converter'];
	}
	if (name.includes('gfl') || name.includes('pll')) {
		return ['gfl', 'converter'];
	}
	if (name.includes('generator') || name.startsWith('sg')) {
		return ['generator', 'generator'];
	}
	if (name.includes('motor')) {
		return ['motor', 'motor'];
	}
	if (name.includes('capacitor')) {
		return ['capacitor', 'capacitor'];
	}
	if (name.includes('load') || name === 'zip' || name === 'cpl') {
		return ['load', 'load'];
	}
	return ['generic', 'device'];
}

/** Device classes of Python sources (name and port type, following base classes), without running them. */
export function readDevices(sources: Iterable<string>): Map<string, NetlistDevice> {
	const classes = new Map<string, { base: string; port?: 'Voltage' | 'Current'; alias?: string }>();
	for (const source of sources) {
		const heads = [...source.matchAll(/^(?:@(?:[\w.]+\.)?device(?:\(([^)]*)\))?\s*\n)?class\s+(\w+)\s*\(\s*([\w.]+)[^)]*\)\s*:/gm)];
		heads.forEach((head, i) => {
			const body = source.slice(head.index, heads[i + 1]?.index ?? source.length);
			const port = /super\(\)\.__init__\(\s*\w+\s*,\s*\w+\s*,\s*["'](Voltage|Current)["']/.exec(body);
			const alias = /name\s*=\s*["'](\w+)["']/.exec(head[1] ?? '');
			classes.set(head[2], {
				base: head[3].split('.').pop() ?? '', port: port?.[1] as 'Voltage' | 'Current' | undefined, alias: alias?.[1],
			});
		});
	}
	const devices = new Map(builtinDevices);
	for (const [name, entry] of classes) {
		let port = entry.port;
		let base = entry.base;
		for (let level = 0; !port && level < 20; level += 1) {
			port = classes.get(base)?.port ?? builtinDevices.get(base.toLowerCase())?.port;
			base = classes.get(base)?.base ?? '';
		}
		if (port) {
			devices.set((entry.alias ?? name).toLowerCase(), { name, port });
		}
	}
	return devices;
}

/** Read the netlist `source` of `file`; `readFile` returns the text of an included file, or undefined. */
export function readNetlist(
	file: string,
	source: string,
	readFile: (file: string) => string | undefined,
	options: NetlistOptions = {},
): NetlistTopology {
	const issues: NetlistIssue[] = [];
	const files = new Set([file]);
	const devices = options.devices ?? builtinDevices;
	const issue = (where: { file: string; line: number }, message: string) => {
		issues.push({ file: where.file, line: where.line, message });
	};

	// 1. Lines -> cards. `pending` is a stack (last line first), so .include is a push.
	interface Line extends Card { chain: string[] }
	const lines = source.split(/\r\n|\r|\n/);
	const start = lines.findIndex((line) => line.trim());
	const pending: Line[] = [];
	for (let i = lines.length - 1; start >= 0 && i > start; i -= 1) {
		pending.push({ file, line: i + 1, text: lines[i], libOnly: false, chain: [file] });
	}
	const cards: Card[] = [];
	for (let line = pending.pop(); line; line = pending.pop()) {
		const current = line;
		const text = current.text.replace(/;.*$|\s\$\s.*$/, '').trim();
		if (!text || text.startsWith('*')) {
			continue;
		}
		if (text.startsWith('+')) {
			if (cards.length) {
				cards[cards.length - 1].text += ` ${text.slice(1)}`;
			} else {
				issue(current, "continuation line '+' without a card");
			}
			continue;
		}
		const words = text.split(/\s+/);
		const keyword = words[0].toLowerCase();
		const within = (other: Line) => current.chain.every((name, i) => other.chain[i] === name);
		if (keyword === '.end') {
			if (current.file === file) {
				break;
			}
			while (pending.length && within(pending[pending.length - 1])) {
				pending.pop();
			}
			continue;
		}
		if (keyword === '.endl') {
			continue;
		}
		if (keyword === '.machine') {
			while (pending.length && !pending[pending.length - 1].text.trim().toLowerCase().startsWith('.endmachine')) {
				pending.pop();
			}
			pending.pop();
			continue;
		}
		if (['.include', '.inc', '.lib'].includes(keyword)) {
			const args = words.slice(1).map((word) => word.replace(/^['"]+|['"]+$/g, ''));
			const endsLib = (other: Line) => other.file === current.file && other.text.trim().toLowerCase().startsWith('.endl');
			if (keyword === '.lib' && args.length === 1 && pending.some(endsLib)) {
				for (let skipped = pending.pop(); skipped && !endsLib(skipped); skipped = pending.pop()) {
					// a '.lib section' block is only read through '.lib file section'
				}
				continue;
			}
			const target = keyword === '.lib' ? args[0] ?? '' : text.slice(words[0].length).trim().replace(/^['"]+|['"]+$/g, '');
			if (!target) {
				issue(current, `${keyword} needs a file name`);
				continue;
			}
			const included = path.resolve(path.dirname(current.file), target);
			if (current.chain.includes(included)) {
				issue(current, `${keyword} cycle: ${included}`);
				continue;
			}
			files.add(included);
			const content = readFile(included);
			if (content === undefined) {
				issue(current, `cannot read ${keyword} file: ${included}`);
				continue;
			}
			let entries = content.split(/\r\n|\r|\n/).map((entry, i) => ({ text: entry, line: i + 1 }));
			if (keyword === '.lib' && args.length > 1) {
				const section = args[1].toLowerCase();
				const begin = entries.findIndex((entry) => {
					const head = entry.text.trim().toLowerCase().split(/\s+/);
					return head[0] === '.lib' && head[1] === section;
				});
				if (begin < 0) {
					issue(current, `.lib section ${args[1]} not found in ${included}`);
					continue;
				}
				const stop = entries.findIndex((entry, i) => i > begin && entry.text.trim().toLowerCase().startsWith('.endl'));
				entries = entries.slice(begin + 1, stop < 0 ? undefined : stop);
			}
			const chain = [...current.chain, included];
			for (let i = entries.length - 1; i >= 0; i -= 1) {
				pending.push({ ...entries[i], file: included, chain, libOnly: current.libOnly || keyword === '.lib' });
			}
			continue;
		}
		cards.push({ file: current.file, line: current.line, text, libOnly: current.libOnly });
	}

	// 2. Cards -> elements; X instances of a .subckt are replaced by its body cards.
	const numericOptions = new Map<string, [string, Card]>();
	const params: Array<[string, string, Card]> = [];
	const funcs = new Map<string, Func>();
	const models = new Map<string, DeviceModel>();
	const subckts = new Map<string, Subckt>();
	const globals = new Set<string>();
	const tran: string[] = [];
	let perUnit = false;
	let elements: Element[] = [];
	let open: Subckt | undefined;
	let position = 0;
	for (let pass = 0; pass < 50; pass += 1) {
		while (position < cards.length) {
			const card = cards[position];
			position += 1;
			const tokens = splitCard(card.text);
			if (!tokens) {
				issue(card, 'unbalanced quote or bracket');
				continue;
			}
			let positional: string[] = [];
			const pairs = new Map<string, [string, string]>();
			for (let i = 0; i < tokens.length;) {
				if (tokens[i] !== '=' && tokens[i + 1] === '=' && i + 2 < tokens.length) {
					pairs.set(tokens[i].toLowerCase(), [tokens[i], tokens[i + 2]]);
					i += 3;
				} else {
					if (tokens[i] !== '=') {
						positional.push(tokens[i]);
					} else {
						issue(card, "'=' without a name or a value");
					}
					i += 1;
				}
			}
			const head = (positional[0] ?? '').toLowerCase();
			const letter = head.slice(head.lastIndexOf(':') + 1)[0] ?? '';
			if (open) {
				if (head === '.ends') {
					subckts.set(open.name, open);
					open = undefined;
				} else {
					open.body.push(card);
				}
				continue;
			}
			if (head === '.subckt') {
				if (positional.length < 2) {
					issue(card, '.subckt expects: name pin ... [params: name=value ...]');
					continue;
				}
				open = {
					name: positional[1].toLowerCase(), file: card.file, line: card.line, body: [],
					pins: positional.slice(2).map((pin) => pin.toLowerCase()).filter((pin) => pin !== 'params:'),
					defaults: new Map([...pairs].map(([key, [, value]]) => [key, value])),
				};
				continue;
			}
			if (card.libOnly && !['.model', '.param', '.params', '.func', '.global'].includes(head)) {
				continue;
			}
			if (['.options', '.option', '.opt'].includes(head)) {
				for (const [key, [, value]] of pairs) {
					if (key === 'units') {
						perUnit = value.replace(/^['"]+|['"]+$/g, '').toLowerCase() === 'pu';
					} else {
						numericOptions.set(key, [value, card]);
					}
				}
			} else if (head === '.param' || head === '.params') {
				for (const [, [raw, value]] of pairs) {
					params.push([raw, value, card]);
				}
			} else if (head === '.func') {
				const [signature, body] = positional.length === 3 ? [positional[1], positional[2]]
					: [...pairs.values()][0] ?? ['', ''];
				const match = /^(\w+)\s*\(([\w\s,]*)\)$/.exec(signature);
				if (match && body) {
					funcs.set(match[1].toLowerCase(), {
						parameters: match[2].split(',').map((name) => name.trim().toLowerCase()).filter(Boolean), body,
					});
				} else {
					issue(card, '.func expects: name(arg, ...) {expression}');
				}
			} else if (head === '.global') {
				positional.slice(1).forEach((node) => globals.add(node.toLowerCase()));
			} else if (head === '.tran') {
				tran.splice(0, tran.length, ...positional.slice(1).filter((word) => !/^(uic|steady|nodiscard|startup|step|convreport)$/i.test(word)));
			} else if (head === '.model') {
				positional = positional.filter((token) => token.toLowerCase() !== 'params:');
				const grouped = positional.slice(2).find((token) => token.includes('('));
				if (grouped !== undefined) {
					// A parenthesised parameter list is read again as plain name=value pairs.
					const at = grouped.indexOf('(');
					cards[position - 1] = {
						...card, text: card.text.split(grouped).join(`${grouped.slice(0, at)} ${grouped.slice(at + 1, -1)}`),
					};
					position -= 1;
					continue;
				}
				if (positional.length < 3) {
					issue(card, '.model expects: name Model(par=value ...)');
					continue;
				}
				models.set(positional[1].toLowerCase(), { base: positional[2].replace(/^ako:/i, ''), params: pairs });
			} else if (head.startsWith('.') || head === '') {
				// analysis, output and display cards do not change the topology
			} else if (letter === 'r' || letter === 'l' || letter === 'c') {
				const series = letter === 'l' ? 'r' : letter === 'r' ? 'l' : '';
				if (positional.length !== 4 || [...pairs.keys()].some((key) => key !== series)) {
					issue(card, `${positional[0]} expects: name node1 node2 value${series ? ` [${series.toUpperCase()}=value]` : ''}`);
					continue;
				}
				elements.push({
					kind: letter, name: positional[0], nodes: positional.slice(1, 3), value: positional[3],
					series: pairs.get(series)?.[1], model: '', params: new Map(), file: card.file, line: card.line,
				});
			} else if (letter === 'x') {
				positional = positional.filter((token) => token.toLowerCase() !== 'params:');
				if (positional.length < 3) {
					issue(card, `${positional[0]} expects: name node+ node- Model par=value ...`);
					continue;
				}
				elements.push({
					kind: 'x', name: positional[0], nodes: positional.slice(1, -1), value: '',
					model: positional[positional.length - 1], params: pairs, file: card.file, line: card.line,
				});
			} else {
				issue(card, `unsupported element ${positional[0]} (use R, L, C or X)`);
			}
		}
		if (open) {
			issue(open, `.subckt ${open.name} has no .ends`);
			open = undefined;
		}
		const instances = elements.filter((element) => element.kind === 'x' && subckts.has(element.model.toLowerCase()));
		if (!instances.length) {
			break;
		}
		const replaced = new Set(instances);
		elements = elements.filter((element) => !replaced.has(element));
		for (const element of instances) {
			const definition = subckts.get(element.model.toLowerCase()) as Subckt;
			const prefix = `${element.name.toLowerCase()}:`;
			if (prefix.split(':').length > 21) {
				issue(element, `${element.name}: .subckt recursion deeper than 20 levels`);
				continue;
			}
			if (element.nodes.length !== definition.pins.length) {
				issue(element, `${element.name}: .subckt ${definition.name} has ${definition.pins.length} pin(s), got ${element.nodes.length} node(s)`);
				continue;
			}
			const pins = new Map(definition.pins.map((pin, i) => [pin, element.nodes[i].toLowerCase()]));
			const values = new Map(definition.defaults);
			for (const body of definition.body) {
				if (/^\.params?\s/i.test(body.text)) {
					for (const match of body.text.matchAll(/(\w+)\s*=\s*(\{[^{}]*\}|'[^']*'|[^\s=]+)/g)) {
						values.set(match[1].toLowerCase(), match[2]);
					}
				}
			}
			for (const [key, [raw, value]] of element.params) {
				if (!values.has(key)) {
					issue(element, `${element.name}: .subckt ${definition.name} has no parameter ${raw}`);
				}
				values.set(key, value);
			}
			const names = [...values.keys()].sort((a, b) => b.length - a.length).join('|');
			const pattern = names
				? new RegExp(`\\{\\s*(${names})\\s*\\}|(?<![\\w@:.])(${names})(?![\\w:(])(?!\\s*=(?!=))`, 'gi') : undefined;
			const bare = (value: string) => (/^(\{[\s\S]*\}|'[\s\S]*')$/.test(value) ? value.slice(1, -1) : value);
			const substitute = (text: string) => (pattern ? text.replace(pattern, (_match, braced?: string, plain?: string) => {
				const value = bare(values.get((braced ?? plain ?? '').toLowerCase()) ?? '');
				return value.toLowerCase().startsWith('pwl(') ? value : braced ? `{(${value})}` : `(${value})`;
			}) : text);
			// Defaults may use other parameters of the .subckt; instance values belong to the parent.
			let circular = false;
			for (let round = 0; round < 21; round += 1) {
				const unresolved = [...values].filter(([key, value]) => {
					return !element.params.has(key) && pattern !== undefined && value.search(pattern) >= 0;
				});
				circular = unresolved.length > 0;
				if (!circular) {
					break;
				}
				const next = unresolved.map(([key, value]) => [key, substitute(value)] as const);
				next.forEach(([key, value]) => values.set(key, value));
			}
			if (circular) {
				issue(element, `${element.name}: circular .subckt parameters`);
				continue;
			}
			for (const body of definition.body) {
				const words = body.text.split(/\s+/);
				const first = words[0].toLowerCase();
				if (first === '.param' || first === '.params') {
					continue;
				}
				if (first === '.model') {
					cards.push({ ...body, text: substitute(body.text), libOnly: false });
					continue;
				}
				let count = 3;
				if (first.startsWith('x')) {
					count = 1;
					while (count < words.length && !words[count].includes('=') && words[count].toLowerCase() !== 'params:'
						&& !(words[count + 1] ?? '').startsWith('=')) {
						count += 1;
					}
				} else if (!/^[rlc]/.test(first)) {
					issue(body, `${words[0]}: a .subckt may hold R, L, C, X, .param and .model cards`);
					continue;
				}
				if (words.length < count || count < 3) {
					issue(body, `${words[0]}: missing node(s)`);
					continue;
				}
				const isDevice = first.startsWith('x');
				const mapped = words.slice(1, isDevice ? count - 1 : 3).map((word) => {
					const node = word.toLowerCase();
					return node === '0' || node === 'gnd' || globals.has(node) || node.startsWith('$g_') ? node
						: pins.get(node) ?? prefix + node;
				});
				cards.push({
					...body, libOnly: false,
					text: [prefix + first, ...mapped, ...(isDevice ? [words[count - 1]] : []),
						substitute(words.slice(count).join(' '))].join(' '),
				});
			}
		}
	}

	// 3. Parameter values, in any order; the backend's run settings follow them.
	const env = new Map<string, number>();
	const parameters = new Map<string, unknown>();
	const overrides = new Map(Object.entries(options.overrides ?? {}));
	let waiting = params;
	while (waiting.length) {
		const deferred: typeof params = [];
		for (const [raw, text, card] of waiting) {
			const override = overrides.get(raw);
			try {
				const value = override !== undefined ? Number(override) : evaluate(text, env, funcs);
				env.set(raw.toLowerCase(), value);
				parameters.set(raw, override !== undefined ? override : value);
			} catch (error) {
				if (error instanceof UnknownName) {
					deferred.push([raw, text, card]);
				} else {
					issue(card, `${raw}: ${(error as Error).message}`);
				}
			}
		}
		if (deferred.length === waiting.length) {
			deferred.forEach(([raw, text, card]) => issue(card, `cannot evaluate ${raw} = ${text}`));
			break;
		}
		waiting = deferred;
	}
	const option = (key: string, fallback: number) => {
		const entry = numericOptions.get(key);
		if (!entry) {
			return fallback;
		}
		try {
			return evaluate(entry[0], env, funcs);
		} catch (error) {
			issue(entry[1], `${key}: ${(error as Error).message}`);
			return fallback;
		}
	};
	const number = (text: string | undefined, fallback: number) => {
		try {
			return text === undefined ? fallback : evaluate(text, env, funcs);
		} catch {
			return fallback;
		}
	};
	const frequency = option('freq', 50);
	const sbase = option('sbase', 1);
	const vbase = option('vbase', 1);
	const impedanceBase = vbase ** 2 / sbase;
	const wBase = 2 * Math.PI * frequency;
	const settings: Array<[string, unknown]> = [
		['frequency_Hz', frequency], ['validationTime_s', number(tran[1], 1)],
		['outputStep_s', number(tran[0], 0) > 0 ? number(tran[0], 0) : 1e-4],
		...(tran[3] !== undefined ? [['maxStep_s', number(tran[3], 0)] as [string, unknown]] : []),
		['residualTolerance', option('residualtol', 1e-4)],
	];
	const hidden = new Set(['wBase', 'Rg', 'Lg', 'breakpoints_s', 'gridVoltage', 'Zbase_ohm']);
	const systemParameters = new Map<string, unknown>();
	for (const [raw] of params) {
		if (parameters.has(raw)) {
			systemParameters.set(raw, parameters.get(raw));
		}
	}
	settings.forEach(([key, value]) => systemParameters.set(key, overrides.get(key) ?? value));

	// 4. Buses in order of first appearance, then branches and the devices of each bus.
	const busNames: string[] = [];
	const busIndex = new Map<string, number>();
	const seen = new Set<string>();
	const valid: Array<{ element: Element; keys: string[] }> = [];
	for (const element of elements) {
		const keys = element.nodes.map((node) => (node.toLowerCase() === 'gnd' ? '0' : node.toLowerCase()));
		let nodes = keys;
		if (seen.has(element.name.toLowerCase())) {
			issue(element, `duplicate element name ${element.name}`);
			continue;
		}
		if (keys.length !== 2) {
			issue(element, `${element.name} expects: name node+ node- Model par=value ... (no .subckt ${element.model})`);
			continue;
		}
		if (element.kind === 'c' || element.kind === 'x') {
			if (keys.filter((node) => node === '0').length !== 1 || (element.kind === 'x' && keys[1] !== '0')) {
				issue(element, `${element.name}: needs one node at ground 0`);
				continue;
			}
			nodes = keys.filter((node) => node !== '0');
		} else if (keys[0] === keys[1]) {
			issue(element, `${element.name}: both ends on node ${element.nodes[0]}`);
			continue;
		}
		seen.add(element.name.toLowerCase());
		valid.push({ element, keys });
		nodes.forEach((node, i) => {
			if (!busIndex.has(node)) {
				busIndex.set(node, busNames.length);
				busNames.push(node === '0' ? 'ground' : element.nodes[i]);
			}
		});
	}

	interface Branch { keys: string[]; R?: number; L?: number; file: string; line: number }
	const branches = new Map<string, Branch>();
	const capacitance = busNames.map(() => 0);
	const voltageDevices: Array<Record<string, unknown> | undefined> = busNames.map(() => undefined);
	const currentDevices: Array<Array<Record<string, unknown>>> = busNames.map(() => []);
	const netlistSource = { file, line: 1, column: 1 };
	const describe = (className: string, index: string, port: string, instance: Record<string, unknown>, where = netlistSource) => {
		const [kind, icon] = appearance(className);
		return {
			id: `${className}-${index.replace(/^_+/, '')}`.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase(),
			name: `${className} ${index.replace(/^_+/, '')}`, className, kind, icon, portType: port,
			parameters: Object.entries(instance).map(([key, value]) => ({
				id: key, label: key, value, unit: '', group: className,
			})),
			classSource: where, instanceSource: where,
		};
	};
	for (const { element, keys } of valid) {
		const where = { file: element.file, line: element.line, column: 1 };
		try {
			if (element.kind === 'x') {
				let model = element.model;
				let merged = new Map<string, [string, string]>();
				const chain = new Set<string>();
				for (let entry = models.get(model.toLowerCase()); entry && !chain.has(model.toLowerCase()); entry = models.get(model.toLowerCase())) {
					chain.add(model.toLowerCase());
					merged = new Map([...entry.params, ...merged]);
					model = entry.base;
				}
				merged = new Map([...merged, ...element.params]);
				const className = model.slice(model.lastIndexOf('.') + 1);
				const device = devices.get(className.toLowerCase()) ?? { name: className, port: 'Current' as const };
				if (!devices.has(className.toLowerCase())) {
					issue(element, `${element.name}: device model ${model} is not known without the backend; drawn as a current device`);
				}
				const instance: Record<string, unknown> = {};
				for (const [key, [raw, text]] of merged) {
					if (key !== 'vb' && key !== 'sb') {
						instance[raw] = /^pwl\(/i.test(text) ? text : number(text, Number.NaN);
						if (typeof instance[raw] === 'number' && !Number.isFinite(instance[raw])) {
							instance[raw] = text;
						}
					}
				}
				const descriptor = describe(device.name, element.name.toLowerCase().replace(/[^\p{L}\p{N}_]/gu, '_'), device.port, instance, where);
				const node = busIndex.get(keys[0]) as number;
				if (device.port === 'Voltage') {
					if (voltageDevices[node]) {
						issue(element, `${element.name}: bus ${busNames[node]} already has a voltage-port device`);
					} else {
						voltageDevices[node] = descriptor;
					}
				} else {
					currentDevices[node].push(descriptor);
				}
				continue;
			}
			const value = evaluate(element.value, env, funcs);
			if (!(value >= 0)) {
				issue(element, `${element.name}: value must be zero or positive`);
			}
			if (element.kind === 'c') {
				capacitance[busIndex.get(keys.find((node) => node !== '0') as string) as number] += perUnit ? value : wBase * value * impedanceBase;
				continue;
			}
			const key = element.series !== undefined ? `card ${element.name.toLowerCase()}` : `nodes ${[...keys].sort().join(' ')}`;
			const branch = branches.get(key) ?? { keys, file: element.file, line: element.line };
			branches.set(key, branch);
			const part = element.kind === 'r' ? 'R' : 'L';
			if (branch[part] !== undefined) {
				issue(element, `${element.name}: a second ${part} between the same nodes`);
				continue;
			}
			const set = (name: 'R' | 'L', raw: number) => {
				branch[name] = perUnit ? raw : name === 'R' ? raw / impedanceBase : wBase * raw / impedanceBase;
			};
			set(part, value);
			if (element.series !== undefined) {
				set(part === 'R' ? 'L' : 'R', evaluate(element.series, env, funcs));
			}
		} catch (error) {
			issue(element, `${element.name}: ${(error as Error).message}`);
			if (element.kind === 'r' || element.kind === 'l') {
				// Drawn anyway, so that the diagram does not jump while a value is typed.
				const key = element.series !== undefined ? `card ${element.name.toLowerCase()}` : `nodes ${[...keys].sort().join(' ')}`;
				branches.set(key, branches.get(key) ?? { keys, file: element.file, line: element.line });
			}
		}
	}
	const components: Array<Record<string, unknown>> = [];
	const connections: Array<Record<string, unknown>> = [];
	busNames.forEach((name, i) => {
		const id = `bus-${i + 1}`;
		components.push({
			id, name, className: 'codesim.Bus', kind: 'bus', icon: 'bus', portType: '', parameters: [],
			classSource: netlistSource, instanceSource: netlistSource,
		});
		if (capacitance[i] > 0 && voltageDevices[i]) {
			issue({ file, line: 1 }, `bus ${name} has a C and a voltage-port device`);
		} else if (capacitance[i] > 0) {
			voltageDevices[i] = describe('Capacitor', `${name.replace(/[^\p{L}\p{N}_]/gu, '_')}_c`, 'Voltage', {
				C: capacitance[i], Gd: 0, w: 1,
			});
		}
		if (i === busIndex.get('0')) {
			voltageDevices[i] = describe('Infbus', 'ground', 'Voltage', { kA: 100 });
		}
		for (const device of [voltageDevices[i], ...currentDevices[i]]) {
			if (device && device.className !== 'ZeroCurrent') {
				components.push(device);
				connections.push({
					id: `${device.id}-terminal-${i + 1}`, name: 'Terminal', source: id, target: device.id,
					sourceHandle: 'bottom', targetHandle: 'top', parameters: [], sourceReference: netlistSource,
				});
			}
		}
	});
	[...branches.values()].forEach((branch, i) => {
		connections.push({
			id: `branch-${i + 1}`, name: `Branch ${i + 1}`,
			source: `bus-${(busIndex.get(branch.keys[0]) as number) + 1}`,
			target: `bus-${(busIndex.get(branch.keys[1]) as number) + 1}`,
			sourceHandle: 'right', targetHandle: 'left',
			parameters: [
				{ id: 'R', label: 'Resistance', value: branch.R ?? 0, unit: 'pu', group: 'Line' },
				{ id: 'L', label: 'Inductance', value: branch.L ?? 0, unit: 'pu', group: 'Line' },
			],
			sourceReference: { file: branch.file, line: branch.line, column: 1 },
		});
	});
	const name = options.name ?? path.basename(file, path.extname(file));
	const editable = [...systemParameters].filter(([key]) => !hidden.has(key));
	return {
		snapshot: {
			schemaVersion: 1,
			system: {
				id: name.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase(), name, className: `codesimpy.NetlistSystem.${name}`,
				parameterNames: editable.map(([key]) => key),
				parameters: editable.map(([key, value]) => ({
					id: key, label: key, value, unit: '', group: 'System', editable: true,
				})),
				source: netlistSource,
			},
			components, connections, signals: [], simulationData: {}, measurements: {},
			smallSignal: null, interactionAnalysis: null, rmsSimulation: null, powerFlow: { available: false },
		},
		issues,
		files: [...files],
	};
}
