import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useShell } from "../../app/store";
import type { Tab } from "../../app/workspace/model";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import type { DaemonEvent } from "../../lib/events";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { chatForTab } from "./AgentView";
import { resetAgentData } from "./agentData";
import type { ChatCommand, ChatItem, ChatMode, ChatSession, ChatTranscript } from "./chat";
import tabKind from "./tab";
import type { Provider, Session } from "./types";

// The event stream is replaced so tests deliver daemon events by hand.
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

const api = vi.hoisted(() => vi.fn());
vi.mock("../../lib/daemon", async (original) => ({
  ...(await original<typeof import("../../lib/daemon")>()),
  api: (...args: unknown[]) => api(...args),
}));

// xterm needs a real layout: the terminal is stood in for.
vi.mock("../terminal/TerminalEmbed", () => ({
  TerminalEmbed: ({ id }: { id: string }) => <div data-testid="terminal">{id}</div>,
}));

const pills = vi.hoisted(() => vi.fn());
vi.mock("../statusline/StatusPills", () => ({
  StatusPills: (props: Record<string, unknown>) => {
    pills(props);
    return <div data-testid="pills" />;
  },
}));

const { DaemonError } = await import("../../lib/daemon");
const { View, Label } = tabKind;

function emit(kind: string, payload: unknown, topic = "agent_chat") {
  act(() => {
    for (const handler of [...handlers]) handler({ topic, kind, payload, ts_ms: 1 });
  });
}

const WT = "/code/app";
const WT2 = "/code/app-login";

const worktree = (path: string, branch: string, main = false): Worktree => ({
  repo: "r1",
  path,
  branch,
  head: "abc1234def",
  detached: false,
  bare: false,
  locked: false,
  prunable: false,
  main,
  dirty: false,
});

const APP: RepoWorktrees = {
  repo: { id: "r1", path: WT, name: "app" },
  worktrees: [worktree(WT, "main", true), worktree(WT2, "feat/login")],
  error: null,
};

const claude = {
  id: "claude",
  name: "Claude Code",
  installed: true,
  version: "2.1.0",
  auth: "signed_in",
  can_login: true,
  can_logout: true,
  builtin: true,
  chat: true,
} as Provider;
const codex = {
  ...claude,
  id: "codex",
  name: "Codex",
  auth: "signed_out",
  chat: false,
} as Provider;
const gemini = {
  ...claude,
  id: "gemini",
  name: "Gemini CLI",
  installed: false,
  auth: "unknown",
  chat: false,
} as Provider;

function chat(overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    id: "c1",
    provider: "claude",
    worktree: WT,
    title: "Fix it",
    status: "working",
    running: true,
    model: null,
    cost_usd: null,
    pending: [],
    subagents: [],
    started_at_ms: 1,
    updated_at_ms: 1,
    seq: 1,
    ...overrides,
  };
}

const said = (id: string, text: string): ChatItem => ({ id, at_ms: 1, type: "user", text });

/** What the stand-in daemon holds. Tests change it, then act. */
let daemon: {
  providers: Provider[];
  sessions: Session[];
  chats: Map<string, ChatTranscript>;
  commands: ChatCommand[];
};

const calls = (method: string, path: string) =>
  api.mock.calls.filter(
    ([called, options]) =>
      called === path && ((options as { method?: string } | undefined)?.method ?? "GET") === method,
  );

function route(path: string, options: { method?: string; body?: unknown } = {}): unknown {
  const method = options.method ?? "GET";
  const body = options.body as Record<string, string> | undefined;
  if (path === "/api/agents/providers") return daemon.providers;
  if (path.startsWith("/api/agents/commands?")) return daemon.commands;
  if (path === "/api/agents/sessions" && method === "GET") return daemon.sessions;
  if (path === "/api/agents/sessions" && method === "POST") {
    const started: Session = {
      id: "s9",
      provider: body?.provider ?? "",
      worktree: body?.worktree ?? "",
      terminal_id: "t9",
      title: "Codex",
      status: "running",
      exit_code: null,
      started_at_ms: 9,
    };
    daemon.sessions = [...daemon.sessions, started];
    return started;
  }
  if (path === "/api/agents/chats" && method === "GET") {
    return [...daemon.chats.values()].map((transcript) => transcript.session);
  }
  if (path === "/api/agents/chats" && method === "POST") {
    const session = chat({
      id: `new${daemon.chats.size + 1}`,
      provider: body?.provider ?? "",
      worktree: body?.worktree ?? "",
    });
    daemon.chats.set(session.id, { session, items: [said("u1", body?.prompt ?? "")] });
    return session;
  }
  const [, id, rest] = /^\/api\/agents\/chats\/([^/]+)(\/.*)?$/.exec(path) ?? [];
  if (id) {
    const transcript = daemon.chats.get(id);
    if (!transcript) throw new DaemonError(404, "not_found", "no such chat");
    if (!rest) return transcript;
    if (rest === "/messages") return said("u-next", body?.text ?? "");
    if (rest === "/stop") {
      daemon.chats.set(id, { ...transcript, session: { ...transcript.session, running: false } });
      return undefined;
    }
    if (rest === "/mode") {
      const session = { ...transcript.session, mode: body?.mode as ChatMode };
      daemon.chats.set(id, { ...transcript, session });
      return session;
    }
    return undefined;
  }
  throw new Error(`unexpected request: ${method} ${path}`);
}

