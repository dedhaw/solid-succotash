import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CommandLayer, listCommands, runCommand } from "../../app/commands";
import { useShell } from "../../app/store";
import type { DaemonEvent } from "../../lib/events";
import { TerminalPanel } from "./TerminalPanel";
import type { TerminalInfo } from "./types";

// The real view draws with xterm.js and opens a WebSocket; neither exists in jsdom.
vi.mock("./TerminalView", () => ({
  TerminalView: ({ id, active, shell }: { id: string; active: boolean; shell?: boolean }) => (
    <div data-testid={`view-${id}`} data-active={active} data-shell={shell} />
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

function emit(topic: string, kind: string, payload: unknown) {
  act(() => {
    for (const handler of events.handlers) handler({ topic, kind, payload, ts_ms: 1 });
  });
}

function terminal(id: string, overrides: Partial<TerminalInfo> = {}): TerminalInfo {
  return { id, title: id, cwd: `/repos/${id}`, running: true, exit_code: null, ...overrides };
}

/** A stand-in for the daemon's `/api/terminal` routes. */
class FakeDaemon {
  terminals: TerminalInfo[] = [];
  requests: { method: string; path: string; body: unknown }[] = [];
  /** When set, the next matching request fails with this response. */
  failNext: { method: string; status: number; body: unknown } | null = null;
  offline = false;

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input)).pathname;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ method, path, body });
    if (this.offline) throw new TypeError("Failed to fetch");
    if (this.failNext?.method === method) {
      const { status, body: error } = this.failNext;
      this.failNext = null;
      return Response.json(error, { status });
    }
    if (path === "/api/terminal" && method === "GET") return Response.json(this.terminals);
    if (path === "/api/terminal" && method === "POST") {
      const created = terminal(`t${this.terminals.length + 1}`, {
        title: "zsh",
        cwd: body.cwd ?? "/home/me",
      });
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
  useShell.setState({
    activeWorktree: null,
    welcomeDismissed: false,
    activeMain: "terminal",
    daemonStatus: "connecting",
  });
});

const commandIds = () => listCommands().map((command) => command.id);
const command = (id: string) => listCommands().find((candidate) => candidate.id === id);

/** Runs a command the way the palette does, and waits for what it sets off. */
async function run(id: string) {
  let found = false;
  await act(async () => {
    found = runCommand(id);
  });
  expect(found, `command ${id} is not available`).toBe(true);
}

function tab(name: RegExp | string) {
  return screen.getByRole("tab", { name });
}

