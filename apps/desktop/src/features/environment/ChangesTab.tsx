/**
 * Environment > Changes: what is uncommitted in the worktree the focused tab
 * works in (`useTrayWorktree`), else in the selected workspace's current
 * one. One row per file; a row opens a short view of its diff, and "Review
 * changes" opens them all in a tab of the stage
 * (`features/editor/ReviewView.tsx`).
 */

import { useEffect, useState } from "react";
import { leaveTrayMenu } from "../../app/shell/leaveTrayMenu";
import { Loader } from "../../app/ui/Loader";
import { samePath, useWorkspace } from "../../app/workspace/store";
import { openReview } from "../editor/open";
import { type FileChange, fileDiff, splitPath } from "./changes";
import { useEnv, useTrayWorktree } from "./data";
import { type DiffLine, diffLines } from "./diff";
import { FileIcon } from "./FilesTab";
import { Fold, Tick, useLingering } from "./motion";

export { type DiffLine, diffLines, PEEK_LINES } from "./diff";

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
  const worktree = useTrayWorktree() ?? "";
  const changes = useEnv((state) => state.changes[worktree]);
  const files = changes?.files ?? NONE;
  const rows = useLingering(files, keyOf, worktree, changes !== undefined);
  // Open diffs, by worktree and path: kept while the workspace is elsewhere.
  const [peeks, setPeeks] = useState<Record<string, boolean>>({});
  const peekKey = (path: string) => `${worktree}\n${path}`;

  // The repository's own checkout is on the default branch: no branch to review.
  const isMain = useWorkspace((state) =>
    state.workspaces.some(
      (workspace) =>
        workspace.main &&
        (samePath(workspace.path, worktree) ||
          workspace.worktrees.some((each) => samePath(each.path, worktree))),
    ),
  );

  const count = files.length;
  // Once an agent commits nothing is uncommitted, and its work is on the branch.
  const branchOnly = count === 0 && changes !== undefined && worktree !== "" && !isMain;
  const added = changes?.totals?.added ?? files.reduce((sum, file) => sum + file.added, 0);
  const removed = changes?.totals?.removed ?? files.reduce((sum, file) => sum + file.removed, 0);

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
      <Fold className="env-review-fold" open={count > 0 || branchOnly}>
        <button
          type="button"
          className="env-review"
          onClick={() => {
            openReview(worktree, branchOnly ? "branch" : "head");
            leaveTrayMenu();
          }}
        >
          {branchOnly ? "Review branch" : "Review changes"}
        </button>
      </Fold>
    </>
  );
}