function hold(...transcripts: ChatTranscript[]) {
  for (const transcript of transcripts) daemon.chats.set(transcript.session.id, transcript);
}

const workspace = () => useWorkspace.getState();
const onlyTab = (): Tab => {
  const tab = workspace().panes[0]?.tabs[0];
  if (!tab) throw new Error("no tab");
  return tab;
};

/** Draws every open agent tab's view, as the stage does. */
function Views() {
  const panes = useWorkspace((state) => state.panes);
  return panes.flatMap((pane) =>
    pane.tabs.map((tab) => (
      <section key={tab.id} data-testid={`view-${tab.id}`}>
        {Label ? <Label tab={tab} active={pane.active === tab.id} /> : null}
        <View tab={tab} paneId={pane.id} visible={pane.active === tab.id} focused={false} />
      </section>
    )),
  );
}

async function show() {
  render(<Views />);
  // Providers, sessions and chats have been asked for and answered.
  await waitFor(() => expect(calls("GET", "/api/agents/chats").length).toBeGreaterThan(0));
  await act(async () => {});
}

const box = () => screen.getByRole("textbox", { name: "Message" });

vi.mock("../../lib/drops", async (original) => ({
  ...(await original<typeof import("../../lib/drops")>()),
  keepFiles: async (files: File[]) =>
    files.map((file) => ({ path: `/data/drops/1/${file.name}`, name: file.name, size: file.size })),
}));

beforeEach(() => {
  handlers.clear();
  api.mockReset();
  pills.mockReset();
  daemon = { providers: [claude, codex, gemini], sessions: [], chats: new Map(), commands: [] };
  api.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) =>
    route(path, options),
  );
  resetAgentData();
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  workspace().syncDaemon([APP], []);
  workspace().openRepo("r1");
});

describe("an empty chat", () => {
  it("is only the text bar, with the status pills for its worktree", async () => {
    await show();

    expect(box()).toHaveAttribute("placeholder", "Ask anything");
    expect(screen.getByRole("log").querySelectorAll(".ag-msg")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(pills).toHaveBeenLastCalledWith({ worktree: WT });
  });

  it("starts the chat with the first message on Enter, and binds it to the tab", async () => {
    const user = userEvent.setup();
    await show();

    await user.type(box(), "Fix the login{Shift>}{Enter}{/Shift}redirect");
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);
    expect(box()).toHaveValue("Fix the login\nredirect");
    await user.keyboard("{Enter}");

    await waitFor(() => expect(onlyTab().ref).toBe("new1"));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({
      body: { provider: "claude", worktree: WT, prompt: "Fix the login\nredirect" },
    });
    expect(box()).toHaveValue("");
    expect(await screen.findByText(/Fix the login/)).toHaveClass("ag-user");
    // The message is on screen once: the pending bubble gave way to the real item.
    await waitFor(() => expect(document.querySelectorAll(".ag-user")).toHaveLength(1));
  });

  it("puts the message back and says why when the chat cannot start", async () => {
    const user = userEvent.setup();
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === "/api/agents/chats" && options?.method === "POST") {
        throw new DaemonError(400, "invalid", "Claude Code is not installed");
      }
      return route(path, options);
    });
    await show();

    await user.type(box(), "Hello{Enter}");

    expect(await screen.findByRole("alert")).toHaveTextContent("Claude Code is not installed");
    expect(box()).toHaveValue("Hello");
    expect(onlyTab().ref).toBeUndefined();
  });
});

