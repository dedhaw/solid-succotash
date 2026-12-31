/** A markdown file: the formatting bar, and the text rendered or as source. */
import { EditorView } from "@codemirror/view";
import { useCallback, useMemo, useState } from "react";
import { CodeEditor, type CodeEditorProps } from "../CodeEditor";
import { openFile, openFileAt } from "../open";
import { type Format, formatAt } from "./commands";
import { destination, slugOf } from "./links";
import { MarkdownBar, type MarkdownMode } from "./MarkdownBar";
import { headingAt, markdownPreview } from "./preview";
import { activeCell } from "./tableWidget";
import "./markdown.css";

/** The view last chosen, for the next markdown file that is opened. */
const MODE_KEY = "editor.markdownMode";

function rememberedMode(): MarkdownMode {
  try {
    return localStorage.getItem(MODE_KEY) === "source" ? "source" : "rendered";
  } catch {
    return "rendered";
  }
}

/** `.mdx` is code as much as text: it opens in the code editor. */
export const isMarkdown = (path: string) => /[^/]\.(?:md|markdown)$/i.test(path);

export function MarkdownEditor({
  root,
  ...props
}: Omit<CodeEditorProps, "extension" | "onView"> & { root: string }) {
  const { path } = props;
  const [mode, setMode] = useState(rememberedMode);
  const [view, setView] = useState<EditorView | null>(null);
  const [format, setFormat] = useState<Format | null>(null);
  const [inTable, setInTable] = useState(false);

  const onView = useCallback((next: EditorView | null) => {
    setView(next);
    if (!next) return;
    const now = formatAt(next.state);
    // The same object while nothing on the bar changed: no render per keystroke.
    setFormat((old) => (JSON.stringify(old) === JSON.stringify(now) ? old : now));
    setInTable(next.state.field(activeCell, false) != null);
  }, []);

  const preview = useMemo(() => {
    let current: EditorView | null = null;
    const openLink = (target: string) => {
      const to = destination(target, root, path);
      if (to?.kind === "web") {
        window.dispatchEvent(new CustomEvent("workspace:open-url", { detail: { url: to.url } }));
      } else if (to?.kind === "file") {
        if (to.outside) openFileAt(to.path);
        else openFile(root, to.path);
      } else if (to && current) {
        const at = headingAt(current.state, to.slug, slugOf);
        if (at === null) return;
        current.dispatch({
          selection: { anchor: at },
          effects: EditorView.scrollIntoView(at, { y: "start" }),
        });
      }
    };
    return [
      markdownPreview(openLink),
      EditorView.updateListener.of((update) => {
        current = update.view;
      }),
    ];
  }, [root, path]);

  const choose = (next: MarkdownMode) => {
    setMode(next);
    try {
      localStorage.setItem(MODE_KEY, next);
    } catch {
      // No storage: the choice lasts as long as this tab.
    }
  };

  return (
    <div className="md-editor">
      <MarkdownBar view={view} format={format} inTable={inTable} mode={mode} onMode={choose} />
      <div className="md-page">
        <CodeEditor
          {...props}
          extension={mode === "rendered" ? preview : undefined}
          onView={onView}
        />
      </div>
    </div>
  );
}
