/**
 * Formulas over signals, typed as in a spreadsheet: `=sqrt('i_d-1'^2 + 'i_q-1'^2)`.
 *
 * A signal is written by its reference name (plain when it is an identifier,
 * otherwise in single quotes, with '' for a quote). An optional `name =` in
 * front names the result. Formulas are parsed, never evaluated as code.
 */

import type { SignalDescriptor } from './types';

type BinaryOperator = '+' | '-' | '*' | '/' | '^' | '<' | '>' | '<=' | '>=' | '=' | '<>';

export type FormulaNode =
  | { kind: 'number'; value: number }
  | { kind: 'time' }
  | { kind: 'signal'; id: string }
  | { kind: 'negate'; operand: FormulaNode }
  | { kind: 'binary'; operator: BinaryOperator; left: FormulaNode; right: FormulaNode }
  | { kind: 'call'; name: string; args: FormulaNode[] };

export interface CompiledFormula {
  /** Name given with `name =`, else the formula text. */
  label: string;
  node: FormulaNode;
  signalIds: string[];
}

type Value = number | number[];

interface FunctionDefinition {
  signature: string;
  description: string;
  /** Least and most arguments. */
  arity: [number, number];
  /** Applied to every sample. */
  sample?: (...args: number[]) => number;
  /** Applied to the whole signal; used for one argument when `sample` is given too. */
  series?: (values: number[], time: readonly number[]) => Value;
}

function finite(values: number[]): number[] {
  return values.filter(Number.isFinite);
}

function derivative(values: number[], time: readonly number[]): number[] {
  return values.map((_, index) => {
    const before = Math.max(0, index - 1);
    const after = Math.min(values.length - 1, index + 1);
    const span = time[after] - time[before];
    return span > 0 ? (values[after] - values[before]) / span : Number.NaN;
  });
}

function integral(values: number[], time: readonly number[]): number[] {
  let sum = 0;
  return values.map((value, index) => {
    if (index > 0) {
      const step = ((value + values[index - 1]) / 2) * (time[index] - time[index - 1]);
      sum += Number.isFinite(step) ? step : 0;
    }
    return sum;
  });
}

const unary = (signature: string, description: string, sample: (x: number) => number): FunctionDefinition => (
  { signature, description, arity: [1, 1], sample }
);

export const formulaFunctions: Record<string, FunctionDefinition> = {
  abs: unary('abs(x)', 'Absolute value', Math.abs),
  sqrt: unary('sqrt(x)', 'Square root', Math.sqrt),
  hypot: {
    signature: 'hypot(a, b, …)',
    description: 'Magnitude √(a² + b² + …)',
    arity: [2, Infinity],
    sample: Math.hypot,
  },
  exp: unary('exp(x)', 'Exponential', Math.exp),
  ln: unary('ln(x)', 'Natural logarithm', Math.log),
  log10: unary('log10(x)', 'Base-10 logarithm', Math.log10),
  sin: unary('sin(x)', 'Sine of an angle in radians', Math.sin),
  cos: unary('cos(x)', 'Cosine of an angle in radians', Math.cos),
  tan: unary('tan(x)', 'Tangent of an angle in radians', Math.tan),
  asin: unary('asin(x)', 'Arcsine in radians', Math.asin),
  acos: unary('acos(x)', 'Arccosine in radians', Math.acos),
  atan: unary('atan(x)', 'Arctangent in radians', Math.atan),
  atan2: {
    signature: 'atan2(y, x)',
    description: 'Angle of the point (x, y) in radians',
    arity: [2, 2],
    sample: Math.atan2,
  },
  radians: unary('radians(x)', 'Degrees to radians', (x) => (x * Math.PI) / 180),
  degrees: unary('degrees(x)', 'Radians to degrees', (x) => (x * 180) / Math.PI),
  sign: unary('sign(x)', '−1, 0 or 1', Math.sign),
  mod: {
    signature: 'mod(a, b)',
    description: 'Remainder with the sign of b',
    arity: [2, 2],
    sample: (a, b) => a - b * Math.floor(a / b),
  },
  min: {
    signature: 'min(x) or min(a, b, …)',
    description: 'Minimum of one signal over time, or of several at each time',
    arity: [1, Infinity],
    sample: Math.min,
    series: (values) => finite(values).reduce((a, b) => Math.min(a, b), Infinity),
  },
  max: {
    signature: 'max(x) or max(a, b, …)',
    description: 'Maximum of one signal over time, or of several at each time',
    arity: [1, Infinity],
    sample: Math.max,
    series: (values) => finite(values).reduce((a, b) => Math.max(a, b), -Infinity),
  },
  average: {
    signature: 'average(x) or average(a, b, …)',
    description: 'Mean of the samples of one signal, or of several at each time',
    arity: [1, Infinity],
    sample: (...args) => args.reduce((a, b) => a + b, 0) / args.length,
    series: (values) => {
      const used = finite(values);
      return used.reduce((a, b) => a + b, 0) / used.length;
    },
  },
  if: {
    signature: 'if(condition, a, b)',
    description: 'a where the condition holds, else b',
    arity: [3, 3],
    sample: (condition, a, b) => (condition ? a : b),
  },
  deriv: { signature: 'deriv(x)', description: 'Time derivative', arity: [1, 1], series: derivative },
  integral: {
    signature: 'integral(x)',
    description: 'Time integral from the first sample',
    arity: [1, 1],
    series: integral,
  },
};

