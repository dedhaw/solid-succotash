/**
 * Comments on lines of the review tab's diffs, and the one message they become
 * for an agent. Kept by worktree for as long as the window is open, whatever
 * happens to the tab. See docs/features/changes.md, "Comments".
 */
import { create } from "zustand";
import { findTab, type Tab } from "../../app/workspace/model";
import {
  agentsOf,
  chatsOf,
  everyPane,
  everyTab,
  samePath,
  showTab,
  tabRoot,
  tabWorkspace,
  useWorkspace,
  workspaceOfPath,
} from "../../app/workspace/store";
import { harnessFor, useAgentData } from "../agents/agentData";
import { providerSupportsChat } from "../agents/chat";
import { draftKey, draftOf, editDraft } from "../agents/drafts";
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

/** The comment whose box the person just opened or moved: it takes the focus once. */
let wanted: number | null = null;

/** Whether a box that was just drawn is the one the person asked for. */
export function takeFocus(id: number): boolean {
  if (wanted !== id) return false;
  wanted = null;
  return true;
}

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
    const open = notes.find(unsaved);
    if (open) {
      wanted = open.id;
      return notes.map((note) => (unsaved(note) ? { ...note, lines } : note));
    }
    lastId += 1;
    wanted = lastId;
    return [...notes, { id: lastId, path, lines, text: "", typed: "" }];
  });
}

/** Opens the text box of a saved comment. */
export function editNote(worktree: string, note: Note): void {
  wanted = note.id;
  typeNote(worktree, note.id, note.text);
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
type Data = ReturnType<typeof useAgentData.getState>;

const canChat = (data: Data, id: string): boolean =>
  data.providers?.some((provider) => provider.id === id && providerSupportsChat(provider)) === true;

/**
 * An agent tab has a text bar for certain: it shows a chat of its workspace,
 * or none yet and its harness can chat (`chatMode`, AgentView.tsx). A harness
 * that cannot runs in a terminal, and what is put in the tab's draft is seen
 * nowhere. False while the lists that say so have not come.
 */
export function hasTextBar(state: State, data: Data, tab: Tab): boolean {
  const { chats, sessions } = data;
  const workspace = tabWorkspace(state, tab);
  if (!workspace || chats === null || sessions === null) return false;
  const chat = chats.find((each) => each.id === tab.ref);
  if (chat) return chatsOf(workspace, [chat]).length > 0;
  if (sessions.some((session) => session.id === tab.ref)) return false;
  if (!canChat(data, harnessFor(tab.id, data, workspace.harness))) return false;
  if (tab.ws) return true;
  // A tab that follows its stage takes up a terminal agent no tab shows (`agentForTab`).
  const shown = new Set(everyTab(state).map((each) => each.ref));
  return !agentsOf(workspace, { chats: [], sessions }).sessions.some(
    (session) => session.status === "running" && !shown.has(session.id),
  );
}

/** The agent tabs that work in a worktree and have a text bar, the ones in front in their pane first. */
export function agentTabsOf(state: State, data: Data, worktree: string): Tab[] {
  const found = everyPane(state).flatMap((pane) =>
    pane.tabs
      .filter((tab) => {
        const root = tab.kind === "agent" ? tabRoot(state, tab) : null;
        return root !== null && samePath(root, worktree) && hasTextBar(state, data, tab);
      })
      .map((tab) => ({ tab, front: pane.active === tab.id })),
  );
  return [...found.filter((each) => each.front), ...found.filter((each) => !each.front)].map(
    (each) => each.tab,
  );
}

/**
 * The harness of a new agent tab for comments: the one a new tab would have
 * if it can chat, else the first that can. Null: none can, or it is not known.
 */
export function chatHarness(data: Data): string | null {
  const usual = harnessFor("", data);
  if (canChat(data, usual)) return usual;
  const others = data.models
    ? data.models.map((entry) => entry.provider)
    : (data.providers ?? []).filter((each) => each.installed).map((each) => each.id);
  return others.find((id) => canChat(data, id)) ?? null;
}

/** A new agent tab in the worktree, with a harness that can chat. Null when there can be none. */
function newTabIn(worktree: string): Tab | null {
  const workspace = workspaceOfPath(worktree);
  const harness = chatHarness(useAgentData.getState());
  if (!workspace || harness === null) return null;
  if (useWorkspace.getState().workspaceId !== workspace.id) {
    useWorkspace.getState().selectWorkspace(workspace.id);
  }
  const known = new Set(everyTab(useWorkspace.getState()).map((tab) => tab.id));
  useWorkspace.getState().openTab("agent", { ws: workspace.id, wt: worktree, fresh: true });
  const tab = findTab(useWorkspace.getState(), (each) => !known.has(each.id))?.tab;
  if (!tab) return null;
  // For this tab only: the harness the person picked last stays the last pick.
  useAgentData.setState((data) => ({ picked: { ...data.picked, [tab.id]: harness } }));
  return tab;
}

/** What became of the comments: only "done" takes them out of the review. */
export type HandedOver = "done" | "no text bar" | "busy";

/**
 * Puts the comments in the text bar of an agent tab, after what is there, and
 * shows the tab: the person sends the message. `tabId` null: a new agent tab.
 * They leave the review only when they are in a text bar that shows them. It
 * is "busy" while a queued message is being changed in it.
 */
export function handOver(worktree: string, tabId: string | null): HandedOver {
  const notes = useNotes.getState()[worktree] ?? [];
  const tab =
    tabId === null
      ? newTabIn(worktree)
      : everyTab(useWorkspace.getState()).find((each) => each.id === tabId);
  const state = useWorkspace.getState();
  const workspace = tab ? tabWorkspace(state, tab) : undefined;
  if (!tab || !workspace || !hasTextBar(state, useAgentData.getState(), tab)) return "no text bar";
  const key = draftKey(tab.id, workspace.id);
  if (draftOf(key).editing) return "busy";
  if (!showTab(tab.id)) return "no text bar";
  const message = composeMessage(notes);
  editDraft(key, (draft) => ({
    ...draft,
    text: draft.text.trim() === "" ? message : `${draft.text.trimEnd()}\n\n${message}`,
  }));
  change(worktree, () => []);
  return "done";
}
