import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands, runCommand } from "../../app/commands";
import { useShell } from "../../app/store";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import type { DaemonEvent } from "../../lib/events";
import { AgentsPanel } from "./AgentsPanel";
import type { Provider, Session } from "./types";

// The event stream is replaced so tests can deliver daemon events by hand and
// no WebSocket is opened.
const handlers = vi.hoisted(() => new Set<(event: DaemonEvent) => void>());
vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: DaemonEvent) => void, topic?: string) => {
    const wrapped = (event: DaemonEvent) => {
      if (!topic || event.topic === topic) handler(event);
    };
    handlers.add(wrapped);
    return () => handlers.delete(wrapped);
  },
}));

function emit(topic: string, kind: string, payload: unknown) {
  act(() => {
    for (const handler of handlers) handler({ topic, kind, payload, ts_ms: 1 });
  });
}

const claude: Provider = {
  id: "claude",
  name: "Claude Code",
  installed: true,
  version: "2.1.0 (Claude Code)",
  auth: "signed_in",
  can_login: true,
  can_logout: true,
  builtin: true,
};
const codex: Provider = { ...claude, id: "codex", name: "Codex", auth: "signed_out" };
const gemini: Provider = {
  ...claude,
  id: "gemini",
  name: "Gemini CLI",
  installed: false,
  version: null,
  auth: "unknown",
};

function session(overrides: Partial<Session>): Session {
  return {
    id: "s1",
    provider: "claude",
    worktree: "/repos/app/main",
    terminal_id: "t1",
    title: "Fix login",
    status: "running",
    exit_code: null,
    started_at_ms: 1000,
    ...overrides,
  };
}

interface Call {
  method: string;
  path: string;
  body: unknown;
}

/** A tiny fake daemon. Tests change `state` and add `routes` as they go. */
function fakeDaemon() {
  const state = {
    providers: [claude, codex, gemini] as Provider[],
    sessions: [] as Session[],
    /** Ids of the terminals that exist. Null: every session's terminal does. */
    terminals: null as string[] | null,
  };
  const calls: Call[] = [];
  const routes = new Map<string, () => Response | Promise<Response>>();
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = new URL(input).pathname;
      calls.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const custom = routes.get(`${method} ${path}`);
      if (custom) return custom();
      if (method === "GET" && path === "/api/agents/providers") return json(state.providers);
      if (method === "GET" && path === "/api/agents/sessions") return json(state.sessions);
      if (method === "GET" && path === "/api/terminal") {
        const ids = state.terminals ?? state.sessions.map((item) => item.terminal_id);
        return json(ids.map((id) => ({ id })));
      }
      return json({ code: "not_found", message: "no such route" }, 404);
    }),
  );
  const made = (method: string, path: string) =>
    calls.filter((call) => call.method === method && call.path === path);
  return { state, routes, json, made };
}

const commandIds = () => listCommands().map((command) => command.id);

/** Runs a command the way the palette does, and waits for what it sets off. */
async function run(id: string) {
  await act(async () => {
    expect(runCommand(id)).toBe(true);
  });
}

function focusRequests() {
  const seen: string[] = [];
  window.addEventListener("workspace:focus-terminal", (event) => {
    seen.push((event as CustomEvent<{ id: string }>).detail.id);
  });
  return seen;
}

beforeEach(() => {
  handlers.clear();
  useShell.setState({ activeWorktree: "/repos/app/main", activeMain: "editor" });
});

