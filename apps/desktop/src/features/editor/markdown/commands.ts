/**
 * What the formatting bar does, as edits to the markdown text, and what it
 * shows as pressed. The text is the document: nothing here goes through
 * another model, so only what was asked for changes.
 */

import { redoDepth, undoDepth } from "@codemirror/commands";
import { insertNewlineContinueMarkupCommand } from "@codemirror/lang-markdown";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import {
  type ChangeSpec,
  EditorSelection,
  type EditorState,
  type Line,
  type StateCommand,
} from "@codemirror/state";

export type SyntaxNode = ReturnType<typeof syntaxTree>["topNode"];
export type InlineMark = "**" | "*" | "~~" | "`";
export type ListKind = "bullet" | "ordered" | "task";
/** 0 is normal text, 1 to 6 a heading. */
export type Level = 0 | 1 | 2 | 3 | 4 | 5 | 6;

const NODE_OF: Record<InlineMark, string> = {
  "**": "StrongEmphasis",
  "*": "Emphasis",
  "~~": "Strikethrough",
  "`": "InlineCode",
};

/** The syntax tree, parsed at least as far as `to` when that is quick. */
const treeOf = (state: EditorState, to: number) =>
  ensureSyntaxTree(state, to, 100) ?? syntaxTree(state);

/** The innermost node around a range that `test` accepts. */
function around(
  state: EditorState,
  from: number,
  to: number,
  test: (name: string) => boolean,
): SyntaxNode | null {
  const tree = treeOf(state, to);
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = tree.resolveInner(from, side);
    for (; node; node = node.parent) {
      if (test(node.name) && node.from <= from && node.to >= to) return node;
    }
  }
  return null;
}

/** The block marks a line starts with. */
interface Prefix {
  quote: string;
  indent: string;
  /** With the space after it, and the box of a task. */
  list: string;
  heading: string;
}

function prefixOf(text: string): Prefix {
  const quote = /^(?:[ \t]{0,3}>[ \t]?)*/.exec(text)?.[0] ?? "";
  let rest = text.slice(quote.length);
  const indent = /^[ \t]*/.exec(rest)?.[0] ?? "";
  rest = rest.slice(indent.length);
  const list = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]+(?:\[[ xX]\](?:[ \t]+|$))?|$)/.exec(rest)?.[0] ?? "";
  const heading = /^#{1,6}(?:[ \t]+|$)/.exec(rest.slice(list.length))?.[0] ?? "";
  return { quote, indent, list, heading };
}

const lengthOf = ({ quote, indent, list, heading }: Prefix) =>
  quote.length + indent.length + list.length + heading.length;

const listKind = (list: string): ListKind | null => {
  if (!list) return null;
  if (/\[[ xX]\]/.test(list)) return "task";
  return /^\d/.test(list) ? "ordered" : "bullet";
};

// ---------- bold, italic, strikethrough, code ----------

/** The parts of the selection to mark: per line, without block marks or outer spaces. */
function segments(state: EditorState, from: number, to: number): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (let at = from; at <= to; ) {
    const line = state.doc.lineAt(at);
    const start = Math.max(from, line.from + lengthOf(prefixOf(line.text)));
    const end = Math.min(to, line.to);
    const text = start < end ? state.sliceDoc(start, end) : "";
    if (text.trim()) {
      out.push({
        from: start + (text.length - text.trimStart().length),
        to: end - (text.length - text.trimEnd().length),
      });
    }
    at = line.to + 1;
  }
  return out;
}

/**
 * How much of a code span is its fence, at each side: any number of backticks,
 * and one space if both sides have it, as text that starts with a backtick needs.
 */