describe("a running chat", () => {
  const items: ChatItem[] = [
    said("i1", "Fix the redirect after login."),
    {
      id: "i2",
      at_ms: 2,
      type: "assistant",
      text: "The redirect reads a **stale** cookie.",
      streaming: false,
    },
    {
      id: "i3",
      at_ms: 3,
      type: "tool",
      tool: "Read",
      kind: "read",
      target: "lib/auth.ts",
      status: "done",
      added: null,
      removed: null,
      subagent: null,
    },
    {
      id: "i4",
      at_ms: 4,
      type: "tool",
      tool: "Edit",
      kind: "edit",
      target: "lib/auth.ts",
      status: "done",
      added: 9,
      removed: 4,
      subagent: null,
    },
    {
      id: "i5",
      at_ms: 5,
      type: "subagent",
      name: "Explore",
      description: "Find the callers",
      status: "running",
    },
    {
      id: "i6",
      at_ms: 6,
      type: "tool",
      tool: "Grep",
      kind: "search",
      target: "redirect(",
      status: "running",
      added: null,
      removed: null,
      subagent: "i5",
    },
    {
      id: "i7",
      at_ms: 7,
      type: "tool",
      tool: "Bash",
      kind: "command",
      target: "npm install next-auth@latest",
      status: "running",
      added: null,
      removed: null,
      subagent: null,
    },
    {
      id: "i8",
      at_ms: 8,
      type: "permission",
      request_id: "r1",
      tool: "Bash",
      kind: "command",
      target: "npm install next-auth@latest",
      status: "pending",
    },
  ];

  beforeEach(() => {
    hold({ session: chat({ status: "needs", seq: 8 }), items });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
  });

  it("draws messages, compact tool rows and sub-agents", async () => {
    await show();

    expect(await screen.findByText("Fix the redirect after login.")).toHaveClass("ag-user");
    expect(screen.getByText("stale").tagName).toBe("STRONG");
    const rows = () => [...document.querySelectorAll(".ag-tool")].map((row) => row.textContent);
    // The calls that are over are one row; what still runs is shown as it is.
    expect(rows()).toEqual([
      "Read 1 file, edited 1 file+9 −4",
      "Explore...Find the callers",
      "Searching...redirect(",
    ]);
    const fold = screen.getByRole("button", { name: /Read 1 file, edited 1 file/ });
    expect(fold).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(fold);
    expect(fold).toHaveAttribute("aria-expanded", "true");
    expect(rows().slice(1, 3)).toEqual(["Read...lib/auth.ts", "Edited...lib/auth.ts+9 −4"]);
    // The command that waits to be allowed is the card, not also a "Running" row.
    expect(screen.getAllByText("npm install next-auth@latest")).toHaveLength(1);
    expect(document.querySelectorAll(".ag-tool.ag-live")).toHaveLength(2);
    expect(document.querySelector(".ag-tool.ag-sub")).toHaveTextContent("Searching");
  });

  it("asks for approval inline, and answers through the daemon", async () => {
    const user = userEvent.setup();
    await show();

    const card = (await screen.findByText("Claude Code wants to run a command")).closest(
      ".ag-approval",
    ) as HTMLElement;
    expect(within(card).getByText("npm install next-auth@latest")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Deny" })).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Allow" }));

    expect(calls("POST", "/api/agents/chats/c1/permissions/r1")[0]?.[1]).toMatchObject({
      body: { decision: "allow" },
    });

    emit("item", { session_id: "c1", seq: 9, item: { ...items[7], status: "allowed" } });
    expect(card).toHaveClass("ag-done");
    expect(within(card).getByText("Allowed")).toBeInTheDocument();
    // Once allowed, the command runs under its answered request.
    const after = [...document.querySelectorAll(".ag-approval, .ag-tool")];
    expect(after.at(-2)).toBe(card);
    expect(after.at(-1)).toHaveTextContent("Running...npm install next-auth@latest");
    expect(within(card).queryByRole("button")).toBeNull();
  });

  const ends = (seq: number, interrupted = false) => {
    emit("item", {
      session_id: "c1",
      seq,
      item: {
        id: `i${seq}`,
        at_ms: seq,
        type: "result",
        ok: !interrupted,
        interrupted,
        error: null,
        duration_ms: null,
      },
    });
    emit("session", chat({ status: "idle", seq: seq + 1 }));
  };
  const messages = () => calls("POST", "/api/agents/chats/c1/messages");

  it("turns send into stop while a turn runs, and queues what is written meanwhile", async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByText("Fix the redirect after login.");

    await user.type(box(), "And the tests{Enter}");
    await user.type(box(), "Then the docs{Enter}");
    expect(messages()).toHaveLength(0);
    expect(box()).toHaveValue("");
    const queue = screen.getByRole("list", { name: "Queued messages" });
    expect(within(queue).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(0);

    // The turn ends: the oldest queued message goes to the same chat, alone.
    ends(9);
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]?.[1]).toMatchObject({ body: { text: "And the tests" } });
    expect(within(queue).getAllByRole("listitem")).toHaveLength(1);
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);
  });

  it("drops a queued message that is removed", async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByText("Fix the redirect after login.");
    await user.type(box(), "And the tests{Enter}");
    await user.click(screen.getByRole("button", { name: /Remove queued message/ }));
    expect(screen.queryByRole("list", { name: "Queued messages" })).toBeNull();
    ends(9);
    await Promise.resolve();
    expect(messages()).toHaveLength(0);
  });

  it("stops the turn and sends first on Control+Enter", async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByText("Fix the redirect after login.");
    await user.type(box(), "Later{Enter}");
    await user.type(box(), "Stop, do this{Control>}{Enter}{/Control}");
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(1);
    expect(messages()).toHaveLength(0);

    ends(9, true);
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]?.[1]).toMatchObject({ body: { text: "Stop, do this" } });
  });

  it("stops with the button, and sends the next message to the same chat", async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByText("Fix the redirect after login.");
    await user.click(screen.getByRole("button", { name: "Stop" }));
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(1);
    ends(9, true);
    expect(screen.getByText("Stopped")).toBeInTheDocument();
    await user.type(box(), "And the tests");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(messages()[0]?.[1]).toMatchObject({ body: { text: "And the tests" } });
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);
  });

  it("streams the agent's text, and shows how turns end", async () => {
    await show();
    await screen.findByText("Fix the redirect after login.");

    emit("session", chat({ status: "working", seq: 9, model: "claude-fable-5-2", cost_usd: 0.42 }));
    emit("item", {
      session_id: "c1",
      seq: 10,
      item: { id: "i9", at_ms: 9, type: "assistant", text: "", streaming: true },
    });
    expect(document.querySelector(".ag-thinking")).toHaveClass("ag-on");
    emit("delta", { session_id: "c1", seq: 11, item_id: "i9", text: "Upda" });
    emit("delta", { session_id: "c1", seq: 12, item_id: "i9", text: "ting <b>auth</b>" });
    // A tag from the short list the transcript draws; see Markdown.tsx.
    const said = screen.getByText("auth", { selector: "b" }).parentElement;
    expect(said).toHaveClass("ag-p");
    expect(said).toHaveTextContent("Updating auth");
    expect(document.querySelector(".ag-thinking")).not.toHaveClass("ag-on");

    emit("item", {
      session_id: "c1",
      seq: 13,
      item: {
        id: "i10",
        at_ms: 10,
        type: "result",
        ok: true,
        interrupted: false,
        error: null,
        duration_ms: 72_000,
      },
    });
    emit("item", {
      session_id: "c1",
      seq: 14,
      item: {
        id: "i11",
        at_ms: 11,
        type: "error",
        message: "Claude Code stopped unexpectedly (exit code 3).",
      },
    });
    expect(screen.getByText("1m 12s")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("stopped unexpectedly");
    // New rows rise in; the ones that came with the transcript do not.
    expect(screen.getByText("1m 12s").closest(".ag-msg")).toHaveClass("ag-new");
    expect(screen.getByText("Fix the redirect after login.")).not.toHaveClass("ag-new");

    expect(pills).toHaveBeenLastCalledWith({
      worktree: WT,
      sessionId: "c1",
      model: { id: "claude-fable-5-2" },
      extra: { cost: { total_cost_usd: 0.42 } },
    });
  });

  it("starts a new chat once the agent's process has gone", async () => {
    const user = userEvent.setup();
    hold({
      session: chat({ status: "failed", running: false, seq: 8 }),
      items: [items[0] as ChatItem],
    });
    await show();
    await screen.findByText("Fix the redirect after login.");

    await user.type(box(), "Try again{Enter}");

    await waitFor(() => expect(onlyTab().ref).toBe("new2"));
    expect(calls("POST", "/api/agents/chats/c1/messages")).toHaveLength(0);
  });
});

