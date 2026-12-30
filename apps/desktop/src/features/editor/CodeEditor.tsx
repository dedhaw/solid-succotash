import { indentWithTab } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { useEffect, useRef } from "react";
import { languageFor } from "./language";
import { workspaceTheme } from "./theme";

export interface CodeEditorProps {
  /** Used to pick the language and to label the editor for screen readers. */
  path: string;
  /**
   * The text to start with. Read once: to replace the text from outside,
   * remount the component with a new `key`.
   */
  initialValue: string;
  /** Called with the whole text, `\n` line endings, after every edit. */
  onChange: (value: string) => void;
}

/**
 * A thin wrapper around CodeMirror. Everything the rest of the feature knows
 * about the editor goes through these props, so tests can swap it out.
 */
export function CodeEditor({ path, initialValue, onChange }: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const changed = useRef(onChange);
  useEffect(() => {
    changed.current = onChange;
  }, [onChange]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount-only; the parent remounts with a new key to load different text.
  useEffect(() => {
    const parent = host.current;
    if (!parent) return;
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: initialValue,
        extensions: [
          basicSetup,
          keymap.of([indentWithTab]),
          languageFor(path),
          workspaceTheme,
          EditorView.contentAttributes.of({ "aria-label": `Contents of ${path}` }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) changed.current(update.state.doc.toString());
          }),
        ],
      }),
    });
    // The panel and inactive tabs are hidden with `hidden`, which gives the
    // editor no size; measure again when it gets one back.
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => view.requestMeasure());
    observer?.observe(parent);
    return () => {
      observer?.disconnect();
      view.destroy();
    };
  }, []);

  return <div ref={host} className="code-editor" />;
}
