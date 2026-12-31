/**
 * Files dropped on a file tree are added to the worktree it shows: on a folder,
 * into that folder; on a file, beside it; anywhere else, at the top. Used by
 * the editor's tree and the Environment tray's.
 */
import { type DragEvent, useRef, useState } from "react";
import { confirm, toast } from "../../app/overlays";
import { DaemonError } from "../../lib/daemon";
import { filesOf, hasFiles, MAX_DROP_BYTES } from "../../lib/drops";
import { addFile } from "./api";

const count = (files: File[]) => (files.length === 1 ? files[0]?.name : `${files.length} files`);

/**
 * Adds the files to `dir` ("" is the top). A file whose name is taken is kept
 * as it is until the user has agreed to replace it. Returns whether anything
 * was written.
 */
export async function addFiles(root: string, dir: string, files: File[]): Promise<boolean> {
  const added: File[] = [];
  const taken: File[] = [];

  const send = async (file: File, replace: boolean) => {
    try {
      if (file.size > MAX_DROP_BYTES) throw new Error("it is larger than 25 MB");
      await addFile(root, dir ? `${dir}/${file.name}` : file.name, file, replace);
      added.push(file);
    } catch (cause) {
      if (!replace && cause instanceof DaemonError && cause.code === "exists") {
        taken.push(file);
        return;
      }
      const detail = cause instanceof Error ? cause.message : String(cause);
      toast(`Could not add ${file.name}: ${detail}`);
    }
  };

  for (const file of files) await send(file, false);
  if (taken.length > 0) {
    const place = dir || "The top folder";
    const agreed = await confirm({
      title: `Replace ${count(taken)}?`,
      body:
        taken.length === 1
          ? `${place} already has a file with this name. Its contents will be lost.`
          : `${place} already has files with these names. Their contents will be lost: ${taken.map((file) => file.name).join(", ")}`,
      confirmLabel: "Replace",
      danger: true,
    });
    if (agreed) for (const file of taken) await send(file, true);
  }
  if (added.length > 0) toast(`Added ${count(added)}${dir ? ` to ${dir}` : ""}`);
  return added.length > 0;
}

/** The folder a drop on this element goes to. Rows name theirs in `data-dir`. */
function dirAt(target: EventTarget): string {
  const row = target instanceof Element ? target.closest<HTMLElement>("[data-dir]") : null;
  return row?.dataset.dir ?? "";
}

/** The folder a file is in; "" for the top. */
export function parentOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/**
 * Makes a tree a place to drop files. Spread `handlers` on the element around
 * the rows, and give each row a `data-dir`. `over` is the folder the files
 * being dragged would go to, or null.
 */
export function useFileDrop(root: string | null, onAdded: (dir: string) => void) {
  const [over, setOver] = useState<string | null>(null);
  // The drag enters the next element before it leaves the last one, so it has
  // left the tree when it leaves the element it entered last.
  const entered = useRef<EventTarget | null>(null);
  // An upload can end after the tree went on to another worktree.
  const now = useRef({ root, onAdded });
  now.current = { root, onAdded };

  const accepts = (event: DragEvent) => root !== null && hasFiles(event.dataTransfer);

  const handlers = {
    onDragEnter: (event: DragEvent) => {
      if (accepts(event)) entered.current = event.target;
    },
    onDragOver: (event: DragEvent) => {
      if (!accepts(event)) return;
      // This is what tells the browser that a drop is welcome here.
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setOver(dirAt(event.target));
    },
    onDragLeave: (event: DragEvent) => {
      if (event.target === entered.current) setOver(null);
    },
    onDrop: (event: DragEvent) => {
      if (!accepts(event) || root === null) return;
      event.preventDefault();
      setOver(null);
      const dir = dirAt(event.target);
      const files = filesOf(event.dataTransfer);
      if (files.length < event.dataTransfer.files.length) {
        toast("Folders cannot be added. Drop the files in them instead.");
      }
      if (files.length === 0) return;
      void addFiles(root, dir, files).then((any) => {
        if (any && now.current.root === root) now.current.onAdded(dir);
      });
    },
  };
  return { over, handlers };
}
