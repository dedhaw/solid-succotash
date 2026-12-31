/**
 * Comments on lines of the review tab's diffs, and the one message they become
 * for an agent. Kept by worktree for as long as the window is open, whatever
 * happens to the tab. See docs/features/changes.md, "Comments".
 */
import { create } from "zustand";
import { findTab, type Tab } from "../../app/workspace/model";
import {
  everyPane,
  samePath,
  showTab,
  tabRoot,
  tabWorkspace,
  useWorkspace,
  workspaceOfPath,
} from "../../app/workspace/store";
import { useAgentData } from "../agents/agentData";
import { draftKey, editDraft } from "../agents/drafts";
import { type DiffRow, SIGNS } from "../environment/diff";

export interface Note {
  id: number;
  /** The file, relative to the worktree. */
  path: string;
  /** The lines it is about, as they were when it was written: never empty. */
  lines: DiffRow[];
  text: string;
  /** What its text box holds while it is written or changed. Null: it is not open. */
  typed: string | null;
}

/** By worktree, oldest first. */
export const useNotes = create<Record<string, Note[]>>(() => ({}));

let lastId = 0;

function change(worktree: string, next: (notes: Note[]) => Note[]): void {
  useNotes.setState((all) => ({ [worktree]: next(all[worktree] ?? []) }));
}

/** What a comment says, a change to it that is not saved yet included. */
const wordsOf = (note: Note): string => (note.typed ?? note.text).trim();

/** Opens a text box for some lines. One not saved yet moves there, with what it holds. */
export function startNote(worktree: string, path: string, lines: DiffRow[]): void {
  if (lines.length === 0) return;
  change(worktree, (notes) => {
    const unsaved = (note: Note) => note.path === path && note.text === "";
    if (notes.some(unsaved)) {
      return notes.map((note) => (unsaved(note) ? { ...note, lines } : note));
    }
    lastId += 1;
    return [...notes, { id: lastId, path, lines, text: "", typed: "" }];
  });
}

export function typeNote(worktree: string, id: number, typed: string): void {
  change(worktree, (notes) => notes.map((note) => (note.id === id ? { ...note, typed } : note)));
}

/** Changes one comment. One left with no text is removed. */
function settle(worktree: string, id: number, next: (note: Note) => Note): void {
  change(worktree, (notes) =>
    notes
      .map((note) => (note.id === id ? next(note) : note))
      .filter((note) => note.id !== id || note.text !== ""),
  );
}

/** Keeps what was typed. */
export const saveNote = (worktree: string, id: number): void =>
  settle(worktree, id, (note) => ({ ...note, text: wordsOf(note), typed: null }));

/** Drops what was typed; a comment that was never saved goes with it. */
export const cancelNote = (worktree: string, id: number): void =>
  settle(worktree, id, (note) => ({ ...note, typed: null }));

export function removeNote(worktree: string, id: number): void {
  change(worktree, (notes) => notes.filter((note) => note.id !== id));
}

/** The comments that say something: what is handed over. */
export const written = (notes: readonly Note[]): Note[] =>
  notes.filter((note) => wordsOf(note) !== "");

/** The row a comment is drawn under: its last line. -1 when the diff no longer has that line. */
export function placeOf(note: Note, rows: readonly DiffRow[]): number {
  const last = note.lines[note.lines.length - 1];
  if (!last) return -1;
  return rows.findIndex(
    (row) =>
      row.text === last.text &&
      (last.new === null
        ? row.kind === "del" && row.old === last.old
        : row.kind !== "del" && row.new === last.new),
  );
}

/** "line 12", "lines 12 to 14", or "removed line 12". */
export function linesLabel(lines: readonly DiffRow[]): string {
  const now = lines.flatMap((row) => (row.new === null ? [] : [row.new]));
  const numbers =
    now.length > 0 ? now : lines.flatMap((row) => (row.old === null ? [] : [row.old]));
  const from = numbers[0] ?? 0;
  const to = numbers[numbers.length - 1] ?? from;
  const place = from === to ? `line ${from}` : `lines ${from} to ${to}`;
  return now.length > 0 ? place : `removed ${place}`;
}

