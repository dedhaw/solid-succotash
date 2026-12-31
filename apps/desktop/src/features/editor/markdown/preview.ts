/**
 * Markdown shown as what it means, in the editor itself: marks are hidden,
 * text is styled, bullets, boxes and tables are drawn. The document stays the
 * markdown text, so nothing is rewritten by opening or editing a file.
 *
 * Marks at the start of a line (`#`, `-`, `>`) are always hidden: the bar and
 * the keys change them. Marks inside text (`**`, a link's address) show while
 * the caret is in what they mark.
 */
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { LanguageSupport, syntaxTree } from "@codemirror/language";
import {
  type EditorState,
  type Extension,
  Prec,
  type Range,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { formatShortcut, isMac } from "../../../app/commands";
import { languageByName } from "../language";
import {
  backspaceMark,
  enter,
  indentItem,
  linkOf,
  outdentItem,
  type SyntaxNode,
  toggleInline,
} from "./commands";
import { frontMatterEnd } from "./frontMatter";
import { linkTarget } from "./links";
import { activeCell, enterTable, tables, typeAfterTable } from "./tableWidget";

const setAway = StateEffect.define<null>();

/**
 * Whether the person is working in the text. Until they click or type, a file
 * that was just opened shows no marks, though its caret is somewhere.
 */
const engaged = StateField.define<boolean>({
  create: () => false,
  update(value, transaction) {
    if (transaction.effects.some((effect) => effect.is(setAway))) return false;
    const acts = ["select", "input", "delete", "move", "undo", "redo"];
    return value || acts.some((act) => transaction.isUserEvent(act));
  },
});

class Bullet extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  override eq(other: Bullet): boolean {
    return other.text === this.text;
  }
  override toDOM(): HTMLElement {
    const mark = document.createElement("span");
    mark.className = "md-bullet";
    mark.textContent = this.text;
    return mark;
  }
  override ignoreEvent(): boolean {
    return false;
  }
}

class Checkbox extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }
  override eq(other: Checkbox): boolean {
    return other.checked === this.checked;
  }
  override toDOM(view: EditorView): HTMLElement {
    const mark = document.createElement("span");
    mark.className = "md-bullet";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "md-check";
    box.checked = this.checked;
    box.setAttribute("aria-label", "Done");
    // The caret stays where it is.
    box.addEventListener("mousedown", (event) => event.preventDefault());
    box.addEventListener("change", () => {
      const line = view.state.doc.lineAt(view.posAtDOM(mark));
      const at = line.text.search(/\[[ xX]\]/);
      if (at < 0) return;
      const from = line.from + at + 1;
      view.dispatch({
        changes: { from, to: from + 1, insert: box.checked ? "x" : " " },
        userEvent: "input.check",
      });
    });
    mark.append(box);
    return mark;
  }
}

class Rule extends WidgetType {
  override eq(): boolean {
    return true;
  }
  override toDOM(): HTMLElement {
    const rule = document.createElement("span");
    rule.className = "md-rule";
    return rule;
  }
  override ignoreEvent(): boolean {
    return false;
  }
}

class Picture extends WidgetType {
  constructor(readonly alt: string) {
    super();
  }
  override eq(other: Picture): boolean {
    return other.alt === this.alt;
  }
  override toDOM(): HTMLElement {
    const chip = document.createElement("span");
    chip.className = "md-image";
    chip.textContent = this.alt || "Image";
    return chip;
  }
  override ignoreEvent(): boolean {
    return false;
  }
}

const rule = new Rule();
const hide = Decoration.replace({});
const INLINE: Record<string, string> = {
  StrongEmphasis: "md-strong",
  Emphasis: "md-em",
  Strikethrough: "md-strike",
  InlineCode: "md-code-span",
};
const BULLETS = ["•", "◦", "▪"];

