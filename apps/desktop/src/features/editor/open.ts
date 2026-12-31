/**
 * Opening files in editor tabs. One editor tab is one file, and the tab's
 * `ref` says which: the root (a worktree, or any folder) and the path inside
 * it. This module has no editor code in it, so any feature can import it.
 * See docs/ui-shell.md and docs/features/editor.md.
 */
import { useShell } from "../../app/store";
import { findTab } from "../../app/workspace/model";
import { useWorkspace } from "../../app/workspace/store";
import { locate } from "./api";
import { untitledText } from "./untitled";

const trimRoot = (root: string) => root.replace(/\/+$/, "") || "/";

/** The `ref` of the editor tab for a file: `<root>\n<path relative to it>`. */
export function fileRef(root: string, path: string): string {
  return `${trimRoot(root)}\n${path}`;
}

/** The file an editor tab's `ref` names, or null for a tab with no file. */
export function parseFileRef(ref: string | undefined): { root: string; path: string } | null {
  if (!ref) return null;
  const cut = ref.indexOf("\n");
  if (cut <= 0 || cut === ref.length - 1) return null;
  return { root: ref.slice(0, cut), path: ref.slice(cut + 1) };
}

/**
 * Shows a file in an editor tab: the tab that already has it, else a new one
 * in `paneId` or the focused pane. An editor tab with no file is used up,
 * unless something was typed into it.
 */
export function openFile(root: string, path: string, paneId?: string): void {
  const workspace = useWorkspace.getState();
  const blank = findTab(
    workspace,
    (tab) => tab.kind === "editor" && !parseFileRef(tab.ref) && untitledText(tab.id) === "",
  );
  workspace.openTab("editor", { ref: fileRef(root, path), paneId: paneId ?? blank?.pane.id });
  if (blank) useWorkspace.getState().closeTab(blank.pane.id, blank.tab.id, true);
}

/**
 * The same for an absolute path on the daemon's machine. A file inside the
 * selected worktree opens relative to it, any other relative to its folder.
 */
export function openFileAt(absolute: string): void {
  if (!absolute.startsWith("/")) return;
  const { root, path } = locate(absolute, useShell.getState().activeWorktree);
  if (path) openFile(root, path);
}
