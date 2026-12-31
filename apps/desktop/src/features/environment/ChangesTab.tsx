/**
 * Environment > Changes: what is uncommitted in the selected workspace. One
 * row per file; a row opens a short view of its diff, and "Review changes"
 * opens them all.
 */
import { useEffect, useState } from "react";
import { Loader } from "../../app/ui/Loader";
import { useSelectedWorkspace } from "../../app/workspace/store";
import { type FileChange, fileDiff, splitPath } from "./changes";
import { useEnv } from "./data";
import { FileIcon } from "./FilesTab";
import { Fold, Tick, useLingering } from "./motion";

/** Lines of a diff shown in the tray before "more". */
export const PEEK_LINES = 60;

export interface DiffLine {
  sign: "+" | "-" | " " | "@";
  text: string;
}

/**
 * The lines of a unified diff worth showing in a narrow column: the hunks,
 * without git's file header. `more` counts the lines left out past `limit`.
 */
export function diffLines(diff: string, limit = PEEK_LINES): { lines: DiffLine[]; more: number } {
  const all: DiffLine[] = [];
  let inHunk = false;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("@@")) {
      inHunk = true;
      // "@@ -1,4 +1,6 @@ fn main()" → the place, without the markers.
      all.push({ sign: "@", text: raw.replace(/^@@\s*(.*?)\s*@@\s?/, "$1  ").trimEnd() });
    } else if (raw.startsWith("diff --git")) {
      inHunk = false;
    } else if (inHunk && raw.startsWith("+")) {
      all.push({ sign: "+", text: raw.slice(1) });
    } else if (inHunk && raw.startsWith("-")) {
      all.push({ sign: "-", text: raw.slice(1) });
    } else if (inHunk && raw.startsWith(" ")) {
      all.push({ sign: " ", text: raw.slice(1) });
    }
    // Anything else is a header line or "\ No newline at end of file".
  }
  return { lines: all.slice(0, limit), more: Math.max(0, all.length - limit) };
}

type Peeked =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; lines: DiffLine[]; more: number; binary: boolean; truncated: boolean };

