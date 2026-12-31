/**
 * Client for the daemon's `/api/search` route. The types mirror
 * `crates/protocol/src/search.rs`.
 */
import { api } from "../../lib/daemon";

/** One line that matches. */
export interface SearchMatch {
  /** Relative to the root, `/`-separated. */
  path: string;
  /** The line's number, from 1. */
  line: number;
  /** Where the first match on the line starts, in characters, from 1. */
  column: number;
  /** The line without its indentation, shortened around the match when long. */
  text: string;
}

export interface SearchResults {
  matches: SearchMatch[];
  /** The search stopped early (match cap or time budget): there may be more. */
  truncated: boolean;
}

export interface SearchOptions {
  /** Match upper and lower case exactly. Off by default. */
  caseSensitive?: boolean;
  /** Read the text as a regular expression. Off by default. */
  regex?: boolean;
  signal?: AbortSignal;
}

/** The lines of the files under `root` (a worktree) that contain `text`. */
export function searchFiles(
  root: string,
  text: string,
  options: SearchOptions = {},
): Promise<SearchResults> {
  return api<SearchResults>("/api/search", {
    query: {
      root,
      q: text,
      case: options.caseSensitive || undefined,
      regex: options.regex || undefined,
    },
    signal: options.signal,
  });
}