const identifierPattern = /^[\p{L}_][\p{L}\p{N}_.]*$/u;

function isReserved(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 't' || lower === 'pi' || Object.hasOwn(formulaFunctions, lower);
}

/** Unique reference name of every signal; equal labels get a #2, #3, … */
export function referenceNames(signals: readonly SignalDescriptor[]): Map<string, string> {
  const used = new Set<string>();
  const names = new Map<string, string>();
  for (const signal of signals) {
    let name = signal.label;
    for (let number = 2; used.has(name); number += 1) {
      name = `${signal.label} #${number}`;
    }
    used.add(name);
    names.set(signal.id, name);
  }
  return names;
}

export function quoteReference(name: string): string {
  return identifierPattern.test(name) && !isReserved(name) ? name : `'${name.replaceAll("'", "''")}'`;
}

interface Token {
  kind: 'number' | 'name' | 'reference' | 'symbol' | 'end';
  text: string;
}

const tokenPattern =
  /\s*(?:(\d+\.?\d*(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?)|([\p{L}_][\p{L}\p{N}_.]*)|'((?:[^']|'')*)'|(<=|>=|<>|[-+*/^(),<>=×÷−]))/iuy;
const symbolAliases: Record<string, string> = { '×': '*', '÷': '/', '−': '-' };

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  const end = text.trimEnd().length;
  let position = 0;
  while (position < end) {
    tokenPattern.lastIndex = position;
    const match = tokenPattern.exec(text);
    if (!match) {
      const rest = text.slice(position).trim();
      throw new Error(rest.startsWith("'") ? 'Missing closing quote' : `Unexpected “${[...rest][0]}”`);
    }
    position = tokenPattern.lastIndex;
    if (match[1] !== undefined) {
      tokens.push({ kind: 'number', text: match[1] });
    } else if (match[2] !== undefined) {
      tokens.push({ kind: 'name', text: match[2] });
    } else if (match[3] !== undefined) {
      tokens.push({ kind: 'reference', text: match[3].replaceAll("''", "'") });
    } else {
      tokens.push({ kind: 'symbol', text: symbolAliases[match[4]] ?? match[4] });
    }
  }
  tokens.push({ kind: 'end', text: '' });
  return tokens;
}

const comparisonOperators = ['<', '>', '<=', '>=', '=', '<>'];
const maximumDepth = 100;

class Parser {
  private position = 0;
  private depth = 0;
  readonly signalIds = new Set<string>();

  constructor(
    private readonly tokens: Token[],
    private readonly idsByName: ReadonlyMap<string, string>,
  ) {}