/** Lines of the diff quoted with a comment; the rest of a long pick is left out. */
const QUOTE_MAX = 12;

/** The message for the agent: for each comment its file, its lines and what it says. */
export function composeMessage(notes: readonly Note[]): string {
  const parts = written(notes).map((note) => {
    const quote = note.lines
      .slice(0, QUOTE_MAX)
      .map((row) => `${row.kind === "ctx" ? " " : SIGNS[row.kind]}${row.text}`);
    if (note.lines.length > QUOTE_MAX) quote.push("…");
    // Longer than any run of backticks it holds, or the quote would end early.
    const runs = quote.join("\n").match(/`+/g) ?? [];
    const fence = "`".repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
    return [
      `${note.path}, ${linesLabel(note.lines)}:`,
      `${fence}diff`,
      ...quote,
      fence,
      wordsOf(note),
    ].join("\n");
  });
  return `Comments on the changes:\n\n${parts.join("\n\n")}`;
}

type State = ReturnType<typeof useWorkspace.getState>;

/**
 * The agent tabs that work in a worktree and have a text bar, the ones in
 * front in their pane first. A tab with a terminal agent has no text bar.
 */
export function agentTabsOf(state: State, worktree: string): Tab[] {
  const { chats, sessions } = useAgentData.getState();
  const talks = (tab: Tab) =>
    !tab.ref ||
    chats?.some((chat) => chat.id === tab.ref) === true ||
    (sessions !== null && !sessions.some((session) => session.id === tab.ref));
  const found = everyPane(state).flatMap((pane) =>
    pane.tabs
      .filter((tab) => {
        const root = tab.kind === "agent" ? tabRoot(state, tab) : null;
        return root !== null && samePath(root, worktree) && talks(tab);
      })
      .map((tab) => ({ tab, front: pane.active === tab.id })),
  );
  return [...found.filter((each) => each.front), ...found.filter((each) => !each.front)].map(
    (each) => each.tab,
  );
}

/** A new agent tab in the worktree. Null when no workspace of the open repository holds it. */
function newTabIn(worktree: string): Tab | null {
  const workspace = workspaceOfPath(worktree);
  if (!workspace) return null;
  if (useWorkspace.getState().workspaceId !== workspace.id) {
    useWorkspace.getState().selectWorkspace(workspace.id);
  }
  const known = new Set(
    everyPane(useWorkspace.getState()).flatMap((pane) => pane.tabs.map((tab) => tab.id)),
  );
  useWorkspace.getState().openTab("agent", { ws: workspace.id, wt: worktree, fresh: true });
  return findTab(useWorkspace.getState(), (tab) => !known.has(tab.id))?.tab ?? null;
}

/**
 * Puts the comments in the text bar of an agent tab, after what is there, and
 * shows the tab: the person sends the message. The comments leave the review.
 * `tabId` null: a new agent tab. False, with nothing changed, when there is no
 * tab for them.
 */
export function handOver(worktree: string, tabId: string | null): boolean {
  const notes = useNotes.getState()[worktree] ?? [];
  if (written(notes).length === 0) return false;
  const tab =
    tabId === null
      ? newTabIn(worktree)
      : agentTabsOf(useWorkspace.getState(), worktree).find((each) => each.id === tabId);
  const workspace = tab ? tabWorkspace(useWorkspace.getState(), tab) : undefined;
  if (!tab || !workspace) return false;
  const message = composeMessage(notes);
  const after = (text: string) =>
    text.trim() === "" ? message : `${text.trimEnd()}\n\n${message}`;
  editDraft(draftKey(tab.id, workspace.id), (draft) =>
    // A queued message is being changed in the bar: these go to the text that comes back after it.
    draft.editing
      ? { ...draft, editing: { ...draft.editing, typed: after(draft.editing.typed) } }
      : { ...draft, text: after(draft.text) },
  );
  change(worktree, () => []);
  showTab(tab.id);
  return true;
}
