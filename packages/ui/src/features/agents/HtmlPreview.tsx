/**
 * A whole HTML page an agent wrote (a fenced `html` block, an `.html` file),
 * shown as a page without trusting it.
 *
 * The page goes into an `<iframe sandbox>` through `srcdoc`. The empty
 * `sandbox` gives it an origin of its own that matches nothing, and switches
 * off scripts, forms, pop-ups and navigating the app. So the page cannot
 * reach this app, the daemon's API or the desktop shell's commands. A
 * content policy written into the page says the same again and lets it load
 * only pictures, styles and fonts. Scripts stay off: the page is for reading.
 */
import { useEffect, useState } from "react";
import { openFile } from "../editor/open";
import { useOffered } from "../offered";
import { readText } from "./files";

/**
 * What the page may load. No `script-src`, `connect-src` or `frame-src`:
 * `default-src 'none'` refuses them.
 */
export const FRAME_POLICY = [
  "default-src 'none'",
  "img-src https: http: data:",
  "media-src https: data:",
  "style-src 'unsafe-inline' https:",
  "font-src https: data:",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/** Larger pages are shown as source only. */
const MAX_PREVIEW_CHARS = 2_000_000;

/**
 * The page as the frame gets it: the policy first, and a base that sends
 * every link to a new window, which the sandbox refuses. So links do nothing.
 */
export function framed(html: string): string {
  const head = `<meta http-equiv="Content-Security-Policy" content="${FRAME_POLICY}"><base target="_blank">`;
  // After the doctype, so the page keeps its rendering mode.
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0] ?? "";
  return `${doctype}${head}${html.slice(doctype.length)}`;
}

/** True for markup that is a page of its own, not a snippet to read. */
export function isWholePage(html: string): boolean {
  return /<!doctype html|<html[\s>]|<body[\s>]|<style[\s>]/i.test(html);
}

export interface HtmlPreviewProps {
  html: string;
  /** What the page is: a file's name, or "HTML". */
  label: string;
  /** The view it starts on. Default: the page if it is one, else its source. */
  start?: "page" | "source";
  /** Opens the file the page came from in an editor tab. */
  onEdit?: () => void;
  onClose?: () => void;
}

export function HtmlPreview({ html, label, start, onEdit, onClose }: HtmlPreviewProps) {
  const tooLarge = html.length > MAX_PREVIEW_CHARS;
  const [view, setView] = useState<"page" | "source">(
    start ?? (isWholePage(html) ? "page" : "source"),
  );
  const shown = tooLarge ? "source" : view;
  return (
    <div className="ag-html" data-tray-whole="">
      <div className="ag-html-bar">
        <span className="ag-html-name" title={label}>
          {label}
        </span>
        <fieldset className="ag-html-views">
          <legend className="sr-only">View</legend>
          <button
            type="button"
            className="ag-html-btn"
            aria-pressed={shown === "page"}
            disabled={tooLarge}
            onClick={() => setView("page")}
          >
            Preview
          </button>
          <button
            type="button"
            className="ag-html-btn"
            aria-pressed={shown === "source"}
            onClick={() => setView("source")}
          >
            Source
          </button>
        </fieldset>
        {onEdit ? (
          <button type="button" className="ag-html-btn" onClick={onEdit}>
            Open file
          </button>
        ) : null}
        {onClose ? (
          <button
            type="button"
            className="ag-html-btn"
            aria-label="Close preview"
            onClick={onClose}
          >
            ×
          </button>
        ) : null}
      </div>
      {shown === "page" ? (
        <iframe
          className="ag-html-frame"
          title={label}
          // Empty on purpose: every restriction on. Never add allow-same-origin or allow-scripts.
          sandbox=""
          referrerPolicy="no-referrer"
          srcDoc={framed(html)}
        />
      ) : (
        <pre className="ag-pre ag-html-source">
          <code>{html}</code>
        </pre>
      )}
    </div>
  );
}

/** The preview of an `.html` file on this machine, read through the daemon. */
export function FilePreview({
  root,
  path,
  onClose,
}: {
  root: string;
  path: string;
  onClose: () => void;
}) {
  const editor = useOffered("editor");
  const [state, setState] = useState<{ html: string } | { error: string } | null>(null);
  useEffect(() => {
    let live = true;
    setState(null);
    readText(root, path).then(
      (html) => live && setState({ html }),
      (error: unknown) =>
        live &&
        setState({ error: error instanceof Error ? error.message : "The file could not be read." }),
    );
    return () => {
      live = false;
    };
  }, [root, path]);

  if (state === null)
    return (
      <div className="ag-html ag-html-note" data-tray-whole="">
        Opening {path}…
      </div>
    );
  if ("error" in state) {
    return (
      <div className="ag-html ag-html-note" data-tray-whole="" role="alert">
        <span>{state.error}</span>
        <button type="button" className="ag-html-btn" aria-label="Close preview" onClick={onClose}>
          ×
        </button>
      </div>
    );
  }
  return (
    <HtmlPreview
      html={state.html}
      label={path}
      start="page"
      onEdit={editor ? () => openFile(root, path) : undefined}
      onClose={onClose}
    />
  );
}