  parse(): FormulaNode {
    const node = this.comparison();
    if (this.token.kind !== 'end') {
      throw new Error(`Expected an operator before “${this.token.text}”`);
    }
    return node;
  }

  private get token(): Token {
    return this.tokens[this.position];
  }

  private symbol(...texts: string[]): string | undefined {
    const { kind, text } = this.token;
    if (kind === 'symbol' && texts.includes(text)) {
      this.position += 1;
      return text;
    }
    return undefined;
  }

  private close(): void {
    if (!this.symbol(')')) {
      throw new Error('Missing )');
    }
  }

  private leftAssociative(next: () => FormulaNode, operators: string[]): FormulaNode {
    let left = next();
    for (let operator = this.symbol(...operators); operator; operator = this.symbol(...operators)) {
      left = { kind: 'binary', operator: operator as BinaryOperator, left, right: next() };
    }
    return left;
  }

  private comparison(): FormulaNode {
    this.depth += 1;
    if (this.depth > maximumDepth) {
      throw new Error('The formula is nested too deeply');
    }
    const node = this.leftAssociative(() => this.sum(), comparisonOperators);
    this.depth -= 1;
    return node;
  }

  private sum(): FormulaNode {
    return this.leftAssociative(() => this.product(), ['+', '-']);
  }

  private product(): FormulaNode {
    return this.leftAssociative(() => this.sign(), ['*', '/']);
  }

  /** As in mathematics, −x^2 is −(x^2). */
  private sign(): FormulaNode {
    let negative = false;
    for (let operator = this.symbol('+', '-'); operator; operator = this.symbol('+', '-')) {
      negative = negative !== (operator === '-');
    }
    const operand = this.power();
    return negative ? { kind: 'negate', operand } : operand;
  }

  private power(): FormulaNode {
    let base = this.atom();
    while (this.symbol('^')) {
      const negative = this.symbol('-') !== undefined;
      const exponent = this.atom();
      base = {
        kind: 'binary',
        operator: '^',
        left: base,
        right: negative ? { kind: 'negate', operand: exponent } : exponent,
      };
    }
    return base;
  }

  private atom(): FormulaNode {
    const token = this.token;
    if (this.symbol('(')) {
      const node = this.comparison();
      this.close();
      return node;
    }
    if (token.kind === 'end') {
      throw new Error('The formula is incomplete');
    }
    if (token.kind === 'symbol') {
      throw new Error(`Expected a signal or number before “${token.text}”`);
    }
    this.position += 1;
    if (token.kind === 'number') {
      return { kind: 'number', value: Number(token.text) };
    }
    if (token.kind === 'name') {
      const name = token.text.toLowerCase();
      if (this.symbol('(')) {
        return this.call(name, token.text);
      }
      if (name === 't') {
        return { kind: 'time' };
      }
      if (name === 'pi') {
        return { kind: 'number', value: Math.PI };
      }
      if (Object.hasOwn(formulaFunctions, name)) {
        throw new Error(`${name} needs arguments: ${formulaFunctions[name].signature}`);
      }
    }
    const id = this.idsByName.get(token.text);
    if (id === undefined) {
      throw new Error(`No signal named “${token.text}”`);
    }
    this.signalIds.add(id);
    return { kind: 'signal', id };
  }

  private call(name: string, text: string): FormulaNode {
    const args: FormulaNode[] = [];
    if (!this.symbol(')')) {
      do {
        args.push(this.comparison());
      } while (this.symbol(','));
      this.close();
    }
    if (name === 'pi' && args.length === 0) {
      return { kind: 'number', value: Math.PI };
    }
    if (!Object.hasOwn(formulaFunctions, name)) {
      throw new Error(`No function named “${text}”`);
    }
    const { arity, signature } = formulaFunctions[name];
    if (args.length < arity[0] || args.length > arity[1]) {
      throw new Error(`Wrong number of arguments: ${signature}`);
    }
    return { kind: 'call', name, args };
  }
}

