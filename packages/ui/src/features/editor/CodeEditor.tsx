import { acceptCompletion } from "@codemirror/autocomplete";
import { indentWithTab } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import {
  Annotation,
  Compartment,
  EditorState,
  type Extension,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  gutterLineClass,
  keymap,
} from "@codemirror/view";
import { basicSetup } from "codemirror";
import { useEffect, useRef, useState } from "react";
import { focusForTyping } from "../../lib/touch";
import { completionPreview, ghostTheme } from "./ghost";
import { languageByName, languageFor } from "./language";
import type { LineMark } from "./marks";
import { attachView } from "./reveal";
import { workspaceTheme } from "./theme";

export interface CodeEditorProps {
  /** Used to pick the language and to label the editor for screen readers. */
  path: string;
  /**
   * The language, as a key of `language.ts`, or null for plain text. Given, it
   * is used instead of the path's, and the highlighting follows it when it
   * changes: for text with no file name, whose language is guessed.
   */
  language?: string | null;
  /**
   * The text to start with. Read once. To replace the text from outside,
   * either remount the component with a new `key`, or pass `value` and bump
   * `revision`.
   */
  initialValue: string;
  /** Called with the whole text, `\n` line endings, after every edit by the user. */
  onChange: (value: string) => void;
  /**
   * With `value`: when this number changes, the text becomes `value` in
   * place, keeping the scroll position, the selection where it can, and the
   * undo history. The lines that changed flash.
   */
  revision?: number;
  value?: string;
  /** Lines that differ from the last commit, by line number from 1. */
  marks?: ReadonlyMap<number, LineMark> | null;
  /** False while the editor is mounted but not on screen. It measures again when shown. */
  visible?: boolean;
  /** Takes the keyboard when it becomes visible, if nothing else has it. */
  takeFocus?: boolean;
  /**
   * The open file this editor shows (the store's `tabId`). With it "Go to
   * line" can move this editor's cursor: see `reveal.ts`.
   */
  docId?: string;
  /**
   * Shows the text another way (the markdown view), with a language of its
   * own instead of the path's. It can come and go while the editor stays.
   */
  extension?: Extension;
  /**
   * More for the editor to do with the text, which can come and go while the
   * editor stays: the file's language server (`features/lsp`).
   */
  support?: Extension | null;
  /** Called with the editor when it is there, after everything that happens in it, and with null when it goes. */
  onView?: (view: EditorView | null) => void;
}

/** How long the wash on freshly written lines lasts (editor.css: `ed-flash`). */
const FLASH_MS = 1900;

/** Marks a change that came from outside (the disk), not from the user. */
const external = Annotation.define<boolean>();

class MarkMarker extends GutterMarker {
  constructor(readonly kind: LineMark) {
    super();
    this.elementClass = `ed-mark-${kind}`;
  }
  override eq(other: GutterMarker): boolean {
    return other instanceof MarkMarker && other.kind === this.kind;
  }
}

const markers: Record<LineMark, MarkMarker> = { a: new MarkMarker("a"), m: new MarkMarker("m") };

const setMarks = StateEffect.define<ReadonlyMap<number, LineMark> | null>();

/** The change bars in the gutter. They move with the text as it is edited. */
const marksField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(value, transaction) {
    let next = value.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (!effect.is(setMarks)) continue;
      const builder = new RangeSetBuilder<GutterMarker>();
      const lines = transaction.state.doc.lines;
      for (const [number, kind] of [...(effect.value ?? [])].sort((a, b) => a[0] - b[0])) {
        if (number < 1 || number > lines) continue;
        const from = transaction.state.doc.line(number).from;
        builder.add(from, from, markers[kind]);
      }
      next = builder.finish();
    }
    return next;
  },
  provide: (field) => gutterLineClass.from(field),
});

const setFlash = StateEffect.define<{ from: number; to: number } | null>();
const flashLine = Decoration.line({ class: "ed-flash" });

/** The lines something else just wrote: an accent wash that fades. */
const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    let next = value.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (!effect.is(setFlash)) continue;
      if (!effect.value) {
        next = Decoration.none;
        continue;
      }
      const { doc } = transaction.state;
      const builder = new RangeSetBuilder<Decoration>();
      const last = doc.lineAt(Math.min(effect.value.to, doc.length)).number;
      for (let line = doc.lineAt(effect.value.from).number; line <= last; line += 1) {
        const from = doc.line(line).from;
        builder.add(from, from, flashLine);
      }
      next = builder.finish();
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/**
 * A thin wrapper around CodeMirror. Everything the rest of the feature knows
 * about the editor goes through these props, so tests can swap it out.
 */
