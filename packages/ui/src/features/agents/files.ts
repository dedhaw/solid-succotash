/**
 * Files an agent points at from its messages: an image to draw, a page to
 * preview (both come from the daemon's `/api/fs` routes,
 * docs/features/editor.md), and a file to open in an editor tab.
 */
import { api, DaemonError, daemonReady } from "../../lib/daemon";
import { fileRef, openFile, parseFileRef } from "../editor/open";
import { revealLine } from "../editor/reveal";
import { tabId } from "../editor/store";

/**
 * Shows a file in an editor tab, with the cursor at `position` when one is
 * given ("lib/auth.ts:42"). `root` and `path` as `locateFile` gives them.
 */
export function openInEditor(
  root: string,
  path: string,
  position?: { line: number; column?: number },
): void {
  openFile(root, path);
  if (!position) return;
  // The editor's own "go to line": it waits for a file that is still loading.
  const file = parseFileRef(fileRef(root, path));
  if (file) revealLine(tabId(file.root, file.path), position);
}

/** `GET /api/fs/image`: the bytes of an image file. */
export async function readImage(root: string, path: string): Promise<Blob> {
  const target = await daemonReady();
  const query = new URLSearchParams({ root, path });
  const response = await fetch(`${target.url}/api/fs/image?${query}`, {
    headers: target.token ? { Authorization: `Bearer ${target.token}` } : {},
  });
  if (!response.ok) throw new DaemonError(response.status, "internal", response.statusText);
  return response.blob();
}

/** `GET /api/fs/file`: a text file. */
export async function readText(root: string, path: string): Promise<string> {
  const file = await api<{ content: string }>("/api/fs/file", { query: { root, path } });
  return file.content;
}
