import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { oneDarkHighlightStyle } from "@codemirror/theme-one-dark";
import { EditorView } from "@codemirror/view";
import { tagHighlighter } from "@lezer/highlight";
import "./code.css";

/** The wash behind the line the caret is on, and its line number. */
const CURRENT_LINE = "rgba(241, 236, 227, 0.045)";

/**
 * The editor's look, after the prototype's code view (`design/prototype/css/
 * editor.css`): Geist Mono 12.5/20, no ligatures, a quiet gutter on the pane's
 * own surface, the accent for the caret and the selection.
 */
const chrome = EditorView.theme({
  "&": {
    height: "100%",
    color: "var(--text-soft)",
    backgroundColor: "transparent",
    fontSize: "12.5px",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    fontWeight: "400",
    lineHeight: "20px",
    letterSpacing: "0",
    fontKerning: "none",
    fontVariantLigatures: "none",
    fontFeatureSettings: '"liga" 0, "calt" 0',
    overscrollBehavior: "contain",
  },
  ".cm-content": {
    padding: "6px 0 var(--ed-pad-bottom, 28px)",
    caretColor: "var(--accent)",
    transition: "padding-bottom var(--med) var(--ease)",
  },
  ".cm-line": { padding: "0 48px 0 12px" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)" },
  ".cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "rgba(236, 220, 189, 0.1)",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "rgba(236, 220, 189, 0.2)",
  },
  ".cm-activeLine": { backgroundColor: CURRENT_LINE },
  // Opaque: the gutter stays put while long lines scroll under it.
  ".cm-gutters": {
    backgroundColor: "var(--ed-bg, var(--surf))",
    color: "var(--dim)",
    border: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    position: "relative",
    boxSizing: "border-box",
    minWidth: "46px",
    padding: "0 14px 0 0",
    fontSize: "11.5px",
    fontVariantNumeric: "tabular-nums",
    textAlign: "right",
    transition: "color var(--fast) ease",
  },
  ".cm-activeLineGutter": { backgroundColor: CURRENT_LINE, color: "var(--text-soft)" },
  // Uncommitted changes: a thin bar between the number and the code.
  ".cm-lineNumbers .cm-gutterElement::after": {
    content: '""',
    position: "absolute",
    top: "0",
    bottom: "0",
    right: "4px",
    width: "2px",
    borderRadius: "1px",
    backgroundColor: "transparent",
    transition: "background-color var(--med) ease",
  },
  ".cm-lineNumbers .cm-gutterElement.ed-mark-a::after": {
    backgroundColor: "var(--ok)",
    opacity: "0.8",
  },
  ".cm-lineNumbers .cm-gutterElement.ed-mark-m::after": {
    backgroundColor: "var(--warn)",
    opacity: "0.85",
  },
  // The design has line numbers only. Folding still works from the keyboard.
  ".cm-foldGutter": { display: "none" },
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
    fontFamily: "var(--font-ui)",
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
    border: "0",
    borderRadius: "var(--radius-pill)",
    color: "var(--text)",
  },
  ".cm-tooltip": {
    backgroundColor: "var(--bg-raised)",
    border: "1px solid var(--border-strong)",
    borderRadius: "var(--radius-s)",
    color: "var(--text)",
  },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--bg-active)",
    color: "var(--text)",
  },
});

/**
 * One Dark decides which syntax tags get which of its ten colours; each of
 * those colours stands for a role, which has our own colour (`code.css`).
 */
const roleOf: Record<string, string> = {
  "#e5c07b": "type", // types, classes, numbers
  "#e06c75": "name", // names, tags, properties
  "#56b6c2": "operator", // operators, escapes
  "#61afef": "function", // functions, labels
  "#98c379": "string",
  "#d19a66": "constant", // constants, booleans
  "#c678dd": "keyword",
  "#7d8799": "comment",
  "#abb2bf": "text", // a name where it is defined
};

const specs = oneDarkHighlightStyle.specs.map((spec) => {
  const colour = spec.color ? String(spec.color).toLowerCase() : null;
  return { spec, colour, role: colour ? roleOf[colour] : undefined };
});

const highlight = HighlightStyle.define(
  specs.map(({ spec, colour, role }) => {
    if (!colour) return spec;
    // White is One Dark's for what is not valid.
    const plain = colour === "#ffffff" ? "var(--danger)" : "var(--text-soft)";
    return { ...spec, color: role ? `var(--code-${role})` : plain };
  }),
);

/** The same colours as classes (`code-keyword`, …), for code shown outside the editor. */
export const codeHighlighter = tagHighlighter(
  specs.flatMap(({ spec, role }) => (role ? [{ tag: spec.tag, class: `code-${role}` }] : [])),
);

export const workspaceTheme: Extension = [chrome, syntaxHighlighting(highlight)];
