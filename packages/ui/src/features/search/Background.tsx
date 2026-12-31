/**
 * Search in files for the whole workspace window: the palette's `%` mode and
 * the command that opens it.
 */
import { openPalette, useCommands, usePaletteMode } from "../../app/commands";
import { useShell } from "../../app/store";
import { SEARCH_PREFIX, searchMode } from "./mode";

export function SearchBackground() {
  const worktree = useShell((state) => state.activeWorktree);
  usePaletteMode(searchMode);
  useCommands([
    {
      id: "search.inFiles",
      title: "Search in files",
      group: "Search",
      shortcut: "Mod+Shift+F",
      over: ["palette"],
      keywords: ["find", "text", "grep"],
      // The search is over the selected worktree's files.
      enabled: worktree !== null,
      run: () => openPalette(SEARCH_PREFIX),
    },
  ]);
  return null;
}
