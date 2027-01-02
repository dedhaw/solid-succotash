/**
 * What Tab would write, shown ahead of the cursor in faint letters while a
 * list of completions is open: the rest of the one that is selected.
 *
 * Only what is certain is shown. The selected completion must go on from
 * what is already typed (`gre` and `greet`), and one that writes something
 * other than its name (a snippet, an edit from a language server) shows its
 * name's rest. A completion that matched by letters here and there (`gt` for
 * `greet`) shows nothing: the list says what it is.
 */
import { completionStatus, selectedCompletion } from "@codemirror/autocomplete";
import type { EditorState, Extension } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";

/** The longest a word before the cursor is looked at. */
const LOOK_BACK = 200;

/** The rest of the selected completion after what is typed, or null when there is nothing sure to show. */
export function ghostText(state: EditorState): string | null {
  if (completionStatus(state) !== "active") return null;
  const selection = state.selection;
  if (selection.ranges.length !== 1 || !selection.main.empty) return null;
  const completion = selectedCompletion(state);
  if (!completion) return null;
  const whole = typeof completion.apply === "string" ? completion.apply : completion.label;
  const head = selection.main.head;
  const line = state.doc.lineAt(head);
  const before = state.sliceDoc(Math.max(line.from, head - LOOK_BACK), head);
  // The longest end of what is typed that the completion begins with.
  const most = Math.min(before.length, whole.length - 1);
  for (let length = most; length > 0; length -= 1) {
    const typed = before.slice(before.length - length);
    if (whole.slice(0, length).toLowerCase() !== typed.toLowerCase()) continue;
    // `re` is not the start of a word in `store`: the typed word must begin there.
    const earlier = before.charAt(before.length - length - 1);
    if (/[\p{L}\p{N}_]/u.test(earlier) && /^[\p{L}\p{N}_]/u.test(typed)) continue;
    return whole.slice(length);
  }
  // Nothing typed yet, as after a dot: all of it.
  const last = before.charAt(before.length - 1);
  return last === "" || !/[\p{L}\p{N}_]/u.test(last) ? whole : null;
}

class Ghost extends WidgetType {
  constructor(readonly text: string) {
    super();
  }

  override eq(other: Ghost): boolean {
    return other.text === this.text;
  }

  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-ghost";
    // Not read out, and not part of the text: it is not written yet.
    span.setAttribute("aria-hidden", "true");
    // One line: a completion of several is shown up to its first.
    span.textContent = this.text.split("\n")[0] ?? "";
    return span;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function ghostOf(state: EditorState): DecorationSet {
  const text = ghostText(state);
  if (!text) return Decoration.none;
  const widget = Decoration.widget({ widget: new Ghost(text), side: 1 });
  return Decoration.set([widget.range(state.selection.main.head)]);
}

/** Shows what Tab would write. */
export const completionPreview: Extension = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = ghostOf(view.state);
    }

    update(update: ViewUpdate): void {
      this.decorations = ghostOf(update.state);
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

export const ghostTheme: Extension = EditorView.baseTheme({
  ".cm-ghost": { color: "var(--text-faint)", opacity: "0.75", pointerEvents: "none" },
});
