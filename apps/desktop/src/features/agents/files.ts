/**
 * Files an agent points at from its messages: an image to draw, a page to
 * preview. Both come from the daemon's `/api/fs` routes
 * (docs/features/editor.md).
 */
import { api, DaemonError, daemonReady } from "../../lib/daemon";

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