interface LineLook {
  classes: Set<string>;
  /** How many lists the line is in. */
  depth: number;
  /** Leading spaces that only say which list it is in. */
  spaces: number;
}

interface Drawn {
  all: DecorationSet;
  /** What the caret steps over: marks that are never shown. */
  skipped: DecorationSet;
}

function draw(view: EditorView): Drawn {
  const { state } = view;
  const { doc } = state;
  const front = frontMatterEnd(state);
  const working = state.field(engaged);
  const out: Range<Decoration>[] = [];
  const skipped: Range<Decoration>[] = [];
  const looks = new Map<number, LineLook>();

  const touched = (from: number, to: number) =>
    working && state.selection.ranges.some((range) => range.from <= to && range.to >= from);
  const look = (line: number) => {
    let found = looks.get(line);
    if (!found) {
      found = { classes: new Set(), depth: 0, spaces: 0 };
      looks.set(line, found);
    }
    return found;
  };
  const conceal = (from: number, to: number) => {
    if (to > from) out.push(hide.range(from, to));
  };
  const skip = (from: number, to: number, decoration = hide) => {
    if (to <= from) return;
    const range = decoration.range(from, to);
    out.push(range);
    skipped.push(range);
  };
  /** The end of a mark with the space after it, or null when there is none: it is still being typed. */
  const pastSpace = (to: number) => (/[ \t]/.test(state.sliceDoc(to, to + 1)) ? to + 1 : null);

  for (const visible of view.visibleRanges) {
    const eachLine = (node: { from: number; to: number }, run: (line: number) => void) => {
      const last = doc.lineAt(Math.min(node.to, visible.to)).number;
      for (let n = doc.lineAt(Math.max(node.from, visible.from)).number; n <= last; n += 1) run(n);
    };
    if (front > visible.from) {
      eachLine({ from: 0, to: front }, (n) => look(n).classes.add("md-front"));
    }
    syntaxTree(state).iterate({
      from: visible.from,
      to: visible.to,
      enter: (ref) => {
        const { name, from, to } = ref;
        if (name === "Document") return true;
        if (from < front) return false;
        const heading = /^(ATX|Setext)Heading([1-6])$/.exec(name);
        if (heading) {
          eachLine(ref, (n) => {
            look(n).classes.add("md-h");
            look(n).classes.add(`md-h${heading[2]}`);
          });
          const mark = ref.node.getChild("HeaderMark");
          if (heading[1] === "ATX" && mark) {
            const end = pastSpace(mark.to);
            if (end !== null) skip(mark.from, end);
          } else if (mark && !touched(mark.from, mark.to)) conceal(mark.from, mark.to);
          return true;
        }
        const inline = INLINE[name];
        if (inline) {
          out.push(Decoration.mark({ class: inline }).range(from, to));
          const { firstChild, lastChild } = ref.node;
          if (firstChild && lastChild && !touched(from, to)) {
            conceal(firstChild.from, firstChild.to);
            conceal(lastChild.from, lastChild.to);
          }
          return true;
        }
        switch (name) {
          case "Table":
            // Drawn by `tables`; in a list or a quote it stays text.
            if (ref.node.parent?.parent) eachLine(ref, (n) => look(n).classes.add("md-raw"));
            return false;
          case "ListItem": {
            drawItem(ref.node);
            return true;
          }
          case "Blockquote":
            eachLine(ref, (n) => look(n).classes.add("md-quote"));
            return true;
          case "QuoteMark":
            skip(from, pastSpace(to) ?? to);
            return false;
          case "FencedCode":
          case "CodeBlock": {
            eachLine(ref, (n) => look(n).classes.add("md-code"));
            const first = doc.lineAt(from).number;
            const last = doc.lineAt(to).number;
            look(first).classes.add("md-code-first");
            look(last).classes.add("md-code-last");
            if (name === "FencedCode" && !touched(from, to)) {
              for (const mark of ref.node.getChildren("CodeMark")) conceal(mark.from, mark.to);
            }
            for (const part of [
              ...ref.node.getChildren("CodeMark"),
              ref.node.getChild("CodeInfo"),
            ]) {
              if (part) out.push(Decoration.mark({ class: "md-mark" }).range(part.from, part.to));
            }
            return false;
          }
          case "HorizontalRule":
            if (!touched(from, to)) {
              out.push(Decoration.replace({ widget: rule }).range(from, to));
            }
            return false;
          case "HTMLBlock":
          case "CommentBlock":
          case "ProcessingInstructionBlock":
          case "LinkReference":
            eachLine(ref, (n) => look(n).classes.add("md-raw"));
            return false;
          case "Escape":
            if (!touched(from, to)) conceal(from, from + 1);
            return false;
          case "Image": {
            const [open, close] = ref.node.getChildren("LinkMark");
            const oneLine = doc.lineAt(from).to >= to;
            if (open && close && oneLine && !touched(from, to)) {
              const widget = new Picture(state.sliceDoc(open.to, close.from));
              out.push(Decoration.replace({ widget }).range(from, to));
            }
            return false;
          }
          case "Link": {
            const link = linkOf(state, ref.node);
            if (!link) return true;
            out.push(linkMark(link.url).range(from, to));
            const oneLine = doc.lineAt(from).to >= to;
            if (link.text && oneLine && !touched(from, to)) {
              conceal(from, from + 1);
              conceal(from + 1 + link.text.length, to);
            }
            return true;
          }
          case "URL":
            // The address of a link was dealt with above.
            if (!["Link", "Image"].includes(ref.node.parent?.name ?? "")) {
              out.push(linkMark(linkTarget(state.sliceDoc(from, to))).range(from, to));
            }
            return false;
          default:
            return true;
        }
      },
    });

    function drawItem(node: SyntaxNode) {
      const mark = node.getChild("ListMark");
      if (!mark) return;
      const first = doc.lineAt(node.from);
      const end = pastSpace(mark.to);
      let depth = 1;
      for (let up = node.parent; up; up = up.parent) if (up.name === "ListItem") depth += 1;
      const task = node.getChild("Task");
      const box = task?.getChild("TaskMarker");
      const done = box ? /x/i.test(state.sliceDoc(box.from, box.to)) : false;
      const own = done && task ? doc.lineAt(task.to).number : 0;
      eachLine(node, (n) => {
        const line = doc.line(n);
        const leading = line.text.length - line.text.trimStart().length;
        const found = look(n);
        found.depth = depth;
        found.spaces = n === first.number ? leading : Math.min(leading, mark.to + 1 - first.from);
        if (n <= own) found.classes.add("md-done");
      });
      if (first.from < visible.from && first.to < visible.from) return;
      if (end === null) return;
      if (box) {
        skip(
          mark.from,
          pastSpace(box.to) ?? box.to,
          Decoration.replace({ widget: new Checkbox(done) }),
        );
        return;
      }
      const text = state.sliceDoc(mark.from, mark.to);
      const shown = /\d/.test(text) ? text : (BULLETS[(depth - 1) % BULLETS.length] ?? "•");
      skip(mark.from, end, Decoration.replace({ widget: new Bullet(shown) }));
    }
  }

  for (const [number, { classes, depth, spaces }] of looks) {
    const { from } = doc.line(number);
    if (depth > 0) classes.add("md-item");
    skip(from, from + spaces);
    out.push(
      Decoration.line({
        class: [...classes].join(" "),
        attributes: depth > 0 ? { style: `--md-depth: ${depth}` } : undefined,
      }).range(from),
    );
  }
  return { all: Decoration.set(out, true), skipped: Decoration.set(skipped, true) };
}