/** Parse a formula; throws an Error with a message for the user. */
export function compileFormula(text: string, idsByName: ReadonlyMap<string, string>): CompiledFormula {
  const body = text.trim().replace(/^=\s*/, '');
  const named = /^([\p{L}_][\p{L}\p{N}_.]*)\s*=\s*(.+)$/su.exec(body);
  const name = named && !isReserved(named[1]) && !idsByName.has(named[1]) ? named[1] : undefined;
  const expression = name && named ? named[2] : body;
  const parser = new Parser(tokenize(expression), idsByName);
  const node = parser.parse();
  if (parser.signalIds.size === 0) {
    throw new Error('Use at least one signal');
  }
  return { label: name ?? expression.trim(), node, signalIds: [...parser.signalIds] };
}

/** Samples of `signal` at the times of `time`; NaN outside its own range. */
function resample(signal: SignalDescriptor, time: readonly number[]): number[] {
  const count = Math.min(signal.time.length, signal.values.length);
  if (count >= time.length
    && (signal.time === time || time.every((value, index) => value === signal.time[index]))) {
    return signal.values;
  }
  let next = 0;
  return time.map((target) => {
    while (next < count && signal.time[next] < target) {
      next += 1;
    }
    if (next >= count) {
      return Number.NaN;
    }
    if (signal.time[next] === target) {
      return signal.values[next];
    }
    if (next === 0) {
      return Number.NaN;
    }
    const start = signal.time[next - 1];
    const share = (target - start) / (signal.time[next] - start);
    return signal.values[next - 1] + share * (signal.values[next] - signal.values[next - 1]);
  });
}

function mapSamples(args: Value[], count: number, apply: (...samples: number[]) => number): Value {
  const constants = args.filter((arg) => typeof arg === 'number');
  if (constants.length === args.length) {
    return apply(...constants);
  }
  return Array.from({ length: count }, (_, index) => (
    apply(...args.map((arg) => (typeof arg === 'number' ? arg : arg[index])))
  ));
}

const binaryOperators: Record<BinaryOperator, (a: number, b: number) => number> = {
  '+': (a, b) => a + b,
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  '/': (a, b) => a / b,
  '^': (a, b) => a ** b,
  '<': (a, b) => Number(a < b),
  '>': (a, b) => Number(a > b),
  '<=': (a, b) => Number(a <= b),
  '>=': (a, b) => Number(a >= b),
  '=': (a, b) => Number(a === b),
  '<>': (a, b) => Number(a !== b),
};

type SignalMap = ReadonlyMap<string, SignalDescriptor>;

function isConstant(node: FormulaNode): boolean {
  switch (node.kind) {
    case 'number':
      return true;
    case 'negate':
      return isConstant(node.operand);
    case 'binary':
      return isConstant(node.left) && isConstant(node.right);
    case 'call':
      return node.args.every(isConstant);
    default:
      return false;
  }
}

/** The unit all nodes share; constants fit any unit. */
function sharedUnit(nodes: FormulaNode[], signals: SignalMap): string {
  const units = new Set(nodes.filter((node) => !isConstant(node)).map((node) => unitOf(node, signals)));
  return units.size === 1 ? [...units][0] : '';
}

// Products, quotients and powers of per-unit values are per unit.
function binaryUnit(operator: BinaryOperator, left: string, right: string, exponent: FormulaNode): string {
  switch (operator) {
    case '*':
      if (left && left === right) {
        return left === 'pu' ? 'pu' : `${left}²`;
      }
      return [left, right].filter(Boolean).join('·');
    case '/':
      if (left === right) {
        return left === 'pu' ? 'pu' : '';
      }
      return right ? `${left || '1'}/${right}` : left;
    case '^':
      if (left === 'pu') {
        return 'pu';
      }
      return left && exponent.kind === 'number' && exponent.value === 2 ? `${left}²` : '';
    default:
      return '';
  }
}

