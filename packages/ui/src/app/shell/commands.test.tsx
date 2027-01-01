import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NARROW_QUERY, useDrawerStore } from "../../features/mobile/drawer";
import {
  CommandLayer,
  formatShortcut,
  listCommands,
  openPalette,
  shortcutsOf,
  useCommandStore,
  useCommands,
} from "../commands";
import { useShell } from "../store";
import { focusedTab, type Tab } from "../workspace/model";
import { resetWorkspace, useWorkspace } from "../workspace/store";
import { useRepoPrompt } from "../workspace/sync";
import { ShellCommands } from "./commands";
import { stopRename, useRenaming } from "./rename";

const workspace = () => useWorkspace.getState();
const command = (id: string) => listCommands().find((candidate) => candidate.id === id);
const keysOf = (id: string) => shortcutsOf(command(id) ?? {});
const refs = () => workspace().panes.map((pane) => pane.tabs.map((tab) => tab.ref ?? tab.kind));
const front = () => focusedTab(workspace());

function platform(value: string) {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(value);
}

const REPO = { id: "r1", name: "app", path: "/code/app" };

/** One pane holding these tabs, the last in front, in a window with a repository open. */
const onePane = (tabs: Tab[]) => ({
  repo: REPO,
  layout: "single" as const,
  tree: { type: "pane" as const, id: "p1" },
  panes: [{ id: "p1", tabs, active: tabs[tabs.length - 1]?.id ?? "" }],
  focusedPane: "p1",
});

/** Puts the tabs on screen and lets the commands catch up. */
async function show(...tabs: Tab[]) {
  useWorkspace.setState(onePane(tabs));
  await settle();
}

async function settle() {
  for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
}

const AGENT: Tab = { id: "a1", kind: "agent", ws: null };
const TERM: Tab = { id: "t1", kind: "term", ref: "term-1", title: "Terminal 1" };
const PAGE: Tab = { id: "b1", kind: "browser", ref: "http://localhost:5173/" };
const FILE: Tab = { id: "e1", kind: "editor", ref: "/code/app\nREADME.md" };
const DRAW: Tab = { id: "d1", kind: "draw" };

interface Keys {
  key: string;
  code?: string;
  meta?: boolean;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
}