describe("AgentsPanel", () => {
  it("groups sessions by worktree with provider and a clear state", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [
      session({}),
      session({
        id: "s2",
        provider: "codex",
        title: "Write docs",
        status: "finished",
        exit_code: 0,
      }),
      session({
        id: "s3",
        worktree: "/repos/app/feature-x",
        terminal_id: "t3",
        title: "Port tests",
        status: "failed",
        exit_code: 2,
      }),
      session({
        id: "s4",
        worktree: "/repos/app/feature-x",
        terminal_id: "t4",
        title: "Old run",
        status: "failed",
        exit_code: null,
        started_at_ms: 500,
      }),
    ];
    render(<AgentsPanel />);

    const main = within(await screen.findByRole("region", { name: "Agents in /repos/app/main" }));
    expect(main.getByRole("heading", { name: "main" })).toBeInTheDocument();
    expect(
      main.getByRole("button", { name: /Fix login.*Claude Code.*Running/ }),
    ).toBeInTheDocument();
    expect(main.getByRole("button", { name: /Write docs.*Codex.*Finished/ })).toBeInTheDocument();

    const other = within(screen.getByRole("region", { name: "Agents in /repos/app/feature-x" }));
    expect(
      other.getByRole("button", { name: /Port tests.*Failed \(exit 2\)/ }),
    ).toBeInTheDocument();
    expect(other.getByRole("button", { name: /Old run.*Stopped/ })).toBeInTheDocument();

    // The worktree being looked at comes first.
    const groups = screen.getAllByRole("region", { name: /^Agents in/ });
    expect(groups[0]).toHaveAccessibleName("Agents in /repos/app/main");
  });

  it("puts a worktree's agents in one group however its path is written", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [
      session({}),
      session({ id: "s2", worktree: "/repos/app/main/", terminal_id: "t2", title: "Write docs" }),
      session({ id: "s3", worktree: "/repos/app/feature-x/", terminal_id: "t3", title: "Port" }),
    ];
    useShell.setState({ activeWorktree: "/repos/app/feature-x" });
    render(<AgentsPanel />);

    const groups = await screen.findAllByRole("region", { name: /^Agents in/ });
    expect(groups.map((group) => group.getAttribute("aria-label"))).toEqual([
      "Agents in /repos/app/feature-x",
      "Agents in /repos/app/main",
    ]);
    expect(within(groups[1] as HTMLElement).getAllByRole("listitem")).toHaveLength(2);
  });

  it("says that an agent started from a workspace with no worktree yet runs in the main one", async () => {
    fakeDaemon();
    resetWorkspace();
    useWorkspace.getState().syncDaemon(
      [
        {
          repo: { id: "r1", path: "/repos/app/main", name: "app" },
          worktrees: [
            {
              repo: "r1",
              path: "/repos/app/main",
              branch: "main",
              head: "abc1234def",
              detached: false,
              bare: false,
              locked: false,
              prunable: false,
              main: true,
              dirty: false,
            },
          ],
          error: null,
        },
      ],
      [],
    );
    useWorkspace.getState().openRepo("r1");
    render(<AgentsPanel />);
    await screen.findByText("No agents yet. Start one to see it here.");
    await userEvent.click(screen.getByRole("button", { name: "New agent" }));
    expect(screen.getByText("Runs in main")).toBeInTheDocument();

    act(() => void useWorkspace.getState().newDraft());
    expect(
      screen.getByText("Runs in main, the main worktree: this workspace has no worktree yet"),
    ).toBeInTheDocument();
    resetWorkspace();
  });

  it("shows a session's terminal when it is clicked", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [session({ terminal_id: "t42" })];
    const focused = focusRequests();
    render(<AgentsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: /Fix login.*Running/ }));

    expect(focused).toEqual(["t42"]);
    expect(useShell.getState().activeMain).toBe("terminal");
  });

  it("shows a session's terminal from the welcome screen, which covers the panels", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [session({ terminal_id: "t42" })];
    // No worktree selected: the welcome screen fills the main area.
    useShell.setState({ activeWorktree: null, welcomeDismissed: false });
    render(<AgentsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: /Fix login.*Running/ }));

    expect(useShell.getState().activeMain).toBe("terminal");
    expect(useShell.getState().welcomeDismissed).toBe(true);
  });

  it("starts an agent in the active worktree and shows its terminal", async () => {
    const daemon = fakeDaemon();
    const created = session({ id: "new", terminal_id: "t9", title: "Add a test" });
    daemon.routes.set("POST /api/agents/sessions", () => {
      daemon.state.sessions = [created];
      return daemon.json(created, 201);
    });
    const focused = focusRequests();
    render(<AgentsPanel />);
    await screen.findByText("No agents yet. Start one to see it here.");

    await userEvent.click(screen.getByRole("button", { name: "New agent" }));
    // Only installed providers can be picked; the signed-in one is preselected.
    const picker = screen.getByRole("combobox", { name: "Agent" });
    expect(
      within(picker)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Claude Code", "Codex"]);
    expect(picker).toHaveValue("claude");
    await userEvent.selectOptions(picker, "codex");
    await userEvent.type(
      screen.getByRole("textbox", { name: "Prompt (optional)" }),
      " Add a test ",
    );
    await userEvent.click(screen.getByRole("button", { name: "Start agent" }));

    expect(await screen.findByRole("button", { name: /Add a test.*Running/ })).toBeInTheDocument();
    expect(daemon.made("POST", "/api/agents/sessions")[0]?.body).toEqual({
      provider: "codex",
      worktree: "/repos/app/main",
      prompt: "Add a test",
    });
    expect(focused).toEqual(["t9"]);
    expect(useShell.getState().activeMain).toBe("terminal");
    expect(screen.queryByRole("button", { name: "Start agent" })).not.toBeInTheDocument();
  });

  it("leaves the prompt out when it is blank, and reports a failed start", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("POST /api/agents/sessions", () =>
      daemon.json({ code: "not_implemented", message: "not implemented yet: terminal" }, 501),
    );
    render(<AgentsPanel />);
    await screen.findByText("Signed in");

    await userEvent.click(screen.getByRole("button", { name: "New agent" }));
    await userEvent.click(screen.getByRole("button", { name: "Start agent" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("not implemented yet: terminal");
    expect(daemon.made("POST", "/api/agents/sessions")[0]?.body).toEqual({
      provider: "claude",
      worktree: "/repos/app/main",
    });
    // The form stays open so the user can try again.
    expect(screen.getByRole("button", { name: "Start agent" })).toBeEnabled();
  });

  it("explains why New agent is disabled when no worktree is selected", async () => {
    fakeDaemon();
    useShell.setState({ activeWorktree: null });
    render(<AgentsPanel />);

    expect(screen.getByRole("button", { name: "New agent" })).toBeDisabled();
    expect(screen.getByText("Select a worktree to start an agent in it.")).toBeInTheDocument();
  });

  it("explains why New agent is disabled when no agent CLI is installed", async () => {
    const daemon = fakeDaemon();
    daemon.state.providers = [gemini];
    render(<AgentsPanel />);

    expect(
      await screen.findByText("No agent CLI is installed on this machine yet."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New agent" })).toBeDisabled();
  });

  it("lists providers with install and sign-in state", async () => {
    fakeDaemon();
    render(<AgentsPanel />);

    const providers = within(await screen.findByRole("region", { name: "Agent providers" }));
    const rows = await providers.findAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "CCClaude CodeSigned in",
      "CoCodexSigned outSign in",
      "GCGemini CLINot installed",
    ]);
  });

  it("says when it cannot tell whether an installed provider is signed in", async () => {
    const daemon = fakeDaemon();
    daemon.state.providers = [{ ...claude, auth: "unknown" }];
    render(<AgentsPanel />);
    const providers = within(await screen.findByRole("region", { name: "Agent providers" }));
    expect(await providers.findByText("Installed, sign-in unknown")).toBeInTheDocument();
  });

  it("signs in through the provider's own flow in a terminal, then re-checks", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("POST /api/agents/providers/codex/login", () =>
      daemon.json({ terminal_id: "login-1" }),
    );
    const focused = focusRequests();
    render(<AgentsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Sign in to Codex" }));

    await waitFor(() => expect(focused).toEqual(["login-1"]));
    expect(useShell.getState().activeMain).toBe("terminal");

    // Some other terminal ending changes nothing.
    emit("terminal", "exited", { id: "other", exit_code: 0 });
    expect(daemon.made("GET", "/api/agents/providers")).toHaveLength(1);

    // When the sign-in terminal ends, the provider list is read again.
    daemon.state.providers = [claude, { ...codex, auth: "signed_in" }, gemini];
    emit("terminal", "exited", { id: "login-1", exit_code: 0 });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Sign in to Codex" })).not.toBeInTheDocument(),
    );
    expect(daemon.made("GET", "/api/agents/providers")).toHaveLength(2);
  });

  it("reports a sign-in that could not start", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("POST /api/agents/providers/codex/login", () =>
      daemon.json({ code: "not_implemented", message: "not implemented yet: terminal" }, 501),
    );
    render(<AgentsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Sign in to Codex" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't start sign-in for Codex: not implemented yet: terminal",
    );
  });

  it("refreshes when the daemon reports an agent started or finished", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [session({})];
    render(<AgentsPanel />);
    expect(await screen.findByRole("button", { name: /Fix login.*Running/ })).toBeInTheDocument();

    daemon.state.sessions = [session({ status: "finished", exit_code: 0 })];
    emit("agents", "finished", { id: "s1", provider: "claude", worktree: "/w", exit_code: 0 });

    expect(await screen.findByRole("button", { name: /Fix login.*Finished/ })).toBeInTheDocument();
  });

  it("stops a running agent without closing its terminal", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [session({ terminal_id: "t7" })];
    daemon.routes.set("POST /api/terminal/t7/kill", () => new Response(null, { status: 204 }));
    render(<AgentsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Stop Fix login" }));

    await waitFor(() => expect(daemon.made("POST", "/api/terminal/t7/kill")).toHaveLength(1));
    // Deleting the terminal would throw away what the agent printed.
    expect(daemon.made("DELETE", "/api/terminal/t7")).toHaveLength(0);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // The daemon reports the end; the row still opens the agent's output.
    daemon.state.sessions = [session({ terminal_id: "t7", status: "failed" })];
    emit("agents", "finished", { id: "s1" });
    const focused = focusRequests();
    await userEvent.click(await screen.findByRole("button", { name: /Fix login.*Stopped/ }));
    expect(focused).toEqual(["t7"]);
  });

  it("reloads instead of complaining when the agent to stop is already gone", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [session({})];
    render(<AgentsPanel />);
    const stop = await screen.findByRole("button", { name: "Stop Fix login" });

    // The daemon restarted and no event said so: the row is out of date.
    daemon.state.sessions = [];
    daemon.routes.set("POST /api/terminal/t1/kill", () =>
      daemon.json({ code: "not_found", message: "terminal t1" }, 404),
    );
    await userEvent.click(stop);

    expect(await screen.findByText("No agents yet. Start one to see it here.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says what to do when an agent that is still running cannot be stopped", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [session({}), session({ id: "s2", terminal_id: "t2", title: "Docs" })];
    daemon.routes.set("POST /api/terminal/t2/kill", () =>
      daemon.json({ code: "internal", message: "boom" }, 500),
    );
    render(<AgentsPanel />);

    // An older daemon has no stop route. It answers 404, like a missing
    // terminal, but the agent is still listed as running after the reload.
    await userEvent.click(await screen.findByRole("button", { name: "Stop Fix login" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't stop that agent from here. Close its terminal instead.",
    );

    await userEvent.click(screen.getByRole("button", { name: "Stop Docs" }));
    await waitFor(() => expect(daemon.made("POST", "/api/terminal/t2/kill")).toHaveLength(1));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't stop that agent");
  });

  it("reads everything again when the connection to the daemon reopens", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [session({})];
    render(<AgentsPanel />);
    await screen.findByRole("button", { name: /Fix login.*Running/ });
    await screen.findByText("Signed out");

    // While the events socket was down the daemon restarted: the agent is
    // gone and Codex has been signed in. Nothing announced either.
    daemon.state.sessions = [];
    daemon.state.providers = [claude, { ...codex, auth: "signed_in" }, gemini];
    emit("connection", "close", {});
    expect(daemon.made("GET", "/api/agents/sessions")).toHaveLength(1);

    emit("connection", "open", {});
    expect(await screen.findByText("No agents yet. Start one to see it here.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Signed out")).not.toBeInTheDocument());
    expect(daemon.made("GET", "/api/agents/providers")).toHaveLength(2);
  });

  it("shows a session whose terminal was closed as such, not as a link", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [
      session({ status: "failed" }),
      session({
        id: "s2",
        terminal_id: "t2",
        title: "Write docs",
        status: "finished",
        exit_code: 0,
      }),
    ];
    // The user closed the first agent's terminal tab.
    daemon.state.terminals = ["t2"];
    const focused = focusRequests();
    render(<AgentsPanel />);

    const closed = (await screen.findByText("Fix login")).closest("li");
    expect(closed).toHaveTextContent("Claude Code · Stopped · Terminal closed");
    expect(screen.queryByRole("button", { name: /Fix login.*Stopped/ })).not.toBeInTheDocument();
    // It can still be removed from the list.
    expect(screen.getByRole("button", { name: "Remove Fix login from the list" })).toBeEnabled();

    const other = screen.getByRole("button", { name: /Write docs.*Finished/ });
    expect(other).not.toHaveTextContent("Terminal closed");
    await userEvent.click(other);
    expect(focused).toEqual(["t2"]);
  });

  it("notices on click that a terminal was closed since the list was read", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [session({ status: "finished", exit_code: 0 })];
    const focused = focusRequests();
    render(<AgentsPanel />);
    const row = await screen.findByRole("button", { name: /Fix login.*Finished/ });

    // Closing an ended terminal's tab publishes no event.
    daemon.state.terminals = [];
    await userEvent.click(row);

    expect(await screen.findByText(/Terminal closed/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Fix login.*Finished/ })).not.toBeInTheDocument();
    // No terminal was asked for, so no unrelated one is shown either.
    expect(focused).toEqual([]);
    expect(useShell.getState().activeMain).toBe("editor");
  });

  it("keeps New agent disabled, and says why, while the providers are being checked", async () => {
    const daemon = fakeDaemon();
    // Detecting providers runs every CLI and can take seconds.
    let answer: (response: Response) => void = () => {};
    daemon.routes.set(
      "GET /api/agents/providers",
      () => new Promise<Response>((resolve) => (answer = resolve)),
    );
    render(<AgentsPanel />);

    const button = screen.getByRole("button", { name: "New agent" });
    expect(button).toBeDisabled();
    const starter = within(button.parentElement as HTMLElement);
    expect(starter.getByText("Checking installed agents…")).toBeInTheDocument();
    expect(screen.queryByLabelText("Agent")).not.toBeInTheDocument();

    await act(async () => answer(daemon.json([claude])));
    await waitFor(() => expect(button).toBeEnabled());
    expect(starter.queryByText("Checking installed agents…")).not.toBeInTheDocument();
    await userEvent.click(button);
    expect(screen.getByLabelText("Agent")).toHaveValue("claude");
  });

  it("says why the providers could not be checked and lets the user retry", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("GET /api/agents/providers", () =>
      daemon.json({ code: "internal", message: "the daemon is busy" }, 500),
    );
    render(<AgentsPanel />);

    const button = screen.getByRole("button", { name: "New agent" });
    const starter = within(button.parentElement as HTMLElement);
    expect(
      await starter.findByText(/Couldn't check which agents are installed: the daemon is busy/),
    ).toBeInTheDocument();
    expect(button).toBeDisabled();

    daemon.routes.delete("GET /api/agents/providers");
    await userEvent.click(starter.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(button).toBeEnabled());
    expect(starter.queryByText(/Couldn't check/)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("removes an ended session from the list", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [session({ status: "finished", exit_code: 0 })];
    daemon.routes.set("DELETE /api/agents/sessions/s1", () => {
      daemon.state.sessions = [];
      return new Response(null, { status: 204 });
    });
    render(<AgentsPanel />);

    await userEvent.click(
      await screen.findByRole("button", { name: "Remove Fix login from the list" }),
    );

    expect(await screen.findByText("No agents yet. Start one to see it here.")).toBeInTheDocument();
  });

  it("says why an ended session could not be removed, and keeps it", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [session({ status: "finished", exit_code: 0 })];
    daemon.routes.set("DELETE /api/agents/sessions/s1", () =>
      daemon.json({ code: "internal", message: "the disk is full" }, 500),
    );
    render(<AgentsPanel />);
    await userEvent.click(
      await screen.findByRole("button", { name: "Remove Fix login from the list" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("the disk is full");
    expect(screen.getByText("Fix login")).toBeInTheDocument();
  });

  it("shows a load failure with a way to retry", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("GET /api/agents/sessions", () =>
      daemon.json({ code: "internal", message: "boom" }, 500),
    );
    render(<AgentsPanel />);

    expect(await screen.findByText("Couldn't load agents: boom")).toBeInTheDocument();

    daemon.routes.delete("GET /api/agents/sessions");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByText("No agents yet. Start one to see it here.")).toBeInTheDocument();
  });

  it("treats an unexpected response body as an empty list", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("GET /api/agents/sessions", () => daemon.json({}));
    daemon.routes.set("GET /api/agents/providers", () => daemon.json({}));
    render(<AgentsPanel />);

    expect(await screen.findByText("No agents yet. Start one to see it here.")).toBeInTheDocument();
    expect(await screen.findByText("No providers are configured.")).toBeInTheDocument();
  });
});