export function codeFence(span: string): number {
  const ticks = /^`+/.exec(span)?.[0].length ?? 0;
  const code = span.slice(ticks, -ticks);
  return /^ [\s\S]* $/.test(code) && code.trim() ? ticks + 1 : ticks;
}

/** The marks that make `code` a code span: a fence its own backticks do not end. */
export function codeMarks(code: string): [open: string, close: string] {
  const longest = Math.max(0, ...(code.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return /^`|`$/.test(code) ? [`${fence} `, ` ${fence}`] : [fence, fence];
}

export function toggleInline(mark: InlineMark): StateCommand {
  const name = NODE_OF[mark];
  const size = mark.length;
  return ({ state, dispatch }) => {
    /** The length of a node's marks, at each side. */
    const sizeOf = (node: { from: number; to: number }) =>
      mark === "`" ? codeFence(state.sliceDoc(node.from, node.to)) : size;
    const spec = state.changeByRange((range) => {
      let { from, to } = range;
      if (range.empty) {
        const inside = around(state, from, from, (candidate) => candidate === name);
        // At the end of bold text: carry on without it.
        if (inside && from === inside.to - sizeOf(inside)) {
          return { range: EditorSelection.cursor(inside.to) };
        }
        const opened =
          state.sliceDoc(from - size, from) === mark && state.sliceDoc(from, from + size) === mark;
        if (!inside && opened) {
          return {
            changes: { from: from - size, to: from + size },
            range: EditorSelection.cursor(from - size),
          };
        }
        const word = inside ?? state.wordAt(from);
        if (!word) {
          return {
            changes: { from, insert: mark + mark },
            range: EditorSelection.cursor(from + size),
          };
        }
        ({ from, to } = word);
      }
      const parts = segments(state, from, to);
      if (parts.length === 0) return { range };
      const covering = parts.map((part) =>
        around(state, part.from, part.to, (candidate) => candidate === name),
      );
      const changes: ChangeSpec[] = [];
      const strip = (node: { from: number; to: number }) => {
        const length = sizeOf(node);
        changes.push({ from: node.from, to: node.from + length });
        changes.push({ from: node.to - length, to: node.to });
      };
      if (covering.every((node) => node !== null)) {
        for (const at of new Set(covering.map((node) => node?.from))) {
          const node = covering.find((candidate) => candidate?.from === at);
          if (node) strip(node);
        }
      } else {
        parts.forEach((part, index) => {
          if (covering[index]) return;
          const inner: { from: number; to: number }[] = [];
          treeOf(state, part.to).iterate({
            from: part.from,
            to: part.to,
            enter: (node) => {
              if (node.name === name && node.to > part.from && node.from < part.to) {
                inner.push({ from: node.from, to: node.to });
              }
            },
          });
          for (const node of inner) strip(node);
          const start = Math.min(part.from, ...inner.map((node) => node.from));
          const end = Math.max(part.to, ...inner.map((node) => node.to));
          let marks: [string, string] = [mark, mark];
          if (mark === "`") {
            // Without the fences of the code that is taken into it.
            let code = "";
            let at = start;
            for (const node of inner) {
              const fence = sizeOf(node);
              code += state.sliceDoc(at, node.from);
              code += state.sliceDoc(node.from + fence, node.to - fence);
              at = node.to;
            }
            marks = codeMarks(code + state.sliceDoc(at, end));
          }
          changes.push({ from: start, insert: marks[0] }, { from: end, insert: marks[1] });
        });
      }
      const set = state.changes(changes);
      return {
        changes: set,
        range: range.empty
          ? EditorSelection.cursor(set.mapPos(range.head, 1))
          : EditorSelection.range(set.mapPos(from, 1), set.mapPos(to, -1)),
      };
    });
    dispatch(state.update(spec, { userEvent: "input.format", scrollIntoView: true }));
    return true;
  };
}

// ---------- headings, lists, quotes ----------

const TEXT_BLOCK = /^(?:Paragraph|Task|SetextHeading[12])$/;

/** A block of text: its lines in the source (a paragraph may be wrapped over several). */
interface Block {
  lines: Line[];
  /** The `===` under a heading written that way. */
  underline: Line | null;
}