/** Presses a key and waits for the command it ran. True when a command took it. */
async function press(keys: Keys, target: EventTarget = document.body): Promise<boolean> {
  const event = new KeyboardEvent("keydown", {
    key: keys.key,
    code: keys.code,
    metaKey: keys.meta,
    ctrlKey: keys.ctrl,
    shiftKey: keys.shift,
    altKey: keys.alt,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  await settle();
  return event.defaultPrevented;
}

const W = { key: "w", code: "KeyW" };
const TAB = { key: "Tab", code: "Tab" };
const arrow = (name: string) => ({
  key: `Arrow${name}`,
  code: `Arrow${name}`,
  meta: true,
  alt: true,
});

/** Something that has the keyboard inside a terminal. */
function terminalInput(): HTMLElement {
  const xterm = document.createElement("div");
  xterm.className = "xterm";
  const input = document.createElement("textarea");
  xterm.appendChild(input);
  document.body.appendChild(xterm);
  return input;
}

function Window() {
  return (
    <>
      <ShellCommands />
      <CommandLayer />
    </>
  );
}

/** A feature with a close command of its own, as the editor has. */
function Editor() {
  const editor = useWorkspace((state) => focusedTab(state)?.kind === "editor");
  useCommands([
    {
      id: "editor.close",
      title: "Close file",
      group: "Editor",
      shortcut: "Mod+W",
      enabled: editor,
      run: () => {},
    },
  ]);
  return null;
}

beforeEach(() => {
  platform("MacIntel");
  localStorage.clear();
  useShell.setState({ activeWorktree: null, welcomeDismissed: true });
  resetWorkspace();
});

afterEach(() => {
  document.body.replaceChildren();
});

describe("Mod+W", () => {
  it("closes the tab in front when its feature has no close key of its own", async () => {
    render(<Window />);
    await show(TERM, AGENT);
    expect(keysOf("shell.closeTab")).toEqual(["Mod+W"]);
    expect(await press({ ...W, meta: true })).toBe(true);
    expect(refs()).toEqual([["term-1"]]);

    await show(AGENT, DRAW);
    expect(await press({ ...W, meta: true })).toBe(true);
    expect(refs()).toEqual([["agent"]]);
  });

  it("leaves a terminal, a file and a browser tab to their own command", async () => {
    render(<Window />);
    for (const tab of [TERM, PAGE, FILE]) {
      await show(AGENT, tab);
      // Still in the palette, without the key.
      expect(command("shell.closeTab")).toBeDefined();
      expect(keysOf("shell.closeTab")).toEqual([]);
      expect(await press({ ...W, meta: true })).toBe(false);
      expect(workspace().panes[0]?.tabs).toHaveLength(2);
    }
  });

  it("is held by one command at a time, beside a feature's own", async () => {
    render(
      <>
        <Window />
        <Editor />
      </>,
    );
    for (const [tab, holder] of [
      [AGENT, "shell.closeTab"],
      [FILE, "editor.close"],
    ] as const) {
      await show(DRAW, tab);
      const holders = listCommands().filter((candidate) =>
        shortcutsOf(candidate).some((keys) => formatShortcut(keys) === "⌘W"),
      );
      expect(holders.map((candidate) => candidate.id)).toEqual([holder]);
    }
  });

  it("is nobody's while the welcome screen covers the panes", async () => {
    render(<Window />);
    useWorkspace.setState({ ...onePane([DRAW, AGENT]), repo: null });
    useShell.setState({ welcomeDismissed: false });
    await settle();
    expect(keysOf("shell.closeTab")).toEqual([]);
    expect(await press({ ...W, meta: true })).toBe(false);
    expect(await press({ ...TAB, ctrl: true })).toBe(false);
    expect(workspace().panes[0]?.tabs).toHaveLength(2);
  });

  it("outside a Mac is Control+W, and a terminal that has the focus keeps it", async () => {
    platform("Win32");
    const tabs = () => workspace().panes[0]?.tabs.map((tab) => tab.id);
    render(<Window />);
    await show(TERM, AGENT);
    expect(keysOf("shell.closeTab")).toEqual(["Ctrl+W"]);

    expect(await press({ ...W, ctrl: true }, terminalInput())).toBe(false);
    expect(tabs()).toEqual(["t1", "a1"]);
    expect(await press({ ...W, ctrl: true })).toBe(true);
    expect(tabs()).toEqual(["t1"]);
    // A terminal tab in front has no close key there at all.
    expect(await press({ ...W, ctrl: true })).toBe(false);
    expect(tabs()).toEqual(["t1"]);
  });
});

describe("tabs", () => {
  it("reopens the last closed tab on Mod+Shift+T", async () => {
    render(<Window />);
    await show(AGENT, PAGE);
    expect(command("shell.reopenTab")).toBeUndefined();
    workspace().closeTab("p1", "b1");
    await settle();
    expect(refs()).toEqual([["agent"]]);
    expect(await press({ key: "T", code: "KeyT", meta: true, shift: true })).toBe(true);
    expect(refs()).toEqual([["agent", "http://localhost:5173/"]]);
    expect(front()?.kind).toBe("browser");
    await settle();
    expect(command("shell.reopenTab")).toBeUndefined();
  });

  it("steps through the pane's tabs with Mod+Alt+arrows and Control+Tab", async () => {
    render(<Window />);
    await show(AGENT, TERM, PAGE);
    await press(arrow("Right"));
    expect(front()?.id).toBe("a1");
    await press(arrow("Left"));
    expect(front()?.id).toBe("b1");
    await press({ ...TAB, ctrl: true });
    expect(front()?.id).toBe("a1");
    await press({ ...TAB, ctrl: true, shift: true });
    await press({ ...TAB, ctrl: true, shift: true });
    expect(front()?.id).toBe("t1");
    // The terminal keeps Control+Tab while it has the focus.
    expect(await press({ ...TAB, ctrl: true }, terminalInput())).toBe(false);
    expect(front()?.id).toBe("t1");
  });

  it("has no tab to step to, or other tab to close, in a pane of one", async () => {
    render(<Window />);
    await show(AGENT);
    expect(command("shell.nextTab")).toBeUndefined();
    expect(command("shell.previousTab")).toBeUndefined();
    expect(command("shell.closeOtherTabs")).toBeUndefined();
    expect(command("shell.closeAllTabs")).toBeUndefined();
    expect(await press({ ...TAB, ctrl: true })).toBe(false);
  });

  it("renames the tab in front: in the strip, or in the sidebar when the pane is alone", async () => {
    render(<Window />);
    await show(AGENT, TERM);
    await command("shell.renameTab")?.run();
    expect(useRenaming.getState()).toMatchObject({ tabId: "t1", place: "strip" });
    stopRename();

    workspace().setSidebarOpen(false);
    await show(TERM);
    await command("shell.renameTab")?.run();
    expect(useRenaming.getState()).toMatchObject({ tabId: "t1", place: "sidebar" });
    expect(workspace().sidebarOpen).toBe(true);
    stopRename();

    // A typed name can be taken back.
    expect(command("shell.resetTabName")).toBeUndefined();
    workspace().renameTab("t1", "mine");
    await settle();
    await command("shell.resetTabName")?.run();
    expect(front()?.name).toBeUndefined();
  });

  it("closes the other tabs, or all of them, from the palette only", async () => {
    render(<Window />);
    await show(AGENT, TERM, PAGE);
    expect(keysOf("shell.closeOtherTabs")).toEqual([]);
    expect(keysOf("shell.closeAllTabs")).toEqual([]);
    await command("shell.closeOtherTabs")?.run();
    expect(refs()).toEqual([["http://localhost:5173/"]]);
    await show(TERM, PAGE);
    await command("shell.closeAllTabs")?.run();
    expect(refs()).toEqual([["agent"]]);
  });
});

describe("panes", () => {
  it("focuses the next and the previous pane with Mod+Alt+Down and Up", async () => {
    render(<Window />);
    await show(AGENT);
    expect(command("shell.nextPane")).toBeUndefined();
    workspace().setLayout("cols3");
    await settle();
    const [first, second, third] = workspace().panes.map((pane) => pane.id);
    expect(workspace().focusedPane).toBe(first);
    await press(arrow("Down"));
    expect(workspace().focusedPane).toBe(second);
    await press(arrow("Up"));
    await press(arrow("Up"));
    expect(workspace().focusedPane).toBe(third);
  });

  it("lets go of the keyboard held in the pane it leaves", async () => {
    render(<Window />);
    await show(AGENT);
    workspace().setLayout("cols2");
    await settle();
    const pane = document.createElement("section");
    pane.dataset.pane = workspace().focusedPane;
    const input = document.createElement("textarea");
    pane.appendChild(input);
    document.body.appendChild(pane);
    input.focus();
    expect(document.activeElement).toBe(input);
    await press(arrow("Down"), input);
    expect(document.activeElement).toBe(document.body);
  });
});

describe("views", () => {
  it("shows the terminal on Mod+J and Control+backquote: the open one, else a new one", async () => {
    render(<Window />);
    await show(TERM, AGENT);
    expect(await press({ key: "j", code: "KeyJ", meta: true })).toBe(true);
    expect(front()?.id).toBe("t1");

    await show(AGENT);
    expect(await press({ key: "`", code: "Backquote", ctrl: true })).toBe(true);
    expect(workspace().panes[0]?.tabs.map((tab) => tab.kind)).toEqual(["agent", "term"]);
    expect(front()?.kind).toBe("term");
  });

  it("shows Files and Changes in the Environment tray on Mod+Shift+E and G", async () => {
    render(<Window />);
    await show(AGENT);
    expect(await press({ key: "G", code: "KeyG", meta: true, shift: true })).toBe(true);
    expect(workspace().trayTab).toBe("changes");
    expect(await press({ key: "E", code: "KeyE", meta: true, shift: true })).toBe(true);
    expect(workspace().trayTab).toBe("files");
    // Open because the window has room: nothing to choose.
    expect(workspace().trayOpen).toBeNull();
  });

  it("opens a tray that was pushed away", async () => {
    render(<Window />);
    await show(AGENT);
    workspace().setTrayOpen(false);
    await settle();
    expect(await press({ key: "G", code: "KeyG", meta: true, shift: true })).toBe(true);
    expect(workspace().trayTab).toBe("changes");
    // Open: by choice (true) in a window too small for it, else as the window has it (null).
    expect(workspace().trayOpen).not.toBe(false);
  });

  it("drops the Environment menu down over split panes, and closes it with Mod+Alt+B", async () => {
    render(<Window />);
    await show(AGENT);
    workspace().setLayout("cols2");
    workspace().setTrayOpen(false);
    await settle();
    expect(workspace().trayMenuOpen).toBe(false);
    expect(await press({ key: "G", code: "KeyG", meta: true, shift: true })).toBe(true);
    expect(workspace().trayTab).toBe("changes");
    expect(workspace().trayMenuOpen).toBe(true);
    // The menu is not the tray a person pushed away over a single pane.
    expect(workspace().trayOpen).toBe(false);
    expect(await press({ key: "b", code: "KeyB", meta: true, alt: true })).toBe(true);
    expect(workspace().trayMenuOpen).toBe(false);
  });

  it("drops the menu down over a terminal, which stays in front", async () => {
    render(<Window />);
    await show(AGENT, TERM);
    expect(await press({ key: "G", code: "KeyG", meta: true, shift: true })).toBe(true);
    expect(front()?.id).toBe("t1");
    expect(workspace().trayTab).toBe("changes");
    expect(workspace().trayMenuOpen).toBe(true);
  });

  it("offers a narrow screen agents and terminals: no tray, no panes, no other tabs", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === NARROW_QUERY,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    try {
      render(<Window />);
      await show(AGENT);
      const ids = () => listCommands().map(({ id }) => id);
      expect(ids()).toEqual(expect.arrayContaining(["shell.show.agents", "shell.show.terminal"]));
      for (const id of [
        ...["shell.show.editor", "shell.show.browser", "shell.show.diagrams"],
        ...["shell.tray", "shell.tray.files", "shell.tray.changes"],
        ...["layout.toggleSplit", "layout.split.right", "layout.cols2"],
      ]) {
        expect(ids()).not.toContain(id);
      }
      // One that is open can still be gone to.
      await show(AGENT, PAGE);
      expect(ids()).toContain("shell.show.browser");
      expect(ids()).not.toContain("shell.show.editor");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("has no tray to show with no repository", async () => {
    render(<Window />);
    await show(TERM, PAGE);
    expect(command("shell.tray.files")).toBeDefined();
    useWorkspace.setState({ ...onePane([AGENT]), repo: null });
    await settle();
    expect(command("shell.tray.changes")).toBeUndefined();
  });
});

describe("the palette's keys", () => {
  afterEach(() => act(() => useCommandStore.getState().setPaletteOpen(false)));

  it("switch another mode to the commands, and close the palette from there", async () => {
    render(<Window />);
    const palette = () => useCommandStore.getState();
    const keys = { key: "p", code: "KeyP", meta: true, shift: true };
    act(() => openPalette(""));
    await act(() => press(keys));
    expect(palette()).toMatchObject({ paletteOpen: true, paletteText: ">" });
    await act(() => press(keys));
    expect(palette().paletteOpen).toBe(false);
  });
});

describe("repositories and workspaces", () => {
  const main = { branch: "main", dirty: false, detached: false, bare: false, locked: false };
  const entry = (id: string, count = 1) => ({
    repo: { id, name: id, path: `/code/${id}` },
    error: null,
    worktrees: Array.from({ length: count }, (_, at) => ({
      ...main,
      repo: id,
      path: at === 0 ? `/code/${id}` : `/code/${id}-${at}`,
      branch: at === 0 ? "main" : `feat/${at}`,
      head: "abc1234",
      prunable: false,
      main: at === 0,
    })),
  });

  it("offers every other repository by name, and opens the one chosen", async () => {
    render(<Window />);
    workspace().syncDaemon([entry("app"), entry("site")], []);
    workspace().openRepo("app");
    await settle();
    expect(command("repo.open.app")).toBeUndefined();
    await command("repo.open.site")?.run();
    expect(workspace().repo?.id).toBe("site");
    await settle();
    expect(command("repo.open.app")?.title).toBe("Open repository: app");
  });

  it("asks for a repository on Mod+O", async () => {
    useRepoPrompt.setState({ open: false });
    render(<Window />);
    expect(await press({ key: "o", code: "KeyO", meta: true })).toBe(true);
    expect(useRepoPrompt.getState().open).toBe(true);
  });

  it("gives the first nine workspaces a number key; the rest are in the palette", async () => {
    render(<Window />);
    workspace().syncDaemon([entry("app", 11)], []);
    workspace().openRepo("app");
    await settle();
    expect(keysOf("workspace.select.9")).toEqual(["Mod+9"]);
    expect(keysOf("workspace.select.10")).toEqual([]);
    await command("workspace.select.10")?.run();
    expect(workspace().workspaceId).toBe("/code/app-9");
  });

  it("opens the drawer, not the column, with Mod+B on a narrow screen", async () => {
    const matchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("max-width"),
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      render(<Window />);
      await show(AGENT);
      const open = useDrawerStore.getState().open;
      expect(await press({ key: "b", code: "KeyB", meta: true })).toBe(true);
      expect(useDrawerStore.getState().open).toBe(!open);
      expect(workspace().sidebarOpen).toBe(true);
      await press({ key: "b", code: "KeyB", meta: true });
      expect(useDrawerStore.getState().open).toBe(open);
    } finally {
      window.matchMedia = matchMedia;
    }
  });
});

describe("layouts and settings", () => {
  it("applies a layout by name, and does not offer the one already there", async () => {
    render(<Window />);
    await show(AGENT, TERM);
    expect(command("layout.single")).toBeUndefined();
    await command("layout.grid")?.run();
    await settle();
    expect(workspace().panes).toHaveLength(4);
    expect(command("layout.grid")).toBeUndefined();
    // Nothing that was open is lost on the way back.
    await command("layout.single")?.run();
    expect(workspace().panes[0]?.tabs.map((tab) => tab.id)).toEqual(
      expect.arrayContaining(["a1", "t1"]),
    );
  });

  it("moves the tab in front to a new pane beside or below", async () => {
    render(<Window />);
    await show(AGENT, TERM, PAGE);
    await command("layout.split.bottom")?.run();
    expect(workspace().tree).toMatchObject({ type: "split", dir: "col" });
    expect(refs()).toEqual([["agent", "term-1"], ["http://localhost:5173/"]]);
  });

  it("opens settings on Mod+comma, and each page of them by name", async () => {
    render(<Window />);
    expect(await press({ key: ",", code: "Comma", meta: true })).toBe(true);
    expect(useShell.getState().settings).toBe("");
    await command("settings.open.network")?.run();
    expect(useShell.getState().settings).toBe("network");
    useShell.getState().closeSettings();
  });
});