describe("Agents commands", () => {
  it("starts a new agent from the keyboard: the form opens with the prompt focused", async () => {
    fakeDaemon();
    useShell.setState({ sidebarHidden: true });
    render(<AgentsPanel />);
    await screen.findByText("Claude Code");

    expect(listCommands().find((command) => command.id === "agents.new")).toMatchObject({
      title: "New agent",
      group: "Agents",
      shortcut: "Mod+Shift+A",
    });
    await run("agents.new");
    expect(screen.getByLabelText("Prompt (optional)")).toHaveFocus();
    expect(useShell.getState().sidebarHidden).toBe(false);
    useShell.setState({ sidebarHidden: false });
  });

  it("offers no new agent when the button is disabled", async () => {
    const daemon = fakeDaemon();
    useShell.setState({ activeWorktree: null });
    render(<AgentsPanel />);
    await screen.findByText("Claude Code");
    expect(screen.getByRole("button", { name: "New agent" })).toBeDisabled();
    expect(commandIds()).not.toContain("agents.new");

    // A worktree, but nothing installed to run in it.
    daemon.state.providers = [gemini];
    act(() => useShell.getState().setActiveWorktree("/repos/app/main"));
    await run("agents.checkProviders");
    await screen.findByText("No agent CLI is installed on this machine yet.");
    expect(commandIds()).not.toContain("agents.new");
  });

  it("checks providers again", async () => {
    const daemon = fakeDaemon();
    render(<AgentsPanel />);
    await screen.findByText("Claude Code");
    const before = daemon.made("GET", "/api/agents/providers").length;

    await run("agents.checkProviders");
    await waitFor(() =>
      expect(daemon.made("GET", "/api/agents/providers")).toHaveLength(before + 1),
    );
  });

  it("stops a running agent, shows its terminal, and drops an ended one from the list", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [
      session({}),
      session({ id: "s2", terminal_id: "t2", title: "Write docs", status: "finished" }),
    ];
    daemon.routes.set("POST /api/terminal/t1/kill", () => new Response(null, { status: 204 }));
    daemon.routes.set("DELETE /api/agents/sessions/s2", () => new Response(null, { status: 204 }));
    const seen = focusRequests();
    render(<AgentsPanel />);
    await screen.findByRole("button", { name: "Stop Fix login" });

    const titles = listCommands().map((command) => command.title);
    expect(titles).toContain("Stop agent: Fix login");
    expect(titles).toContain("Show agent's terminal: Fix login");
    expect(titles).toContain("Remove agent from the list: Write docs");
    // Only a running agent can be stopped, only an ended one removed.
    expect(commandIds()).not.toContain("agents.stop.s2");
    expect(commandIds()).not.toContain("agents.dismiss.s1");

    await run("agents.show.s1");
    expect(seen).toContain("t1");
    expect(useShell.getState().activeMain).toBe("terminal");

    // Stopping ends the process and keeps the terminal, so the output stays readable.
    await run("agents.stop.s1");
    expect(daemon.made("POST", "/api/terminal/t1/kill")).toHaveLength(1);
    expect(daemon.made("DELETE", "/api/terminal/t1")).toHaveLength(0);

    await run("agents.dismiss.s2");
    expect(daemon.made("DELETE", "/api/agents/sessions/s2")).toHaveLength(1);
  });

  it("signs in to a provider that shows a Sign in button", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("POST /api/agents/providers/codex/login", () =>
      daemon.json({ terminal_id: "login-1" }),
    );
    const seen = focusRequests();
    render(<AgentsPanel />);
    await screen.findByText("Codex");

    // Claude is signed in and Gemini is not installed.
    expect(commandIds().filter((id) => id.startsWith("agents.signIn."))).toEqual([
      "agents.signIn.codex",
    ]);
    await run("agents.signIn.codex");
    await waitFor(() => expect(seen).toContain("login-1"));
  });
});
