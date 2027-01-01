/**
 * Search in files for the whole workspace window: the palette's `%` mode and
 * the command that opens it.
 */
import { openPalette, useCommands, usePaletteMode } from "../../app/commands";
import { useShell } from "../../app/store";
import { useOffered } from "../offered";
import { SEARCH_PREFIX, searchMode } from "./mode";

export function SearchBackground() {
  const worktree = useShell((state) => state.activeWorktree);
  // What it finds opens in an editor tab.
  const offered = useOffered("editor");
  usePaletteMode(searchMode, offered);
  useCommands([
    {
      id: "search.inFiles",
      title: "Search in files",
      group: "Search",
      shortcut: "Mod+Shift+F",
      over: ["palette"],
      keywords: ["find", "text", "grep"],
      // The search is over the selected worktree's files.
      enabled: offered && worktree !== null,
      run: () => openPalette(SEARCH_PREFIX),
    },
  ]);
  return null;
}