const linkMark = (url: string) =>
  Decoration.mark({
    class: "md-link",
    attributes: { "data-url": url, title: `${url}\n${formatShortcut("Mod+click")} to open` },
  });

const drawing = ViewPlugin.fromClass(
  class {
    drawn: Drawn;
    constructor(view: EditorView) {
      this.drawn = draw(view);
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        update.startState.field(engaged) !== update.state.field(engaged) ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        this.drawn = draw(update.view);
      }
    }
  },
  {
    decorations: (plugin) => plugin.drawn.all,
    provide: (plugin) =>
      EditorView.atomicRanges.of((view) => view.plugin(plugin)?.drawn.skipped ?? Decoration.none),
  },
);

/** The languages people name after the fence, where they are not a file extension. */
const NAMES: Record<string, string> = {
  javascript: "js",
  typescript: "ts",
  python: "py",
  rust: "rs",
};

const language = markdown({
  base: markdownLanguage,
  // Enter and Backspace are `enter` and `backspaceMark`.
  addKeymap: false,
  completeHTMLTags: false,
  codeLanguages: (info) => {
    const name = /^[\w+-]+/.exec(info)?.[0].toLowerCase() ?? "";
    const support = languageByName(NAMES[name] ?? name);
    return support instanceof LanguageSupport ? support.language : null;
  },
});