/** A file's diff, asked for while `open` and again when its counts change. */
function Peek({
  worktree,
  file,
  open,
  live,
}: {
  worktree: string;
  file: FileChange;
  open: boolean;
  /** The tab is on screen: worth asking the daemon. */
  live: boolean;
}) {
  const [peek, setPeek] = useState<Peeked>({ state: "loading" });
  const { path, old_path: oldPath, added, removed, status } = file;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the counts and status say the diff changed.
  useEffect(() => {
    if (!open || !live) return;
    const abort = new AbortController();
    fileDiff(worktree, { path, old_path: oldPath }, abort.signal).then(
      (answer) => {
        if (abort.signal.aborted) return;
        const text = typeof answer?.diff === "string" ? answer.diff : "";
        setPeek({
          state: "ready",
          ...diffLines(text),
          binary: answer?.binary === true,
          truncated: answer?.truncated === true,
        });
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        setPeek({
          state: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );
    return () => abort.abort();
  }, [open, live, worktree, path, oldPath, added, removed, status]);

  let body = null;
  if (peek.state === "error") {
    body = <div className="env-line">{peek.message}</div>;
  } else if (peek.state === "ready") {
    if (peek.binary) body = <div className="env-line">Binary file</div>;
    else if (peek.lines.length === 0) body = <div className="env-line">No text changes</div>;
    else
      body = (
        <>
          {peek.lines.map((line, index) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity; the list is replaced whole.
              key={index}
              className={`env-line${line.sign === "+" ? " is-add" : line.sign === "-" ? " is-del" : line.sign === "@" ? " is-hunk" : ""}`}
            >
              {line.sign === "@" ? line.text : `${line.sign} ${line.text}`}
            </div>
          ))}
          {peek.more > 0 || peek.truncated ? (
            <div className="env-line is-hunk">
              {peek.more > 0 ? `${peek.more} more lines` : "More not shown"}
            </div>
          ) : null}
        </>
      );
  }

  return (
    <Fold className="env-peek" open={open && peek.state !== "loading"}>
      {/* biome-ignore lint/a11y/useSemanticElements: a scrolling block of diff lines, not a form group. */}
      <div className="env-peek-box" role="group" aria-label={`Diff of ${path}`}>
        <div className="env-peek-lines">{body}</div>
      </div>
    </Fold>
  );
}

const keyOf = (file: FileChange) => file.path;
const NONE: FileChange[] = [];

export function ChangesTab({ active }: { active: boolean }) {
  const workspace = useSelectedWorkspace();
  const worktree = workspace?.path ?? "";
  const changes = useEnv((state) => state.changes[worktree]);
  const files = changes?.files ?? NONE;
  const rows = useLingering(files, keyOf, worktree, changes !== undefined);
  // Open diffs, by worktree and path: kept while the workspace is elsewhere.
  const [peeks, setPeeks] = useState<Record<string, boolean>>({});
  const peekKey = (path: string) => `${worktree}\n${path}`;

  const count = files.length;
  const added = changes?.totals?.added ?? files.reduce((sum, file) => sum + file.added, 0);
  const removed = changes?.totals?.removed ?? files.reduce((sum, file) => sum + file.removed, 0);
  const allOpen = count > 0 && files.every((file) => peeks[peekKey(file.path)]);

  const reviewAll = () => {
    setPeeks((all) => {
      const next = { ...all };
      for (const file of files) next[peekKey(file.path)] = !allOpen;
      return next;
    });
  };

  return (
    <>
      <Fold className="env-total" open={count > 0}>
        <div className="env-total-row">
          <span>
            {count}
            {changes?.truncated ? "+" : ""} {count === 1 ? "file changed" : "files changed"}
          </span>
          <span className="env-counts">
            <Tick className="env-add" scope={worktree}>{`+${added}`}</Tick>{" "}
            <Tick className="env-del" scope={worktree}>{`\u2212${removed}`}</Tick>
          </span>
        </div>
      </Fold>
      {count === 0 ? (
        <div className="env-none">
          {changes || !worktree ? "No changes" : <Loader size="inline" label="Loading changes…" />}
        </div>
      ) : null}
      <div className="env-crows" key={worktree}>
        {rows.map(({ item: file, gone, fresh }) => {
          const { name, dir } = splitPath(file.path);
          const isOpen = !gone && peeks[peekKey(file.path)] === true;
          return (
            <Fold key={file.path} className="env-cwrap" open={!gone} appear={fresh}>
              <button
                type="button"
                className={`env-crow${file.status === "deleted" ? " is-deleted" : ""}`}
                title={file.old_path ? `${file.old_path} → ${file.path}` : file.path}
                aria-expanded={isOpen}
                onClick={() =>
                  setPeeks((all) => ({ ...all, [peekKey(file.path)]: !all[peekKey(file.path)] }))
                }
              >
                <FileIcon path={file.path} />
                <span className="env-crow-text">
                  <span className="env-crow-name">{name}</span>
                  <span className="env-crow-dir">{dir}</span>
                </span>
                {file.binary ? (
                  <span className="env-counts env-binary">binary</span>
                ) : (
                  <span className="env-counts">
                    <Tick className="env-add">{`+${file.added}`}</Tick>{" "}
                    <Tick className="env-del">{`\u2212${file.removed}`}</Tick>
                  </span>
                )}
              </button>
              <Peek worktree={worktree} file={file} open={isOpen} live={active} />
            </Fold>
          );
        })}
      </div>
      <Fold className="env-review-fold" open={count > 0}>
        <button type="button" className="env-review" aria-pressed={allOpen} onClick={reviewAll}>
          Review changes
        </button>
      </Fold>
    </>
  );
}