/** The blocks the selection touches, whole. Blank lines count only when alone. */
function blocks(state: EditorState): Block[] {
  const out: Block[] = [];
  let done = -1;
  for (const range of state.selection.ranges) {
    for (let at = range.from; at <= range.to; ) {
      const line = state.doc.lineAt(at);
      at = line.to + 1;
      if (line.from <= done) continue;
      const text = line.from + (line.text.length - line.text.trimStart().length);
      const start = Math.min(line.to, Math.max(text, line.from + lengthOf(prefixOf(line.text))));
      const node = around(state, start, start, (name) => TEXT_BLOCK.test(name));
      const lines: Line[] = [];
      if (node && line.text.trim()) {
        const last = state.doc.lineAt(node.to).number;
        for (let n = state.doc.lineAt(node.from).number; n <= last; n += 1) {
          lines.push(state.doc.line(n));
        }
      } else lines.push(line);
      const underline =
        node?.name.startsWith("Setext") && lines.length > 1 ? (lines.pop() ?? null) : null;
      done = (underline ?? lines[lines.length - 1] ?? line).to;
      at = done + 1;
      out.push({ lines, underline });
    }
  }
  const full = out.filter(({ lines }) => lines.some((line) => line.text.trim()));
  return full.length > 0 ? full : out.slice(0, 1);
}

function apply(
  state: EditorState,
  dispatch: Parameters<StateCommand>[0]["dispatch"],
  specs: ChangeSpec[],
): true {
  const changes = state.changes(specs);
  dispatch(
    state.update({
      changes,
      // After what was put in at the caret, not before it.
      selection: EditorSelection.create(
        state.selection.ranges.map((range) =>
          range.empty
            ? EditorSelection.cursor(changes.mapPos(range.head, 1))
            : EditorSelection.range(changes.mapPos(range.anchor, 1), changes.mapPos(range.head, 1)),
        ),
        state.selection.mainIndex,
      ),
      userEvent: "input.format",
      scrollIntoView: true,
    }),
  );
  return true;
}

export function setLevel(level: Level): StateCommand {
  return ({ state, dispatch }) => {
    const changes: ChangeSpec[] = [];
    for (const { lines, underline } of blocks(state)) {
      const [first, ...rest] = lines;
      if (!first) continue;
      const prefix = prefixOf(first.text);
      const start = first.from + prefix.quote.length;
      const wasHeading = prefix.heading !== "" || underline !== null;
      if (underline) changes.push({ from: underline.from - 1, to: underline.to });
      if (level > 0) {
        changes.push({
          from: start,
          to: first.from + lengthOf(prefix),
          insert: `${"#".repeat(level)} `,
        });
        // A heading is one line.
        for (const line of rest) {
          const { quote, indent } = prefixOf(line.text);
          changes.push({
            from: line.from - 1,
            to: line.from + quote.length + indent.length,
            insert: " ",
          });
        }
      } else if (wasHeading) {
        const end = first.from + lengthOf(prefix);
        changes.push({ from: end - prefix.heading.length, to: end });
        // Text right above or below would become one paragraph with it.
        const last = underline ?? lines[lines.length - 1] ?? first;
        const above = first.number > 1 ? state.doc.line(first.number - 1).text : "";
        const below = last.number < state.doc.lines ? state.doc.line(last.number + 1).text : "";
        if (!prefix.quote && !prefix.list) {
          if (above.trim()) changes.push({ from: first.from, insert: "\n" });
          if (below.trim()) changes.push({ from: last.to, insert: "\n" });
        }
      }
    }
    return apply(state, dispatch, changes);
  };
}

export function toggleList(kind: ListKind): StateCommand {
  return ({ state, dispatch }) => {
    const units = blocks(state);
    const all = units.every(({ lines }) => listKind(prefixOf(lines[0]?.text ?? "").list) === kind);
    const changes: ChangeSpec[] = [];
    units.forEach(({ lines, underline }, index) => {
      const [first, ...rest] = lines;
      if (!first) return;
      const prefix = prefixOf(first.text);
      const start = first.from + prefix.quote.length + prefix.indent.length;
      let mark = "";
      if (!all) {
        mark = kind === "ordered" ? `${index + 1}. ` : kind === "task" ? "- [ ] " : "- ";
      }
      changes.push({
        from: start,
        to: start + prefix.list.length + prefix.heading.length,
        insert: mark,
      });
      if (underline) changes.push({ from: underline.from - 1, to: underline.to });
      // The paragraph's other lines line up with its text.
      const pad = all ? 0 : kind === "ordered" ? mark.length : 2;
      for (const line of rest) {
        const { quote, indent } = prefixOf(line.text);
        const from = line.from + quote.length;
        changes.push({ from, to: from + indent.length, insert: prefix.indent + " ".repeat(pad) });
      }
    });
    return apply(state, dispatch, changes);
  };
}