/** Keys of the app that belong to the text while it has the focus (see `useShortcuts`). */
const OWN_KEYS = "Mod+B Mod+I Mod+E Mod+Shift+X";

/** The rendered view. `openLink` is given a link's address as written. */
export function markdownPreview(openLink: (url: string) => void): Extension {
  return [
    language,
    engaged,
    activeCell,
    tables,
    typeAfterTable,
    drawing,
    EditorView.lineWrapping,
    EditorView.editorAttributes.of({ class: "md-rich" }),
    EditorView.contentAttributes.of({ "data-own-keys": OWN_KEYS, spellcheck: "true" }),
    EditorView.domEventHandlers({
      blur: (_event, view) => {
        // Not while the editor is in the middle of a change.
        setTimeout(() => {
          if (view.dom.isConnected && !view.hasFocus) view.dispatch({ effects: setAway.of(null) });
        }, 0);
      },
    }),
    // On the whole box: the cells of a table keep their events from CodeMirror.
    ViewPlugin.define((view) => {
      const press = (event: MouseEvent) => {
        if (event.button !== 0 || !(isMac() ? event.metaKey : event.ctrlKey)) return;
        const link = event.target instanceof Element && event.target.closest("[data-url]");
        const url = link ? link.getAttribute("data-url") : null;
        if (!url) return;
        event.preventDefault();
        event.stopPropagation();
        openLink(url);
      };
      view.dom.addEventListener("mousedown", press, true);
      return { destroy: () => view.dom.removeEventListener("mousedown", press, true) };
    }),
    Prec.highest(
      keymap.of([
        { key: "Mod-b", run: toggleInline("**") },
        { key: "Mod-i", run: toggleInline("*") },
        { key: "Mod-e", run: toggleInline("`") },
        { key: "Mod-Shift-x", run: toggleInline("~~") },
        { key: "Enter", run: enter },
        { key: "Backspace", run: backspaceMark },
        { key: "Tab", run: indentItem, shift: outdentItem },
        { key: "ArrowDown", run: (view) => enterTable(view, 1) },
        { key: "ArrowUp", run: (view) => enterTable(view, -1) },
      ]),
    ),
  ];
}

/** Where the heading with this anchor starts, or null. */
export function headingAt(state: EditorState, slug: string, slugOf: (text: string) => string) {
  let found: number | null = null;
  syntaxTree(state).iterate({
    enter: ({ name, from, to }) => {
      if (found !== null) return false;
      if (!/Heading[1-6]$/.test(name)) return name === "Document";
      const text = state.sliceDoc(from, to).split("\n")[0] ?? "";
      if (slugOf(text.replace(/^#+\s*|\s+#+\s*$/g, "")) === slug) found = from;
      return false;
    },
  });
  return found;
}
