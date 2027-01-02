import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { PING_TIMEOUT_MS, resetDaemon, setDaemon } from "../lib/daemon";
import { App } from "./App";
import { runCommand, useCommandStore } from "./commands";
import { useShell } from "./store";
import { resetWorkspace, useWorkspace } from "./workspace/store";
import { refreshWorktrees, useRepoOpening, useRepoPrompt } from "./workspace/sync";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
  window.history.replaceState(null, "", "/");
  useShell.setState({ settings: null, activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  useRepoPrompt.setState({ open: false });
  useRepoOpening.setState({ opening: null });
});

/** Answers every `min-width` media query: a wide window (true) or a small one (false). */
function windowWidth(wide: boolean) {
  const matchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width") ? wide : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })) as unknown as typeof window.matchMedia;
  onTestFinished(() => {
    window.matchMedia = matchMedia;
  });
}

function respondWith(routes: Record<string, unknown>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const key = `${init?.method ?? "GET"} ${url.pathname}`;
      return new Response(JSON.stringify(routes[key] ?? {}), { status: 200 });
    }),
  );
}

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
const feature = { ...worktree, path: "/code/app-feature", branch: "feat/login", main: false };

describe("Welcome screen", () => {
  beforeEach(() => useShell.setState({ welcomeDismissed: false }));

  it("is almost blank: the prompt, the pill, and no panes", () => {
    const { container } = render(<App />);
    expect(screen.getByRole("button", { name: "Open a repository" })).toBeInTheDocument();
    expect(container.querySelector(".shell")).toHaveAttribute("data-welcome", "shown");
    expect(container.querySelector(".shell")).toHaveAttribute("data-sidebar", "pill");
    expect(screen.getByText("Workspace")).toBeInTheDocument();
    // The pill holds Account and Settings; the lists are out of reach.
    expect(screen.getByRole("button", { name: "Account" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Workspace" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument();
  });

  it("opens a repository by path and lands in its main worktree", async () => {
    const routes: Record<string, unknown> = {
      "POST /api/worktrees/repos": repo,
      "GET /api/worktrees": [],
      "GET /api/fs/tree": { path: "", entries: [], truncated: false },
    };
    respondWith(routes);
    const { container } = render(<App />);
    await userEvent.click(screen.getByRole("button", { name: "Open a repository" }));
    const open = screen.getByRole("button", { name: "Open" });
    expect(open).toBeDisabled();
    const path = screen.getByLabelText("Path of the repository to open");
    expect(path).toHaveFocus();
    await userEvent.type(path, "/code/app");
    // Once opened, the daemon lists the repository with its main worktree.
    routes["GET /api/worktrees"] = [{ repo, worktrees: [worktree], error: null }];
    await userEvent.click(open);

    await waitFor(() => expect(useShell.getState().activeWorktree).toBe("/code/app"));
    expect(container.querySelector(".shell")).toHaveAttribute("data-welcome", "hidden");
    expect(container.querySelector(".shell")).toHaveAttribute("data-sidebar", "open");
    expect(screen.getByRole("button", { name: "Switch repository" })).toHaveTextContent("app");
    const lists = within(screen.getByRole("navigation", { name: "Workspace" }));
    expect(lists.getByRole("button", { name: /^main/ })).toHaveAttribute("aria-current", "true");
  });

  it("says why a repository could not be opened", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        init?.method === "POST" && String(input).includes("/api/worktrees/repos")
          ? new Response(JSON.stringify({ error: "Not a git repository" }), { status: 400 })
          : new Response("[]", { status: 200 }),
      ),
    );
    render(<App />);
    await userEvent.click(screen.getByRole("button", { name: "Open a repository" }));
    await userEvent.type(screen.getByLabelText("Path of the repository to open"), "/nope{Enter}");
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(useShell.getState().activeWorktree).toBeNull();
    // The loader went with the failure: the path field and its error are back.
    expect(useRepoOpening.getState().opening).toBeNull();
    expect(screen.queryByText("Opening nope…")).not.toBeInTheDocument();
  });

  it("shows the loader with the repository's name from the pick until it is open", async () => {
    let answer: (response: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const { pathname } = new URL(String(input));
        if (init?.method === "POST" && pathname === "/api/worktrees/repos") {
          return new Promise<Response>((resolve) => {
            answer = resolve;
          });
        }
        const body =
          pathname === "/api/worktrees" ? [{ repo, worktrees: [worktree], error: null }] : {};
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    render(<App />);
    await userEvent.click(screen.getByRole("button", { name: "Open a repository" }));
    await userEvent.type(
      screen.getByLabelText("Path of the repository to open"),
      "/code/app/{Enter}",
    );

    const focused: (string | null)[] = [];
    const onFocus = (event: FocusEvent) =>
      focused.push((event.target as Element).getAttribute("aria-label"));
    document.addEventListener("focusin", onFocus);
    onTestFinished(() => document.removeEventListener("focusin", onFocus));

    const label = await screen.findByText("Opening app…");
    expect(label.closest("[role=status]")).toHaveAttribute("data-size", "stage");
    expect(useShell.getState().activeWorktree).toBeNull();

    await act(async () => answer(new Response(JSON.stringify(repo), { status: 200 })));
    await waitFor(() => expect(useShell.getState().activeWorktree).toBe("/code/app"));
    await waitFor(() => expect(screen.queryByText("Opening app…")).not.toBeInTheDocument());
    // The switcher has such a field too: it does not open to ask again.
    await waitFor(() => expect(focused).toContain("Message"));
    expect(focused).not.toContain("Path of the repository to open");
  });

  it("lists the repositories the daemon knows once asked, and opens one on click", async () => {
    respondWith({
      "GET /api/worktrees": [{ repo, worktrees: [worktree], error: null }],
      "GET /api/fs/tree": { path: "", entries: [], truncated: false },
    });
    render(<App />);
    await userEvent.click(screen.getByRole("button", { name: "Open a repository" }));
    const known = within(await screen.findByRole("list", { name: "Repositories" }));
    await userEvent.click(known.getByRole("button", { name: /app/ }));
    expect(useShell.getState().activeWorktree).toBe("/code/app");
  });

  it("gives way to the panes when a feature asks for its panel", () => {
    const { container } = render(<App />);
    // What "New terminal" does with no repository open.
    act(() => {
      useShell.getState().dismissWelcome();
      useShell.getState().setActiveMain("terminal");
    });
    expect(container.querySelector(".shell")).toHaveAttribute("data-welcome", "hidden");
    expect(screen.getByRole("tabpanel", { name: "Terminal" })).toBeInTheDocument();
  });

  it("says Settings in the top bar with no repository open too", () => {
    const { container } = render(<App />);
    act(() => useShell.getState().openSettings());
    expect(container.querySelector(".tb-settings-title")).toHaveAttribute("aria-hidden", "false");
    expect(screen.getByText("Workspace", { selector: ".tb-label" })).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(runCommand("shell.sidebar")).toBe(false);
    act(() => useShell.getState().closeSettings());
    expect(screen.getByText("Workspace", { selector: ".tb-label" })).toHaveAttribute(
      "aria-hidden",
      "false",
    );
  });

  it("leaves Settings to ask for a repository's path, which is typed behind it", async () => {
    render(<App />);
    act(() => useShell.getState().openSettings());
    expect(runCommand("repo.open")).toBe(true);
    expect(await screen.findByLabelText("Path of the repository to open")).toBeInTheDocument();
    expect(useShell.getState().settings).toBeNull();
  });
});

describe("App shell", () => {
  beforeEach(() => {
    respondWith({
      "GET /api/worktrees": [{ repo, worktrees: [worktree, feature], error: null }],
      "GET /api/agents/sessions": [
        {
          id: "s1",
          provider: "claude",
          worktree: "/code/app-feature",
          terminal_id: "t1",
          title: "",
          status: "running",
          exit_code: null,
          started_at_ms: 1,
        },
      ],
      "GET /api/fs/tree": { path: "", entries: [], truncated: false },
    });
    useShell.setState({ activeWorktree: "/code/app" });
  });

  it("starts solo: one agent pane with no tab strip, and the Environment tray", async () => {
    const { container } = render(<App />);
    expect(await screen.findByRole("button", { name: "Switch repository" })).toHaveTextContent(
      "app",
    );
    expect(screen.queryByRole("tablist", { name: "" })).not.toBeInTheDocument();
    expect(screen.getByRole("tabpanel", { name: "Agent" })).toBeInTheDocument();
    expect(container.querySelector(".shell")).toHaveAttribute("data-tray", "shown");
    const tray = within(screen.getByRole("complementary", { name: "Environment" }));
    expect(tray.getByRole("tab", { name: "Files" })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(tray.getByRole("tab", { name: "Changes" }));
    expect(tray.getByRole("tab", { name: "Changes" })).toHaveAttribute("aria-selected", "true");
    expect(useWorkspace.getState().trayTab).toBe("changes");
  });

  it("has no Environment button over a single pane while the tray shows, and one to bring it back", async () => {
    windowWidth(true);
    const { container } = render(<App />);
    await screen.findByRole("button", { name: "Switch repository" });
    const shell = container.querySelector(".shell");
    expect(shell).toHaveAttribute("data-tray", "shown");
    expect(screen.queryByRole("button", { name: "Environment" })).toBeNull();
    // The arrow tab at the window's edge is gone.
    expect(screen.queryByRole("button", { name: /(Show|Hide) environment/ })).toBeNull();

    // Pushed away (the command does this): the button is how it comes back.
    act(() => useWorkspace.getState().setTrayOpen(false));
    expect(shell).toHaveAttribute("data-tray", "hidden");
    expect(screen.queryByRole("complementary", { name: "Environment" })).not.toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Environment" });
    expect(button).toHaveAttribute("aria-expanded", "false");

    await userEvent.click(button);
    expect(shell).toHaveAttribute("data-tray", "shown");
    // Open is what a window this wide does anyway: the choice is dropped.
    expect(useWorkspace.getState().trayOpen).toBeNull();
    expect(screen.queryByRole("button", { name: "Environment" })).toBeNull();
  });

  it("brings the tab strip out to rename a lone agent, and puts it away again", async () => {
    windowWidth(true);
    render(<App />);
    await screen.findByRole("button", { name: "Switch repository" });
    expect(screen.queryByRole("button", { name: "New tab" })).toBeNull();
    await act(async () => runCommand("shell.renameTab"));
    const field = screen.getByRole("textbox", { name: /^Name for / });
    expect(field).toHaveFocus();
    await userEvent.type(field, "reviewer{Enter}");
    expect(useWorkspace.getState().panes[0]?.tabs[0]?.name).toBe("reviewer");
    expect(screen.queryByRole("textbox", { name: /^Name for / })).toBeNull();
    expect(screen.queryByRole("button", { name: "New tab" })).toBeNull();
  });

  it("shows no dot for a daemon that is connected, and says so when it is not", async () => {
    const { container } = render(<App />);
    await screen.findByRole("button", { name: "Switch repository" });
    await waitFor(() => expect(container.querySelector(".status-online")).toBeInTheDocument());
    expect(container.querySelector(".status")).toHaveTextContent("Connected");
    expect(container.querySelector(".status-dot")).not.toBeInTheDocument();
    act(() => useShell.getState().setDaemonStatus("offline"));
    expect(container.querySelector(".status")).toHaveTextContent("Daemon offline");
    expect(container.querySelector(".status-dot")).toBeInTheDocument();
  });

  it("drops the Environment down from the top bar over split panes", async () => {
    windowWidth(true);
    const { container } = render(<App />);
    await screen.findByRole("button", { name: /^Login/ });
    const shell = container.querySelector(".shell");
    // A single pane has the tray over it, open: no button beside it.
    expect(screen.queryByRole("button", { name: "Environment" })).toBeNull();
    await userEvent.keyboard("{Control>}[Backslash]{/Control}");
    await waitFor(() => expect(container.querySelectorAll(".st-pane")).toHaveLength(2));

    // Split: the panes take the stage and the menu is closed.
    const button = screen.getByRole("button", { name: "Environment" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(shell).toHaveAttribute("data-tray", "hidden");
    expect(screen.queryByRole("button", { name: /(Show|Hide) environment/ })).toBeNull();

    await userEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(shell).toHaveAttribute("data-tray", "menu");
    // Clicking around inside keeps it open.
    const tray = within(screen.getByRole("complementary", { name: "Environment" }));
    await userEvent.click(tray.getByRole("tab", { name: "Changes" }));
    expect(tray.getByRole("tab", { name: "Changes" })).toHaveAttribute("aria-selected", "true");
    expect(shell).toHaveAttribute("data-tray", "menu");

    // A press on a pane closes it; so does Escape, and the button itself.
    await userEvent.click(container.querySelector(".st-pane") as HTMLElement);
    expect(shell).toHaveAttribute("data-tray", "hidden");
    await userEvent.click(button);
    expect(shell).toHaveAttribute("data-tray", "menu");
    await userEvent.keyboard("{Escape}");
    expect(shell).toHaveAttribute("data-tray", "hidden");
    await userEvent.click(button);
    await userEvent.click(button);
    expect(shell).toHaveAttribute("data-tray", "hidden");

    // Back to one pane with the menu open: the menu goes, the tray is over the pane again.
    await userEvent.click(button);
    await userEvent.keyboard("{Control>}[Backslash]{/Control}");
    await waitFor(() => expect(container.querySelectorAll(".st-pane")).toHaveLength(1));
    expect(useWorkspace.getState().trayMenuOpen).toBe(false);
    expect(shell).toHaveAttribute("data-tray", "shown");
  });

  it("starts with the Environment tray pushed away in a window too small for it", async () => {
    windowWidth(false);
    const { container } = render(<App />);
    await screen.findByRole("button", { name: "Switch repository" });
    const shell = container.querySelector(".shell");
    expect(shell).toHaveAttribute("data-tray", "hidden");
    // The top bar's button opens it over the small window all the same.
    await userEvent.click(screen.getByRole("button", { name: "Environment" }));
    expect(shell).toHaveAttribute("data-tray", "shown");
    expect(useWorkspace.getState().trayOpen).toBe(true);
  });

  it("lists the repository's worktrees as workspaces, with what their agents are doing", async () => {
    render(<App />);
    const lists = within(screen.getByRole("navigation", { name: "Workspace" }));
    const row = await lists.findByRole("button", { name: /^Login/ });
    expect(row).toHaveTextContent("working");
    expect(row.querySelector(".sb-agents")).toHaveAccessibleName("claude");
    expect(lists.getByRole("button", { name: /^main/ })).toHaveAttribute("aria-current", "true");

    await userEvent.click(row);
    expect(useShell.getState().activeWorktree).toBe("/code/app-feature");
    expect(row).toHaveAttribute("aria-current", "true");
  });

  it("selects workspaces with Mod+1…9 and collapses the sidebar to the pill with Mod+B", async () => {
    const { container } = render(<App />);
    await screen.findByRole("button", { name: /^Login/ });
    await userEvent.keyboard("{Control>}2{/Control}");
    expect(useShell.getState().activeWorktree).toBe("/code/app-feature");

    await userEvent.keyboard("{Control>}b{/Control}");
    expect(container.querySelector(".shell")).toHaveAttribute("data-sidebar", "pill");
    expect(screen.queryByRole("navigation", { name: "Workspace" })).not.toBeInTheDocument();
    // With the sidebar closed the top bar says which branch this is.
    expect(container.querySelector(".tb-branch")).toHaveTextContent("/feat/login");
    await userEvent.keyboard("{Control>}b{/Control}");
    expect(container.querySelector(".shell")).toHaveAttribute("data-sidebar", "open");
  });

  it("opens a second tab: the strip appears, the tool takes the pane and the tray goes into its button", async () => {
    const { container } = render(<App />);
    await screen.findByRole("button", { name: /^Login/ });
    await userEvent.click(screen.getByRole("button", { name: "New terminal" }));

    const strip = within(screen.getByRole("tablist"));
    expect(strip.getByRole("tab", { name: /Terminal/ })).toHaveAttribute("aria-selected", "true");
    expect(strip.getByRole("tab", { name: /Agent|claude/i })).toHaveAttribute(
      "aria-selected",
      "false",
    );
    expect(screen.getByRole("tabpanel", { name: "Terminal" })).toBeInTheDocument();
    expect(screen.queryByRole("tabpanel", { name: "Agent" })).not.toBeInTheDocument();
    expect(container.querySelector(".shell")).toHaveAttribute("data-tray", "hidden");
    expect(useShell.getState().activeMain).toBe("terminal");
    const button = screen.getByRole("button", { name: "Environment" });
    await userEvent.click(button);
    expect(container.querySelector(".shell")).toHaveAttribute("data-tray", "menu");
    await userEvent.click(button);

    // The agent's view stayed mounted behind it, and comes back on a click.
    const agentView = container.querySelector('.st-view[data-kind="agent"]');
    await userEvent.click(strip.getByRole("tab", { name: /Agent|claude/i }));
    expect(container.querySelector('.st-view[data-kind="agent"]')).toBe(agentView);
    expect(agentView).toHaveClass("st-on");
    expect(container.querySelector(".shell")).toHaveAttribute("data-tray", "shown");
    expect(screen.queryByRole("button", { name: "Environment" })).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Close Terminal tab" }));
    expect(useWorkspace.getState().panes[0]?.tabs).toHaveLength(1);
  });

  it("has the Environment beside an editor, open on Files, and then as it was", async () => {
    windowWidth(true);
    const { container } = render(<App />);
    await screen.findByRole("button", { name: /^Login/ });
    const tray = within(screen.getByRole("complementary", { name: "Environment" }));
    const showing = (name: string) =>
      expect(tray.getByRole("tab", { name })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(tray.getByRole("tab", { name: "Changes" }));

    act(() => useWorkspace.getState().openTab("editor"));
    expect(container.querySelector(".shell")).toHaveAttribute("data-tray", "shown");
    showing("Files");
    // The tray's is the only file list.
    expect(screen.getAllByRole("navigation", { name: "Files" })).toHaveLength(1);
    act(() => useWorkspace.getState().openTab("agent"));
    showing("Changes");

    // A page chosen beside a file stays, from one file to the next and after.
    act(() => useWorkspace.getState().openTab("editor"));
    await userEvent.click(tray.getByRole("tab", { name: /^Agents/ }));
    act(() => useWorkspace.getState().openTab("editor", { fresh: true }));
    expect(useWorkspace.getState().trayTab).toBe("agents");
    act(() => useWorkspace.getState().openTab("agent"));
    expect(useWorkspace.getState().trayTab).toBe("agents");
  });

  it("splits side by side with Mod+\\ without remounting a tab's view, and back", async () => {
    windowWidth(true);
    const { container } = render(<App />);
    await screen.findByRole("button", { name: /^Login/ });
    const agentView = container.querySelector('.st-view[data-kind="agent"]');
    await userEvent.keyboard("{Control>}[Backslash]{/Control}");

    await waitFor(() => expect(container.querySelectorAll(".st-pane")).toHaveLength(2));
    expect(container.querySelectorAll(".st-handle")).toHaveLength(1);
    expect(container.querySelectorAll('.st-pane [role="tablist"]')).toHaveLength(2);
    expect(container.querySelector('.st-view[data-kind="agent"]')).toBe(agentView);
    // Split panes take the whole stage: the Environment is a menu in the top bar.
    expect(container.querySelector(".shell")).toHaveAttribute("data-tray", "hidden");
    expect(screen.getByRole("button", { name: "Environment" })).toBeInTheDocument();

    await userEvent.keyboard("{Control>}[Backslash]{/Control}");
    await waitFor(() => expect(container.querySelectorAll(".st-pane")).toHaveLength(1));
    expect(container.querySelector('.st-view[data-kind="agent"]')).toBe(agentView);
  });

  it("moves the visible tab into a new pane from the command palette's commands", async () => {
    const { container } = render(<App />);
    await screen.findByRole("button", { name: /^Login/ });
    await userEvent.click(screen.getByRole("button", { name: "New terminal" }));
    const terminalView = container.querySelector('.st-view[data-kind="term"]');
    expect(runCommand("layout.split.right")).toBe(true);
    await waitFor(() => expect(container.querySelectorAll(".st-pane")).toHaveLength(2));
    expect(useWorkspace.getState().layout).toBe("custom");
    expect(container.querySelector('.st-view[data-kind="term"]')).toBe(terminalView);
    expect(terminalView).toHaveClass("st-on");
  });

  it("opens and closes settings from the sidebar", async () => {
    render(<App />);
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(within(dialog).getByRole("button", { name: "Local models" })).toBeInTheDocument();
    // Managing repositories and worktrees lives here now.
    expect(within(dialog).getByRole("button", { name: "Worktrees" })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Close settings" }));
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("gives the top bar to Settings, and gives it back as it was", async () => {
    windowWidth(true);
    const { container } = render(<App />);
    await screen.findByRole("button", { name: "Switch repository" });
    act(() => useWorkspace.getState().setLayout("cols2"));
    await userEvent.click(await screen.findByRole("button", { name: "Environment" }));
    const shell = container.querySelector(".shell");
    expect(shell).toHaveAttribute("data-tray", "menu");
    const title = container.querySelector(".tb-settings-title") as HTMLElement;
    const switcher = container.querySelector(".tb-switch-wrap") as HTMLElement;
    const toggle = container.querySelector(".tb-side") as HTMLElement;
    expect(title).toHaveAttribute("aria-hidden", "true");

    act(() => useShell.getState().openSettings());
    expect(title).toHaveTextContent("Settings");
    expect(title).toHaveAttribute("aria-hidden", "false");
    expect(switcher).toHaveAttribute("inert");
    expect(toggle).toHaveAttribute("inert");
    expect(container.querySelector(".tb-env")).toBeNull();
    // Neither by key nor by command: the change would only be found on the way out.
    await userEvent.keyboard("{Control>}b{/Control}{Control>}{Alt>}b{/Alt}{/Control}");
    for (const id of ["shell.sidebar", "shell.tray", "shell.tray.files", "shell.tray.changes"])
      expect(runCommand(id)).toBe(false);
    // Escape and presses are Settings' own: the menu behind it stays down.
    await userEvent.click(screen.getByRole("button", { name: "Keyboard shortcuts" }));
    await userEvent.keyboard("{Escape}");

    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
    expect(title).toHaveAttribute("aria-hidden", "true");
    expect(switcher).not.toHaveAttribute("inert");
    expect(toggle).not.toHaveAttribute("inert");
    expect(shell).toHaveAttribute("data-sidebar", "open");
    expect(shell).toHaveAttribute("data-tray", "menu");
    expect(screen.getByRole("button", { name: "Environment" })).toBeInTheDocument();
    expect(runCommand("shell.sidebar")).toBe(true);
  });

  it("closes settings on Escape, but not while the palette is open over it", async () => {
    render(<App />);
    await userEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeInTheDocument();

    act(() => useCommandStore.getState().setPaletteOpen(true));
    expect(await screen.findByRole("dialog", { name: "Command palette" })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Command palette" })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeInTheDocument();

    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("moves between the pages of settings, and opens on the one asked for", async () => {
    render(<App />);
    // The person in the pill is this app's machines.
    await userEvent.click(screen.getByRole("button", { name: "Account" }));
    const dialog = within(screen.getByRole("dialog", { name: "Settings" }));
    expect(dialog.getByRole("button", { name: "Machines" })).toHaveClass("active");
    await userEvent.click(dialog.getByRole("button", { name: "Keyboard shortcuts" }));
    expect(dialog.getByRole("button", { name: "Keyboard shortcuts" })).toHaveClass("active");
    expect(dialog.getByRole("button", { name: "Machines" })).not.toHaveClass("active");
    expect(useShell.getState().settings).toBe("shortcuts");
  });

  it("keeps settings open while a menu over them takes Escape", async () => {
    render(<App />);
    act(() => useShell.getState().openSettings("shortcuts"));
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.append(menu);
    try {
      await userEvent.keyboard("{Escape}");
      expect(screen.getByRole("dialog", { name: "Settings" })).toBeInTheDocument();
    } finally {
      menu.remove();
    }
    await userEvent.keyboard("a{Escape}");
    expect(screen.queryByRole("dialog", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("brings the open page's name to the middle of the strip on a narrow screen", async () => {
    render(<App />);
    vi.spyOn(Element.prototype, "scrollWidth", "get").mockReturnValue(900);
    vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockReturnValue(500);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
    act(() => useShell.getState().openSettings("shortcuts"));
    const nav = document.querySelector(".settings-nav");
    // 100px of room on each side of a 100px name in a 300px strip.
    expect(nav?.scrollLeft).toBe(400);
  });

  it("goes back to the welcome screen when the repository is closed", async () => {
    const { container } = render(<App />);
    await userEvent.click(await screen.findByRole("button", { name: "Switch repository" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Close repository" }));
    expect(useShell.getState().activeWorktree).toBeNull();
    expect(container.querySelector(".shell")).toHaveAttribute("data-welcome", "shown");
    expect(screen.getByRole("button", { name: "Open a repository" })).toBeInTheDocument();
  });

  it("closing a repository shows the open one used before it; the last one, the welcome screen", async () => {
    const site = { id: "r2", path: "/code/site", name: "site" };
    respondWith({
      "GET /api/worktrees": [
        { repo, worktrees: [worktree, feature], error: null },
        { repo: site, worktrees: [{ ...worktree, repo: "r2", path: "/code/site" }], error: null },
      ],
      "GET /api/fs/tree": { path: "", entries: [], truncated: false },
    });
    const { container } = render(<App />);
    const shell = () => container.querySelector(".shell");
    await waitFor(() => expect(useWorkspace.getState().repos).toHaveLength(2));
    act(() => {
      useWorkspace.getState().selectWorkspace("/code/app-feature");
      useWorkspace.getState().openRepo("r2");
    });
    expect(screen.getByRole("button", { name: "Switch repository" })).toHaveTextContent("site");

    // A command runs in the next microtask.
    await act(async () => void runCommand("shell.welcome"));
    expect(useShell.getState().activeWorktree).toBe("/code/app-feature");
    expect(shell()).toHaveAttribute("data-welcome", "hidden");
    expect(shell()).toHaveAttribute("data-repo", "open");
    expect(screen.getByRole("button", { name: "Switch repository" })).toHaveTextContent("app");

    await act(async () => void runCommand("shell.welcome"));
    expect(useShell.getState().activeWorktree).toBeNull();
    expect(shell()).toHaveAttribute("data-welcome", "shown");
  });

  it("a workspace removed outside the app gives way to the one used before it, not to the welcome screen", async () => {
    const cart = { ...feature, path: "/code/app-cart", branch: "fix/cart" };
    let worktrees = [worktree, feature, cart];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const { pathname } = new URL(String(input));
        const body =
          pathname === "/api/worktrees"
            ? [{ repo, worktrees, error: null }]
            : pathname === "/api/fs/tree"
              ? { path: "", entries: [], truncated: false }
              : {};
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
    const { container } = render(<App />);
    await waitFor(() => expect(useWorkspace.getState().workspaces).toHaveLength(3));
    act(() => {
      useWorkspace.getState().selectWorkspace("/code/app-feature");
      useWorkspace.getState().selectWorkspace("/code/app-cart");
    });
    // The Worktrees settings page is showing too: it watches the same list.
    act(() => useShell.getState().openSettings("worktrees"));
    await screen.findByRole("button", { name: "fix/cart" });

    worktrees = [worktree, feature];
    act(() => void window.dispatchEvent(new Event("focus")));
    await act(() => refreshWorktrees());
    await waitFor(() => expect(useWorkspace.getState().workspaces).toHaveLength(2));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "fix/cart" })).not.toBeInTheDocument(),
    );
    expect(useShell.getState().activeWorktree).toBe("/code/app-feature");
    expect(useWorkspace.getState().repo?.id).toBe("r1");
    expect(container.querySelector(".shell")).toHaveAttribute("data-welcome", "hidden");
  });

  it("reports the daemon as connected once the health check passes", async () => {
    render(<App />);
    expect(await screen.findByText("Connected")).toBeInTheDocument();
  });

  it("renders a single panel with no shell for ?view=<feature>", () => {
    window.history.replaceState(null, "", "/?view=terminal&widget=1");
    const { container } = render(<App />);
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(container.querySelector(".single.widget")).not.toBeNull();
  });

  it("gives a settings page in a window of its own a margin, and a main panel the whole window", () => {
    window.history.replaceState(null, "", "/?view=notifications");
    const page = render(<App />);
    expect(page.container.querySelector(".single > .single-page > *")).not.toBeNull();
    page.unmount();
    window.history.replaceState(null, "", "/?view=terminal");
    const main = render(<App />);
    expect(main.container.querySelector(".single-page")).toBeNull();
  });

  it("shows the whole shell for a view it does not know", () => {
    window.history.replaceState(null, "", "/?view=retired");
    const { container } = render(<App />);
    expect(container.querySelector(".single")).toBeNull();
    expect(container.querySelector(".shell")).toBeInTheDocument();
  });
});

describe("daemon status", () => {
  const DEAD = "http://10.255.255.1:7433";
  const ok = () => new Response("{}", { status: 200 });

  beforeEach(() => {
    // The store outlives a test; a freshly loaded app starts here.
    useShell.setState({ daemonStatus: "connecting" });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await resetDaemon();
  });

  it("ignores a late answer about the daemon the user switched away from", async () => {
    // Requests to the dead machine hang until the test lets them fail.
    const hung: Array<(reason: Error) => void> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) =>
        input.startsWith(DEAD)
          ? new Promise<Response>((_, reject) => hung.push(reject))
          : Promise.resolve(ok()),
      ),
    );
    setDaemon({ url: DEAD });
    render(<App />);
    expect(await screen.findByText("Connecting")).toBeInTheDocument();
    expect(hung.length).toBeGreaterThan(0);

    // "Back to this Mac".
    await act(() => resetDaemon());
    expect(await screen.findByText("Connected")).toBeInTheDocument();

    await act(async () => {
      for (const fail of hung) fail(new TypeError("Failed to fetch"));
    });
    expect(screen.getByText("Connected")).toBeInTheDocument();
  });

  it("says the daemon is offline when the health check goes unanswered", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => {})),
    );
    setDaemon({ url: DEAD });
    render(<App />);
    await act(() => vi.advanceTimersByTimeAsync(PING_TIMEOUT_MS - 1));
    expect(screen.getByText("Connecting")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByText("Daemon offline")).toBeInTheDocument();
  });
});