describe("slash commands", () => {
  const command = (name: string, more: Partial<ChatCommand> = {}): ChatCommand => ({
    name,
    description: `Does ${name}`,
    argument_hint: null,
    aliases: [],
    ...more,
  });
  const listed = [
    command("compact", { argument_hint: "[instructions]" }),
    command("clear", { description: "The agent's own clear", aliases: ["reset", "new"] }),
    command("usage", { aliases: ["cost"] }),
    command("context"),
    command("model", { argument_hint: "<model>" }),
  ];
  const options = () => screen.getAllByRole("option").map((option) => option.textContent);
  const selected = () => screen.getByRole("option", { selected: true });

  it("are listed while a name is typed: the app's own first, then the agent's for the worktree", async () => {
    const user = userEvent.setup();
    daemon.commands = listed;
    await show();
    expect(screen.queryByRole("listbox")).toBeNull();

    await user.type(box(), "/");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(5));
    const [path] =
      api.mock.calls.find(([called]) => called.startsWith("/api/agents/commands")) ?? [];
    expect(new URLSearchParams(String(path).split("?")[1]).get("worktree")).toBe(WT);
    expect(new URLSearchParams(String(path).split("?")[1]).get("provider")).toBe("claude");
    // The app's `/clear` stands in for the agent's.
    expect(options()).toEqual([
      "/clearStart a new chat in this tab",
      "/compact [instructions]Does compact",
      "/usageDoes usage",
      "/contextDoes context",
      "/model <model>Does model",
    ]);
    expect(box()).toHaveAttribute("aria-activedescendant", selected().id);

    // Narrowed by name, then by alias; no match, no list.
    await user.type(box(), "co");
    expect(options()).toEqual([
      "/compact [instructions]Does compact",
      "/contextDoes context",
      "/usageDoes usage",
    ]);
    await user.type(box(), "zz");
    expect(screen.queryByRole("listbox")).toBeNull();

    // A message that only has a slash in it is not a command.
    await user.clear(box());
    await user.type(box(), "fix /co");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("run the highlighted one on Enter, as a message to the agent", async () => {
    const user = userEvent.setup();
    daemon.commands = listed;
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    await show();
    await screen.findByText("Earlier");

    await user.type(box(), "/co");
    await waitFor(() => expect(selected()).toHaveTextContent("/compact"));
    await user.keyboard("{ArrowDown}");
    expect(selected()).toHaveTextContent("/context");
    // Around the end and back.
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(selected()).toHaveTextContent("/compact");
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(selected()).toHaveTextContent("/context");
    await user.keyboard("{Enter}");

    await waitFor(() => expect(calls("POST", "/api/agents/chats/c1/messages")).toHaveLength(1));
    expect(calls("POST", "/api/agents/chats/c1/messages")[0]?.[1]).toMatchObject({
      body: { text: "/context" },
    });
    expect(box()).toHaveValue("");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("complete on Tab, and on Enter when arguments are needed; what is typed after is sent with it", async () => {
    const user = userEvent.setup();
    daemon.commands = listed;
    await show();

    await user.type(box(), "/comp");
    await screen.findByRole("option");
    await user.keyboard("{Tab}");
    expect(box()).toHaveValue("/compact ");
    expect(box()).toHaveFocus();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);

    await user.clear(box());
    await user.type(box(), "/mo");
    await screen.findByRole("option");
    await user.keyboard("{Enter}");
    expect(box()).toHaveValue("/model ");
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);

    await user.type(box(), "sonnet{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new1"));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({
      body: { provider: "claude", worktree: WT, prompt: "/model sonnet" },
    });
  });

  it("can be picked with the pointer, and closed with Escape until the text changes", async () => {
    const user = userEvent.setup();
    daemon.commands = listed;
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    await show();
    await screen.findByText("Earlier");

    await user.type(box(), "/us");
    await screen.findByRole("option");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(box()).toHaveValue("/us");
    await user.type(box(), "a");
    await user.click(await screen.findByRole("option", { name: /\/usage/ }));

    await waitFor(() => expect(calls("POST", "/api/agents/chats/c1/messages")).toHaveLength(1));
    expect(calls("POST", "/api/agents/chats/c1/messages")[0]?.[1]).toMatchObject({
      body: { text: "/usage" },
    });
    expect(box()).toHaveFocus();
  });

  it("send a command the list does not have as it stands, also when the list cannot be had", async () => {
    const user = userEvent.setup();
    const routed = api.getMockImplementation();
    api.mockImplementation(async (path: string, options?: unknown) => {
      if (path.startsWith("/api/agents/commands")) throw new DaemonError(404, "not_found", "old");
      return routed?.(path, options);
    });
    await show();

    await user.type(box(), "/");
    // The app's own are there all the same.
    await waitFor(() => expect(options()).toEqual(["/clearStart a new chat in this tab"]));
    await user.type(box(), "my-skill now{Enter}");

    await waitFor(() => expect(onlyTab().ref).toBe("new1"));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({
      body: { prompt: "/my-skill now" },
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("/clear (or /new) makes the tab an empty chat and stops the agent it leaves, without a message", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    await show();
    await screen.findByText("Earlier");

    await user.type(box(), "/new{Enter}");

    expect(screen.queryByText("Earlier")).toBeNull();
    expect(onlyTab().ref).toBeUndefined();
    expect(box()).toHaveValue("");
    expect(calls("POST", "/api/agents/chats/c1/stop")).toHaveLength(1);
    expect(calls("POST", "/api/agents/chats/c1/messages")).toHaveLength(0);

    // The next message starts a chat of its own.
    await user.type(box(), "Hi{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new2"));
  });

  it("/clear leaves an agent in the middle of a turn to finish it", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "working" }), items: [said("i1", "Earlier")] });
    await show();
    await screen.findByText("Earlier");

    await user.type(box(), "/cl");
    await screen.findByRole("option", { name: /\/clear/ });
    await user.keyboard("{Enter}");

    expect(onlyTab().ref).toBeUndefined();
    expect(calls("POST", "/api/agents/chats/c1/stop")).toHaveLength(0);
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(0);
    expect(screen.queryByRole("list", { name: "Queued messages" })).toBeNull();
  });
});