export const toggleQuote: StateCommand = ({ state, dispatch }) => {
  const lines = blocks(state).flatMap(({ lines, underline }) =>
    underline ? [...lines, underline] : lines,
  );
  const first = lines[0];
  const last = lines[lines.length - 1];
  if (!first || !last) return false;
  const all = lines.every((line) => prefixOf(line.text).quote !== "");
  const changes: ChangeSpec[] = [];
  // The blank lines in between too, so it stays one quote.
  for (let n = first.number; n <= last.number; n += 1) {
    const line = state.doc.line(n);
    if (!all) changes.push({ from: line.from, insert: line.text.trim() ? "> " : ">" });
    else {
      const mark = /^[ \t]{0,3}>[ \t]?/.exec(line.text)?.[0] ?? "";
      if (mark) changes.push({ from: line.from, to: line.from + mark.length });
    }
  }
  return apply(state, dispatch, changes);
};

export const toggleCodeBlock: StateCommand = ({ state, dispatch }) => {
  const { from, to } = state.selection.main;
  const fence = around(state, from, to, (name) => name === "FencedCode");
  if (fence) {
    const open = state.doc.lineAt(fence.from);
    const close = state.doc.lineAt(fence.to);
    const changes: ChangeSpec[] = [];
    // A fence that is still open ends with a line of code.
    const closed =
      close.number > open.number && /^\s*(?:>\s?)*(?:`{3,}|~{3,})\s*$/.test(close.text);
    if (close.number > open.number + (closed ? 1 : 0)) {
      changes.push({ from: open.from, to: open.to + 1 });
      if (closed) changes.push({ from: close.from - 1, to: close.to });
    } else changes.push({ from: open.from, to: close.to });
    return apply(state, dispatch, changes);
  }
  const first = state.doc.lineAt(from);
  const last = state.doc.lineAt(to);
  // The fence must be longer than any inside it.
  const runs = state.sliceDoc(first.from, last.to).match(/`{3,}/g) ?? [];
  const ticks = "`".repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
  const changes = state.changes([
    { from: first.from, insert: `${ticks}\n` },
    { from: last.to, insert: `\n${ticks}` },
  ]);
  const shift = ticks.length + 1;
  dispatch(
    state.update({
      changes,
      selection: EditorSelection.range(from + shift, to + shift),
      userEvent: "input.format",
      scrollIntoView: true,
    }),
  );
  return true;
};

/** Puts a block of its own after the one the caret is in, or on the caret's empty line. */
export function insertBlock(text: string): StateCommand {
  return ({ state, dispatch }) => {
    const head = state.selection.main.to;
    let node: SyntaxNode | null = treeOf(state, head).resolveInner(head, -1);
    while (node?.parent?.parent) node = node.parent;
    const caret = state.doc.lineAt(head);
    const line = node?.parent && caret.text.trim() ? state.doc.lineAt(node.to) : caret;
    const empty = !line.text.trim();
    const above = line.number > 1 ? state.doc.line(line.number - 1).text.trim() : "";
    const below = line.number < state.doc.lines ? state.doc.line(line.number + 1).text.trim() : "";
    const before = empty ? (above ? "\n" : "") : "\n\n";
    // Always a line after it to go on writing.
    const after = line.number === state.doc.lines ? "\n\n" : below ? "\n" : "";
    const from = empty ? line.from : line.to;
    dispatch(
      state.update({
        changes: { from, to: line.to, insert: before + text + after },
        selection: EditorSelection.cursor(from + before.length + text.length + after.length),
        userEvent: "input.format",
        scrollIntoView: true,
      }),
    );
    return true;
  };
}

// ---------- links ----------

export interface LinkInfo {
  from: number;
  to: number;
  text: string;
  url: string;
  /** What follows the address: a title, if there is one, and the `)`. */
  rest: string;
}

export function linkOf(state: EditorState, node: SyntaxNode): LinkInfo | null {
  const url = node.getChild("URL");
  const [open, close] = node.getChildren("LinkMark");
  if (!url || !open || !close) return null;
  return {
    from: node.from,
    to: node.to,
    text: state.sliceDoc(open.to, close.from),
    url: state.sliceDoc(url.from, url.to).replace(/^<|>$/g, ""),
    rest: state.sliceDoc(url.to, node.to),
  };
}

export function linkAt(state: EditorState): LinkInfo | null {
  const { from, to } = state.selection.main;
  const node = around(state, from, to, (name) => name === "Link");
  return node && linkOf(state, node);
}

/** Links the selection, or changes the link the caret is in. An empty address takes the link off. */
export function setLink(address: string): StateCommand {
  return ({ state, dispatch }) => {
    const trimmed = address.trim();
    const url = /^www\./i.test(trimmed) ? `https://${trimmed}` : trimmed;
    const link = linkAt(state);
    const { main } = state.selection;
    const word = main.empty && !link ? state.wordAt(main.head) : null;
    const { from, to } = link ?? word ?? main;
    if (!url && !link) return false;
    const text = link?.text ?? state.sliceDoc(from, to).replace(/\s*\n\s*/g, " ");
    const target = /[\s()<>]/.test(url) ? `<${url.replace(/[<>\n]/g, "")}>` : url;
    const insert = url ? `[${text || url}](${target}${link?.rest ?? ")"}` : text;
    dispatch(
      state.update({
        changes: { from, to, insert },
        selection: EditorSelection.cursor(from + insert.length),
        userEvent: "input.format",
        scrollIntoView: true,
      }),
    );
    return true;
  };
}

// ---------- keys in lists ----------

const itemAt = (state: EditorState, line: Line): SyntaxNode | null => {
  const { quote, indent, list } = prefixOf(line.text);
  if (!list) return null;
  const at = line.from + quote.length + indent.length;
  const item = around(state, at, at, (name) => name === "ListItem");
  return item && item.from === at ? item : null;
};

/** The item that `item` is nested in. */
const outerItem = (item: SyntaxNode) =>
  item.parent?.parent?.name === "ListItem" ? item.parent.parent : null;

const columnOf = (state: EditorState, item: SyntaxNode) =>
  item.from - state.doc.lineAt(item.from).from;

/** The items the selection starts lines of, without those inside another of them. */
function selectedItems(state: EditorState): SyntaxNode[] {
  const items: SyntaxNode[] = [];
  let covered = -1;
  const { from, to } = state.selection.main;
  for (let at = from; at <= to; ) {
    const line = state.doc.lineAt(at);
    const item = itemAt(state, line);
    if (item && item.from > covered) {
      items.push(item);
      covered = item.to;
    }
    at = line.to + 1;
  }
  return items;
}

function shiftItem(state: EditorState, item: SyntaxNode, by: number): ChangeSpec[] {
  const changes: ChangeSpec[] = [];
  const last = state.doc.lineAt(item.to).number;
  for (let n = state.doc.lineAt(item.from).number; n <= last; n += 1) {
    const line = state.doc.line(n);
    if (!line.text.trim()) continue;
    const { quote, indent } = prefixOf(line.text);
    const from = line.from + quote.length;
    if (by > 0) changes.push({ from, insert: " ".repeat(by) });
    else changes.push({ from, to: from + Math.min(-by, indent.length) });
  }
  return changes;
}

/** Tab in a list: the item goes under the one before it. */
export const indentItem: StateCommand = ({ state, dispatch }) => {
  const items = selectedItems(state);
  if (items.length === 0) return false;
  const changes = items.flatMap((item) => {
    let before = item.prevSibling;
    // In a quote the next line's `>` stands between two items.
    while (before?.name === "QuoteMark") before = before.prevSibling;
    if (before?.name !== "ListItem") return [];
    const { list } = prefixOf(state.doc.lineAt(before.from).text);
    const marker = /^\S+/.exec(list)?.[0].length ?? 1;
    return shiftItem(state, item, marker + 1);
  });
  return changes.length === 0 ? true : apply(state, dispatch, changes);
};

/** Shift+Tab in a list: one level out. */
export const outdentItem: StateCommand = ({ state, dispatch }) => {
  const items = selectedItems(state);
  if (items.length === 0) return false;
  const changes = items.flatMap((item) => {
    const outer = outerItem(item);
    return outer ? shiftItem(state, item, columnOf(state, outer) - columnOf(state, item)) : [];
  });
  return changes.length === 0 ? true : apply(state, dispatch, changes);
};

/** Takes off the innermost block mark of the caret's line: a level of a list, a heading, a quote. */
const stripMark: StateCommand = ({ state, dispatch }) => {
  const line = state.doc.lineAt(state.selection.main.head);
  const prefix = prefixOf(line.text);
  const end = line.from + lengthOf(prefix);
  if (prefix.heading) {
    return apply(state, dispatch, [{ from: end - prefix.heading.length, to: end }]);
  }
  if (prefix.list) {
    const item = itemAt(state, line);
    if (item && outerItem(item)) return outdentItem({ state, dispatch });
    return apply(state, dispatch, [{ from: line.from + prefix.quote.length, to: end }]);
  }
  if (prefix.quote) {
    const inner = />[ \t]?$/.exec(prefix.quote)?.[0].length ?? prefix.quote.length;
    return apply(state, dispatch, [{ from: end - prefix.indent.length - inner, to: end }]);
  }
  return false;
};

const inCode = (state: EditorState, at: number) =>
  around(state, at, at, (name) => name === "FencedCode" || name === "CodeBlock") !== null;

/** Backspace where a line's text starts: the marks before it are not on screen, so take one off. */
export const backspaceMark: StateCommand = (target) => {
  const { state } = target;
  const { main } = state.selection;
  if (!main.empty || state.selection.ranges.length > 1 || inCode(state, main.head)) return false;
  const line = state.doc.lineAt(main.head);
  const length = lengthOf(prefixOf(line.text));
  return length > 0 && main.head === line.from + length ? stripMark(target) : false;
};

const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });

/** Enter: the next item of a list or line of a quote; in an empty one, out of it. */
export const enter: StateCommand = (target) => {
  const { state } = target;
  const { main } = state.selection;
  if (main.empty && !inCode(state, main.head)) {
    const line = state.doc.lineAt(main.head);
    const prefix = prefixOf(line.text);
    const bare = lengthOf(prefix) === line.length && main.head === line.to;
    if (bare && (prefix.list || prefix.quote)) return stripMark(target);
  }
  return continueMarkup(target);
};

// ---------- what the bar shows ----------

export interface Format {
  level: Level;
  list: ListKind | null;
  quote: boolean;
  codeBlock: boolean;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  link: string | null;
  canUndo: boolean;
  canRedo: boolean;
}

export function formatAt(state: EditorState): Format {
  const { from, to } = state.selection.main;
  const names = new Set<string>();
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(from, side);
    for (; node; node = node.parent) if (node.from <= from && node.to >= to) names.add(node.name);
  }
  const prefix = prefixOf(state.doc.lineAt(from).text);
  const codeBlock = names.has("FencedCode") || names.has("CodeBlock");
  const heading = [...names].map((name) => /Heading([1-6])$/.exec(name)?.[1]).find(Boolean);
  return {
    level: (codeBlock ? 0 : Number(heading ?? 0)) as Level,
    list: codeBlock ? null : listKind(prefix.list),
    quote: !codeBlock && prefix.quote !== "",
    codeBlock,
    bold: names.has("StrongEmphasis"),
    italic: names.has("Emphasis"),
    strike: names.has("Strikethrough"),
    code: names.has("InlineCode"),
    link: linkAt(state)?.url ?? null,
    canUndo: undoDepth(state) > 0,
    canRedo: redoDepth(state) > 0,
  };
}
