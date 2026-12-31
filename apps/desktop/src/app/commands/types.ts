/**
 * A command: one named action the user can run from the command palette or
 * with a keyboard shortcut. Features contribute theirs with `useCommands`.
 */
export interface Command {
  /** Unique and stable: `<feature>.<action>`, for example `terminal.new`. */
  id: string;
  /** What the palette shows, as an action: "New terminal". Sentence case. */
  title: string;
  /** Heading the palette lists it under: usually the feature's title. */
  group: string;
  /**
   * Keys that run it from anywhere, as `Mod+Shift+N`; a list when several
   * keys do (the palette shows the first). `Mod` is Command on a Mac and
   * Control elsewhere; `Ctrl` is the Control key itself. A shortcut must
   * include `Mod` or `Ctrl`, so it can never fire while someone is typing.
   * See `shortcuts.ts` for the grammar.
   */
  shortcut?: string | string[];
  /** Extra words the palette search should match. */
  keywords?: string[];
  /** False hides it from the palette and turns its shortcut off. Default true. */
  enabled?: boolean;
  /**
   * Covers its keys still work over (see `covers.ts`). What is behind Settings,
   * the palette or a dialog cannot be seen, so by default no key acts on it.
   */
  over?: ("settings" | "palette")[];
  run: () => void | Promise<void>;
}

/** One row of the palette: a command, a file, a search hit. */
export interface PaletteItem {
  /** Unique within one list of results. */
  id: string;
  title: string;
  /** Heading the row is listed under. Rows of one group must be adjacent. */
  group?: string;
  /** Quieter words after the title: a folder, a line of text. */
  detail?: string;
  /** Shown at the right end as keys, in the shortcut grammar. */
  shortcut?: string;
  run: () => void | Promise<void>;
}

/**
 * A mode of the palette: what it lists and searches. The mode in use is
 * chosen by how the input's text begins, as in VS Code: `>` lists commands,
 * no prefix belongs to whichever mode registered the prefix `""`.
 * Features add theirs with `usePaletteMode` and open it with `openPalette`.
 */
export interface PaletteMode {
  /** Unique and stable: "commands", "files". */
  id: string;
  /** What the input's text starts with in this mode. The longest match wins. */
  prefix: string;
  /** The input's placeholder and accessible name: "Search files by name". */
  placeholder: string;
  /** Said when nothing matches: "No matching files." */
  empty: string;
  /**
   * The rows for `query` (the text after the prefix), best first. Called on
   * every keystroke: return an array when the answer is at hand, a promise
   * when it has to be fetched. `signal` aborts once the answer is no longer
   * wanted; a mode that calls the daemon waits a moment first and checks it.
   */
  search: (query: string, signal: AbortSignal) => PaletteItem[] | Promise<PaletteItem[]>;
}