describe("the mode", () => {
  const mode = () => screen.getByRole("button", { name: /^Mode: / });

  it("is auto for a new chat, and the first message starts the chat in the mode picked", async () => {
    const user = userEvent.setup();
    await show();

    expect(mode()).toHaveAccessibleName("Mode: Auto");
    await user.click(mode());
    expect(mode()).toHaveAccessibleName("Mode: Ask");
    // Shift+Tab in the text bar goes on to the next one.
    await user.type(box(), "{Shift>}{Tab}{/Shift}");
    expect(mode()).toHaveAccessibleName("Mode: Accept edits");
    expect(box()).toHaveFocus();

    await user.type(box(), "Fix it{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new1"));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({
      body: { mode: "accept_edits" },
    });
  });

  it("starts a chat in auto when nothing was picked", async () => {
    const user = userEvent.setup();
    await show();

    await user.type(box(), "Fix it{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new1"));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({ body: { mode: "auto" } });
  });

  it("of a running chat is the daemon's, changes there, and follows what the agent says", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "idle", mode: "plan" }), items: [] });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
    await show();

    await waitFor(() => expect(mode()).toHaveAccessibleName("Mode: Plan"));
    await user.click(mode());
    expect(mode()).toHaveAccessibleName("Mode: Auto");
    expect(calls("POST", "/api/agents/chats/c1/mode")[0]?.[1]).toMatchObject({
      body: { mode: "auto" },
    });

    // The agent left the mode by itself.
    emit("session", chat({ status: "idle", mode: "ask", seq: 2 }));
    expect(mode()).toHaveAccessibleName("Mode: Ask");
  });

  it("is not offered for a running chat that has none", async () => {
    hold({ session: chat({ status: "idle" }), items: [] });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
    await show();

    await screen.findByRole("textbox", { name: "Message" });
    await waitFor(() => expect(calls("GET", "/api/agents/chats/c1")).not.toHaveLength(0));
    await act(async () => {});
    expect(screen.queryByRole("button", { name: /^Mode: / })).toBeNull();
  });
});

