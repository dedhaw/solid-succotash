/** What the Keyboard shortcuts page lists: the registered commands, and a few keys that are not commands. */
import { type Command, formatShortcut, isMac, shortcutsOf } from "../../app/commands";
import { isTauri } from "../../lib/daemon";

export interface Row {
  id: string;
  title: string;
  group: string;
  /** In the shortcut grammar of `app/commands/shortcuts.ts`. May be empty. */
  keys: string[];
  /** Why the keys do nothing at the moment, when they do nothing. */
  note?: string;
  /** The key is a command's as well, elsewhere: list both. */
  shared?: boolean;
}

/**
 * Every registered command, in registration order, one row per id. Unlike
 * `listCommands()` this keeps the ones that are turned off right now ("Close
 * the active tab" while Settings covers the tabs): their keys are still taken,
 * and a reference page that hid them would be wrong the moment it is opened.
 * Where an id is registered twice, the enabled one wins, as it does when run.
 */
export function commandRows(sources: { current: Command[] }[]): Row[] {
  const rows = new Map<string, Row>();
  for (const source of sources) {
    for (const command of source.current) {
      const enabled = command.enabled !== false;
      const known = rows.get(command.id);
      if (known && (!known.note || !enabled)) continue;
      const row: Row = {
        id: command.id,
        title: command.title,
        group: command.group,
        keys: shortcutsOf(command),
        note: enabled ? undefined : "Not available right now",
      };
      // Replacing keeps the place of the first registration.
      rows.set(command.id, row);
    }
  }
  return [...rows.values()];
}

export const ALSO = "Also";

/**
 * Keys that work but are not commands, so the registry cannot list them.
 * Each one is in the code named beside it: keep it that way.
 */
export function alsoRows(): Row[] {
  const rows: Row[] = [
    // app/App.tsx (settings), app/commands/Palette.tsx, app/overlays, app/shell/useDismiss.ts
    { id: "also.escape", title: "Close the dialog, menu or palette in front", keys: ["Escape"] },
    // features/agents/AgentView.tsx
    {
      id: "also.agentMode",
      title: "Change agent mode, in an agent's text bar",
      keys: ["Shift+Tab"],
    },
  ].map((row) => ({ ...row, group: ALSO }));
  if (isMac()) {
    // features/terminal/Xterm.tsx
    rows.push({
      id: "also.clearTerminal",
      title: "Clear the terminal, while typing in it",
      group: ALSO,
      keys: ["Mod+K"],
      shared: true,
    });
  }
  if (isTauri() && isMac()) {
    // The Mac menu bar: apps/desktop/src-tauri/src/features/windows.rs (`menu::build`).
    // Close Window has its key there; the others are the menu items' own.
    rows.push(
      { id: "also.closeWindow", title: "Close window", group: ALSO, keys: ["Mod+Shift+W"] },
      { id: "also.minimize", title: "Minimize window", group: ALSO, keys: ["Mod+M"] },
      {
        id: "also.fullscreen",
        title: "Enter or leave full screen",
        group: ALSO,
        keys: ["Ctrl+Mod+F"],
      },
      { id: "also.hide", title: "Hide Workspace", group: ALSO, keys: ["Mod+H"] },
      { id: "also.quit", title: "Quit Workspace", group: ALSO, keys: ["Mod+Q"] },
    );
  }
  return rows;
}

const WORDS: Record<string, string> = {
  mod: isMac() ? "cmd command" : "ctrl control",
  ctrl: "ctrl control",
  alt: isMac() ? "alt option opt" : "alt",
  escape: "escape esc",
};

/** Everything a search may match of a row, lower case. */
export function haystack(row: Row): string {
  const keys = row.keys.flatMap((shortcut) => [
    formatShortcut(shortcut),
    shortcut,
    shortcut
      .split("+")
      .map((part) => WORDS[part.toLowerCase()] ?? part)
      .join(" "),
  ]);
  return [row.title, row.group, ...keys].join(" ").toLowerCase();
}

/** True when every word of `query` is somewhere in the row. */
export function matches(row: Row, query: string): boolean {
  const text = haystack(row);
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => text.includes(word));
}

/** Rows under their group headings, groups in order of first appearance. */
export function grouped(rows: Row[]): [string, Row[]][] {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const list = groups.get(row.group);
    if (list) list.push(row);
    else groups.set(row.group, [row]);
  }
  return [...groups];
}
