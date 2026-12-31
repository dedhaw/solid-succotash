import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands, runCommand } from "../../app/commands";
import { useShell } from "../../app/store";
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
  };
  const calls: Call[] = [];
  const routes = new Map<string, () => Response>();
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

  it("shows a session's terminal when it is clicked", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [session({ terminal_id: "t42" })];
    const focused = focusRequests();
    render(<AgentsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: /Fix login.*Running/ }));

    expect(focused).toEqual(["t42"]);
    expect(useShell.getState().activeMain).toBe("terminal");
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
      "Claude CodeSigned in",
      "CodexSigned outSign in",
      "Gemini CLINot installed",
    ]);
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

  it("stops a running agent through the terminal route", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [session({ terminal_id: "t7" })];
    daemon.routes.set("DELETE /api/terminal/t7", () => new Response(null, { status: 204 }));
    render(<AgentsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Stop Fix login" }));

    await waitFor(() => expect(daemon.made("DELETE", "/api/terminal/t7")).toHaveLength(1));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says what to do when the terminal route cannot stop an agent", async () => {
    const daemon = fakeDaemon();
    daemon.state.sessions = [session({})];
    render(<AgentsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Stop Fix login" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't stop that agent from here. Close its terminal instead.",
    );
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
    daemon.routes.set("DELETE /api/terminal/t1", () => new Response(null, { status: 204 }));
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

    await run("agents.stop.s1");
    expect(daemon.made("DELETE", "/api/terminal/t1")).toHaveLength(1);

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
