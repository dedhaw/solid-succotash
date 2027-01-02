/**
 * Moving the cursor of an open file from outside its editor ("Go to line").
 * Each `CodeEditor` that is given a `docId` attaches its CodeMirror view
 * here. A request for a file whose editor is not mounted yet (the file was
 * just opened and is still loading) waits for it.
 */
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

/** A place in a file. Both numbers count from 1, as people and compilers write them. */
export interface Position {
  line: number;
  column?: number;
}

const views = new Map<string, EditorView>();
const waiting = new Map<string, Position>();
const awaited = new Map<string, Set<(view: EditorView) => void>>();

/** Moves the cursor there and brings the line to the middle of the editor. Out-of-range numbers are clamped. */
function moveTo(view: EditorView, position: Position): void {
  const { doc } = view.state;
  const line = doc.line(Math.min(Math.max(Math.trunc(position.line), 1), doc.lines));
  const column = Math.min(Math.max(Math.trunc(position.column ?? 1), 1), line.length + 1);
  const at = line.from + column - 1;
  view.dispatch({
    selection: EditorSelection.cursor(at),
    effects: EditorView.scrollIntoView(at, { y: "center" }),
  });
}

/** Called by `CodeEditor` on mount. Returns what to call on unmount. */
export function attachView(docId: string, view: EditorView): () => void {
  views.set(docId, view);
  const position = waiting.get(docId);
  if (position) {
    waiting.delete(docId);
    moveTo(view, position);
  }
  const asked = awaited.get(docId);
  awaited.delete(docId);
  for (const answer of asked ?? []) answer(view);
  return () => {
    if (views.get(docId) === view) views.delete(docId);
  };
}

/**
 * Puts the cursor on a line of an open file (`docId` is the store's
 * `tabId(root, path)`). With `focus` the editor also takes the keyboard. If
 * the file's editor is not on screen yet, it goes there once it is.
 */
export function revealLine(docId: string, position: Position, focus = false): void {
  const view = views.get(docId);
  if (!view) {
    waiting.set(docId, position);
    return;
  }
  moveTo(view, position);
  if (focus) view.focus();
}

/** Where the cursor of an open file is and how many lines it has, or null when its editor is not mounted. */
export function cursorOf(docId: string): { line: number; column: number; lines: number } | null {
  const view = views.get(docId);
  if (!view) return null;
  const head = view.state.selection.main.head;
  const line = view.state.doc.lineAt(head);
  return { line: line.number, column: head - line.from + 1, lines: view.state.doc.lines };
}

/**
 * The editor of an open file, once it is mounted: at once if it is, else when
 * it gets there (the file was just opened), or null after `patienceMs`.
 */
export function viewWhenShown(docId: string, patienceMs = 5000): Promise<EditorView | null> {
  const view = views.get(docId);
  if (view) return Promise.resolve(view);
  return new Promise((resolve) => {
    const asked = awaited.get(docId) ?? new Set();
    awaited.set(docId, asked);
    const answer = (shown: EditorView | null) => {
      clearTimeout(timer);
      asked.delete(answer);
      resolve(shown);
    };
    const timer = setTimeout(() => answer(null), patienceMs);
    asked.add(answer);
  });
}