describe("the tab's chat", () => {
  it("stays bound to its chat while the daemon cannot list chats yet (restored at launch)", async () => {
    hold({ session: chat({ status: "idle" }), items: [said("u1", "Earlier")] });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
    let starting = true;
    api.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
      if (starting && path.startsWith("/api/agents/chats")) {
        throw new DaemonError(503, "internal", "starting");
      }
      return route(path, options);
    });
    await show();
    expect(onlyTab().ref).toBe("c1");

    starting = false;
    emit("open", {}, "connection");
    expect(await screen.findByText("Earlier")).toBeInTheDocument();
    expect(onlyTab().ref).toBe("c1");
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);
  });

  it("is an empty chat on a daemon from before chats (404)", async () => {
    workspace().updateTab(onlyTab().id, { ref: "c1" });
    api.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
      if (path.startsWith("/api/agents/chats")) throw new DaemonError(404, "not_found", "no route");
      return route(path, options);
    });
    await show();
    await waitFor(() => expect(onlyTab().ref).toBeUndefined());
    expect(box()).toHaveAttribute("placeholder", "Ask anything");
  });

  it("is empty again, without an error, when the daemon no longer has it", async () => {
    workspace().updateTab(onlyTab().id, { ref: "gone" });
    await show();

    await waitFor(() => expect(onlyTab().ref).toBeUndefined());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(box()).toHaveAttribute("placeholder", "Ask anything");
  });

  it("is the workspace's chat after a reload lost the binding", async () => {
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    await show();

    await waitFor(() => expect(onlyTab().ref).toBe("c1"));
    expect(await screen.findByText("Earlier")).toBeInTheDocument();
  });

  it("follows the tab to another workspace and back", async () => {
    hold(
      { session: chat({ status: "done" }), items: [said("i1", "In main")] },
      {
        session: chat({ id: "c2", worktree: WT2, status: "done" }),
        items: [said("i1", "In login")],
      },
    );
    await show();
    expect(await screen.findByText("In main")).toBeInTheDocument();

    act(() => workspace().selectWorkspace(WT2));
    expect(await screen.findByText("In login")).toBeInTheDocument();
    expect(screen.queryByText("In main")).toBeNull();
    expect(onlyTab().ref).toBe("c2");

    act(() => workspace().selectWorkspace(WT));
    expect(await screen.findByText("In main")).toBeInTheDocument();
  });

  it("is one chat per tab: a second agent tab starts empty", async () => {
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    await show();
    await screen.findByText("Earlier");

    act(() => workspace().openTab("agent", { fresh: true }));
    await act(async () => {});

    const [first, second] = workspace().panes.flatMap((pane) => pane.tabs);
    expect(first?.ref).toBe("c1");
    expect(second?.ref).toBeUndefined();
    expect(screen.getAllByRole("textbox", { name: "Message" })).toHaveLength(2);
    expect(screen.getAllByText("Earlier")).toHaveLength(1);
  });

  it("picks by binding, then the newest free chat of the worktree", () => {
    const chats = [
      chat({ id: "a", updated_at_ms: 1 }),
      chat({ id: "b", updated_at_ms: 3 }),
      chat({ id: "c", updated_at_ms: 2 }),
      chat({ id: "d", worktree: WT2, updated_at_ms: 9 }),
    ];
    const none = new Set<string>();
    expect(chatForTab({ id: "t", ref: "a" }, WT, chats, none, false)).toBe("a");
    expect(chatForTab({ id: "t" }, WT, chats, none, false)).toBe("b");
    expect(chatForTab({ id: "t", ref: "d" }, WT, chats, new Set(["b"]), false)).toBe("c");
    expect(chatForTab({ id: "t", ref: "gone" }, WT, chats, new Set(["a", "b", "c"]), false)).toBe(
      undefined,
    );
    // Asked for a new chat: an older one is not handed back.
    expect(chatForTab({ id: "t" }, WT, chats, none, true)).toBeUndefined();
    // Opened for one workspace: it starts empty, and keeps the chat it is bound to.
    expect(chatForTab({ id: "t", ws: WT }, WT, chats, none, false)).toBeUndefined();
    expect(chatForTab({ id: "t", ws: WT, ref: "c" }, WT, chats, none, false)).toBe("c");
  });

  it("stays with its chat in a workspace that chat's agent created", () => {
    const chats = [
      chat({ id: "a", updated_at_ms: 1, spawned: [`${WT2}/`] }),
      chat({ id: "b", updated_at_ms: 3 }),
    ];
    const none = new Set<string>();
    // Bound to the agent: the same chat where it started and where it went.
    expect(chatForTab({ id: "t", ref: "a" }, WT, chats, none, false)).toBe("a");
    expect(chatForTab({ id: "t", ref: "a" }, WT2, chats, none, false)).toBe("a");
    // Arriving there with another chat, or none: the agent that made the workspace.
    expect(chatForTab({ id: "t", ref: "b" }, WT2, chats, none, false)).toBe("a");
    expect(chatForTab({ id: "t" }, WT2, chats, none, false)).toBe("a");
    expect(chatForTab({ id: "t" }, WT2, chats, new Set(["a"]), false)).toBeUndefined();
  });
});

