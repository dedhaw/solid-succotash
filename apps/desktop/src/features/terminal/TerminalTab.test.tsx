import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands, runCommand } from "../../app/commands";
import { useOverlays } from "../../app/overlays";
import { useShell } from "../../app/store";
import { activeTab, focusedTab, sanitizePanes, type Tab } from "../../app/workspace/model";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import type { DaemonEvent } from "../../lib/events";
import { TerminalBackground } from "./Background";
import { TerminalTab, TerminalTabLabel } from "./TerminalTab";
import { resetTerminals, terminalTabs } from "./terminals";
import type { TerminalInfo } from "./types";

// The real view draws with xterm.js and opens a WebSocket; neither exists in jsdom.
vi.mock("./TerminalView", () => ({
  TerminalView: (props: { id: string; active: boolean; visible?: boolean; shell?: boolean }) => (
    <div
      data-testid={`view-${props.id}`}
      data-active={props.active}
      data-visible={props.visible}
      data-shell={props.shell}
    />
  ),
}));

const events = vi.hoisted(() => ({ handlers: new Set<(event: DaemonEvent) => void>() }));
vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: DaemonEvent) => void, topic?: string) => {
    const wrapped = (event: DaemonEvent) => {
      if (!topic || event.topic === topic) handler(event);
    };
    events.handlers.add(wrapped);
    return () => events.handlers.delete(wrapped);
  },
}));

async function emit(topic: string, kind: string, payload: unknown) {
  await act(async () => {
    for (const handler of events.handlers) handler({ topic, kind, payload, ts_ms: 1 });
  });
}

function terminal(id: string, overrides: Partial<TerminalInfo> = {}): TerminalInfo {
  return {
    id,
    title: "zsh",
    cwd: `/repos/${id}`,
    running: true,
    exit_code: null,
    shell: true,
    ...overrides,
  };
}

/** A stand-in for the daemon's `/api/terminal` routes. */
class FakeDaemon {
  terminals: TerminalInfo[] = [];
  requests: { method: string; path: string; body: unknown }[] = [];
  failNext: { method: string; status: number; body: unknown } | null = null;
  made = 0;

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input)).pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ method, path, body });
    if (this.failNext?.method === method) {
      const { status, body: error } = this.failNext;
      this.failNext = null;
      return Response.json(error, { status });
    }
    if (path === "/api/terminal" && method === "GET") return Response.json(this.terminals);
    if (path === "/api/terminal" && method === "POST") {
      this.made += 1;
      const created = terminal(`new${this.made}`, { cwd: body.cwd ?? "/home/me" });
      this.terminals = [...this.terminals, created];
      return Response.json(created, { status: 201 });
    }
    const id = path.match(/^\/api\/terminal\/([^/]+)$/)?.[1];
    if (id && method === "DELETE") {
      if (!this.terminals.some((item) => item.id === id)) {
        return Response.json({ code: "not_found", message: `terminal ${id}` }, { status: 404 });
      }
      this.terminals = this.terminals.filter((item) => item.id !== id);
      return new Response(null, { status: 204 });
    }
    return Response.json({ code: "not_found", message: "no such route" }, { status: 404 });
  };

  sent(method: string) {
    return this.requests.filter((request) => request.method === method);
  }
}

let daemon: FakeDaemon;

beforeEach(() => {
  daemon = new FakeDaemon();
  events.handlers.clear();
  vi.stubGlobal("fetch", vi.fn(daemon.fetch));
  useShell.setState({ activeWorktree: null, welcomeDismissed: true, daemonStatus: "connecting" });
  resetWorkspace();
  resetTerminals();
  useOverlays.setState({ toasts: [], confirm: null });
});

