/**
 * Two modes of the command palette (docs/features/commands.md):
 *
 * - `files` (no prefix, "Go to file"): the files of the selected worktree,
 *   matched on their path. Enter opens the file in an editor tab; `name:42`
 *   or `name:42:7` also goes to that line.
 * - `line` (prefix `:`, "Go to line"): `:42` or `:42:7` moves the cursor of
 *   the editor tab in front.
 *
 * The editor's `Background` registers both and their commands.
 */
import { type PaletteItem, type PaletteMode, score, useCommandStore } from "../../app/commands";
import { useShell } from "../../app/store";
import { focusedTab } from "../../app/workspace/model";
import { useWorkspace } from "../../app/workspace/store";
import { listFiles } from "./api";
import { fileRef, openFile, parseFileRef } from "./open";
import { cursorOf, type Position, revealLine } from "./reveal";
import { tabId } from "./store";

/** Most rows the files mode shows. More than this is not read, it is narrowed by typing. */
export const MAX_ROWS = 50;

/** Reads `42`, `42:7` or `42,7`. Null for anything else, and for line 0. */
export function parsePosition(text: string): Position | null {
  const match = /^\s*(\d+)(?:\s*[:,]\s*(\d+)?)?\s*$/.exec(text);
  if (!match) return null;
  const line = Number(match[1]);
  if (!Number.isSafeInteger(line) || line < 1) return null;
  const column = match[2] ? Number(match[2]) : undefined;
  return column && Number.isSafeInteger(column) ? { line, column } : { line };
}

/** Splits `src/app.tsx:42:7` into what names the file and where to go in it. */
export function splitQuery(query: string): { name: string; position: Position | null } {
  const match = /^(.*?):(\d+(?::\d*)?)$/.exec(query.trim());
  const position = match ? parsePosition(match[2] ?? "") : null;
  if (!match || !position) return { name: query.trim(), position: null };
  return { name: (match[1] ?? "").trim(), position };
}

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const folderOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), 0));

/**
 * How well a path matches: null for no match. The file name counts twice as
 * much as the whole path, so `store` finds `store.ts` before a file that
 * merely lives in `store/`. A query with a `/` in it is about folders, and is
 * matched on the path alone.
 */
export function scorePath(query: string, path: string): number | null {
  const whole = score(query, path);
  if (whole === null) return null;
  const name = query.includes("/") ? null : score(query, nameOf(path));
  return name === null ? whole : Math.max(whole, name * 2);
}

/** `paths` that match `query`, best first; ties go to the shorter path, then by name. */
export function rankPaths(paths: string[], query: string, limit = MAX_ROWS): string[] {
  const found: { path: string; value: number }[] = [];
  for (const path of paths) {
    const value = scorePath(query, path);
    if (value !== null) found.push({ path, value });
  }
  found.sort(
    (a, b) => b.value - a.value || a.path.length - b.path.length || a.path.localeCompare(b.path),
  );
  return found.slice(0, limit).map((entry) => entry.path);
}

/** The list of one worktree, kept for as long as one opening of the palette. */
let listed: { root: string; opened: number; files: Promise<string[]> } | null = null;

function filesOf(root: string): Promise<string[]> {
  const opened = useCommandStore.getState().paletteOpened;
  if (listed?.root === root && listed.opened === opened) return listed.files;
  const mine = {
    root,
    opened,
    files: listFiles(root).then((list) => list.files),
  };
  listed = mine;
  // A failed request is asked again on the next keystroke.
  mine.files.catch(() => {
    if (listed === mine) listed = null;
  });
  return mine.files;
}

/** Forgets the list that was fetched. For tests. */
export function resetQuickOpen(): void {
  listed = null;
  front = null;
}

/** The files open in editor tabs, in pane then tab order, the tab in front first. */
function openFiles(): { root: string; path: string }[] {
  const workspace = useWorkspace.getState();
  const inFront = focusedTab(workspace)?.id;
  const files: { root: string; path: string; front: boolean }[] = [];
  for (const pane of workspace.panes) {
    for (const tab of pane.tabs) {
      const file = tab.kind === "editor" ? parseFileRef(tab.ref) : null;
      if (file) files.push({ ...file, front: tab.id === inFront });
    }
  }
  return files.sort((a, b) => Number(b.front) - Number(a.front));
}

function fileItem(
  root: string,
  path: string,
  position: Position | null,
  group?: string,
): PaletteItem {
  return {
    id: `${root}\n${path}`,
    title: nameOf(path),
    detail: folderOf(path) || undefined,
    group,
    run: () => {
      useShell.getState().dismissWelcome();
      openFile(root, path);
      const file = parseFileRef(fileRef(root, path));
      if (position && file) revealLine(tabId(file.root, file.path), position);
    },
  };
}

export const filesMode: PaletteMode = {
  id: "files",
  prefix: "",
  placeholder: "Search files by name (add :42 to go to a line)",
  empty: "No matching files.",
  search: async (query, signal) => {
    const worktree = useShell.getState().activeWorktree;
    if (!worktree) return [];
    const root = parseFileRef(fileRef(worktree, "-"))?.root ?? worktree;
    const { name, position } = splitQuery(query);
    const files = await filesOf(root);
    if (signal.aborted) return [];

    if (name) return rankPaths(files, name).map((path) => fileItem(root, path, position));

    // Nothing typed yet: what is open comes first, then the worktree in order.
    const open = openFiles();
    const shown = new Set(open.filter((file) => file.root === root).map((file) => file.path));
    return [
      ...open.map((file) => fileItem(file.root, file.path, position, "Open files")),
      ...files
        .filter((path) => !shown.has(path))
        .slice(0, Math.max(MAX_ROWS - open.length, 0))
        .map((path) => fileItem(root, path, position, "Files")),
    ];
  },
};

/** The file of the editor tab in front (its `tabId`), kept current by the editor's `Background`. */
let front: string | null = null;

export function setFrontFile(docId: string | null): void {
  front = docId;
}

export const lineMode: PaletteMode = {
  id: "line",
  prefix: ":",
  placeholder: "Go to line: 42, or 42:7 for line and column",
  // `search` always answers with a row when a file is in front.
  empty: "No file is in front. Open one in the editor to go to a line.",
  search: (query) => {
    const docId = front;
    const cursor = docId ? cursorOf(docId) : null;
    if (!docId || !cursor) return [];
    const position = parsePosition(query);
    if (!position) {
      return [
        {
          id: "line.hint",
          title: `Type a line number from 1 to ${cursor.lines}`,
          detail: `now on line ${cursor.line}, column ${cursor.column}`,
          run: () => revealLine(docId, cursor, true),
        },
      ];
    }
    const line = Math.min(position.line, cursor.lines);
    return [
      {
        id: "line.go",
        title:
          position.column === undefined
            ? `Go to line ${line}`
            : `Go to line ${line}, column ${position.column}`,
        detail: line === position.line ? undefined : `the file has ${cursor.lines} lines`,
        run: () => revealLine(docId, { ...position, line }, true),
      },
    ];
  },
};