describe("TerminalPanel", () => {
  it("reattaches to the terminals the daemon already has and marks the ones that ended", async () => {
    daemon.terminals = [
      terminal("build", { title: "build", running: false, exit_code: 3 }),
      terminal("killed", { title: "killed", running: false, exit_code: null }),
      terminal("shell", { title: "zsh", cwd: "/repos/app" }),
    ];
    render(<TerminalPanel />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading terminals");

    const tabs = within(await screen.findByRole("tablist", { name: "Terminals" }));
    expect(tabs.getAllByRole("tab")).toHaveLength(3);
    expect(tabs.getByRole("tab", { name: /build.*exit 3/ })).toBeInTheDocument();
    expect(tabs.getByRole("tab", { name: /killed.*ended/ })).toBeInTheDocument();
    // The newest is shown; the others stay mounted but hidden.
    expect(tabs.getByRole("tab", { name: /zsh/ })).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByTestId("view-shell")).toHaveAttribute("data-active", "true");
    expect(await screen.findByTestId("view-build")).toHaveAttribute("data-active", "false");
    expect(screen.getByTestId("view-build").parentElement).not.toBeVisible();
  });

  it("warns about a command that failed, but not about a shell the user left", async () => {
    daemon.terminals = [
      // A plain `exit` in a fresh macOS shell reports status 1.
      terminal("mine", { title: "zsh", shell: true, running: false, exit_code: 1 }),
      terminal("agent", { title: "Claude Code", shell: false, running: false, exit_code: 1 }),
      terminal("login", { title: "Sign in", shell: false, running: false, exit_code: 0 }),
      terminal("stopped", { title: "Codex", shell: false, running: false, exit_code: null }),
    ];
    render(<TerminalPanel />);
    const state = async (name: RegExp) => {
      const found = (await screen.findByRole("tab", { name })).querySelector(".terminal-tab-state");
      return { text: found?.textContent, failed: found?.classList.contains("failed") };
    };

    expect(await state(/zsh/)).toEqual({ text: "ended", failed: false });
    expect(await state(/Claude Code/)).toEqual({ text: "exit 1", failed: true });
    expect(await state(/Sign in/)).toEqual({ text: "exit 0", failed: false });
    expect(await state(/Codex/)).toEqual({ text: "ended", failed: false });
    // The view words its own notice the same way.
    expect(await screen.findByTestId("view-mine")).toHaveAttribute("data-shell", "true");
    expect(await screen.findByTestId("view-agent")).toHaveAttribute("data-shell", "false");
  });

  it("opens a shell in the active worktree", async () => {
    useShell.setState({ activeWorktree: "/repos/app-feature" });
    render(<TerminalPanel />);
    expect(await screen.findByText("No terminals open.")).toBeInTheDocument();
    expect(screen.getByText(/starts in \/repos\/app-feature/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "New terminal" }));

    expect(await screen.findByRole("tab", { name: /zsh/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(daemon.sent("POST")).toEqual([
      { method: "POST", path: "/api/terminal", body: { cwd: "/repos/app-feature" } },
    ]);
    expect(await screen.findByTestId("view-t1")).toHaveAttribute("data-active", "true");
  });

  it("keeps a new terminal when an older list arrives after it was opened", async () => {
    daemon.terminals = [terminal("theirs")];
    render(<TerminalPanel />);
    await screen.findByRole("tab", { name: /theirs/ });

    // Another client opens a terminal: the panel asks for the list, and the
    // answer (taken before ours exists) is slow to arrive.
    const stale = Response.json([terminal("theirs"), terminal("other")]);
    let deliver: (response: Response) => void = () => {};
    const answer = daemon.fetch;
    daemon.fetch = async (input, init) =>
      (init?.method ?? "GET") === "GET" && deliver.length === 0
        ? new Promise<Response>((resolve) => {
            deliver = (response) => resolve(response);
          })
        : answer(input, init);
    vi.stubGlobal(
      "fetch",
      vi.fn((...args: Parameters<typeof daemon.fetch>) => daemon.fetch(...args)),
    );
    emit("terminal", "created", { id: "other" });

    await userEvent.click(screen.getByRole("button", { name: "New terminal" }));
    const mine = await screen.findByRole("tab", { name: /zsh/ });
    await act(async () => deliver(stale));

    // The tab the user just opened, and is about to type into, stays put.
    expect(mine).toBeInTheDocument();
    expect(mine).toHaveAttribute("aria-selected", "true");
    expect(await screen.findByTestId("view-t2")).toHaveAttribute("data-active", "true");
  });

  it("lets the daemon choose the directory when no worktree is selected", async () => {
    render(<TerminalPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "New terminal" }));
    await screen.findByRole("tab", { name: /zsh/ });
    expect(daemon.sent("POST").map((request) => request.body)).toEqual([{}]);
  });

  it("says why a terminal could not be opened", async () => {
    render(<TerminalPanel />);
    const button = await screen.findByRole("button", { name: "New terminal" });
    daemon.failNext = {
      method: "POST",
      status: 400,
      body: { code: "invalid", message: "cwd is not a directory: /gone" },
    };
    await userEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not open a terminal. cwd is not a directory: /gone",
    );
    expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  });

  it("closes a terminal and shows its neighbour", async () => {
    daemon.terminals = [terminal("one"), terminal("two"), terminal("three")];
    render(<TerminalPanel />);
    await userEvent.click(await screen.findByRole("tab", { name: /two/ }));
    await screen.findByTestId("view-two");
    expect(tab(/two/)).toHaveAttribute("aria-selected", "true");

    await userEvent.click(screen.getByRole("button", { name: "Close two" }));

    await waitFor(() => expect(screen.queryByRole("tab", { name: /two/ })).not.toBeInTheDocument());
    expect(daemon.sent("DELETE").map((request) => request.path)).toEqual(["/api/terminal/two"]);
    expect(tab(/three/)).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByTestId("view-two")).not.toBeInTheDocument();
  });

  it("keeps the terminal and explains when closing fails", async () => {
    daemon.terminals = [terminal("one")];
    render(<TerminalPanel />);
    await screen.findByRole("tab", { name: /one/ });
    daemon.failNext = {
      method: "DELETE",
      status: 500,
      body: { code: "internal", message: "something broke" },
    };
    await userEvent.click(screen.getByRole("button", { name: "Close one" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not close one. something broke",
    );
    expect(tab(/one/)).toBeInTheDocument();
  });

  it("drops a tab whose terminal was already removed elsewhere", async () => {
    daemon.terminals = [terminal("one")];
    render(<TerminalPanel />);
    await screen.findByRole("tab", { name: /one/ });
    daemon.terminals = [];
    await userEvent.click(screen.getByRole("button", { name: "Close one" }));
    expect(await screen.findByText("No terminals open.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("selects the terminal another feature asks for, even one it has not listed yet", async () => {
    daemon.terminals = [terminal("one"), terminal("two")];
    render(<TerminalPanel />);
    await screen.findByRole("tab", { name: /two/ });

    act(() => {
      window.dispatchEvent(new CustomEvent("workspace:focus-terminal", { detail: { id: "one" } }));
    });
    expect(tab(/one/)).toHaveAttribute("aria-selected", "true");

    // An agent just started this one; the panel has not heard of it yet.
    daemon.terminals = [...daemon.terminals, terminal("agent"), terminal("later")];
    act(() => {
      window.dispatchEvent(
        new CustomEvent("workspace:focus-terminal", { detail: { id: "agent" } }),
      );
    });
    expect(await screen.findByRole("tab", { name: /agent/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("keeps the shown terminal and says so when asked for one that was closed", async () => {
    daemon.terminals = [terminal("one"), terminal("two"), terminal("three")];
    render(<TerminalPanel />);
    await userEvent.click(await screen.findByRole("tab", { name: /one/ }));
    expect(tab(/one/)).toHaveAttribute("aria-selected", "true");

    // An agent's row still points at a terminal whose tab the user closed.
    act(() => {
      window.dispatchEvent(new CustomEvent("workspace:focus-terminal", { detail: { id: "gone" } }));
    });
    expect(await screen.findByText("That terminal was closed.")).toHaveAttribute("role", "status");
    // Not some unrelated terminal (the last tab) in its place.
    expect(tab(/one/)).toHaveAttribute("aria-selected", "true");
    expect(tab(/three/)).toHaveAttribute("aria-selected", "false");
    expect(await screen.findByTestId("view-one")).toHaveAttribute("data-active", "true");

    // The notice goes away once the user moves on.
    await userEvent.click(tab(/two/));
    expect(screen.queryByText("That terminal was closed.")).not.toBeInTheDocument();
    expect(tab(/two/)).toHaveAttribute("aria-selected", "true");
  });

  it("says a requested terminal was closed when there are none left", async () => {
    render(<TerminalPanel />);
    await screen.findByText("No terminals open.");
    act(() => {
      window.dispatchEvent(new CustomEvent("workspace:focus-terminal", { detail: { id: "gone" } }));
    });
    expect(await screen.findByText("That terminal was closed.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New terminal" })).toBeInTheDocument();
  });

  it("refreshes on terminal events and ignores other topics", async () => {
    daemon.terminals = [terminal("one")];
    render(<TerminalPanel />);
    await screen.findByRole("tab", { name: /one/ });
    const loads = () => daemon.sent("GET").length;
    const before = loads();

    emit("agents", "finished", { id: "a1" });
    expect(loads()).toBe(before);

    daemon.terminals = [terminal("one", { running: false, exit_code: 0 }), terminal("two")];
    emit("terminal", "exited", { id: "one", exit_code: 0 });
    expect(await screen.findByRole("tab", { name: /one.*exit 0/ })).toBeInTheDocument();
    expect(tab(/two/)).toBeInTheDocument();
  });

  it("explains a daemon that cannot be reached and recovers on retry", async () => {
    daemon.offline = true;
    render(<TerminalPanel />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load terminals. The daemon did not answer.",
    );

    daemon.offline = false;
    daemon.terminals = [terminal("one")];
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("tab", { name: /one/ })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("loads again when the daemon comes online", async () => {
    daemon.offline = true;
    render(<TerminalPanel />);
    await screen.findByRole("alert");

    daemon.offline = false;
    daemon.terminals = [terminal("one")];
    act(() => useShell.setState({ daemonStatus: "online" }));
    expect(await screen.findByRole("tab", { name: /one/ })).toBeInTheDocument();
  });
});

describe("TerminalPanel commands", () => {
  it("opens a terminal from any tab and brings the Terminal tab forward", async () => {
    useShell.setState({ activeMain: "editor" });
    render(<TerminalPanel />);
    await screen.findByText("No terminals open.");
    expect(command("terminal.new")).toMatchObject({
      title: "New terminal",
      group: "Terminal",
      shortcut: ["Mod+T", "Ctrl+Shift+`"],
    });

    await run("terminal.new");
    expect(await screen.findByRole("tab", { name: /zsh/ })).toBeInTheDocument();
    expect(daemon.sent("POST")).toHaveLength(1);
    expect(useShell.getState()).toMatchObject({ activeMain: "terminal", welcomeDismissed: true });
  });

  it("closes and steps through terminals only while the Terminal tab is showing", async () => {
    daemon.terminals = [terminal("one"), terminal("two"), terminal("three")];
    render(<TerminalPanel />);
    await screen.findByRole("tab", { name: /three/ });
    const gated = ["terminal.close", "terminal.next", "terminal.previous"];

    // Behind the welcome screen, and behind another tab, they are off.
    expect(commandIds()).not.toEqual(expect.arrayContaining(gated));
    act(() => useShell.setState({ welcomeDismissed: true, activeMain: "browser" }));
    expect(commandIds()).not.toEqual(expect.arrayContaining(gated));
    act(() => useShell.setState({ activeMain: "terminal" }));
    expect(commandIds()).toEqual(expect.arrayContaining(gated));

    // Stepping wraps around both ends.
    await run("terminal.next");
    expect(tab(/one/)).toHaveAttribute("aria-selected", "true");
    await run("terminal.previous");
    expect(tab(/three/)).toHaveAttribute("aria-selected", "true");
    await run("terminal.previous");
    expect(tab(/two/)).toHaveAttribute("aria-selected", "true");

    await run("terminal.close");
    await waitFor(() => expect(screen.queryByRole("tab", { name: /two/ })).not.toBeInTheDocument());
    expect(daemon.sent("DELETE").map((request) => request.path)).toEqual(["/api/terminal/two"]);
    expect(tab(/three/)).toHaveAttribute("aria-selected", "true");
  });

  it("has nothing to close or step through without terminals to choose from", async () => {
    useShell.setState({ welcomeDismissed: true });
    render(<TerminalPanel />);
    await screen.findByText("No terminals open.");
    expect(commandIds()).toEqual(["terminal.new"]);

    await run("terminal.new");
    await screen.findByRole("tab", { name: /zsh/ });
    expect(commandIds()).toContain("terminal.close");
    expect(commandIds()).not.toContain("terminal.next");
  });

  it("offers each open terminal by name and switches to it from another tab", async () => {
    daemon.terminals = [terminal("build", { cwd: "/repos/app" }), terminal("shell")];
    useShell.setState({ activeMain: "editor" });
    render(<TerminalPanel />);
    await screen.findByRole("tab", { name: /shell/ });
    expect(command("terminal.show.build")?.title).toBe("Switch to terminal: build (app)");

    await run("terminal.show.build");
    expect(tab(/build/)).toHaveAttribute("aria-selected", "true");
    expect(useShell.getState()).toMatchObject({ activeMain: "terminal", welcomeDismissed: true });

    // A closed terminal's command goes with it.
    await userEvent.click(screen.getByRole("button", { name: "Close build" }));
    await waitFor(() => expect(commandIds()).not.toContain("terminal.show.build"));
  });

  it("answers the tab shortcuts, but leaves Control+W to the shell", async () => {
    daemon.terminals = [terminal("one"), terminal("two")];
    useShell.setState({ welcomeDismissed: true });
    render(
      <>
        <TerminalPanel />
        <CommandLayer />
      </>,
    );
    await screen.findByRole("tab", { name: /two/ });

    // What a browser sends for Control+Shift+]: the shifted character.
    const press = (init: KeyboardEventInit) =>
      act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { ctrlKey: true, ...init }));
      });
    await press({ key: "}", code: "BracketRight", shiftKey: true });
    expect(tab(/one/)).toHaveAttribute("aria-selected", "true");
    await press({ key: "{", code: "BracketLeft", shiftKey: true });
    expect(tab(/two/)).toHaveAttribute("aria-selected", "true");

    expect(command("terminal.close")?.shortcut).toBeUndefined();
    await press({ key: "w", code: "KeyW" });
    expect(daemon.sent("DELETE")).toHaveLength(0);

    // On a Mac the key is Command, which no shell uses.
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    act(() => useShell.setState({ daemonStatus: "offline" }));
    expect(command("terminal.close")?.shortcut).toBe("Mod+W");
    vi.restoreAllMocks();
  });
});