/** The terminal tabs as the stage would show them: every view mounted, one label each. */
function Window() {
  const panes = useWorkspace((state) => state.panes);
  const focused = useWorkspace((state) => state.focusedPane);
  return (
    <>
      <TerminalBackground />
      {panes.flatMap((pane) =>
        pane.tabs
          .filter((tab) => tab.kind === "term")
          .map((tab) => {
            const visible = activeTab(pane)?.id === tab.id;
            return (
              <section key={tab.id} data-testid={`tab-${tab.id}`}>
                <h2>
                  <TerminalTabLabel tab={tab} active={visible} />
                </h2>
                <TerminalTab
                  tab={tab}
                  paneId={pane.id}
                  visible={visible}
                  focused={visible && pane.id === focused}
                />
              </section>
            );
          }),
      )}
    </>
  );
}

const tabs = (): Tab[] => terminalTabs(useWorkspace.getState());
const only = (): Tab => {
  expect(tabs()).toHaveLength(1);
  return tabs()[0] as Tab;
};

/** Opens a tab the way the shell does when nothing says which terminal it is for. */
function openBlank() {
  act(() => useWorkspace.getState().openTab("term", { fresh: true }));
}

/** Opens a tab on a terminal the daemon already has, as a restored tab would be. */
function openOn(id: string, title?: string) {
  act(() => {
    useWorkspace.getState().openTab("term", { ref: id });
    const tab = tabs().find((candidate) => candidate.ref === id);
    if (tab && title) useWorkspace.getState().updateTab(tab.id, { title });
  });
}

function close(tab: Tab) {
  const state = useWorkspace.getState();
  const pane = state.panes.find((candidate) => candidate.tabs.some((item) => item.id === tab.id));
  act(() => state.closeTab(pane?.id ?? "", tab.id));
}

async function run(id: string) {
  let found = false;
  await act(async () => {
    found = runCommand(id);
  });
  expect(found, `command ${id} is not available`).toBe(true);
}

const command = (id: string) => listCommands().find((candidate) => candidate.id === id);

