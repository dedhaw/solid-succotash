/**
 * The palette's `%` mode: text search over the selected worktree's files, as
 * VS Code's quick text search. See docs/features/search.md.
 */
import type { PaletteItem, PaletteMode } from "../../app/commands";
import { useShell } from "../../app/store";
import { fileRef, openFile, parseFileRef } from "../editor/open";
import { revealLine } from "../editor/reveal";
import { tabId } from "../editor/store";
import { type SearchMatch, type SearchResults, searchFiles } from "./api";

/** What the palette's input starts with in this mode. */
export const SEARCH_PREFIX = "%";
/** How long the text must stay unchanged before the daemon is asked. */
export const SEARCH_DELAY_MS = 150;
/** Shorter text than this matches too much to be worth a search. */
export const MIN_QUERY_LENGTH = 2;

/** Resolves after `ms`, or at once when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** Shows the file a match is in, in an editor tab, with the cursor on the match. */
export function openMatch(root: string, match: SearchMatch): void {
  useShell.getState().dismissWelcome();
  openFile(root, match.path);
  // The editor's own "go to line": it waits for a file that is still loading.
  const file = parseFileRef(fileRef(root, match.path));
  if (file) revealLine(tabId(file.root, file.path), { line: match.line, column: match.column });
}

async function find(root: string, text: string, signal: AbortSignal): Promise<PaletteItem[]> {
  // Typing fast asks once, for the text the typing ended on.
  await pause(SEARCH_DELAY_MS, signal);
  if (signal.aborted) return [];
  let found: SearchResults;
  try {
    found = await searchFiles(root, text, { signal });
  } catch (error) {
    // An answer nobody is waiting for any more is not a failure.
    if (signal.aborted) return [];
    throw error;
  }
  const group = found.truncated ? `First ${found.matches.length} matches` : undefined;
  return found.matches.map((match) => ({
    id: `${match.path}:${match.line}`,
    title: match.text,
    detail: `${match.path}:${match.line}`,
    group,
    run: () => openMatch(root, match),
  }));
}

export const searchMode: PaletteMode = {
  id: "search",
  prefix: SEARCH_PREFIX,
  placeholder: "Search in files",
  empty: "No matches.",
  search: (query, signal) => {
    // "% text" and "%text" are the same search; a space after the text counts.
    const text = query.trimStart();
    const root = useShell.getState().activeWorktree;
    if (!root || text.trim().length < MIN_QUERY_LENGTH) return [];
    return find(root, text, signal);
  },
};