export function CodeEditor({
  path,
  language,
  initialValue,
  onChange,
  revision,
  value,
  marks,
  visible = true,
  takeFocus = false,
  docId,
  extension,
  support,
  onView,
}: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const changed = useRef(onChange);
  useEffect(() => {
    changed.current = onChange;
  }, [onChange]);
  const watching = useRef(onView);
  useEffect(() => {
    watching.current = onView;
  }, [onView]);
  const syntax = () =>
    extension ?? (language === undefined ? languageFor(path) : languageByName(language));
  const [languageSlot] = useState(() => new Compartment());
  const [supportSlot] = useState(() => new Compartment());

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount-only; the text is replaced through `revision` or a new key.
  useEffect(() => {
    const parent = host.current;
    if (!parent) return;
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: initialValue,
        extensions: [
          basicSetup,
          // Tab takes the completion that is offered, as Enter does; with
          // none on screen it indents.
          keymap.of([{ key: "Tab", run: acceptCompletion }, indentWithTab]),
          EditorState.tabSize.of(2),
          indentUnit.of("  "),
          languageSlot.of(syntax()),
          supportSlot.of(support ?? []),
          workspaceTheme,
          completionPreview,
          ghostTheme,
          marksField,
          flashField,
          EditorView.contentAttributes.of({ "aria-label": `Contents of ${path}` }),
          EditorView.updateListener.of((update) => {
            watching.current?.(update.view);
            if (!update.docChanged) return;
            if (update.transactions.every((transaction) => transaction.annotation(external))) {
              return;
            }
            changed.current(update.state.doc.toString());
          }),
        ],
      }),
    });
    editor.current = view;
    watching.current?.(view);
    const detach = docId ? attachView(docId, view) : null;
    // A split being dragged, a pane gliding to its place, the tray opening:
    // the editor's box changes without the window resizing. Measure again.
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => view.requestMeasure());
    observer?.observe(parent);
    return () => {
      observer?.disconnect();
      detach?.();
      editor.current = null;
      watching.current?.(null);
      view.destroy();
    };
  }, []);

  // The guess at the language changed, or how the text is shown.
  const shown = useRef({ language, extension });
  // biome-ignore lint/correctness/useExhaustiveDependencies: `syntax` is made from what is listed.
  useEffect(() => {
    if (language === shown.current.language && extension === shown.current.extension) return;
    shown.current = { language, extension };
    editor.current?.dispatch({ effects: languageSlot.reconfigure(syntax()) });
  }, [language, extension, path, languageSlot]);

  const supported = useRef(support);
  useEffect(() => {
    if (support === supported.current) return;
    supported.current = support;
    editor.current?.dispatch({ effects: supportSlot.reconfigure(support ?? []) });
  }, [support, supportSlot]);

  // The text was replaced from disk.
  const shownRevision = useRef(revision);
  useEffect(() => {
    const view = editor.current;
    if (!view || revision === shownRevision.current) return;
    shownRevision.current = revision;
    if (value === undefined) return;
    const before = view.state.doc.toString();
    if (before === value) return;
    let start = 0;
    const shortest = Math.min(before.length, value.length);
    while (start < shortest && before.charCodeAt(start) === value.charCodeAt(start)) start += 1;
    let end = 0;
    while (
      end < shortest - start &&
      before.charCodeAt(before.length - 1 - end) === value.charCodeAt(value.length - 1 - end)
    ) {
      end += 1;
    }
    const insert = value.slice(start, value.length - end);
    const flash = { from: start, to: start + insert.length };
    view.dispatch({
      changes: { from: start, to: before.length - end, insert },
      annotations: external.of(true),
      effects: [
        setFlash.of(flash),
        // Bring the change into view unless the person is typing here.
        ...(view.hasFocus ? [] : [EditorView.scrollIntoView(flash.from, { y: "center" })]),
      ],
    });
    const timer = setTimeout(() => {
      if (editor.current === view) view.dispatch({ effects: setFlash.of(null) });
    }, FLASH_MS);
    return () => clearTimeout(timer);
  }, [revision, value]);

  useEffect(() => {
    editor.current?.dispatch({ effects: setMarks.of(marks ?? null) });
  }, [marks]);

  // A hidden tab view keeps its size, but the fonts or the pane may have
  // changed while it was away.
  useEffect(() => {
    const view = editor.current;
    if (!view || !visible) return;
    view.requestMeasure();
    const idle = !document.activeElement || document.activeElement === document.body;
    if (takeFocus && idle) focusForTyping(view);
  }, [visible, takeFocus]);

  return <div ref={host} className="code-editor" />;
}
