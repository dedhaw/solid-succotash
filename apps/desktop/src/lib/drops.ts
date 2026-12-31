/**
 * Files dropped or pasted into the app, for the places that take a file as a
 * path: a terminal, and a message to an agent.
 *
 * The app may be on another machine than the daemon (a phone, a second
 * laptop), and a web page is never told where a dropped file lives anyway. So
 * the bytes go to the daemon, which keeps the file and answers with its path
 * there. See `POST /api/fs/drop` in docs/features/editor.md.
 */
import { DaemonError, daemonReady, request } from "./daemon";

export interface Dropped {
  /** Absolute path of the file on the daemon's machine. */
  path: string;
  name: string;
  size: number;
}

/** The daemon's limit; checked here first to save sending a file it will refuse. */
export const MAX_DROP_BYTES = 25 * 1024 * 1024;

/** True if what is being dragged, or was pasted, includes files. */
export function hasFiles(transfer: DataTransfer | null): boolean {
  if (!transfer) return false;
  // While a drag is over the page only the types are known, not the files.
  return Array.from(transfer.types ?? []).includes("Files") || (transfer.files?.length ?? 0) > 0;
}

/** The files of a drop or a paste. Dropped folders are left out: they have no bytes. */
export function filesOf(transfer: DataTransfer | null): File[] {
  if (!transfer) return [];
  const items = Array.from(transfer.items ?? []);
  const folders = new Set<number>();
  items
    .filter((item) => item.kind === "file")
    .forEach((item, index) => {
      if (item.webkitGetAsEntry?.()?.isDirectory) folders.add(index);
    });
  return Array.from(transfer.files ?? []).filter((_, index) => !folders.has(index));
}

/**
 * A pasted picture has no name of its own: browsers call every one of them
 * "image.png". The time tells them apart when several are in one prompt.
 */
function nameOf(file: File): string {
  if (file.name && file.name !== "image.png") return file.name;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const extension = file.type.startsWith("image/") ? file.type.slice(6).replace("jpeg", "jpg") : "";
  return `pasted-${stamp}.${/^[a-z0-9]+$/.test(extension) ? extension : "png"}`;
}

/** Sends one file to the daemon to keep, and returns where it is there. */
export async function keepFile(file: File): Promise<Dropped> {
  if (file.size > MAX_DROP_BYTES) {
    throw new Error(`${file.name || "The file"} is too large: the limit is 25 MB`);
  }
  const target = await daemonReady();
  const headers: Record<string, string> = {
    "Content-Type": file.type || "application/octet-stream",
  };
  if (target.token) headers.Authorization = `Bearer ${target.token}`;
  const response = await request(
    `${target.url}/api/fs/drop?name=${encodeURIComponent(nameOf(file))}`,
    { method: "POST", headers, body: file },
  );
  const data = (await response.json().catch(() => undefined)) as
    | (Dropped & { code?: string; message?: string })
    | undefined;
  if (!response.ok || !data) {
    throw new DaemonError(
      response.status,
      data?.code ?? "internal",
      data?.message ?? response.statusText,
    );
  }
  return data;
}

/** Sends every file, in order. Fails as a whole if one cannot be kept. */
export function keepFiles(files: File[]): Promise<Dropped[]> {
  return Promise.all(files.map(keepFile));
}

/**
 * A path as a shell reads one word: as it is when nothing in it is special,
 * otherwise in single quotes, as other terminals type a dropped file.
 */
export function shellQuote(path: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(path)) return path;
  return `'${path.replaceAll("'", "'\\''")}'`;
}

/** What to tell the user when a file could not be kept. */
export function dropFailure(cause: unknown): string {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return `Could not add the file: ${detail}`;
}

/**
 * Without this, a file dropped anywhere that does not take files replaces the
 * whole app with that file. Whatever does take a drop has handled it, and
 * said so, by the time the event gets here. Returns a function that removes it.
 */
export function guardStrayDrops(target: Window = window): () => void {
  const guard = (event: DragEvent) => {
    if (event.defaultPrevented || !hasFiles(event.dataTransfer)) return;
    // The code editor reads a dropped text file in, through the browser's own
    // drop on editable text: refusing the drag here would take that away.
    if (event.target instanceof Element && event.target.closest(".cm-content")) return;
    // A text field takes a dropped file without saying so, by loading it.
    event.preventDefault();
    if (event.type === "dragover" && event.dataTransfer) event.dataTransfer.dropEffect = "none";
  };
  target.addEventListener("dragover", guard);
  target.addEventListener("drop", guard);
  return () => {
    target.removeEventListener("dragover", guard);
    target.removeEventListener("drop", guard);
  };
}
