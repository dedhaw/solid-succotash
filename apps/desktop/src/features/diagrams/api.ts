/**
 * Diagram files, through the daemon's `/api/fs` routes (see
 * `docs/features/editor.md`). The files may be on another machine, so nothing
 * here touches the local file system.
 */
import { api, DaemonError } from "../../lib/daemon";
import { DIAGRAMS_DIR, diagramPath, isDiagramFile } from "./names";

export interface DiagramEntry {
  /** File name, e.g. `checkout-flow.excalidraw`. */
  name: string;
  size: number;
}

export interface DiagramFile {
  content: string;
  size: number;
  modified_ms: number;
}

export interface DiagramStat {
  size: number;
  modified_ms: number;
}

interface TreeEntry {
  name: string;
  kind: "file" | "dir";
  size: number;
}

/** The diagrams in a worktree. A worktree with no `diagrams/` folder has none. */
export async function listDiagrams(root: string): Promise<DiagramEntry[]> {
  try {
    const listing = await api<{ entries: TreeEntry[] }>("/api/fs/tree", {
      // A team may gitignore its diagrams; they are still the user's files.
      query: { root, path: DIAGRAMS_DIR, show_ignored: true },
    });
    return listing.entries
      .filter((entry) => entry.kind === "file" && isDiagramFile(entry.name))
      .map(({ name, size }) => ({ name, size }));
  } catch (error) {
    if (error instanceof DaemonError && error.status === 404) return [];
    throw error;
  }
}

export function readDiagram(root: string, file: string): Promise<DiagramFile> {
  return api<DiagramFile>("/api/fs/file", { query: { root, path: diagramPath(file) } });
}

/**
 * Saves a diagram. With `expectedModifiedMs` the daemon refuses with a
 * `conflict` if the file changed on disk since then; without it the file is
 * overwritten.
 */
export function writeDiagram(
  root: string,
  file: string,
  content: string,
  expectedModifiedMs?: number,
): Promise<DiagramStat> {
  return api<DiagramStat>("/api/fs/file", {
    method: "PUT",
    body: { root, path: diagramPath(file), content, expected_modified_ms: expectedModifiedMs },
  });
}

/** Creates the file (and `diagrams/` if missing). Fails if the name is taken. */
export async function createDiagram(
  root: string,
  file: string,
  content: string,
): Promise<DiagramStat> {
  await api("/api/fs/create", {
    method: "POST",
    body: { root, path: diagramPath(file), kind: "file" },
  });
  return writeDiagram(root, file, content);
}

export async function renameDiagram(root: string, from: string, to: string): Promise<void> {
  await api("/api/fs/rename", {
    method: "POST",
    body: { root, from: diagramPath(from), to: diagramPath(to) },
  });
}

export async function deleteDiagram(root: string, file: string): Promise<void> {
  await api("/api/fs/file", { method: "DELETE", query: { root, path: diagramPath(file) } });
}

export function isConflict(error: unknown): boolean {
  return error instanceof DaemonError && error.code === "conflict";
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