describe("the harness", () => {
  it("is on the text bar when the tab is alone, and lists the providers", async () => {
    const user = userEvent.setup();
    await show();

    const selector = screen.getByRole("button", { name: "Agent harness: Claude Code" });
    await user.click(selector);

    const menu = screen.getByRole("menu", { name: "Agent harness" });
    const rows = within(menu).getAllByRole("menuitemradio");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Claude Code",
      "CodexSigned out",
      "Gemini CLINot installed",
    ]);
    expect(rows[0]).toHaveAttribute("aria-checked", "true");
    expect(rows[2]).toBeDisabled();

    await user.keyboard("{Escape}");
    expect(selector).toHaveAttribute("aria-expanded", "false");
  });

  it("shows on the tab too: the harness, never the branch", async () => {
    await show();
    const tab = screen.getByTestId(`view-${onlyTab().id}`);
    expect(tab.querySelector(".st-tab-title")).toHaveTextContent("Claude Code");
    expect(tab).not.toHaveTextContent("main");
    expect(screen.getByRole("button", { name: "Change harness" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("changes for an empty chat, and a terminal agent has no text bar", async () => {
    const user = userEvent.setup();
    await show();

    await user.click(screen.getByRole("button", { name: "Change harness" }));
    await user.click(screen.getByRole("menuitemradio", { name: /Codex/ }));

    expect(screen.getByRole("button", { name: "Agent harness: Codex" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Start Codex" }));
    expect(calls("POST", "/api/agents/sessions")[0]?.[1]).toMatchObject({
      body: { provider: "codex", worktree: WT },
    });
    expect(await screen.findByTestId("terminal")).toHaveTextContent("t9");
  });

  it("shows a terminal agent's running session", async () => {
    const user = userEvent.setup();
    daemon.sessions = [
      {
        id: "s1",
        provider: "codex",
        worktree: WT,
        terminal_id: "t1",
        title: "Codex",
        status: "running",
        exit_code: null,
        started_at_ms: 1,
      },
      {
        id: "s2",
        provider: "codex",
        worktree: WT2,
        terminal_id: "t2",
        title: "Codex",
        status: "running",
        exit_code: null,
        started_at_ms: 2,
      },
    ];
    await show();

    await user.click(screen.getByRole("button", { name: "Agent harness: Claude Code" }));
    await user.click(screen.getByRole("menuitemradio", { name: /Codex/ }));

    expect(await screen.findByTestId("terminal")).toHaveTextContent("t1");
  });

  it("gives a chat that has one a new, empty chat when another is picked", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    daemon.providers = [claude, { ...codex, chat: true } as Provider];
    await show();
    await screen.findByText("Earlier");

    await user.click(screen.getByRole("button", { name: "Agent harness: Claude Code" }));
    await user.click(screen.getByRole("menuitemradio", { name: /Codex/ }));

    expect(screen.queryByText("Earlier")).toBeNull();
    expect(onlyTab().ref).toBeUndefined();
    await user.type(box(), "Hi{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new2"));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({
      body: { provider: "codex", worktree: WT, prompt: "Hi" },
    });
  });

  it("cannot change while a turn runs", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "working" }), items: [said("i1", "Go")] });
    await show();
    await screen.findByText("Go");

    await user.click(screen.getByRole("button", { name: "Agent harness: Claude Code" }));
    expect(screen.getByRole("menuitemradio", { name: /Codex/ })).toBeDisabled();
  });
});

