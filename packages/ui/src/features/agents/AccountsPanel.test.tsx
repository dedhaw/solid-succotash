import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands } from "../../app/commands";
import { useShell } from "../../app/store";
import { getDaemon, setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import { AccountsPanel } from "./AccountsPanel";
import features from "./index";
import type { Provider } from "./types";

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

// The real view opens a WebSocket and an xterm; the panel only has to place it.
vi.mock("../terminal/TerminalView", () => ({
  TerminalView: ({ id, title }: { id: string; title: string }) => (
    <div data-testid="terminal" data-terminal={id}>
      {title}
    </div>
  ),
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
const codex: Provider = {
  ...claude,
  id: "codex",
  name: "Codex",
  version: "codex-cli 0.9",
  auth: "signed_out",
};
const agy: Provider = {
  ...claude,
  id: "agy",
  name: "Antigravity",
  version: null,
  auth: "unknown",
};
const gemini: Provider = {
  ...claude,
  id: "gemini",
  name: "Gemini CLI",
  installed: false,
  version: null,
  auth: "unknown",
};

interface Call {
  method: string;
  path: string;
}

/** A tiny fake daemon. Tests change `state` and add `routes` as they go. */
function fakeDaemon() {
  const state = { providers: [claude, codex, agy, gemini] as Provider[] };
  const calls: Call[] = [];
  /** The JSON bodies sent, in order. */
  const bodies: unknown[] = [];
  const routes = new Map<string, () => Response | Promise<Response>>();
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = new URL(input).pathname;
      calls.push({ method, path });
      if (typeof init?.body === "string") bodies.push(JSON.parse(init.body));
      const custom = routes.get(`${method} ${path}`);
      if (custom) return custom();
      if (method === "GET" && path === "/api/agents/providers") return json(state.providers);
      if (method === "DELETE" && path.startsWith("/api/terminal/"))
        return new Response(null, { status: 204 });
      return json({ code: "not_found", message: "no such route" }, 404);
    }),
  );
  const made = (method: string, path: string) =>
    calls.filter((call) => call.method === method && call.path === path);
  return { state, routes, json, made, bodies };
}

const row = async (name: string) => {
  const list = await screen.findByRole("list");
  const found = within(list)
    .getAllByRole("listitem")
    .find((item) => within(item).queryByText(name));
  if (!found) throw new Error(`no row for ${name}`);
  return within(found);
};

const original = getDaemon();

beforeEach(() => {
  handlers.clear();
  useShell.setState({ daemonStatus: "online", activeMain: "editor" });
});

afterEach(() => {
  setDaemon(original);
});

describe("AccountsPanel", () => {
  it("is a settings panel beside the agents feature, with unique ids", () => {
    const list = Array.isArray(features) ? features : [features];
    expect(list.map((feature) => [feature.id, feature.area])).toEqual([
      ["agents", "main"],
      ["accounts", "settings"],
      ["agent-sessions", "settings"],
      ["chats", "settings"],
    ]);
    expect(list[1]).toMatchObject({ title: "Agent accounts", Panel: AccountsPanel });
  });

  it("lists every agent with its version, state and the actions that apply", async () => {
    fakeDaemon();
    render(<AccountsPanel />);

    expect(screen.getByRole("heading", { name: "Agent accounts" })).toBeInTheDocument();
    expect(screen.getByText(/never sees your credentials/)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Checking installed agents…");

    const rows = await screen.findAllByRole("listitem");
    expect(rows.map((item) => item.textContent)).toEqual([
      "CCClaude Code2.1.0 (Claude Code)Signed inSign out",
      "CoCodexcodex-cli 0.9Signed outSign in",
      // Unknown: the CLI is asked either way.
      "AnAntigravityInstalled, sign-in unknownSign inSign out",
      "GCGemini CLIInstall its CLI on the connected machine to use it.Not installed",
    ]);
    expect(rows[3]).toHaveClass("accounts-missing");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    // Signed in: no Sign in. Signed out: no Sign out. Not installed: neither.
    expect(screen.queryByRole("button", { name: "Sign in to Claude Code" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign out of Codex" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Gemini/ })).toBeNull();
    // The loopback daemon is this machine: nothing to explain.
    expect(screen.queryByText(/connected machine \(/)).toBeNull();
    // The sidebar panel owns the sign-in commands; this one adds none.
    expect(listCommands().filter((command) => command.id.startsWith("agents."))).toEqual([]);
  });

  it("offers Sign out only when the daemon says it can", async () => {
    const daemon = fakeDaemon();
    // An older daemon sends no `can_logout` at all.
    const { can_logout: _, ...old } = claude;
    daemon.state.providers = [old as Provider, { ...agy, can_logout: false }];
    render(<AccountsPanel />);

    await screen.findAllByRole("listitem");
    expect(screen.queryByRole("button", { name: /Sign out/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in to Antigravity" })).toBeEnabled();
  });

  it("hides Sign in when the provider has no sign-in command", async () => {
    const daemon = fakeDaemon();
    daemon.state.providers = [{ ...codex, can_login: false, can_logout: false }];
    render(<AccountsPanel />);

    await screen.findAllByRole("listitem");
    expect(screen.queryByRole("button", { name: /Sign in/ })).toBeNull();
  });

  it("signs in in a terminal under the row, then tidies up when it ends well", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("POST /api/agents/providers/codex/login", () =>
      daemon.json({ terminal_id: "login-1" }),
    );
    render(<AccountsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Sign in to Codex" }));

    const codexRow = await row("Codex");
    const flow = within(await codexRow.findByRole("group", { name: "Sign in to Codex" }));
    expect(await flow.findByTestId("terminal")).toHaveAttribute("data-terminal", "login-1");
    expect(flow.getByRole("status")).toHaveTextContent("Follow the steps below");
    // Settings stays in front: the main area does not switch to the terminal.
    expect(useShell.getState().activeMain).toBe("editor");
    // One flow at a time.
    expect(screen.getByRole("button", { name: "Sign in to Codex" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Sign out of Claude Code" })).toBeDisabled();

    // Some other terminal ending changes nothing.
    emit("terminal", "exited", { id: "other", exit_code: 0 });
    expect(daemon.made("GET", "/api/agents/providers")).toHaveLength(1);
    expect(screen.getByTestId("terminal")).toBeInTheDocument();

    daemon.state.providers = [claude, { ...codex, auth: "signed_in" }, agy, gemini];
    emit("terminal", "exited", { id: "login-1", exit_code: 0 });

    expect(screen.queryByTestId("terminal")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Sign-in for Codex finished.");
    expect(await screen.findByRole("button", { name: "Sign out of Codex" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Sign in to Codex" })).toBeNull();
    expect(daemon.made("GET", "/api/agents/providers")).toHaveLength(2);
    // Removed, so it does not linger in the Terminal tab.
    expect(daemon.made("DELETE", "/api/terminal/login-1")).toHaveLength(1);
  });

  it("keeps a failed sign-in on screen until it is closed", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("POST /api/agents/providers/codex/login", () =>
      daemon.json({ terminal_id: "login-1" }),
    );
    render(<AccountsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Sign in to Codex" }));
    await screen.findByTestId("terminal");
    emit("terminal", "exited", { id: "login-1", exit_code: 1 });

    expect(screen.getByTestId("terminal")).toHaveAttribute("data-terminal", "login-1");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Sign-in for Codex did not finish (exit 1). The terminal below says why.",
    );
    await waitFor(() => expect(daemon.made("GET", "/api/agents/providers")).toHaveLength(2));
    expect(daemon.made("DELETE", "/api/terminal/login-1")).toHaveLength(0);
    // It has ended, so another try is allowed.
    expect(screen.getByRole("button", { name: "Sign in to Codex" })).toBeEnabled();

    await userEvent.click(
      screen.getByRole("button", { name: "Close the sign-in terminal for Codex" }),
    );
    expect(screen.queryByTestId("terminal")).toBeNull();
    expect(daemon.made("DELETE", "/api/terminal/login-1")).toHaveLength(1);
  });

  it("replaces a failed attempt with the next one", async () => {
    const daemon = fakeDaemon();
    let attempt = 0;
    daemon.routes.set("POST /api/agents/providers/codex/login", () => {
      attempt += 1;
      return daemon.json({ terminal_id: `login-${attempt}` });
    });
    render(<AccountsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Sign in to Codex" }));
    await screen.findByTestId("terminal");
    // Killed from elsewhere: no exit code.
    emit("terminal", "exited", { id: "login-1", exit_code: null });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Sign-in for Codex ended before it finished.",
    );

    await userEvent.click(screen.getByRole("button", { name: "Sign in to Codex" }));
    await waitFor(() =>
      expect(screen.getByTestId("terminal")).toHaveAttribute("data-terminal", "login-2"),
    );
    expect(daemon.made("DELETE", "/api/terminal/login-1")).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("cancels a running sign-in by removing its terminal", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("POST /api/agents/providers/codex/login", () =>
      daemon.json({ terminal_id: "login-1" }),
    );
    render(<AccountsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Sign in to Codex" }));
    await screen.findByTestId("terminal");
    await userEvent.click(screen.getByRole("button", { name: "Cancel sign-in for Codex" }));

    expect(screen.queryByTestId("terminal")).toBeNull();
    expect(daemon.made("DELETE", "/api/terminal/login-1")).toHaveLength(1);
    // Removing a running terminal reports its exit: that is not a failure to show.
    emit("terminal", "exited", { id: "login-1", exit_code: null });
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Sign in to Codex" })).toBeEnabled(),
    );
  });

  it("leaves a running sign-in alone when Settings is closed", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("POST /api/agents/providers/codex/login", () =>
      daemon.json({ terminal_id: "login-1" }),
    );
    const { unmount } = render(<AccountsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Sign in to Codex" }));
    await screen.findByTestId("terminal");
    unmount();

    expect(daemon.made("DELETE", "/api/terminal/login-1")).toHaveLength(0);
  });

  it("notices a flow that ended before its start request answered", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("POST /api/agents/providers/codex/login", () => {
      // The command failed at once: the event beats the HTTP answer.
      emit("terminal", "exited", { id: "login-1", exit_code: 127 });
      return daemon.json({ terminal_id: "login-1" });
    });
    render(<AccountsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Sign in to Codex" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("did not finish (exit 127)");
    expect(await screen.findByTestId("terminal")).toBeInTheDocument();
  });

  it("signs out through the provider's own command", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("POST /api/agents/providers/claude/logout", () =>
      daemon.json({ terminal_id: "logout-1" }),
    );
    render(<AccountsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Sign out of Claude Code" }));

    const flow = within(await screen.findByRole("group", { name: "Sign out of Claude Code" }));
    expect(await flow.findByTestId("terminal")).toHaveAttribute("data-terminal", "logout-1");
    expect(daemon.made("POST", "/api/agents/providers/claude/login")).toHaveLength(0);

    daemon.state.providers = [{ ...claude, auth: "signed_out" }, codex, agy, gemini];
    emit("terminal", "exited", { id: "logout-1", exit_code: 0 });

    expect(await screen.findByRole("button", { name: "Sign in to Claude Code" })).toBeEnabled();
    expect(screen.getByRole("status")).toHaveTextContent("Sign-out for Claude Code finished.");
    expect(daemon.made("DELETE", "/api/terminal/logout-1")).toHaveLength(1);
  });

  it("reports a flow that could not start", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("POST /api/agents/providers/codex/login", () =>
      daemon.json({ code: "invalid", message: "codex is not installed" }, 400),
    );
    render(<AccountsPanel />);

    await userEvent.click(await screen.findByRole("button", { name: "Sign in to Codex" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't start sign-in for Codex: codex is not installed",
    );
    expect(screen.queryByTestId("terminal")).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in to Codex" })).toBeEnabled();

    // A daemon without the sign-out route, should the button ever show.
    await userEvent.click(screen.getByRole("button", { name: "Sign out of Claude Code" }));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Couldn't start sign-out for Claude Code: no such route",
      ),
    );
  });

  it("shows a load failure with a way to retry, and Check again re-reads", async () => {
    const daemon = fakeDaemon();
    daemon.routes.set("GET /api/agents/providers", () =>
      daemon.json({ code: "internal", message: "boom" }, 500),
    );
    render(<AccountsPanel />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't check agents: boom");
    expect(screen.queryByRole("list")).toBeNull();

    daemon.routes.clear();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findAllByRole("listitem")).toHaveLength(4);
    expect(screen.queryByRole("alert")).toBeNull();

    daemon.state.providers = [];
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(
      await screen.findByText("No agents are configured on the connected machine."),
    ).toBeInTheDocument();
    expect(daemon.made("GET", "/api/agents/providers")).toHaveLength(3);
  });

  it("loads again when the daemon comes back", async () => {
    const daemon = fakeDaemon();
    render(<AccountsPanel />);
    await screen.findAllByRole("listitem");

    act(() => useShell.setState({ daemonStatus: "offline" }));
    expect(daemon.made("GET", "/api/agents/providers")).toHaveLength(1);

    daemon.state.providers = [claude];
    act(() => useShell.setState({ daemonStatus: "online" }));
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
    expect(daemon.made("GET", "/api/agents/providers")).toHaveLength(2);
  });

  it("lists a provider's models, and puts one in the model menu or takes it out", async () => {
    const user = userEvent.setup();
    const daemon = fakeDaemon();
    const section = {
      provider: "claude",
      name: "Claude Code",
      chat: true,
      default_label: null,
      models: [
        { id: "opus", name: "Opus 5.5", description: "For complex work" },
        { id: "sonnet", name: "Sonnet 5.5", description: null },
        { id: "old", name: "old", description: null, shown: false },
      ],
    };
    daemon.routes.set("GET /api/agents/models", () => daemon.json([section]));
    daemon.routes.set("PUT /api/agents/models/shown", () => new Response(null, { status: 204 }));
    render(<AccountsPanel />);

    const claudeRow = await row("Claude Code");
    const toggle = claudeRow.getByRole("button", { name: "Models of Claude Code" });
    expect(toggle).toHaveTextContent("2 of 3 in the model menu");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    // A provider without a list has no models to choose.
    expect((await row("Antigravity")).queryByRole("button", { name: /^Models of/ })).toBeNull();

    await user.click(toggle);
    const boxes = claudeRow.getAllByRole("checkbox");
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, true, false]);
    expect(claudeRow.getByRole("checkbox", { name: /Opus 5\.5/ })).toBeChecked();

    await user.click(claudeRow.getByRole("checkbox", { name: "old" }));
    expect(claudeRow.getByRole("checkbox", { name: "old" })).toBeChecked();
    expect(toggle).toHaveTextContent("3 of 3 in the model menu");
    await waitFor(() => expect(daemon.made("PUT", "/api/agents/models/shown")).toHaveLength(1));
    expect(daemon.bodies[0]).toEqual({ provider: "claude", model: "old", shown: true });

    // Refused: the tick goes back, and it says why.
    daemon.routes.set("PUT /api/agents/models/shown", () =>
      daemon.json({ code: "invalid", message: "no" }, 400),
    );
    await user.click(claudeRow.getByRole("checkbox", { name: /Sonnet/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn't change the models of Claude Code: no",
    );
    expect(claudeRow.getByRole("checkbox", { name: /Sonnet/ })).toBeChecked();

    await user.click(toggle);
    expect(claudeRow.queryByRole("checkbox")).toBeNull();
  });

  it("says where sign-in happens when the daemon is another machine", async () => {
    setDaemon({ url: "http://studio.tail1234.ts.net:7433", token: "t" });
    fakeDaemon();
    render(<AccountsPanel />);

    expect(
      await screen.findByText(
        /Sign-in runs on the connected machine \(studio\.tail1234\.ts\.net\)/,
      ),
    ).toBeInTheDocument();
  });
});
