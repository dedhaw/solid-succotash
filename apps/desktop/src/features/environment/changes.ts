/**
 * Client for `/api/changes`: what is uncommitted in a worktree. The types
 * mirror `crates/protocol/src/changes.rs`; `docs/features/changes.md` has the
 * contract and when to refetch.
 */
import { api } from "../../lib/daemon";

export type ChangeStatus =
  "added" | "modified" | "deleted" | "renamed" | "untracked" | "conflicted";

export interface FileChange {
  /** Relative to the worktree, `/`-separated. An untracked nested repository ends in `/`. */
  path: string;
  /** Where a renamed file used to be; null for every other status. */
  old_path: string | null;
  status: ChangeStatus;
  /** Lines added and removed. Both 0 when `binary` is true. */
  added: number;
  removed: number;
  /** No line counts: a binary file, or an untracked one too large to read. */
  binary: boolean;
}

export interface Totals {
  files: number;
  added: number;
  removed: number;
}

export interface Changes {
  /** The worktree that was inspected, as git reports its path. */
  worktree: string;
  /** Sorted by path. */
  files: FileChange[];
  totals: Totals;
  /** More files changed than the daemon lists; `files` and `totals` cover the first ones. */
  truncated: boolean;
}

export interface FileDiff {
  path: string;
  /** Unified diff against HEAD (`a/`, `b/` prefixes, no colour). Empty when nothing changed. */
  diff: string;
  /** Git printed "Binary files differ" instead of hunks. */
  binary: boolean;
  /** The diff was cut (at the end of a line) at the daemon's size cap. */
  truncated: boolean;
}

/**
 * Every file in `worktree` that differs from HEAD: staged, unstaged and
 * untracked together. `worktree` is the absolute path of a worktree of a
 * registered repository; anything else rejects with a 404 `DaemonError`.
 */
export function listChanges(worktree: string, signal?: AbortSignal): Promise<Changes> {
  return api<Changes>("/api/changes", { query: { worktree }, signal });
}

/**
 * The unified diff of one changed file. Pass the `FileChange` itself (or its
 * `path` and `old_path`), so a rename is shown as a rename.
 */
export function fileDiff(
  worktree: string,
  file: Pick<FileChange, "path"> & Partial<Pick<FileChange, "old_path">>,
  signal?: AbortSignal,
): Promise<FileDiff> {
  return api<FileDiff>("/api/changes/diff", {
    query: { worktree, path: file.path, old_path: file.old_path },
    signal,
  });
}

/** The file's name and the folder it is in ("" at the top), as the Changes tab shows them. */
export function splitPath(path: string): { name: string; dir: string } {
  const trimmed = path.replace(/\/+$/, "");
  const cut = trimmed.lastIndexOf("/");
  return cut < 0
    ? { name: trimmed, dir: "" }
    : { name: trimmed.slice(cut + 1), dir: trimmed.slice(0, cut) };
}

/**
 * The status to mark each path in the file tree with: every changed file, and
 * every folder that contains one (marked "modified"). Keys are relative paths
 * without a trailing slash, as `/api/fs/tree` returns them.
 */
export function changeMarks(files: FileChange[]): Map<string, ChangeStatus> {
  const marks = new Map<string, ChangeStatus>();
  for (const file of files) {
    const path = file.path.replace(/\/+$/, "");
    const parts = path.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      marks.set(parts.slice(0, depth).join("/"), "modified");
    }
  }
  // Files last, so a file's own status wins over a folder mark of the same path.
  for (const file of files) marks.set(file.path.replace(/\/+$/, ""), file.status);
  return marks;
}
