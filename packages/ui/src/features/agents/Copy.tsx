/**
 * A small "Copy" button for the transcript: a code block, a message, a
 * command. It says "Copied" for a moment after it worked.
 *
 *     <CopyButton text={block.text} what="code" />
 */
import { useEffect, useRef, useState } from "react";

/** How long the button says "Copied". */
const SAID_MS = 1500;

export interface CopyButtonProps {
  /** What goes on the clipboard. */
  text: string;
  /** What that is, for screen readers: "Copy code", "Copy message". */
  what: string;
  className?: string;
}

export function CopyButton({ text, what, className }: CopyButtonProps) {
  const [said, setSaid] = useState<"copied" | "failed" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    let ok = true;
    try {
      // Not there in a page that is not served safely (a phone on the relay, say).
      if (!navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(text);
    } catch {
      ok = false;
    }
    setSaid(ok ? "copied" : "failed");
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaid(null), SAID_MS);
  };

  // The word on the button is drawn by agent.css from `data-said`, so the
  // text of a row is the message alone, whatever buttons it has.
  return (
    <button
      type="button"
      className={className ? `ag-copy ${className}` : "ag-copy"}
      data-said={said ?? undefined}
      aria-label={`Copy ${what}`}
      onClick={() => void copy()}
    >
      {/* Said to a screen reader when it happened. */}
      <span className="ag-copy-said" role="status">
        {said === "copied" ? "Copied" : said === "failed" ? "Could not copy" : null}
      </span>
    </button>
  );
}
