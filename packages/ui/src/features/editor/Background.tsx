/**
 * What the editor does for the whole workspace window, whichever tabs are
 * open: answers "open this file" requests, registers its commands against the
 * focused editor tab, and notices when a file's worktree or daemon went away.
 */
import { useEffect } from "react";
import { type Command, openPalette, useCommands, usePaletteMode } from "../../app/commands";
import { useIsFront, useShell } from "../../app/store";
import { findTab, focusedPane, focusedTab, type Pane, type Tab } from "../../app/workspace/model";
import { useWorkspace } from "../../app/workspace/store";
import { getDaemon, onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { setDisplay } from "../lsp";
import { useOffered } from "../offered";
import { locate } from "./api";
import { runDoc, saveDoc } from "./EditorTab";
import { isUntitled, openFile, openFileAt, parseFileRef } from "./open";
import { filesMode, lineMode, setFrontFile } from "./quickOpen";
import { viewWhenShown } from "./reveal";
import { canRun } from "./run";
import { tabId, useEditor } from "./store";
import { SAVE_AS_SHORTCUT } from "./UntitledView";
import { askSave } from "./untitled";

/** Detail of the `workspace:open-file` window event. */
interface OpenFileDetail {
  /** Absolute path on the daemon's machine. */
  path?: unknown;
}

/** Every editor tab that shows a file, in pane then tab order. */
function fileTabs(panes: Pane[]): { pane: Pane; tab: Tab }[] {
  return panes.flatMap((pane) =>
    pane.tabs
      .filter((tab) => tab.kind === "editor" && parseFileRef(tab.ref))
      .map((tab) => ({ pane, tab })),
  );
}

export function EditorBackground() {
  const worktree = useShell((state) => state.activeWorktree);
  // The shortcuts are shared with the other tab kinds: whichever is in the
  // focused pane answers them. The welcome screen covers them all.
  const front = useIsFront("editor");
  const offered = useOffered("editor");
  const panes = useWorkspace((state) => state.panes);
  const focused = useWorkspace((state) => focusedTab(state));

  // Other features ask for a file with a window event; see docs/features/editor.md.
  useEffect(() => {
    const onOpenFile = (event: Event) => {
      const detail = (event as CustomEvent<OpenFileDetail | null>).detail;
      if (typeof detail?.path !== "string") return;
      useShell.getState().dismissWelcome();
      openFileAt(detail.path);
    };
    window.addEventListener("workspace:open-file", onOpenFile);
    return () => window.removeEventListener("workspace:open-file", onOpenFile);
  }, []);

  // A language server's "go to definition" may lead to another file.
  useEffect(() => {
    setDisplay((absolute) => {
      const { root, path } = locate(absolute, useShell.getState().activeWorktree);
      if (!path) return Promise.resolve(null);
      openFile(root, path);
      return viewWhenShown(tabId(root, path));
    });
    return () => setDisplay(null);
  }, []);

  // A file outlives the worktree it was opened from only while it has unsaved
  // text. The daemon says when the set of worktrees changed; the sidebar (or
  // another window) says when the selected one did.
  useEffect(() => {
    const check = () => {
      useEditor.getState().checkRoots();
    };
    const stops = [subscribe(check, "worktrees"), subscribe(check, "connection")];
    return () => {
      for (const stop of stops) stop();
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the selected worktree changing is the signal; the check reads the open files.
  useEffect(() => {
    useEditor.getState().checkRoots();
  }, [worktree]);

  // Paths of open files belong to the machine they were opened on.
  useEffect(() => {
    let url = getDaemon().url;
    return onDaemonChange((target) => {
      if (target.url === url) return;
      url = target.url;
      useEditor.getState().daemonChanged();
    });
  }, []);

  const files = fileTabs(panes);
  const file = focused?.kind === "editor" ? parseFileRef(focused.ref) : null;
  const docId = file ? tabId(file.root, file.path) : null;
  // An editor tab with no file yet: saving it asks where to.
  const untitled = focused && isUntitled(focused) && worktree !== null ? focused.id : null;

  // "Go to file" and "Go to line" are modes of the command palette.
  usePaletteMode(filesMode, offered);
  usePaletteMode(lineMode);
  const frontFile = front ? docId : null;
  useEffect(() => {
    setFrontFile(frontFile);
    return () => setFrontFile(null);
  }, [frontFile]);

  const cycle = (delta: -1 | 1) => {
    const index = files.findIndex((entry) => entry.tab.id === focused?.id);
    const next = files[(index + delta + files.length) % files.length];
    if (next) useWorkspace.getState().activateTab(next.pane.id, next.tab.id);
  };

  const commands: Command[] = [
    {
      id: "editor.save",
      title: "Save file",
      group: "Editor",
      shortcut: "Mod+S",
      keywords: ["write"],
      enabled: front && (docId !== null || untitled !== null),
      run: async () => {
        if (docId) await saveDoc(docId);
        else if (untitled) askSave(untitled);
      },
    },
    {
      id: "editor.run",
      title: "Run file",
      group: "Editor",
      keywords: ["play", "start", "execute", "terminal"],
      enabled: front && docId !== null && file !== null && canRun(file.path),
      run: async () => {
        if (docId) await runDoc(docId);
      },
    },
    {
      id: "editor.saveAs",
      title: "Save as…",
      group: "Editor",
      shortcut: SAVE_AS_SHORTCUT,
      keywords: ["write", "new file", "untitled", "name"],
      enabled: front && untitled !== null,
      run: () => {
        if (untitled) askSave(untitled);
      },
    },
    {
      id: "editor.close",
      title: "Close file",
      group: "Editor",
      shortcut: "Mod+W",
      keywords: ["tab"],
      enabled: front && focused?.kind === "editor",
      run: () => {
        const workspace = useWorkspace.getState();
        const pane = focusedPane(workspace);
        if (pane && focused) workspace.closeTab(pane.id, focused.id);
      },
    },
    {
      id: "editor.next",
      title: "Next open file",
      group: "Editor",
      // With Shift held the key arrives as "}", not "]".
      shortcut: "Mod+Shift+]",
      keywords: ["tab", "switch"],
      enabled: front && files.length > 1,
      run: () => cycle(1),
    },
    {
      id: "editor.previous",
      title: "Previous open file",
      group: "Editor",
      shortcut: "Mod+Shift+[",
      keywords: ["tab", "switch"],
      enabled: front && files.length > 1,
      run: () => cycle(-1),
    },
    {
      id: "editor.goToFile",
      title: "Go to file",
      group: "Editor",
      shortcut: "Mod+P",
      over: ["palette"],
      keywords: ["quick open", "find", "search", "open"],
      enabled: offered && worktree !== null,
      run: () => openPalette(""),
    },
    {
      id: "editor.goToLine",
      title: "Go to line",
      group: "Editor",
      // VS Code's key on every platform, the Mac included.
      shortcut: "Ctrl+G",
      over: ["palette"],
      keywords: ["jump", "line number", "column"],
      run: () => openPalette(":"),
    },
    {
      id: "editor.newFile",
      title: "New file",
      group: "Editor",
      keywords: ["create", "add", "open"],
      enabled: offered && worktree !== null,
      run: () => {
        // An editor tab with no file: an untitled buffer, named when it is saved.
        const workspace = useWorkspace.getState();
        const blank = findTab(workspace, isUntitled);
        if (blank) workspace.activateTab(blank.pane.id, blank.tab.id);
        else workspace.openTab("editor", { fresh: true });
      },
    },
    ...files.map(({ pane, tab }): Command => {
      const { root, path } = parseFileRef(tab.ref) ?? { root: "", path: "" };
      return {
        id: `editor.show.${root}/${path}`,
        // The path, not the name: several open files may share a name.
        title: `Open file: ${path}`,
        group: "Editor",
        keywords: [root, "switch"],
        run: () => {
          useShell.getState().dismissWelcome();
          useWorkspace.getState().activateTab(pane.id, tab.id);
        },
      };
    }),
  ];
  useCommands(commands);

  return null;
}
