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
   * Keys that run it from anywhere, as `Mod+Shift+N`. `Mod` is Command on a
   * Mac and Control elsewhere. A shortcut must include `Mod`, so it can never
   * fire while someone is typing. See `shortcuts.ts` for the grammar.
   */
  shortcut?: string;
  /** Extra words the palette search should match. */
  keywords?: string[];
  /** False hides it from the palette and turns its shortcut off. Default true. */
  enabled?: boolean;
  run: () => void | Promise<void>;
}
