/**
 * Opening files in editor tabs. One editor tab is one file, and the tab's
 * `ref` says which: the root (a worktree, or any folder) and the path inside
 * it. A tab whose `ref` is `review:<worktree>` shows that worktree's
 * uncommitted changes instead. This module has no editor code in it, so any feature can import it.
 * See docs/ui-shell.md and docs/features/editor.md.
 */
import { create } from "zustand";
import { useShell } from "../../app/store";
import { findTab, REVIEW_REF } from "../../app/workspace/model";
import { useWorkspace } from "../../app/workspace/store";
import type { Against } from "../environment/changes";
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

/** The `ref` of the editor tab that reviews a worktree's uncommitted changes. */
export function reviewRef(worktree: string): string {
  return `${REVIEW_REF}${trimRoot(worktree)}`;
}

/** The worktree a review tab's `ref` names, or null for any other tab. */
export function parseReviewRef(ref: string | undefined): string | null {
  // A file's ref has a newline in it (and a root, which is absolute).
  if (!ref?.startsWith(REVIEW_REF) || ref.includes("\n")) return null;
  return ref.slice(REVIEW_REF.length) || null;
}

/** True for an editor tab with nothing in it yet: no file, and not a review. */
export function isUntitled(tab: { kind: string; ref?: string }): boolean {
  return tab.kind === "editor" && !parseFileRef(tab.ref) && !parseReviewRef(tab.ref);
}

/** What each worktree's review compares with, by worktree. Missing: HEAD. */
export const useReviewAgainst = create<Record<string, Against>>(() => ({}));

/** Chooses what the review of a worktree compares with, while the window is open. */
export function setReviewAgainst(worktree: string, against: Against): void {
  useReviewAgainst.setState({ [trimRoot(worktree)]: against });
}

/**
 * Shows the changes of a worktree in one tab (`ReviewView.tsx`): the tab that
 * already reviews it, else a new one in the focused pane. `against` chooses
 * between what is uncommitted and the whole branch; without it the review
 * stays as it was.
 */
export function openReview(worktree: string, against?: Against): void {
  if (!worktree) return;
  if (against) setReviewAgainst(worktree, against);
  useWorkspace.getState().openTab("editor", { ws: worktree, ref: reviewRef(worktree) });
}

/**
 * Shows a file in an editor tab: the tab that already has it, else a new one
 * in `paneId` or the focused pane. An editor tab with no file is used up,
 * unless something was typed into it. A new tab works in the workspace's
 * current worktree, or in `wt`.
 */
export function openFile(root: string, path: string, paneId?: string, wt?: string): void {
  const workspace = useWorkspace.getState();
  const blank = findTab(workspace, (tab) => isUntitled(tab) && untitledText(tab.id) === "");
  const ref = fileRef(root, path);
  // Whichever worktree its tab works in: a file has one tab.
  const open = findTab(workspace, (tab) => tab.kind === "editor" && tab.ref === ref);
  if (open) workspace.activateTab(open.pane.id, open.tab.id);
  else workspace.openTab("editor", { ref, wt, paneId: paneId ?? blank?.pane.id });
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
