import {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  compileFormula,
  degreesWarning,
  formulaFunctions,
  quoteReference,
  type CompiledFormula,
} from '../model/signalFormula';
import type { SignalDescriptor } from '../model/types';

export interface FormulaFieldHandle {
  /** Put a signal at the caret; a signal just inserted there is replaced. */
  insertSignal: (signal: SignalDescriptor) => void;
}

interface Props {
  signals: SignalDescriptor[];
  /** Reference name of each signal id. */
  names: ReadonlyMap<string, string>;
  targetLabel: string;
  /** While editing, clicking a signal inserts it here. */
  onEditingChange: (editing: boolean) => void;
  onCreate: (formula: CompiledFormula) => void;
}

const operatorButtons = ['+', '−', '×', '÷', '^', '(', ')', ','];
const functionNames = Object.keys(formulaFunctions);
const maximumSuggestions = 6;

export const FormulaField = forwardRef<FormulaFieldHandle, Props>(function FormulaField({
  signals,
  names,
  targetLabel,
  onEditingChange,
  onCreate,
}, ref) {
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  // Caret to restore once the new text is in the field.
  const pendingCaret = useRef<number | null>(null);
  // The signal inserted last, while nothing was typed after it.
  const lastReference = useRef<[number, number] | null>(null);

  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (field && pendingCaret.current !== null) {
      field.focus({ preventScroll: true });
      field.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
  });

  const insert = (piece: string, from?: number) => {
    const field = fieldRef.current;
    const start = from ?? field?.selectionStart ?? text.length;
    const end = field?.selectionEnd ?? text.length;
    const position = start + piece.length;
    pendingCaret.current = position;
    lastReference.current = null;
    setText(text.slice(0, start) + piece + text.slice(end));
    setCaret(position);
    onEditingChange(true);
  };

  useImperativeHandle(ref, () => ({
    insertSignal: (signal) => {
      const piece = quoteReference(names.get(signal.id) ?? signal.label);
      const field = fieldRef.current;
      const last = lastReference.current;
      const start = last && field?.selectionStart === last[1] && field.selectionEnd === last[1]
        ? last[0]
        : field?.selectionStart ?? text.length;
      insert(piece, start);
      lastReference.current = [start, start + piece.length];
    },
  }));

  const idsByName = useMemo(
    () => new Map(Array.from(names, ([id, name]) => [name, id])),
    [names],
  );
  const signalsById = useMemo(
    () => new Map(signals.map((signal) => [signal.id, signal])),
    [signals],
  );
  const empty = text.trim() === '' || text.trim() === '=';
  const result = useMemo((): { formula?: CompiledFormula; error?: string; warning?: string } => {
    if (empty) {
      return {};
    }
    try {
      const formula = compileFormula(text, idsByName);
      return { formula, warning: degreesWarning(formula.node, signalsById) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }, [empty, idsByName, signalsById, text]);

  // The function name being typed at the caret, outside quotes.
  const before = text.slice(0, caret);
  const insideQuotes = (before.match(/'/g)?.length ?? 0) % 2 === 1;
  const word = insideQuotes
    ? ''
    : /(?<![\p{L}\p{N}_.])[a-z][a-z0-9]*$/iu.exec(before)?.[0].toLowerCase() ?? '';
  const suggestions = word
    ? functionNames.filter((name) => name.startsWith(word)).slice(0, maximumSuggestions)
    : [];

  const reset = () => {
    lastReference.current = null;
    setText('');
    setCaret(0);
    fieldRef.current?.blur();
    onEditingChange(false);
  };
  const create = () => {
    if (result.formula) {
      onCreate(result.formula);
      reset();
    }
  };
  const keepFocus = (event: React.MouseEvent) => event.preventDefault();

  return (
    <section className="signal-calculator" aria-label="Calculated signal">
      <div className="formula-input">
        <span aria-hidden="true">fx</span>
        <textarea
          ref={fieldRef}
          value={text}
          rows={2}
          spellCheck={false}
          placeholder="Click a signal, type an operator or function, click another"
          aria-label="Formula of the calculated signal"
          aria-invalid={Boolean(result.error)}
          onFocus={() => onEditingChange(true)}
          onBlur={() => onEditingChange(text.trim() !== '')}
          onChange={(event) => {
            lastReference.current = null;
            setText(event.target.value.replace(/\r?\n/g, ' '));
            setCaret(event.target.selectionStart);
          }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) {
              return;
            }
            if (event.key === 'Enter') {
              event.preventDefault();
              create();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              reset();
            } else if (event.key === 'Tab' && !event.shiftKey && suggestions.length > 0) {
              event.preventDefault();
              insert(`${suggestions[0]}(`, caret - word.length);
            }
          }}
        />
      </div>
      {suggestions.length > 0 && (
        <div className="formula-suggestions">
          {suggestions.map((name) => (
            <button
              type="button"
              key={name}
              onMouseDown={keepFocus}
              onClick={() => insert(`${name}(`, caret - word.length)}
              title={formulaFunctions[name].description}
            >
              {formulaFunctions[name].signature}
            </button>
          ))}
        </div>
      )}
      <div className="formula-keys">
        {operatorButtons.map((operator) => (
          <button type="button" key={operator} onMouseDown={keepFocus} onClick={() => insert(operator)}>
            {operator}
          </button>
        ))}
        <select
          value=""
          aria-label="Insert a function"
          title="Insert a function"
          onChange={(event) => insert(`${event.target.value}(`)}
        >
          <option value="" disabled>ƒ</option>
          {functionNames.map((name) => (
            <option key={name} value={name} title={formulaFunctions[name].description}>
              {formulaFunctions[name].signature}
            </option>
          ))}
        </select>
      </div>
      {(result.error || result.warning) && (
        <div className={result.error ? 'formula-message' : 'formula-message warning'} role="status">
          {result.error ?? result.warning}
        </div>
      )}
      {text.trim() !== '' && (
        <div className="formula-actions">
          <button
            type="button"
            className="primary"
            disabled={!result.formula}
            onClick={create}
            title={`Create the signal and add it to ${targetLabel} (Enter)`}
          >
            Create &amp; add
          </button>
          <button type="button" onClick={reset} title="Discard the formula (Esc)">Cancel</button>
        </div>
      )}
    </section>
  );
});
