/**
 * A shell command the person ran from the chat (`!git status`), in its
 * transcript: the command, how it ended, and what it printed, open from the
 * start. Not one of the agent's calls, so it never folds with them.
 */
import { memo, useState } from "react";
import { CopyButton } from "./Copy";
import type { ShellItem } from "./chat";
import { Chevron, Output, rowClass } from "./ToolRows";

/** How it ended, where that is worth a word. Null while it runs and when it went well. */
function shellEnd(item: ShellItem): string | null {
  if (item.status === "stopped") return "stopped";
  if (item.exit_code) return `exit code ${item.exit_code}`;
  if (item.status === "failed") return "failed";
  return item.status === "done" && !item.output?.trim() ? "no output" : null;
}

export const ShellRow = memo(function ShellRow({
  item,
  fresh,
  onStop,
}: {
  item: ShellItem;
  fresh: boolean;
  /** Ends a command that runs. */
  onStop?: ((id: string) => void) | undefined;
}) {
  const [open, setOpen] = useState(true);
  const running = item.status === "running";
  const lines = item.command.split("\n");
  const output = item.output?.trim() ? item.output : null;
  const opens = output !== null || lines.length > 1;
  const end = shellEnd(item);
  const what = (
    <span className="ag-what">
      <span className="ag-shell-mark">!</span>
      {lines[0]}
      {lines.length > 1 ? " …" : ""}
    </span>
  );
  const title = `You ran this in ${item.cwd}`;
  return (
    <>
      <div
        className={rowClass("ag-tool ag-shell", fresh, running && "ag-live")}
        data-status={item.status}
      >
        <span className="ag-dot" />
        {opens ? (
          <button
            type="button"
            className="ag-more ag-opens"
            title={title}
            aria-expanded={open}
            onClick={() => setOpen((was) => !was)}
          >
            {what}
            <Chevron />
          </button>
        ) : (
          <span className="ag-opens" title={title}>
            {what}
          </span>
        )}
        {item.main_worktree ? (
          <span className="ag-note" title="This workspace had no worktree of its own yet">
            in the main worktree
          </span>
        ) : null}
        {end ? <span className="ag-note">{end}</span> : null}
        {running && onStop ? (
          <button
            type="button"
            className="ag-retry"
            aria-label={`Stop ${lines[0]}`}
            title="Stop the command and everything it started"
            onClick={() => onStop(item.id)}
          >
            Stop
          </button>
        ) : null}
      </div>
      {open && lines.length > 1 ? (
        <div className="ag-msg ag-cmd">
          <pre className="ag-cmd-text">{item.command}</pre>
          <CopyButton text={item.command} what="command" className="ag-cmd-copy" />
        </div>
      ) : null}
      {open && output !== null ? <Output text={output} depth={0} peek={false} /> : null}
    </>
  );
});
