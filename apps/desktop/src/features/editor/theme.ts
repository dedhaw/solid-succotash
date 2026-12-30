import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { oneDarkHighlightStyle } from "@codemirror/theme-one-dark";
import { EditorView } from "@codemirror/view";

/**
 * The editor's look, built from the app's CSS variables so it follows light
 * and dark mode with the rest of the shell.
 */
const chrome = EditorView.theme({
  "&": {
    height: "100%",
    color: "var(--text)",
    backgroundColor: "var(--bg)",
    fontSize: "var(--text-m)",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.55" },
  ".cm-content": { caretColor: "var(--accent)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    { backgroundColor: "var(--bg-active)" },
  ".cm-activeLine": { backgroundColor: "var(--bg-raised)" },
  ".cm-gutters": {
    backgroundColor: "var(--bg)",
    color: "var(--text-faint)",
    border: "none",
  },
  ".cm-activeLineGutter": { backgroundColor: "var(--bg-raised)", color: "var(--text-muted)" },
  ".cm-foldPlaceholder": {
    backgroundColor: "var(--bg-hover)",
    border: "none",
    color: "var(--text-muted)",
  },
  ".cm-matchingBracket, .cm-nonmatchingBracket": {
    backgroundColor: "var(--bg-active)",
    outline: "1px solid var(--border-strong)",
  },
  ".cm-searchMatch": { backgroundColor: "var(--bg-active)", outline: "1px solid var(--warn)" },
  ".cm-searchMatch.cm-searchMatch-selected": { outline: "1px solid var(--accent)" },
  ".cm-selectionMatch": { backgroundColor: "var(--bg-hover)" },
  ".cm-panels": {
    backgroundColor: "var(--bg-raised)",
    color: "var(--text)",
    borderColor: "var(--border)",
  },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
  ".cm-textfield": {
    backgroundColor: "var(--bg)",
    border: "1px solid var(--border-strong)",
    borderRadius: "var(--radius-s)",
    color: "var(--text)",
  },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--bg-hover)",
    border: "1px solid var(--border-strong)",
    borderRadius: "var(--radius-s)",
    color: "var(--text)",
  },
  ".cm-tooltip": {
    backgroundColor: "var(--bg-raised)",
    border: "1px solid var(--border-strong)",
    color: "var(--text)",
  },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--bg-active)",
    color: "var(--text)",
  },
});

/**
 * One Dark decides which syntax tags get which of its ten colours; each of
 * those colours is swapped for the design token playing the same role.
 */
const tokenFor: Record<string, string> = {
  "#e5c07b": "var(--warn)", // types, classes
  "#e06c75": "var(--danger)", // names, tags
  "#56b6c2": "var(--accent)", // operators, escapes
  "#61afef": "var(--text)", // functions, labels
  "#98c379": "var(--ok)", // strings
  "#d19a66": "var(--warn)", // numbers, constants
  "#c678dd": "var(--accent)", // keywords
  "#7d8799": "var(--text-faint)", // comments
  "#abb2bf": "var(--text)",
  "#ffffff": "var(--danger)", // invalid
};

const highlight = HighlightStyle.define(
  oneDarkHighlightStyle.specs.map((spec) =>
    spec.color
      ? { ...spec, color: tokenFor[String(spec.color).toLowerCase()] ?? "var(--text)" }
      : spec,
  ),
);

export const workspaceTheme: Extension = [chrome, syntaxHighlighting(highlight)];
