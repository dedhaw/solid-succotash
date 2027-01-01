/** Types while each cover is open over each kind of view: nothing may reach the view. */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type Ref, useImperativeHandle, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openFile } from "../features/editor/open";
import { useDrawerStore } from "../features/mobile/drawer";
import { PairPrompt } from "../features/mobile/PairScreen";
import { newTerminalTab } from "../features/terminal/terminals";
import type { XtermHandle, XtermProps } from "../features/terminal/Xterm";
import { App } from "./App";
import { runCommand, useCommandStore } from "./commands";
import { topCover, useCovers } from "./covers";
import { confirm, settleConfirm, useOverlays } from "./overlays";
import { useShell } from "./store";
import { resetWorkspace, useWorkspace } from "./workspace/store";
import { useRepoOpening, useRepoPrompt } from "./workspace/sync";

// xterm and CodeMirror need real layout. These have the class and the focus of the real ones.
vi.mock("../features/terminal/Xterm", () => ({
  Xterm: ({ ref, label }: XtermProps) => {
    const field = useRef<HTMLTextAreaElement>(null);
    useImperativeHandle(
      ref as Ref<XtermHandle>,
      () =>
        // Cast: only what these tests reach, so a new member of the handle does not break them.
        ({
          write: () => {},
          reset: () => {},
          focus: () => field.current?.focus(),
          fit: () => {},
          size: () => ({ cols: 80, rows: 24 }),
        }) as Partial<XtermHandle> as XtermHandle,
    );
    return <textarea ref={field} className="xterm-helper-textarea" aria-label={label} />;
  },
}));
vi.mock("../features/editor/CodeEditor", () => ({
  CodeEditor: ({ path }: { path: string }) => (
    <textarea className="cm-content" aria-label={`Contents of ${path}`} />
  ),
}));

const repo = { id: "r1", path: "/code/app", name: "app" };
const worktree = {
  repo: "r1",
  path: "/code/app",
  branch: "main",
  head: "abc",
  detached: false,
  bare: false,
  locked: false,
  prunable: false,
  main: true,
  dirty: false,
};
const session = {
  id: "t1",
  title: "zsh",
  cwd: "/code/app",
  shell: true,
  created_at_ms: 1,
  exit_code: null,
};

