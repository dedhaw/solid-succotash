/**
 * The Environment tray is the editor's file list: it turns to its Files page
 * when an editor tab comes to the front. Another page can be chosen there, and
 * going from one file to the next leaves it. Back on something else, the page
 * that was showing before returns, unless one was chosen meanwhile.
 */
import { useEffect } from "react";
import { selectEditsText, useWorkspace } from "../workspace/store";

export function useFilesForEditor(): void {
  const editing = useWorkspace(selectEditsText);
  const repo = useWorkspace((state) => state.repo?.id);
  useEffect(() => {
    if (!editing || repo === undefined) return;
    const { trayTab: before, setTrayTab } = useWorkspace.getState();
    if (before === "files") return;
    setTrayTab("files");
    return () => {
      const now = useWorkspace.getState();
      // Another repository has a page of its own.
      if (now.trayTab === "files" && now.repo?.id === repo) setTrayTab(before);
    };
  }, [editing, repo]);
}