function unitOf(node: FormulaNode, signals: SignalMap): string {
  switch (node.kind) {
    case 'number':
      return '';
    case 'time':
      return 's';
    case 'signal':
      return signals.get(node.id)?.unit ?? '';
    case 'negate':
      return unitOf(node.operand, signals);
    case 'binary':
      return node.operator === '+' || node.operator === '-'
        ? sharedUnit([node.left, node.right], signals)
        : binaryUnit(node.operator, unitOf(node.left, signals), unitOf(node.right, signals), node.right);
    case 'call': {
      const first = unitOf(node.args[0], signals);
      switch (node.name) {
        case 'abs':
        case 'min':
        case 'max':
        case 'average':
        case 'hypot':
          return sharedUnit(node.args, signals);
        case 'mod':
          return first;
        case 'if':
          return sharedUnit(node.args.slice(1), signals);
        case 'sqrt':
          return first === 'pu' ? 'pu' : first.endsWith('²') ? first.slice(0, -1) : '';
        case 'asin':
        case 'acos':
        case 'atan':
        case 'atan2':
        case 'radians':
          return 'rad';
        case 'degrees':
          return 'deg';
        case 'deriv':
          return first ? `${first}/s` : '';
        case 'integral':
          return first ? `${first}·s` : '';
        default:
          return '';
      }
    }
  }
}

/** A trigonometric function applied to an angle in degrees, if any. */
export function degreesWarning(node: FormulaNode, signals: SignalMap): string | undefined {
  switch (node.kind) {
    case 'call':
      if (['sin', 'cos', 'tan'].includes(node.name) && unitOf(node.args[0], signals) === 'deg') {
        return `${node.name} expects radians; use ${node.name}(radians(…))`;
      }
      return node.args.map((arg) => degreesWarning(arg, signals)).find(Boolean);
    case 'binary':
      return degreesWarning(node.left, signals) ?? degreesWarning(node.right, signals);
    case 'negate':
      return degreesWarning(node.operand, signals);
    default:
      return undefined;
  }
}

/**
 * Result of a formula on the time axis of its first signal; signals with other
 * sample times (EMT next to RMS) are interpolated. Undefined when a signal is missing.
 */
export function evaluateFormula(
  formula: CompiledFormula,
  signals: SignalMap,
): Pick<SignalDescriptor, 'time' | 'values' | 'unit' | 'model'> | undefined {
  const used: SignalDescriptor[] = [];
  for (const id of formula.signalIds) {
    const signal = signals.get(id);
    if (!signal) {
      return undefined;
    }
    used.push(signal);
  }
  const count = Math.min(used[0].time.length, used[0].values.length);
  const time = count === used[0].time.length ? used[0].time : used[0].time.slice(0, count);
  const samples = new Map(used.map((signal) => [signal.id, resample(signal, time)]));

  const evaluate = (node: FormulaNode): Value => {
    switch (node.kind) {
      case 'number':
        return node.value;
      case 'time':
        return time;
      case 'signal':
        return samples.get(node.id) ?? Number.NaN;
      case 'negate':
        return mapSamples([evaluate(node.operand)], count, (x) => -x);
      case 'binary':
        return mapSamples([evaluate(node.left), evaluate(node.right)], count, binaryOperators[node.operator]);
      case 'call': {
        const { sample, series } = formulaFunctions[node.name];
        const args = node.args.map(evaluate);
        if (series && args.length === 1) {
          const [value] = args;
          return series(typeof value === 'number' ? new Array<number>(count).fill(value) : value.slice(0, count), time);
        }
        return sample ? mapSamples(args, count, sample) : Number.NaN;
      }
    }
  };
  const result = evaluate(formula.node);
  const models = new Set(used.map((signal) => signal.model ?? 'EMT'));
  return {
    time,
    // Copied: the cached statistics and points belong to one array each.
    values: typeof result === 'number' ? new Array<number>(count).fill(result) : result.slice(0, count),
    unit: unitOf(formula.node, signals),
    model: models.size === 1 ? used[0].model : 'mixed',
  };
}
