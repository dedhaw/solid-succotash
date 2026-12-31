/**
 * Comments on lines of the review tab's diffs, and the one message they become
 * for an agent. Kept by worktree for as long as the window is open, whatever
 * happens to the tab. See docs/features/changes.md, "Comments".
 */
import { create } from "zustand";
import { fenced, type PutText, putInTextBar } from "../agents/textBar";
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
    return [
      `${note.path}, ${linesLabel(note.lines)}:`,
      fenced(quote.join("\n"), "diff"),
      wordsOf(note),
    ].join("\n");
  });
  return `Comments on the changes:\n\n${parts.join("\n\n")}`;
}

/**
 * Puts the comments in the text bar of an agent tab (`putInTextBar`). They
 * leave the review only when they are in a text bar that shows them.
 */
export function handOver(worktree: string, tabId: string | null): PutText {
  const notes = useNotes.getState()[worktree] ?? [];
  const result = putInTextBar(worktree, tabId, composeMessage(notes));
  if (result === "done") change(worktree, () => []);
  return result;
}
