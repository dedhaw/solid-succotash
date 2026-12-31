/**
 * Client for the daemon's `/api/fs` routes. The types mirror
 * `crates/protocol/src/fs.rs`.
 */
import { api } from "../../lib/daemon";

export type EntryKind = "file" | "dir";

export interface Entry {
  name: string;
  /** Relative to the root, `/`-separated. */
  path: string;
  kind: EntryKind;
  size: number;
  symlink: boolean;
}

export interface Listing {
  path: string;
  entries: Entry[];
  truncated: boolean;
}

export interface FileContent {
  path: string;
  content: string;
  size: number;
  modified_ms: number;
}

export interface FileStat {
  path: string;
  size: number;
  modified_ms: number;
}

export function listDir(root: string, path: string, showIgnored = false): Promise<Listing> {
  return api<Listing>("/api/fs/tree", {
    query: { root, path, show_ignored: showIgnored || undefined },
  });
}

/** `GET /api/fs/files`: every file under the root that git does not ignore. */
export interface FileList {
  /** Relative to the root, `/`-separated, in path order. */
  files: string[];
  /** True when the root holds more files than the daemon returns (50,000). */
  truncated: boolean;
}

export function listFiles(root: string, signal?: AbortSignal): Promise<FileList> {
  return api<FileList>("/api/fs/files", { query: { root }, signal });
}

export function readFile(root: string, path: string): Promise<FileContent> {
  return api<FileContent>("/api/fs/file", { query: { root, path } });
}

/**
 * Saves a file. With `expectedModifiedMs` the daemon refuses (a `DaemonError`
 * with code `conflict`) if the file changed on disk since that time.
 */
export function writeFile(
  root: string,
  path: string,
  content: string,
  expectedModifiedMs?: number,
): Promise<FileStat> {
  return api<FileStat>("/api/fs/file", {
    method: "PUT",
    body: { root, path, content, expected_modified_ms: expectedModifiedMs },
  });
}

export function createEntry(root: string, path: string, kind: EntryKind): Promise<Entry> {
  return api<Entry>("/api/fs/create", { method: "POST", body: { root, path, kind } });
}

/**
 * Adds a file to the worktree, its bytes as they are. When the name is taken
 * the daemon refuses (a `DaemonError` with code `exists`) unless `replace`.
 */
export function addFile(root: string, path: string, file: File, replace = false) {
  return api<FileStat>("/api/fs/add", {
    method: "POST",
    query: { root, path, replace: replace || undefined },
    body: file,
  });
}

/**
 * Splits an absolute path into the `(root, path)` pair the daemon wants. A
 * file inside the active worktree is addressed relative to it; any other file
 * is addressed relative to its own folder.
 */
export function locate(absolute: string, worktree: string | null): { root: string; path: string } {
  const base = worktree?.replace(/\/+$/, "");
  if (base && absolute.startsWith(`${base}/`)) {
    return { root: base, path: absolute.slice(base.length + 1) };
  }
  const cut = absolute.lastIndexOf("/");
  return { root: absolute.slice(0, cut) || "/", path: absolute.slice(cut + 1) };
}

/**
 * The unified diff of one file against HEAD (`/api/changes`, see
 * docs/features/changes.md). Rejects when `root` is not a worktree of a
 * registered repository.
 */
export function fileDiff(root: string, path: string): Promise<{ diff: string; binary: boolean }> {
  return api<{ diff: string; binary: boolean }>("/api/changes/diff", {
    query: { worktree: root, path },
  });
}