beforeEach(() => {
  const routes: Record<string, unknown> = {
    "GET /api/worktrees": [{ repo, worktrees: [worktree], error: null }],
    "GET /api/agents/sessions": [],
    "GET /api/fs/tree": { path: "", entries: [], truncated: false },
    "GET /api/fs/file": { path: "a.txt", content: "", size: 0, modified_ms: 1 },
    "GET /api/terminal": [session],
    "POST /api/terminal": session,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${new URL(String(input)).pathname}`;
      return new Response(JSON.stringify(routes[key] ?? {}), { status: 200 });
    }),
  );
  window.history.replaceState(null, "", "/");
  useShell.setState({ settings: null, activeWorktree: "/code/app", welcomeDismissed: false });
  resetWorkspace();
  useRepoPrompt.setState({ open: false });
  useRepoOpening.setState({ opening: null });
  useCommandStore.setState({ paletteOpen: false });
  useOverlays.setState({ confirm: null });
  useDrawerStore.setState({ open: false });
});

afterEach(() => {
  vi.unstubAllGlobals();
  // Every cover that opened has closed with its window.
  expect(useCovers.getState().covers).toEqual([]);
});

type View = "terminal" | "agent" | "editor";
const FIELD: Record<View, string> = {
  terminal: ".xterm-helper-textarea",
  agent: ".ag-input",
  editor: ".cm-content",
};

/** The app with one of the views in front, its field focused. */
async function over(view: View): Promise<HTMLTextAreaElement> {
  render(<App />);
  await screen.findByRole("button", { name: "Switch repository" });
  if (view === "terminal") act(() => newTerminalTab());
  if (view === "editor") act(() => openFile("/code/app", "a.txt"));
  const field = await waitFor(() => {
    const found = document.querySelector<HTMLTextAreaElement>(`.st-view.st-on ${FIELD[view]}`);
    if (!found) throw new Error(`no ${view}`);
    return found;
  });
  act(() => field.focus());
  await userEvent.keyboard("ab");
  expect(field.value).toBe("ab");
  return field;
}

interface CoverCase {
  open: () => unknown;
  close: () => unknown;
  /** The cover leaves the view in use: focus moves, but nothing is inert. */
  menu?: true;
}

const pressEscape = () => userEvent.keyboard("{Escape}");
const covers: Record<string, CoverCase> = {
  settings: { open: () => useShell.getState().openSettings("shortcuts"), close: pressEscape },
  palette: { open: () => useCommandStore.getState().setPaletteOpen(true), close: pressEscape },
  confirm: {
    open: () => void confirm({ title: "Delete it?", confirmLabel: "Delete", danger: true }),
    close: () => settleConfirm(false),
  },
  "new workspace": { open: () => runCommand("workspace.new"), close: pressEscape },
  "connect screen": {
    open: () => useShell.getState().setDaemonStatus("offline"),
    close: () => useShell.getState().setDaemonStatus("online"),
  },
  "pairing link": {
    open: () => {
      const target = { url: "http://100.64.0.1:7433", code: "abc" };
      const prompt = render(<PairPrompt target={target} onClose={() => prompt.unmount()} />);
    },
    close: () => userEvent.click(screen.getByRole("button", { name: "Cancel" })),
  },
  opening: {
    open: () => useRepoOpening.setState({ opening: { name: "site" } as never }),
    close: () => useRepoOpening.setState({ opening: null }),
  },
  notifications: {
    open: () => fireEvent.click(screen.getByRole("button", { name: /^Needs your attention/ })),
    close: pressEscape,
    menu: true,
  },
  repositories: {
    open: () => fireEvent.click(screen.getByRole("button", { name: "Switch repository" })),
    close: pressEscape,
    menu: true,
  },
};

/** What `matchMedia` says yes to. */
function media(...parts: string[]) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: parts.some((part) => query.includes(part)),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe.each(["terminal", "agent", "editor"] as const)("over the %s", (view) => {
  it.each(Object.keys(covers))("%s takes the keyboard, and gives it back", async (name) => {
    const { open, close, menu } = covers[name] as CoverCase;
    const field = await over(view);
    await act(async () => void open());
    // The connect screen gives a machine that only restarts a moment first.
    await waitFor(() => expect(topCover()).not.toBeNull(), { timeout: 3000 });
    const cover = useCovers.getState().covers.at(-1)?.element;
    expect(cover).toContainElement(document.activeElement as HTMLElement);
    if (!menu) expect(field.closest("[inert]")).not.toBeNull();

    await userEvent.keyboard("rm");
    expect(field.value).toBe("ab");

    await act(async () => void (await close()));
    await waitFor(() => expect(topCover()).toBeNull());
    expect(field.closest("[inert]")).toBeNull();
    expect(field).toHaveFocus();
    await userEvent.keyboard("cd");
    expect(field.value).toBe("abcd");
  });
});

describe("covers", () => {
  it("the phone's drawer takes the keyboard from the stage; closing it brings no keyboard up", async () => {
    media("max-width", "pointer: coarse");
    const field = await over("agent");
    act(() => field.blur());
    act(() => useDrawerStore.setState({ open: true }));
    expect(topCover()).toBe("drawer");
    expect(field.closest("[inert]")).not.toBeNull();
    expect(document.getElementById("sidebar")).toContainElement(
      document.activeElement as HTMLElement,
    );
    act(() => useDrawerStore.setState({ open: false }));
    expect(field.closest("[inert]")).toBeNull();
    expect(field).not.toHaveFocus();
  });

  it("no shortcut acts on what Settings or a dialog hides", async () => {
    await over("editor");
    const tabs = () => useWorkspace.getState().panes.flatMap((pane) => pane.tabs).length;
    const before = tabs();
    act(() => useShell.getState().openSettings("shortcuts"));
    await userEvent.keyboard("{Control>}n{/Control}{Control>}w{/Control}");
    expect(tabs()).toBe(before);
    // The palette still opens over Settings, and what is picked there runs.
    await userEvent.keyboard("{Control>}k{/Control}");
    expect(topCover()).toBe("palette");
    await pressEscape();
    await waitFor(() => expect(topCover()).toBe("settings"));
    act(() => void confirm({ title: "Sure?", confirmLabel: "Yes" }));
    await userEvent.keyboard("{Control>}k{/Control}");
    expect(topCover()).toBe("dialog");
    act(() => settleConfirm(false));
    await pressEscape();
    expect(topCover()).toBeNull();
    await userEvent.keyboard("{Control>}n{/Control}");
    expect(tabs()).toBe(before + 1);
  });

  it("one that closes under another leaves the way back to the view", async () => {
    const field = await over("terminal");
    act(() => useShell.getState().openSettings("shortcuts"));
    act(() => void confirm({ title: "Sure?", confirmLabel: "Yes" }));
    act(() => useShell.getState().closeSettings());
    expect(topCover()).toBe("dialog");
    act(() => settleConfirm(false));
    expect(field).toHaveFocus();
  });

  it("a repository that opens behind Settings leaves it the keyboard and Escape", async () => {
    const field = await over("agent");
    const load = (opening: unknown) => useRepoOpening.setState({ opening: opening as never });
    act(() => useShell.getState().openSettings("network"));
    const address = screen.getByLabelText("Address");
    act(() => address.focus());
    act(() => load({ name: "site" }));
    expect(address).toHaveFocus();
    await pressEscape();
    // Settings has gone; the loader it was over still keeps the view out of reach.
    expect(topCover()).toBe("opening");
    await userEvent.keyboard("rm");
    expect(field.value).toBe("ab");
    act(() => load(null));
    expect(field).toHaveFocus();

    // The other way round: loaded first, then Settings closes.
    act(() => useShell.getState().openSettings("network"));
    act(() => load({ name: "site" }));
    act(() => load(null));
    expect(topCover()).toBe("settings");
    await pressEscape();
    expect(field).toHaveFocus();
  });

  it("with nowhere to go back to, the view in front gets the keyboard", async () => {
    const field = await over("terminal");
    act(() => field.blur());
    act(() => useShell.getState().openSettings("shortcuts"));
    await pressEscape();
    expect(field).toHaveFocus();
  });
});