describe("a terminal tab", () => {
  it("starts a shell in the selected workspace and becomes that terminal", async () => {
    useShell.setState({ activeWorktree: "/repos/app" });
    render(<Window />);
    openBlank();
    expect(screen.getByRole("status")).toHaveTextContent("Starting…");

    expect(await screen.findByTestId("view-new1")).toHaveAttribute("data-active", "true");
    expect(daemon.sent("POST")).toEqual([
      { method: "POST", path: "/api/terminal", body: { cwd: "/repos/app" } },
    ]);
    // The store has what the tab strip and the sidebar show.
    expect(only()).toMatchObject({ ref: "new1", title: "Terminal 1", sub: "zsh" });
    expect(screen.getByRole("heading")).toHaveTextContent("Terminal 1");
  });

  it("starts in the home folder when no repository is open", async () => {
    render(<Window />);
    openBlank();
    await screen.findByTestId("view-new1");
    expect(daemon.sent("POST")[0]?.body).toEqual({});
  });

  it("numbers the terminals it opens", async () => {
    render(<Window />);
    openBlank();
    await screen.findByTestId("view-new1");
    openBlank();
    await screen.findByTestId("view-new2");
    expect(tabs().map((tab) => tab.title)).toEqual(["Terminal 1", "Terminal 2"]);
    // Only the tab in front is the visible one; the other stays mounted.
    expect(screen.getByTestId("view-new1")).toHaveAttribute("data-visible", "false");
    expect(screen.getByTestId("view-new2")).toHaveAttribute("data-visible", "true");
  });

  it("says why a shell could not be started, and tries again", async () => {
    daemon.failNext = {
      method: "POST",
      status: 400,
      body: { code: "invalid", message: "cwd /gone is not a directory" },
    };
    render(<Window />);
    openBlank();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not open a terminal. cwd /gone is not a directory",
    );
    expect(only().ref).toBeUndefined();

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("view-new1")).toBeInTheDocument();
  });

  it("attaches to its terminal again after a reload, without starting another", async () => {
    daemon.terminals = [terminal("kept")];
    // What the store reads back from storage: the tab with its ref and names.
    const stored = sanitizePanes({
      panes: [
        {
          id: "p1",
          active: "t1",
          tabs: [{ id: "t1", kind: "term", ref: "kept", title: "Terminal 3", sub: "zsh" }],
        },
      ],
      focusedPane: "p1",
    });
    expect(stored?.panes[0]?.tabs[0]).toEqual({
      id: "t1",
      kind: "term",
      ref: "kept",
      title: "Terminal 3",
      sub: "zsh",
    });
    act(() => useWorkspace.setState({ ...stored }));
    render(<Window />);

    expect(await screen.findByTestId("view-kept")).toHaveAttribute("data-shell", "true");
    await waitFor(() => expect(daemon.sent("GET").length).toBeGreaterThan(0));
    expect(daemon.sent("POST")).toEqual([]);
    expect(screen.getByRole("heading")).toHaveTextContent("Terminal 3");
  });

  it("is not called ended, nor started again, while the daemon has not answered yet", async () => {
    daemon.terminals = [terminal("kept")];
    // The app has just started: the daemon is not listing terminals yet.
    const listing = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    let up = false;
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      up
        ? listing(input, init)
        : Response.json({ code: "internal", message: "starting" }, { status: 503 }),
    );
    act(() => useWorkspace.getState().openTab("term", { ref: "kept" }));
    render(<Window />);

    expect(await screen.findByTestId("view-kept")).toBeInTheDocument();
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThan(0));
    await act(async () => {});
    expect(screen.queryByText("Terminal ended")).not.toBeInTheDocument();
    expect(only().ref).toBe("kept");

    up = true;
    act(() => useShell.setState({ daemonStatus: "online" }));
    await waitFor(() => expect(daemon.sent("GET").length).toBeGreaterThan(0));
    await act(async () => {});
    expect(screen.getByTestId("view-kept")).toBeInTheDocument();
    expect(screen.queryByText("Terminal ended")).not.toBeInTheDocument();
    expect(daemon.sent("POST")).toEqual([]);
  });

  it("offers a restart when its terminal is gone, and keeps its name", async () => {
    render(<Window />);
    openOn("lost", "Terminal 4");
    expect(await screen.findByText("Terminal ended")).toBeInTheDocument();
    expect(screen.queryByTestId("view-lost")).not.toBeInTheDocument();
    expect(daemon.sent("POST")).toEqual([]);

    await userEvent.click(screen.getByRole("button", { name: "Restart" }));
    expect(await screen.findByTestId("view-new1")).toBeInTheDocument();
    expect(only()).toMatchObject({ ref: "new1", title: "Terminal 4" });
  });

  it("shows that a shell ended and restarts it in the same folder", async () => {
    daemon.terminals = [terminal("one", { running: false, exit_code: 1, cwd: "/repos/app" })];
    render(<Window />);
    openOn("one", "Terminal 1");
    // What it printed stays on screen behind the note.
    expect(await screen.findByTestId("view-one")).toBeInTheDocument();
    const note = await screen.findByRole("status");
    // Leaving a shell is not a failure, whatever its last command returned.
    expect(note).toHaveTextContent("Ended");
    expect(note).toHaveAttribute("data-failed", "false");

    await userEvent.click(within(note).getByRole("button", { name: "Restart" }));
    expect(await screen.findByTestId("view-new1")).toBeInTheDocument();
    expect(daemon.sent("POST")[0]?.body).toEqual({ cwd: "/repos/app" });
    // The ended terminal is not left behind on the daemon.
    await waitFor(() =>
      expect(daemon.sent("DELETE").map((request) => request.path)).toEqual(["/api/terminal/one"]),
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("warns about a command that failed", async () => {
    daemon.terminals = [
      terminal("job", { title: "codex", shell: false, running: false, exit_code: 2 }),
    ];
    render(<Window />);
    openOn("job");
    const note = await screen.findByRole("status");
    expect(note).toHaveTextContent("Exit 2");
    expect(note).toHaveAttribute("data-failed", "true");
    expect(within(note).getByRole("button", { name: "New shell" })).toBeInTheDocument();
  });

  it("notices when its terminal exits while it is open", async () => {
    daemon.terminals = [terminal("one")];
    render(<Window />);
    openOn("one");
    await screen.findByTestId("view-one");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    daemon.terminals = [terminal("one", { running: false })];
    await emit("terminal", "exited", { id: "one", exit_code: null });
    expect(await screen.findByRole("status")).toHaveTextContent("Ended");
  });

  it("takes the name of a terminal something else started", async () => {
    daemon.terminals = [terminal("agent1", { title: "claude", shell: false, cwd: "/repos/app" })];
    render(<Window />);
    openOn("agent1");
    await waitFor(() => expect(only()).toMatchObject({ title: "claude", sub: "app" }));
    expect(screen.getByRole("heading")).toHaveTextContent("claude");
    expect(screen.getByTestId("view-agent1")).toHaveAttribute("data-shell", "false");
  });
});

describe("closing a terminal tab", () => {
  it("ends its shell", async () => {
    render(<Window />);
    openBlank();
    await screen.findByTestId("view-new1");
    close(only());
    await waitFor(() =>
      expect(daemon.sent("DELETE").map((request) => request.path)).toEqual(["/api/terminal/new1"]),
    );
    expect(daemon.terminals).toEqual([]);
  });

  it("leaves a running command something else started", async () => {
    daemon.terminals = [terminal("agent1", { title: "claude", shell: false })];
    render(<Window />);
    openOn("agent1");
    await screen.findByTestId("view-agent1");
    close(only());
    await act(async () => {});
    expect(daemon.sent("DELETE")).toEqual([]);
    // It is still reachable.
    expect(command("terminal.show.agent1")?.title).toBe("Open terminal: claude (agent1)");
  });

  it("ends nothing when the repository is switched: the tabs come back with it", async () => {
    useShell.setState({ activeWorktree: "/repos/app" });
    render(<Window />);
    openBlank();
    await screen.findByTestId("view-new1");
    act(() => useShell.getState().setActiveWorktree("/repos/other"));
    expect(tabs()).toEqual([]);
    await act(async () => {});
    expect(daemon.sent("DELETE")).toEqual([]);
  });

  it("says so when the daemon would not close it", async () => {
    render(<Window />);
    openBlank();
    await screen.findByTestId("view-new1");
    daemon.failNext = {
      method: "DELETE",
      status: 500,
      body: { code: "internal", message: "boom" },
    };
    close(only());
    await waitFor(() =>
      expect(useOverlays.getState().toasts.map((toast) => toast.text)).toEqual([
        "Could not close zsh. boom",
      ]),
    );
  });
});

describe("showing a terminal another feature asks for", () => {
  function ask(id: string) {
    window.dispatchEvent(new CustomEvent("workspace:focus-terminal", { detail: { id } }));
  }

  it("opens a tab for it, and comes back to that tab the next time", async () => {
    daemon.terminals = [terminal("login", { title: "claude login", shell: false })];
    render(<Window />);
    await waitFor(() => expect(command("terminal.show.login")).toBeDefined());
    await act(async () => ask("login"));
    expect(only().ref).toBe("login");
    expect(await screen.findByTestId("view-login")).toBeInTheDocument();

    openBlank();
    await screen.findByTestId("view-new1");
    await act(async () => ask("login"));
    expect(tabs()).toHaveLength(2);
    expect(focusedTab(useWorkspace.getState())?.ref).toBe("login");
  });

  it("uses the tab the shell opened for it instead of starting a shell there", async () => {
    render(<Window />);
    await waitFor(() => expect(daemon.sent("GET")).toHaveLength(1));
    // Just started: the list has not heard of it.
    daemon.terminals = [terminal("fresh", { title: "codex", shell: false })];
    await act(async () => {
      // What the agents panel does: ask for the Terminal panel, then name the terminal.
      useShell.getState().setActiveMain("terminal");
      ask("fresh");
    });
    expect(await screen.findByTestId("view-fresh")).toBeInTheDocument();
    expect(only().ref).toBe("fresh");
    expect(daemon.sent("POST")).toEqual([]);
  });

  it("says a terminal that no longer exists was closed, and opens nothing", async () => {
    render(<Window />);
    await waitFor(() => expect(daemon.sent("GET")).toHaveLength(1));
    await act(async () => ask("gone"));
    await waitFor(() =>
      expect(useOverlays.getState().toasts.map((toast) => toast.text)).toEqual([
        "That terminal was closed.",
      ]),
    );
    expect(tabs()).toEqual([]);
    expect(daemon.sent("POST")).toEqual([]);
  });
});

describe("terminal commands", () => {
  it("opens a new terminal tab from anywhere, past the welcome screen", async () => {
    useShell.setState({ welcomeDismissed: false });
    render(<Window />);
    await run("terminal.new");
    expect(useShell.getState().welcomeDismissed).toBe(true);
    expect(await screen.findByTestId("view-new1")).toBeInTheDocument();
    await run("terminal.new");
    expect(await screen.findByTestId("view-new2")).toBeInTheDocument();
    expect(command("terminal.new")?.shortcut).toEqual(["Mod+T", "Ctrl+Shift+`"]);
  });

  it("closes and steps through terminal tabs only while one is in front", async () => {
    render(<Window />);
    // The window starts on an agent tab.
    expect(command("terminal.close")).toBeUndefined();
    expect(command("terminal.next")).toBeUndefined();

    await run("terminal.new");
    await screen.findByTestId("view-new1");
    expect(command("terminal.close")).toBeDefined();
    expect(command("terminal.next")).toBeUndefined();

    await run("terminal.new");
    await screen.findByTestId("view-new2");
    await run("terminal.next");
    expect(focusedTab(useWorkspace.getState())?.ref).toBe("new1");
    await run("terminal.previous");
    expect(focusedTab(useWorkspace.getState())?.ref).toBe("new2");

    await run("terminal.close");
    expect(tabs().map((tab) => tab.ref)).toEqual(["new1"]);
    await waitFor(() => expect(daemon.terminals.map((item) => item.id)).toEqual(["new1"]));
  });

  it("offers every terminal the daemon has, by the name its tab has", async () => {
    daemon.terminals = [terminal("other", { title: "claude", shell: false, cwd: "/repos/api" })];
    render(<Window />);
    await run("terminal.new");
    await screen.findByTestId("view-new1");
    await waitFor(() =>
      expect(command("terminal.show.new1")?.title).toBe("Open terminal: Terminal 1 (me)"),
    );
    expect(command("terminal.show.other")?.title).toBe("Open terminal: claude (api)");

    // One with no tab (an agent's, another window's) gets a tab.
    await run("terminal.show.other");
    expect(await screen.findByTestId("view-other")).toBeInTheDocument();
    expect(tabs().map((tab) => tab.ref)).toEqual(["new1", "other"]);
    // One with a tab is shown, not opened twice.
    await run("terminal.show.new1");
    expect(tabs()).toHaveLength(2);
    expect(focusedTab(useWorkspace.getState())?.ref).toBe("new1");
  });

  it("lists a terminal another window starts, when the daemon says so", async () => {
    render(<Window />);
    await waitFor(() => expect(daemon.sent("GET")).toHaveLength(1));
    daemon.terminals = [terminal("theirs")];
    await emit("terminal", "created", { id: "theirs" });
    await waitFor(() => expect(command("terminal.show.theirs")).toBeDefined());
    // Other topics are not ours.
    const before = daemon.sent("GET").length;
    await emit("agents", "finished", { id: "a1" });
    expect(daemon.sent("GET")).toHaveLength(before);
  });
});