describe("the transcript's scroll", () => {
  it("keeps the end in view, unless the reader scrolled up", async () => {
    hold({ session: chat({ status: "working", seq: 1 }), items: [said("i1", "Go")] });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
    await show();
    await screen.findByText("Go");
    const scroller = document.querySelector(".ag-scroll") as HTMLElement;
    let height = 1000;
    Object.defineProperty(scroller, "scrollHeight", { get: () => height });
    Object.defineProperty(scroller, "clientHeight", { get: () => 400 });
    const more = (seq: number) =>
      emit("item", {
        session_id: "c1",
        seq,
        item: {
          id: `a${seq}`,
          at_ms: seq,
          type: "assistant",
          text: `Line ${seq}`,
          streaming: false,
        },
      });

    height = 1200;
    more(2);
    expect(scroller.scrollTop).toBe(1200);

    // The reader scrolls up: new rows leave them where they are.
    scroller.scrollTop = 100;
    fireEvent.scroll(scroller);
    height = 1400;
    more(3);
    expect(scroller.scrollTop).toBe(100);

    // Back at the end, it follows again.
    scroller.scrollTop = 990;
    fireEvent.scroll(scroller);
    height = 1600;
    more(4);
    expect(scroller.scrollTop).toBe(1600);

    // The content grew under a scroll that has not moved up (rows stepping
    // aside for the tray, a smooth scroll on its way): still at the end.
    height = 1900;
    fireEvent.scroll(scroller);
    more(5);
    expect(scroller.scrollTop).toBe(1900);
  });
});

describe("files in a message", () => {
  const transfer = (files: File[], text = "") => ({
    files,
    types: files.length ? ["Files"] : ["text/plain"],
    items: [],
    getData: () => text,
  });
  const shot = new File(["png"], "shot.png", { type: "image/png" });

  it("adds the path of a dropped file where the cursor is, ready to send", async () => {
    const user = userEvent.setup();
    await show();
    await user.type(box(), "Look at");

    const bar = box().closest(".ag-bar") as HTMLElement;
    expect(fireEvent.dragOver(bar, { dataTransfer: transfer([shot]) })).toBe(false);
    fireEvent.drop(bar, { dataTransfer: transfer([shot]) });

    await waitFor(() => expect(box()).toHaveValue("Look at /data/drops/1/shot.png "));
  });

  it("adds a pasted picture, quoting a path with a space, and pastes text as text", async () => {
    await show();
    expect(fireEvent.paste(box(), { clipboardData: transfer([shot], "text") })).toBe(true);
    expect(box()).toHaveValue("");

    const spaced = new File(["png"], "Screen Shot.png", { type: "image/png" });
    expect(fireEvent.paste(box(), { clipboardData: transfer([spaced]) })).toBe(false);
    await waitFor(() => expect(box()).toHaveValue('"/data/drops/1/Screen Shot.png" '));
  });
});
