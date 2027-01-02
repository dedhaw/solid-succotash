import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "../../app/commands";
import { settleConfirm, useOverlays } from "../../app/overlays";
import { useShell } from "../../app/store";
import type { Tab } from "../../app/workspace/model";
import { resetWorkspace, tabWorkspace, useWorkspace } from "../../app/workspace/store";
import { SPAWN_SETTLE_MS, useWorkspaceSync } from "../../app/workspace/sync";
import type { DaemonEvent } from "../../lib/events";
import { AUTH_PATH, GROUPED, SWARM_PATH } from "../../test/groups";
import { stubViewport } from "../mobile/testing";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { agentForTab, chatForTab } from "./AgentView";
import { resetAgentData, STAY_MS, staysIn, useAgentData } from "./agentData";
import type { ChatCommand, ChatItem, ChatMode, ChatSession, ChatTranscript } from "./chat";
import { draftKey, editDraft, resetDrafts, useDrafts } from "./drafts";
import { useLeftChats } from "./leftChats";
import { newAgentTab, takeAgentTabsAlong } from "./show";
import { useSubagentView } from "./subagent";
import tabKind from "./tab";
import type { AgentModel, Provider, ProviderModels, Session } from "./types";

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

const model = (id: string, name: string, description: string | null = null): AgentModel => ({
  id,
  name,
  description,
});
const FABLE = model("claude-fable-5-2", "Fable 5.2", "Most capable");
const OPUS = model("claude-opus-5-5", "Opus 5.5");
const GPT = model("gpt-5.2-codex", "GPT-5.2 Codex");

/** A provider's entry in the daemon's models answer. */
const listed = (
  provider: Provider,
  models: AgentModel[] = [],
  default_label: string | null = null,
): ProviderModels => ({
  provider: provider.id,
  name: provider.name,
  chat: (provider as Provider & { chat?: boolean }).chat === true,
  default_label,
  models,
});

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
  /** Null: a daemon from before models, which answers 404. */
  models: ProviderModels[] | null;
  sessions: Session[];
  chats: Map<string, ChatTranscript>;
  /** Changing a chat's model fails with this. */
  modelError?: string;
  /** Removing a chat fails with this. */
  removeError?: string;
  commands: ChatCommand[];
  /** The files of every worktree, as `GET /api/fs/files` lists them. */
  files: string[];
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
  if (path === "/api/agents/models") {
    if (daemon.models === null) throw new DaemonError(404, "not_found", "Not Found");
    return daemon.models;
  }
  if (path.startsWith("/api/agents/commands?")) return daemon.commands;
  if (path === "/api/fs/files") return { files: daemon.files, truncated: false };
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
      model: body?.model ?? null,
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
      requested_model: body?.model ?? null,
    });
    daemon.chats.set(session.id, { session, items: [said("u1", body?.prompt ?? "")] });
    return session;
  }
  const [, id, rest] = /^\/api\/agents\/chats\/([^/]+)(\/.*)?$/.exec(path) ?? [];
  if (id) {
    const transcript = daemon.chats.get(id);
    if (!transcript) throw new DaemonError(404, "not_found", "no such chat");
    if (!rest && method === "DELETE") {
      if (daemon.removeError) throw new DaemonError(500, "internal", daemon.removeError);
      daemon.chats.delete(id);
      return undefined;
    }
    if (!rest) return transcript;
    if (rest === "/title") {
      const session = {
        ...transcript.session,
        title: body?.title ?? "",
        seq: transcript.session.seq + 1,
      };
      daemon.chats.set(id, { ...transcript, session });
      return session;
    }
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
    if (rest === "/model") {
      if (daemon.modelError) throw new DaemonError(400, "invalid", daemon.modelError);
      const session = {
        ...transcript.session,
        requested_model: (options.body as { model: string | null }).model,
        seq: transcript.session.seq + 1,
      };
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

/** A test sets `gate` to hold the daemon's answer to a dropped file open. */
const drops = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock("../../lib/drops", async (original) => ({
  ...(await original<typeof import("../../lib/drops")>()),
  keepFiles: async (files: File[]) => {
    await drops.gate;
    return files.map((file) => ({
      path: `/data/drops/1/${file.name}`,
      name: file.name,
      size: file.size,
    }));
  },
}));

beforeEach(() => {
  handlers.clear();
  useSubagentView.setState({ open: {} });
  api.mockReset();
  pills.mockReset();
  localStorage.clear();
  daemon = {
    providers: [claude, codex, gemini],
    models: [listed(claude, [FABLE, OPUS], "Opus 5.5")],
    sessions: [],
    chats: new Map(),
    commands: [],
    files: [],
  };
  api.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) =>
    route(path, options),
  );
  resetAgentData();
  resetDrafts();
  drops.gate = null;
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
      prompt: "Find every caller of redirect()",
      status: "running",
    },
    {
      id: "i5b",
      at_ms: 5,
      type: "assistant",
      text: "Searching the tree first.",
      streaming: false,
      subagent: "i5",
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

  it("shows what a sub-agent is doing when its row is clicked, and the way back", async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByText("Fix the redirect after login.");
    // What the sub-agent says is no part of the chat.
    expect(screen.queryByText("Searching the tree first.")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Show Explore: Find the callers" }));
    const log = screen.getByRole("log", { name: "Explore sub-agent" });
    const rows = [...log.querySelectorAll(".ag-msg")].map((row) => row.textContent);
    expect(rows).toEqual([
      "Find every caller of redirect()",
      "Searching the tree first.",
      "Searching...redirect(",
    ]);
    // Its call is a plain row here, and the chat's own rows are out of the way.
    expect(log.querySelector(".ag-sub")).toBeNull();
    expect(within(log).queryByText("Fix the redirect after login.")).toBeNull();
    expect(document.querySelector(".ag-body")).toHaveAttribute("data-sub", "true");

    // It follows the sub-agent as it goes on.
    emit("item", {
      session_id: "c1",
      seq: 9,
      item: {
        id: "i9",
        at_ms: 9,
        type: "assistant",
        text: "Two callers.",
        streaming: false,
        subagent: "i5",
      },
    });
    expect(within(log).getByText("Two callers.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Back to Claude Code" }));
    expect(screen.queryByRole("log", { name: "Explore sub-agent" })).toBeNull();
    expect(document.querySelector(".ag-body")).not.toHaveAttribute("data-sub");
    expect(screen.getByRole("log", { name: "Chat" })).toBeInTheDocument();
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
    expect(box()).toHaveFocus();

    expect(calls("POST", "/api/agents/chats/c1/permissions/r1")[0]?.[1]).toMatchObject({
      body: { decision: "allow" },
    });

    emit("item", { session_id: "c1", seq: 9, item: { ...items[8], status: "allowed" } });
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

  it("does not send a queued message while it is being changed, and sends the change once saved", async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByText("Fix the redirect after login.");
    await user.type(box(), "And the tests{Enter}");
    await user.keyboard("{ArrowUp}");
    expect(box()).toHaveValue("And the tests");

    ends(9);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(messages()).toHaveLength(0);

    await user.type(box(), " too{Enter}");
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]?.[1]).toMatchObject({ body: { text: "And the tests too" } });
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

  it("sends the message queued last on Control+Enter with nothing typed", async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByText("Fix the redirect after login.");
    await user.type(box(), "Later{Enter}");
    await user.type(box(), "Do this{Enter}");
    await user.type(box(), "{Control>}{Enter}{/Control}");
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(1);
    expect(messages()).toHaveLength(0);

    ends(9, true);
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]?.[1]).toMatchObject({ body: { text: "Do this" } });
  });

  it("does nothing on Control+Enter with nothing typed and nothing queued", async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByText("Fix the redirect after login.");
    await user.type(box(), "{Control>}{Enter}{/Control}");
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(0);
    expect(messages()).toHaveLength(0);
  });

  it("says that a sub-agent goes on after the turn, and interrupts it", async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByText("Fix the redirect after login.");
    const sub = { item_id: "i5", name: "Sub-agent", description: null, status: "running" as const };
    const after = { status: "done" as const, still_working: true };
    act(() => emit("session", chat({ ...after, subagents: [sub], seq: 9 })));
    expect(screen.getByText("A sub-agent still works")).toBeInTheDocument();
    expect(document.querySelector(".st-dot")).toHaveAttribute("data-status", "working");
    await user.click(screen.getByRole("button", { name: "Interrupt" }));
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(1);
    await user.type(box(), "{Escape}");
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(2);
    // A message is not held back by it.
    await user.type(box(), "Next{Enter}");
    expect(calls("POST", "/api/agents/chats/c1/messages")).toHaveLength(1);
    act(() => emit("session", chat({ status: "done", seq: 10 })));
    expect(screen.queryByText("A sub-agent still works")).toBeNull();
  });

  it("says that the agent waits for a pull request's checks, or merges it", async () => {
    await show();
    await screen.findByText("Fix the redirect after login.");
    const checks = { kind: "checks" as const, number: 532 };
    act(() => emit("session", chat({ status: "done", pull_step: checks, seq: 9 })));
    expect(screen.getByText("Waiting on checks of #532")).toHaveAttribute("role", "status");
    // The turn is over, and the agent is not done: its command goes on.
    expect(document.querySelector(".st-dot")).toHaveAttribute("data-status", "working");
    act(() =>
      emit("session", chat({ status: "working", pull_step: { kind: "merging" }, seq: 10 })),
    );
    expect(screen.getByText("Merging a pull request")).toBeInTheDocument();
    act(() => emit("session", chat({ status: "done", seq: 11 })));
    expect(screen.queryByText(/Waiting on checks|Merging/)).toBeNull();
    expect(document.querySelector(".st-dot")).toHaveAttribute("data-status", "done");
  });

  it("says that the agent monitors a pull request, and announces only news of its checks", async () => {
    await show();
    await screen.findByText("Fix the redirect after login.");
    let seq = 9;
    const checks = (total: number, pending: number, failed: number) =>
      act(() => {
        const pull_step = {
          kind: "monitoring" as const,
          number: 532,
          checks: { total, pending, failed },
        };
        emit("session", chat({ status: "done", pull_step, seq: seq++ }));
      });
    const note = () => document.querySelector(".ag-pull-step");
    checks(7, 5, 0);
    expect(screen.getByText("Monitoring #532 · 5 of 7 checks left")).not.toHaveAttribute("role");
    const said = note()?.querySelector("[role=status]");
    expect(said).toHaveTextContent(/^Monitoring #532$/);
    expect(document.querySelector(".st-dot")).toHaveAttribute("data-status", "working");
    // The tab's tooltip has it too.
    expect(document.querySelector(".ag-tab-model")?.getAttribute("title")).toContain(
      "Monitoring #532 · 5 of 7 checks left",
    );

    // One more passed: shown, not announced.
    checks(7, 4, 0);
    expect(screen.getByText("Monitoring #532 · 4 of 7 checks left")).toBeInTheDocument();
    expect(said).toHaveTextContent(/^Monitoring #532$/);
    expect(note()).not.toHaveAttribute("data-failed");

    checks(7, 3, 1);
    expect(screen.getByText("Monitoring #532 · 3 of 7 checks left · 1 failed")).toBeInTheDocument();
    expect(said).toHaveTextContent("Monitoring #532 · 1 failed");
    expect(note()).toHaveAttribute("data-failed");

    checks(7, 0, 0);
    expect(said).toHaveTextContent("Monitoring #532 · all 7 checks passed");
    emit("session", chat({ status: "done", seq }));
    expect(note()).toBeNull();
  });

  it("queues /monitor-pr while the agent works, and sends it after the turn", async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByText("Fix the redirect after login.");
    await user.type(box(), "/monitor-pr 532{Enter}");
    expect(box()).toHaveValue("");
    expect(messages()).toHaveLength(0);
    const queue = screen.getByRole("list", { name: "Queued messages" });
    expect(within(queue).getByRole("listitem")).toHaveTextContent("/monitor-pr 532");
    ends(9);
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]?.[1]).toMatchObject({ body: { text: "/monitor-pr 532" } });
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
    // Nothing runs any more: only then do the dots have something to say.
    hold({
      session: chat({ status: "needs", seq: 8 }),
      items: items.map((item) =>
        (item.type === "tool" || item.type === "subagent") && item.status === "running"
          ? { ...item, status: "done" }
          : item,
      ),
    });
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
    expect(screen.getByText("· 1m 12s")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("stopped unexpectedly");
    // New rows rise in; the ones that came with the transcript do not.
    expect(screen.getByText("· 1m 12s").closest(".ag-msg")).toHaveClass("ag-new");
    expect(screen.getByText("Fix the redirect after login.")).not.toHaveClass("ag-new");

    expect(pills).toHaveBeenLastCalledWith({
      worktree: WT,
      sessionId: "c1",
      model: { id: "claude-fable-5-2" },
      extra: { cost: { total_cost_usd: 0.42 } },
    });
  });

  it("sends the way chosen to not be asked again", async () => {
    const user = userEvent.setup();
    hold({
      session: chat({ status: "needs", seq: 8 }),
      items: [
        ...items.slice(0, -1),
        {
          ...items[8],
          suggestions: [{ id: "s0", label: "Always allow `npm install *` in this chat" }],
        } as ChatItem,
      ],
    });
    await show();
    await user.click(await screen.findByRole("button", { name: /^Always allow npm install/ }));
    expect(calls("POST", "/api/agents/chats/c1/permissions/r1")[0]?.[1]).toEqual({
      method: "POST",
      body: { decision: "allow", suggestion: "s0" },
    });
    expect(box()).toHaveFocus();
  });

  it("follows the agent out of plan mode once its plan is approved", async () => {
    const user = userEvent.setup();
    const plan = {
      id: "p1",
      at_ms: 2,
      type: "permission",
      request_id: "r1",
      tool: "ExitPlanMode",
      kind: "other",
      target: null,
      status: "pending",
      detail: { type: "plan", text: "Fix the **redirect**" },
    } as ChatItem;
    hold({ session: chat({ status: "needs", mode: "plan", seq: 8 }), items: [plan] });
    await show();
    const mode = await screen.findByRole("button", { name: "Mode: Plan" });
    await user.click(screen.getByRole("button", { name: "Approve" }));
    expect(calls("POST", "/api/agents/chats/c1/permissions/r1")[0]?.[1]).toMatchObject({
      body: { decision: "allow" },
    });
    emit("item", { session_id: "c1", seq: 9, item: { ...plan, status: "allowed" } });
    emit("session", chat({ status: "working", mode: "ask", seq: 10 }));
    expect(mode).toHaveAccessibleName("Mode: Ask");
    expect(screen.getByText("Approved")).toBeInTheDocument();
  });

  it("shows the dots while the agent says it thinks, also beside a running sub-agent", async () => {
    await show();
    await screen.findByText("Fix the redirect after login.");
    const line = document.querySelector(".ag-thinking") as HTMLElement;
    emit("session", chat({ seq: 9, activity: { kind: "thinking", tokens: 269 } }));
    expect(line).toHaveClass("ag-on");
    expect(line.querySelectorAll("i")).toHaveLength(3);
    expect(line.textContent).toBe("~269 tokens");
    // What the turn has written is the agent's own count: said in place of the guess.
    emit(
      "session",
      chat({ seq: 10, activity: { kind: "thinking", tokens: 269 }, turn_tokens: 171 }),
    );
    expect(line.textContent).toBe("171 tokens");
    // A sub-agent's row still says that it works: no dots under it.
    emit("session", chat({ seq: 11 }));
    expect(line).not.toHaveClass("ag-on");
    // The turn's count is under it all the same, and goes up to the next number.
    emit("session", chat({ seq: 12, turn_tokens: 300 }));
    expect(line).toHaveClass("ag-on");
    expect(line.querySelector("i")).toBeNull();
    expect(line.textContent).toBe("300 tokens");
    emit("session", chat({ seq: 13, turn_tokens: 420 }));
    await waitFor(() => expect(line.textContent).toBe("420 tokens"), { timeout: 3000 });
    expect(line.querySelector("i")).toBeNull();
  });

  it("tells the status line how full the context is, and warns of a limit", async () => {
    await show();
    await screen.findByText("Fix the redirect after login.");
    const context = { used_tokens: 21_778, max_tokens: 400_000, percent: 5 };
    const five = {
      window: "five_hour",
      utilization: 0.2,
      resets_at_ms: Date.now() + 3_600_000,
      status: "allowed",
    };
    emit("session", chat({ seq: 9, context, limits: [five] }));
    expect(pills.mock.lastCall?.[0]).toMatchObject({
      extra: {
        context_window: { used_percentage: 5, context_window_size: 400_000 },
        rate_limits: { five_hour: { used_percentage: 20 } },
      },
    });
    expect(screen.queryByText(/limit/)).toBeNull();

    emit(
      "session",
      chat({
        seq: 10,
        context,
        limits: [{ ...five, utilization: 0.92, status: "allowed_warning" }],
      }),
    );
    expect(screen.getByText(/^5-hour limit 92% used, resets /)).not.toHaveAttribute("data-reached");
    emit("session", chat({ seq: 11, limits: [{ ...five, status: "rejected" }] }));
    expect(screen.getByText(/^5-hour limit reached, resets /)).toHaveAttribute("data-reached");
  });

  it("says for as long as the chat is shown that the agent acts without asking", async () => {
    await show();
    await screen.findByText("Fix the redirect after login.");
    expect(screen.queryByText("Acts without asking")).toBeNull();
    emit("session", chat({ seq: 9, mode: "ask", never_asks: true }));
    expect(screen.getByText("Acts without asking")).toBeVisible();
    // A mode called "Ask" beside it would be wrong.
    expect(screen.queryByRole("button", { name: /^Mode:/ })).toBeNull();
    emit("session", chat({ seq: 10, running: false, mode: "ask", never_asks: true }));
    expect(screen.getByText("Acts without asking")).toBeVisible();
    emit("session", chat({ seq: 11, mode: "ask" }));
    expect(screen.queryByText("Acts without asking")).toBeNull();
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

describe("a question of the agent", () => {
  const questions = [
    {
      question: "Which colour?",
      header: "Colour",
      options: [
        { label: "red", description: "Like a tomato" },
        { label: "blue", description: null },
      ],
      multi_select: false,
    },
  ];
  const item = {
    id: "i2",
    at_ms: 2,
    type: "question",
    request_id: "ask-1",
    questions,
    answers: {},
    status: "pending",
  } as const;
  const posts = () => calls("POST", "/api/agents/chats/c1/questions/ask-1");

  beforeEach(() => {
    hold({
      session: chat({
        status: "needs",
        seq: 8,
        questions: [{ request_id: "ask-1", item_id: "i2", questions, at_ms: 2 }],
      }),
      items: [said("i1", "Paint it"), item],
    });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
  });

  it("is answered through the daemon, also after the view was closed and drawn again", async () => {
    const user = userEvent.setup();
    await show();
    await screen.findByRole("form", { name: "Claude Code asks a question" });
    // The window is reloaded while the agent waits.
    cleanup();
    resetAgentData();
    await show();
    await user.click(await screen.findByRole("radio", { name: "blue" }));
    await user.click(screen.getByRole("button", { name: "Answer" }));
    expect(posts()).toHaveLength(1);
    expect(posts()[0]?.[1]).toEqual({
      method: "POST",
      body: { answers: { "Which colour?": "blue" } },
    });
    expect(box()).toHaveFocus();

    emit("item", {
      session_id: "c1",
      seq: 9,
      item: { ...item, status: "answered", answers: { "Which colour?": ["blue"] } },
    });
    expect(screen.queryByRole("form")).toBeNull();
    expect(screen.getByText("blue")).toHaveClass("ag-asked-answer");
  });

  it("can be skipped, and an answer given elsewhere first is no error", async () => {
    const user = userEvent.setup();
    await show();
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path.includes("/questions/")) throw new DaemonError(404, "not_found", "not pending");
      return route(path, options);
    });
    await user.click(await screen.findByRole("button", { name: "Skip" }));
    await act(async () => {});
    expect(posts()[0]?.[1]).toMatchObject({ body: { dismiss: true } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("stays to be answered again when the answer did not get through", async () => {
    const user = userEvent.setup();
    await show();
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path.includes("/questions/")) throw new DaemonError(500, "internal", "no luck");
      return route(path, options);
    });
    await user.click(await screen.findByRole("radio", { name: "red" }));
    await user.click(screen.getByRole("button", { name: "Answer" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("no luck");
    expect(screen.getByRole("radio", { name: "red" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Answer" })).toBeEnabled();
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
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(11));
    const [path] =
      api.mock.calls.find(([called]) => called.startsWith("/api/agents/commands")) ?? [];
    expect(new URLSearchParams(String(path).split("?")[1]).get("worktree")).toBe(WT);
    expect(new URLSearchParams(String(path).split("?")[1]).get("provider")).toBe("claude");
    // The app's `/clear` and `/model` stand in for the agent's.
    expect(options()).toEqual([
      "/clearStart a new chat in this tab",
      "/model <model>Change the model",
      "/mode <auto|ask|accept-edits|plan>Change how much the agent does without asking",
      "/planPlan mode: the agent reads and plans, and changes nothing",
      "/resume [title]Show this workspace's chats: open, rename or delete one",
      "/rename <title>Give this chat another title",
      "/stopStop the agent's turn",
      "/monitor-pr [number]Watch a pull request's checks and look into the ones that fail",
      "/compact [instructions]Does compact",
      "/usageDoes usage",
      "/contextDoes context",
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
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(selected()).toHaveTextContent("/compact");
    await user.keyboard("{ArrowUp}{ArrowUp}{ArrowUp}");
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
    await user.type(box(), "/model");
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

  it("list a command's choices once its name is typed in full, and send the one picked", async () => {
    const user = userEvent.setup();
    daemon.commands = [
      ...listed,
      command("effort", { argument_hint: "<low|medium|high|ultracode [on|off]>" }),
      command("fast", { argument_hint: "[on|off]" }),
    ];
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    await show();
    await screen.findByText("Earlier");

    // A command that needs its argument: Enter on its name opens the choices.
    await user.type(box(), "/eff");
    await screen.findByRole("option");
    await user.keyboard("{Enter}");
    expect(box()).toHaveValue("/effort ");
    expect(screen.getByRole("listbox", { name: "/effort" })).toBeInTheDocument();
    expect(options()).toEqual(["low", "medium", "high", "ultracode…"]);
    expect(selected()).toHaveTextContent("low");
    expect(box()).toHaveAttribute("aria-activedescendant", selected().id);

    // Narrowed by what is typed; Tab writes it, Enter sends it.
    await user.type(box(), "h");
    expect(options()).toEqual(["high"]);
    await user.keyboard("{Tab}");
    expect(box()).toHaveValue("/effort high ");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.clear(box());
    await user.type(box(), "/effort ");
    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => expect(calls("POST", "/api/agents/chats/c1/messages")).toHaveLength(1));
    expect(calls("POST", "/api/agents/chats/c1/messages")[0]?.[1]).toMatchObject({
      body: { text: "/effort medium" },
    });
    expect(box()).toHaveValue("");

    // One more is typed after is written, not sent: here with the pointer.
    await user.type(box(), "/effort u");
    await user.click(await screen.findByRole("option", { name: /ultracode/ }));
    expect(box()).toHaveValue("/effort ultracode ");
    expect(box()).toHaveFocus();
    expect(calls("POST", "/api/agents/chats/c1/messages")).toHaveLength(1);
  });

  it("offer the choices of a command that runs without one, with no row picked for it", async () => {
    const user = userEvent.setup();
    daemon.commands = [command("fast", { argument_hint: "[on|off]" })];
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    await show();
    await screen.findByText("Earlier");

    await user.type(box(), "/fast ");
    await waitFor(() => expect(options()).toEqual(["on", "off"]));
    expect(screen.queryByRole("option", { selected: true })).toBeNull();
    // Up from no row is the last one; Escape closes the list until the text changes.
    await user.keyboard("{ArrowUp}");
    expect(selected()).toHaveTextContent("off");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(calls("POST", "/api/agents/chats/c1/messages")).toHaveLength(1));
    expect(calls("POST", "/api/agents/chats/c1/messages")[0]?.[1]).toMatchObject({
      body: { text: "/fast" },
    });

    // The same words again: the list is back.
    await user.type(box(), "/fast ");
    expect(await screen.findAllByRole("option")).toHaveLength(2);
  });

  it("list the models for /model, starting on the one in use, and change the chat's model", async () => {
    const user = userEvent.setup();
    daemon.commands = listed;
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    await show();
    await screen.findByText("Earlier");

    await user.type(box(), "/model");
    await screen.findByRole("option");
    await user.keyboard("{Enter}");
    expect(box()).toHaveValue("/model ");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(3));
    expect(selected()).toHaveTextContent("Default");
    expect(selected()).toHaveAttribute("aria-current", "true");

    // The model in use again: nothing changes, and nothing is sent.
    await user.keyboard("{Enter}");
    expect(box()).toHaveValue("");
    expect(calls("POST", "/api/agents/chats/c1/model")).toHaveLength(0);

    await user.type(box(), `/model ${OPUS.name.slice(0, 2).toLowerCase()}`);
    await waitFor(() => expect(selected()).toHaveTextContent(OPUS.name));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(calls("POST", "/api/agents/chats/c1/model")).toHaveLength(1));
    expect(calls("POST", "/api/agents/chats/c1/model")[0]?.[1]).toMatchObject({
      body: { model: OPUS.id },
    });
    expect(box()).toHaveValue("");
    expect(calls("POST", "/api/agents/chats/c1/messages")).toHaveLength(0);
  });

  it.each([
    ["with a number", "/mon", "532", "/monitor-pr 532"],
    ["without one", "/mon", "", "/monitor-pr"],
    ["at once when typed in full", "/monitor-pr", null, "/monitor-pr"],
  ])("send /monitor-pr %s", async (_, typed, number, text) => {
    const user = userEvent.setup();
    // The agent lists the installed skill too: one row all the same.
    daemon.commands = [command("monitor-pr")];
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    await show();
    await screen.findByText("Earlier");
    const sent = () => calls("POST", "/api/agents/chats/c1/messages");

    await user.type(box(), typed);
    expect(options()).toHaveLength(1);
    await user.keyboard("{Enter}");
    if (number !== null) {
      // Chosen, it is written into the bar, which says what it takes.
      expect(box()).toHaveValue("/monitor-pr ");
      expect(screen.getByText("[number]")).toBeInTheDocument();
      expect(sent()).toHaveLength(0);
      await user.type(box(), `${number}{Enter}`);
    }
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]?.[1]).toMatchObject({ body: { text } });
    expect(box()).toHaveValue("");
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
    await waitFor(() =>
      expect(options().map((option) => option?.split(/[ A-Z]/)[0])).toEqual([
        "/clear",
        "/model",
        "/mode",
        "/plan",
        "/resume",
        "/rename",
        "/stop",
        "/monitor-pr",
      ]),
    );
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

  it("does not run /clear on Enter with only the slash typed", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    await show();
    await screen.findByText("Earlier");

    await user.type(box(), "/");
    await screen.findByRole("option", { name: /\/clear/ });
    await user.keyboard("{Enter}");
    expect(onlyTab().ref).toBe("c1");
    expect(box()).toHaveValue("/");
    expect(screen.getByText("Earlier")).toBeInTheDocument();

    // One letter of its name is enough to mean it.
    await user.keyboard("c{Enter}");
    expect(onlyTab().ref).toBeUndefined();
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

  it("is not there for a harness whose chats have none, and is not asked for", async () => {
    const user = userEvent.setup();
    const usable = { ...codex, auth: "signed_in", chat: true, modes: false } as Provider;
    daemon.providers = [claude, usable];
    daemon.models = [listed(claude, [OPUS], "Opus 5.5"), { ...listed(usable, [GPT]), chat: true }];
    await show();
    expect(mode()).toBeInTheDocument();
    await user.click(selector("Claude Code, Default"));
    await user.click(row("Codex", "Default"));
    expect(screen.queryByRole("button", { name: /^Mode: / })).toBeNull();

    await user.type(box(), "Fix it{Enter}");
    await waitFor(() => expect(calls("POST", "/api/agents/chats")).toHaveLength(1));
    const options = calls("POST", "/api/agents/chats")[0]?.[1];
    expect(options).toMatchObject({ body: { provider: "codex" } });
    expect(options).not.toHaveProperty("body.mode");
  });

  it("is one that the harness has", async () => {
    const user = userEvent.setup();
    const chat_modes = ["ask", "accept_edits", "plan"];
    const usable = { ...codex, auth: "signed_in", chat: true, modes: true, chat_modes } as Provider;
    daemon.providers = [claude, usable];
    daemon.models = [listed(claude, [OPUS], "Opus 5.5"), { ...listed(usable, [GPT]), chat: true }];
    await show();
    expect(mode()).toHaveAccessibleName("Mode: Auto");
    await user.click(selector("Claude Code, Default"));
    await user.click(row("Codex", "Default"));
    // It has no Auto, so it asks.
    expect(mode()).toHaveAccessibleName("Mode: Ask");
    for (const next of ["Accept edits", "Plan", "Ask"]) {
      await user.click(mode());
      expect(mode()).toHaveAccessibleName(`Mode: ${next}`);
    }
    await user.type(box(), "/mode auto{Enter}");
    expect(await screen.findByText(/"auto" is not a mode/)).toBeInTheDocument();
    expect(mode()).toHaveAccessibleName("Mode: Ask");
  });

  it("starts at Ask for a harness without Auto, whatever was picked before", async () => {
    const user = userEvent.setup();
    const chat_modes = ["ask", "accept_edits", "plan"];
    const usable = { ...codex, auth: "signed_in", chat: true, modes: true, chat_modes } as Provider;
    daemon.providers = [claude, usable];
    daemon.models = [listed(claude, [OPUS], "Opus 5.5"), { ...listed(usable, [GPT]), chat: true }];
    await show();
    // Accept edits, for Claude Code.
    await user.click(mode());
    await user.click(mode());
    expect(mode()).toHaveAccessibleName("Mode: Accept edits");
    await user.click(selector("Claude Code, Default"));
    await user.click(row("Codex", "Default"));
    expect(mode()).toHaveAccessibleName("Mode: Ask");
    // Picked for this chat, and the next one asks again.
    await user.click(mode());
    expect(mode()).toHaveAccessibleName("Mode: Accept edits");
    cleanup();
    await show();
    expect(mode()).toHaveAccessibleName("Mode: Ask");
    await user.type(box(), "Fix it{Enter}");
    await waitFor(() => expect(calls("POST", "/api/agents/chats")).toHaveLength(1));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({ body: { mode: "ask" } });
  });

  it.each([
    ["codex", "claude", "ask"],
    ["codex", null, "ask"],
    ["claude", "claude", "accept_edits"],
  ])("before %s is known, picked for %s: starts in %s", async (harness, pickedFor, expected) => {
    const user = userEvent.setup();
    localStorage.setItem("agents.harness", harness);
    localStorage.setItem("agents.mode", "accept_edits");
    if (pickedFor) localStorage.setItem("agents.modeOf", pickedFor);
    api.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) =>
      path === "/api/agents/providers" || path.startsWith("/api/agents/models")
        ? new Promise(() => {})
        : route(path, options),
    );
    await show();
    await user.type(box(), "Fix it{Enter}");
    await waitFor(() => expect(calls("POST", "/api/agents/chats")).toHaveLength(1));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({
      body: { provider: harness, mode: expected },
    });
  });

  it("starts at Ask again after a chat without Auto that has ended for good", async () => {
    const user = userEvent.setup();
    const chat_modes = ["ask", "accept_edits", "plan"];
    const usable = { ...codex, auth: "signed_in", chat: true, modes: true, chat_modes } as Provider;
    daemon.providers = [claude, usable];
    const ended = { status: "failed", running: false, mode: "accept_edits" } as const;
    hold({ session: chat({ provider: "codex", ...ended, seq: 8 }), items: [] });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
    await show();
    await waitFor(() => expect(mode()).toHaveAccessibleName("Mode: Ask"));
    await user.type(box(), "Try again{Enter}");
    await waitFor(() => expect(calls("POST", "/api/agents/chats")).toHaveLength(1));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({ body: { mode: "ask" } });
  });

  it("gives way to a note before the first message when the harness never asks", async () => {
    const user = userEvent.setup();
    const usable = { ...codex, auth: "signed_in", chat: true, never_asks: true } as Provider;
    daemon.providers = [claude, usable];
    daemon.models = [listed(claude, [OPUS], "Opus 5.5"), { ...listed(usable, [GPT]), chat: true }];
    await show();
    expect(screen.queryByText("Acts without asking")).toBeNull();
    await user.click(selector("Claude Code, Default"));
    await user.click(row("Codex", "Default"));
    expect(screen.getByText("Acts without asking")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Mode: / })).toBeNull();
  });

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

  it("is the one picked last in the next empty chat, also after a reload", async () => {
    const user = userEvent.setup();
    await show();
    await user.click(mode());
    expect(mode()).toHaveAccessibleName("Mode: Ask");
    expect(box()).toHaveFocus();

    cleanup();
    await show();
    expect(mode()).toHaveAccessibleName("Mode: Ask");
  });

  it("of a chat that has ended is that chat's own", async () => {
    hold({ session: chat({ status: "done", running: false, mode: "plan" }), items: [] });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
    await show();
    await waitFor(() => expect(mode()).toHaveAccessibleName("Mode: Plan"));
  });

  it("keeps the second of two quick presses when the daemon's word on the first comes late", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "idle", mode: "plan" }), items: [] });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
    const answers: (() => void)[] = [];
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === "/api/agents/chats/c1/mode") {
        await new Promise<void>((resolve) => answers.push(resolve));
      }
      return route(path, options);
    });
    await show();
    await waitFor(() => expect(mode()).toHaveAccessibleName("Mode: Plan"));

    await user.click(mode());
    await user.click(mode());
    expect(mode()).toHaveAccessibleName("Mode: Ask");
    // The first change, as the daemon publishes it: not a reason to go back.
    emit("session", chat({ status: "idle", mode: "auto", seq: 2 }));
    expect(mode()).toHaveAccessibleName("Mode: Ask");

    await act(async () => {
      for (const answer of answers) answer();
    });
    expect(mode()).toHaveAccessibleName("Mode: Ask");
    expect(calls("POST", "/api/agents/chats/c1/mode").map(([, options]) => options)).toMatchObject([
      { body: { mode: "auto" } },
      { body: { mode: "ask" } },
    ]);
  });

  it("is the agent's own word when it is in one the app does not have, and a press leaves it", async () => {
    const user = userEvent.setup();
    const foreign = { mode: "auto", other_mode: "bypassPermissions" } as const;
    hold({ session: chat({ status: "idle", ...foreign }), items: [] });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
    await show();
    await waitFor(() => expect(mode()).toHaveAccessibleName("Mode: bypassPermissions"));
    expect(mode()).toHaveTextContent("bypassPermissions");

    // Back to the last of the app's modes, not past it.
    await user.click(mode());
    expect(calls("POST", "/api/agents/chats/c1/mode")[0]?.[1]).toMatchObject({
      body: { mode: "auto" },
    });
    expect(mode()).toHaveAccessibleName("Mode: Auto");
    emit("session", chat({ status: "idle", mode: "auto", seq: 2 }));
    // In it again later: said again.
    emit("session", chat({ status: "idle", ...foreign, seq: 3 }));
    expect(mode()).toHaveAccessibleName("Mode: bypassPermissions");
    // An agent that has gone is in no mode; its chat goes on in the app's.
    emit("session", chat({ status: "idle", running: false, ...foreign, seq: 4 }));
    expect(mode()).toHaveAccessibleName("Mode: Auto");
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

  it("comes back to the chat started after /clear, not to an empty one", async () => {
    const user = userEvent.setup();
    hold(
      { session: chat({ status: "done", updated_at_ms: 0 }), items: [said("i1", "In main")] },
      {
        session: chat({ id: "c2", worktree: WT2, status: "done" }),
        items: [said("i1", "In login")],
      },
    );
    await show();
    await screen.findByText("In main");
    await user.type(box(), "/new{Enter}");
    await user.type(box(), "Start over{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new3"));

    act(() => workspace().selectWorkspace(WT2));
    await screen.findByText("In login");
    act(() => workspace().selectWorkspace(WT));
    await waitFor(() => expect(onlyTab().ref).toBe("new3"));
  });

  it("keeps a chat that has ended on screen when the next one cannot start", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "done", running: false }), items: [said("i1", "Earlier")] });
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === "/api/agents/chats" && options?.method === "POST") {
        throw new DaemonError(400, "invalid", "Claude Code is not installed");
      }
      return route(path, options);
    });
    await show();
    await screen.findByText("Earlier");

    await user.type(box(), "Again{Enter}");

    expect(await screen.findByRole("alert")).toHaveTextContent("Claude Code is not installed");
    expect(screen.getByText("Earlier")).toBeInTheDocument();
    expect(screen.queryByText("Loading conversation…")).toBeNull();
    expect(box()).toHaveValue("Again");
    expect(onlyTab().ref).toBe("c1");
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

  it("shows a chat in the one workspace it belongs to, not in those its agent created", () => {
    const chats = [
      chat({ id: "a", updated_at_ms: 1, spawned: [`${WT2}/`] }),
      chat({ id: "b", updated_at_ms: 3 }),
      // The daemon says this one belongs to the worktree it made.
      chat({ id: "c", updated_at_ms: 2, spawned: [WT2], home: `${WT2}/` }),
    ];
    const none = new Set<string>();
    // Made a worktree and stayed: it is where it started, and only there.
    expect(chatForTab({ id: "t", ref: "a" }, WT, chats, none, false)).toBe("a");
    expect(chatForTab({ id: "t", ref: "a" }, WT2, chats, none, false)).toBe("c");
    // Its home is the worktree it made: there, and not where it started.
    expect(chatForTab({ id: "t", ref: "c" }, WT2, chats, none, false)).toBe("c");
    expect(chatForTab({ id: "t", ref: "c" }, WT, chats, none, false)).toBe("b");
    expect(chatForTab({ id: "t" }, WT2, chats, new Set(["c"]), false)).toBeUndefined();
  });
});

describe("what a tab shows as the selection and the other tabs change", () => {
  const tabs = () => workspace().panes.flatMap((pane) => pane.tabs);
  const settle = () => act(async () => {});

  it("keeps a chat started after /clear as the workspace's chat when it comes back", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    await show();
    await screen.findByText("Earlier");

    await user.type(box(), "/clear{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBeUndefined());
    await user.type(box(), "Second{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new2"));
    // Bound again: the tab no longer asks for an empty chat here.
    expect(useAgentData.getState().fresh).toEqual({});

    act(() => workspace().selectWorkspace(WT2));
    await settle();
    expect(onlyTab().ref).toBeUndefined();

    act(() => workspace().selectWorkspace(WT));
    await settle();
    expect(onlyTab().ref).toBe("new2");
  });

  it("goes back to the chat it showed in a workspace, not to the one that changed last", async () => {
    hold(
      {
        session: chat({ id: "a", status: "done", updated_at_ms: 1 }),
        items: [said("i1", "First")],
      },
      {
        session: chat({ id: "b", status: "done", updated_at_ms: 2 }),
        items: [said("i1", "Newer")],
      },
    );
    await show();
    expect(await screen.findByText("Newer")).toBeInTheDocument();

    act(() => workspace().selectWorkspace(WT2));
    await settle();
    // Meanwhile the other chat of main finishes something in the background.
    emit("session", chat({ id: "a", status: "done", updated_at_ms: 9, seq: 2 }));

    act(() => workspace().selectWorkspace(WT));
    await settle();
    expect(onlyTab().ref).toBe("b");
  });

  it("takes the workspace's chat when the tab that had it closes", async () => {
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    const following = onlyTab();
    workspace().openTab("agent", { ws: WT, fresh: true, ref: "c1" });
    await show();
    await screen.findByText("Earlier");
    const pinned = tabs().find((tab) => tab.ref === "c1");

    act(() => workspace().closeTab(workspace().panes[0]?.id ?? "", pinned?.id ?? ""));
    await settle();

    expect(tabs()).toHaveLength(1);
    expect(tabs()[0]).toMatchObject({ id: following.id, ref: "c1" });
  });

  /** Makes the daemon hold its answer to a start back; the chat's event goes out at once, as it does. */
  const slowStart = () => {
    let answer: () => void = () => {};
    let fail: (error: Error) => void = () => {};
    const gate = new Promise<void>((resolve, reject) => {
      answer = resolve;
      fail = reject;
    });
    api.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
      const result = route(path, options);
      if (path === "/api/agents/chats" && options?.method === "POST") await gate;
      return result;
    });
    return {
      answer: () => act(async () => answer()),
      fail: (e: Error) => act(async () => fail(e)),
    };
  };
  /** A second agent tab, opened for the workspace, with its text bar. */
  const second = async () => {
    act(() => newAgentTab());
    await settle();
    const tab = tabs().find((other) => other.ws === WT);
    const view = within(screen.getByTestId(`view-${tab?.id}`));
    return { id: tab?.id, bar: view.getByRole("textbox", { name: "Message" }) };
  };
  const refOf = (id: string | undefined) => tabs().find((tab) => tab.id === id)?.ref;

  it("does not take the chat another tab is starting, however late the answer comes", async () => {
    const user = userEvent.setup();
    await show();
    const following = onlyTab().id;
    const other = await second();
    const start = slowStart();

    await user.type(other.bar, "Hello{Enter}");
    // The chat is announced before the answer to the request that started it.
    emit("session", daemon.chats.get("new1")?.session);
    await settle();
    expect(refOf(following)).toBeUndefined();

    await start.answer();
    expect(refOf(other.id)).toBe("new1");
    expect(refOf(following)).toBeUndefined();
    // Nor later, with its next event.
    emit("session", { ...daemon.chats.get("new1")?.session, seq: 5 });
    await settle();
    expect(refOf(following)).toBeUndefined();
  });

  it("does not take a chat being started before the list of chats is known", async () => {
    const user = userEvent.setup();
    let starting = true;
    const serve = api.getMockImplementation() as typeof api;
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (starting && path === "/api/agents/chats" && !options?.method) {
        throw new DaemonError(503, "internal", "starting");
      }
      return serve(path, options);
    });
    await show();
    const following = onlyTab().id;
    const other = await second();
    const start = slowStart();
    starting = false;

    await user.type(other.bar, "Hello{Enter}");
    emit("open", {}, "connection");
    await waitFor(() => expect(useAgentData.getState().chats).toHaveLength(1));
    expect(refOf(following)).toBeUndefined();
    await start.answer();
    expect(refOf(other.id)).toBe("new1");
    expect(refOf(following)).toBeUndefined();
  });

  it("still takes up a chat started elsewhere, while another tab starts one too", async () => {
    const user = userEvent.setup();
    await show();
    const following = onlyTab().id;
    // From the phone, or another window: nobody here is starting anything.
    hold({ session: chat({ id: "phone", worktree: WT2 }), items: [said("i1", "In login")] });
    emit("session", daemon.chats.get("phone")?.session);
    await settle();
    expect(refOf(following)).toBeUndefined();

    const other = await second();
    const start = slowStart();
    await user.type(other.bar, "Hello{Enter}");
    emit("session", daemon.chats.get("new2")?.session);
    // It cannot be told from the tab's own until the answer says which is which.
    hold({ session: chat({ id: "phone2" }), items: [said("i1", "By phone")] });
    emit("session", daemon.chats.get("phone2")?.session);
    await settle();
    expect(refOf(following)).toBeUndefined();

    await start.answer();
    expect(refOf(other.id)).toBe("new2");
    expect(refOf(following)).toBe("phone2");
  });

  it("holds nothing back once a start has failed", async () => {
    const user = userEvent.setup();
    await show();
    const following = onlyTab().id;
    const other = await second();
    const start = slowStart();
    await user.type(other.bar, "Hello{Enter}");
    daemon.chats.clear();
    await start.fail(new DaemonError(500, "internal", "claude exited at once"));
    expect(screen.getByRole("alert")).toHaveTextContent("claude exited at once");
    expect(refOf(other.id)).toBeUndefined();

    hold({ session: chat({ id: "phone" }), items: [said("i1", "By phone")] });
    emit("session", daemon.chats.get("phone")?.session);
    await settle();
    expect(refOf(following)).toBe("phone");
  });

  it("does not unbind the other tabs when a chat starts before the list of chats is known", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "idle" }), items: [said("u1", "Earlier")] });
    workspace().openTab("agent", { ws: WT, fresh: true, ref: "c1" });
    let starting = true;
    api.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
      if (
        starting &&
        path.startsWith("/api/agents/chats") &&
        (options?.method ?? "GET") === "GET"
      ) {
        throw new DaemonError(503, "internal", "starting");
      }
      return route(path, options);
    });
    await show();
    const restored = () => tabs().find((tab) => tab.ws === WT);

    const [first] = screen.getAllByRole("textbox", { name: "Message" });
    await user.type(first as HTMLElement, "Hello{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new2"));
    // One chat is not the list: nothing is known to be gone.
    expect(useAgentData.getState().chats).toBeNull();
    expect(restored()?.ref).toBe("c1");

    starting = false;
    emit("open", {}, "connection");
    await waitFor(() => expect(useAgentData.getState().chats).toHaveLength(2));
    expect(restored()?.ref).toBe("c1");
    expect(onlyTab().ref).toBe("new2");
  });

  it("says which workspace a tab opened for one stays in, while another is selected", async () => {
    await show();
    act(() => newAgentTab());
    await settle();
    const own = tabs().find((tab) => tab.ws === WT);
    const label = (id: string | undefined) =>
      screen.getByTestId(`view-${id}`).querySelector(".ag-tab-ws")?.textContent ?? null;
    // In its own workspace it reads like any agent tab.
    expect(label(own?.id)).toBeNull();

    // Each workspace has its own stage: a tab pinned to main that is open in
    // another workspace's stage says so there.
    act(() => workspace().selectWorkspace(WT2));
    act(() => workspace().openTab("agent", { ws: WT, fresh: true }));
    await settle();
    const pinned = tabs().find((tab) => tab.ws === WT);
    expect(label(pinned?.id)).toBe("main");
    act(() => workspace().activateTab(workspace().panes[0]?.id ?? "", tabs()[0]?.id ?? ""));
    // The tab that follows the selection never says one.
    expect(screen.getByTestId(`view-${onlyTab().id}`).querySelector(".ag-tab-ws")).toBeNull();
  });
});

describe("one home per agent, and tabs that outlive their workspace", () => {
  const tabs = () => workspace().panes.flatMap((pane) => pane.tabs);
  const paneId = () => workspace().panes[0]?.id ?? "";
  const settle = () => act(async () => {});
  /** The view of the tab in front in the only pane. */
  const front = () => within(screen.getByTestId(`view-${workspace().panes[0]?.active}`));

  it("shows the selected workspace's chat, whatever agent tab was in front", async () => {
    hold(
      { session: chat({ status: "done" }), items: [said("i1", "In main")] },
      {
        session: chat({ id: "c2", worktree: WT2, status: "done" }),
        items: [said("i1", "In login")],
      },
    );
    // What "New agent" (Mod+N) leaves behind once it has a chat: a tab pinned to main.
    workspace().openTab("agent", { ws: WT, fresh: true, ref: "c1" });
    await show();
    expect(await front().findByText("In main")).toBeInTheDocument();

    act(() => workspace().selectWorkspace(WT2));
    await settle();

    // The sidebar has feat/login selected. The tab in front (labelled only
    // "Claude Code") still shows main's chat.
    expect(front().queryByText("In main")).toBeNull();
    expect(front().getByText("In login")).toBeInTheDocument();
  });

  it("keeps a chat started in a draft out of the main workspace's tab", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "done" }), items: [said("i1", "In main")] });
    await show();
    await screen.findByText("In main");

    act(() => void workspace().newDraft());
    await waitFor(() => expect(onlyTab().ref).toBeUndefined());
    await user.type(box(), "Fix the cart{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new2"));
    await screen.findByText("Fix the cart");

    // Back to main: the tab stays bound to the draft's chat (it "works in" main,
    // where its process runs), and main's own chat is no longer shown.
    act(() => workspace().selectWorkspace(WT));
    await settle();

    expect(screen.queryByText("Fix the cart")).toBeNull();
    expect(screen.getByText("In main")).toBeInTheDocument();
  });

  it("does not reopen a closed tab onto a chat that another tab took meanwhile", async () => {
    const session = chat({ status: "working" });
    hold({ session, items: [said("i1", "Earlier")] });
    workspace().openTab("agent", { ws: WT, fresh: true, ref: "c1" });
    await show();
    await screen.findByText("Earlier");
    const pinned = tabs().find((tab) => tab.ref === "c1");

    act(() => workspace().closeTab(paneId(), pinned?.id ?? ""));
    // The agent goes on working: the tab that follows the workspace takes its chat.
    emit("session", { ...session, seq: 2 });
    await waitFor(() => expect(onlyTab().ref).toBe("c1"));

    act(() => workspace().reopenClosedTab());
    await settle();

    expect(tabs().filter((tab) => tab.ref === "c1")).toHaveLength(1);
  });

  it("unpins a tab whose worktree was removed: it has a workspace to show again", async () => {
    await show();
    // A tab of main's stage, pinned to the other workspace.
    act(() => workspace().openTab("agent", { ws: WT2, fresh: true }));
    await settle();
    const pinned = tabs().find((tab) => tab.ws === WT2);
    expect(pinned).toBeDefined();

    // `git worktree remove`: the daemon no longer lists it.
    act(() => workspace().syncDaemon([{ ...APP, worktrees: [worktree(WT, "main", true)] }], []));
    await settle();

    // The tab is still open, in front, pinned to nothing: no worktree, so nothing can be sent.
    for (const tab of tabs()) expect(tabWorkspace(workspace(), tab)).toBeDefined();
  });

  it("does not reopen a tab pinned to a draft that was discarded as pinned to nothing", async () => {
    hold({ session: chat({ status: "done" }), items: [said("i1", "In main")] });
    await show();
    await screen.findByText("In main");
    let draft: string | null = null;
    act(() => {
      draft = workspace().newDraft();
    });
    act(() => newAgentTab());
    const pinned = tabs().find((tab) => tab.ws === draft);
    expect(pinned).toBeDefined();
    act(() => workspace().closeTab(paneId(), pinned?.id ?? ""));
    act(() => workspace().discardDraft(draft ?? ""));
    await settle();

    act(() => workspace().reopenClosedTab());
    await settle();

    // It comes back with `ws: "draft:1"`: it shows the selected workspace, and
    // being "pinned" never takes that workspace's chat. Empty wherever it goes.
    const known = workspace().workspaces.map((ws) => ws.id);
    for (const tab of tabs()) expect(tab.ws == null || known.includes(tab.ws)).toBe(true);
  });

  it("leaves a chat in its home when its agent makes another worktree", async () => {
    hold(
      {
        session: chat({ id: "maker", status: "done", spawned: [WT2], updated_at_ms: 9 }),
        items: [said("i1", "Made login")],
      },
      {
        session: chat({ id: "own", status: "done", updated_at_ms: 5 }),
        items: [said("i1", "In main")],
      },
    );
    await show();
    expect(await screen.findByText("Made login")).toBeInTheDocument();

    // The worktree it made is not its home: no chat there.
    act(() => workspace().selectWorkspace(WT2));
    await settle();
    expect(onlyTab().ref).toBeUndefined();
    expect(screen.queryByText("Made login")).toBeNull();

    act(() => workspace().selectWorkspace(WT));
    expect(await screen.findByText("Made login")).toBeInTheDocument();
  });

  it("shows a chat in the worktree that became its home, and no longer where it started", async () => {
    hold({
      session: chat({ id: "moved", status: "done", home: WT2, spawned: [WT2] }),
      items: [said("i1", "Works in login")],
    });
    await show();
    await settle();
    expect(onlyTab().ref).toBeUndefined();

    act(() => workspace().selectWorkspace(WT2));
    expect(await screen.findByText("Works in login")).toBeInTheDocument();
  });
});

describe("a terminal agent's tab", () => {
  const tabs = () => workspace().panes.flatMap((pane) => pane.tabs);
  const settle = () => act(async () => {});
  const running = (id: string, path: string, started: number, more: Partial<Session> = {}) =>
    ({
      id,
      provider: "codex",
      worktree: path,
      terminal_id: id.replace("s", "t"),
      title: "Codex",
      status: "running",
      exit_code: null,
      started_at_ms: started,
      spawned: [],
      model: null,
      ...more,
    }) as Session;
  const signedIn = () => {
    const usable = { ...codex, auth: "signed_in", chat: false } as Provider;
    daemon.providers = [claude, usable, gemini];
    daemon.models = [listed(claude, [FABLE, OPUS], "Opus 5.5"), listed(usable, [GPT])];
  };

  it("is what a workspace shows when its agent runs in a terminal and it has no chat", async () => {
    signedIn();
    daemon.sessions = [running("s2", WT2, 2)];
    await show();
    expect(box()).toHaveAttribute("placeholder", "Ask anything");

    act(() => workspace().selectWorkspace(WT2));
    await settle();

    expect(screen.getByTestId("terminal")).toHaveTextContent("t2");
    expect(onlyTab().ref).toBe("s2");
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();
    // Back in main, which has no agent: an empty chat again.
    act(() => workspace().selectWorkspace(WT));
    await settle();
    expect(onlyTab().ref).toBeUndefined();
    expect(box()).toBeInTheDocument();
  });

  it("gives way to the workspace's chat", async () => {
    signedIn();
    daemon.sessions = [running("s1", WT, 1)];
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    await show();
    expect(await screen.findByText("Earlier")).toBeInTheDocument();
    expect(screen.queryByTestId("terminal")).toBeNull();
  });

  it("is one session per tab: a second tab starts a second agent", async () => {
    const user = userEvent.setup();
    signedIn();
    daemon.sessions = [running("s1", WT, 1)];
    await show();
    expect(await screen.findByTestId("terminal")).toHaveTextContent("t1");

    act(() => newAgentTab());
    await settle();
    const second = within(screen.getByTestId(`view-${tabs()[1]?.id}`));
    await user.click(screen.getByRole("button", { name: "Change model" }));
    await user.click(row("Codex", "Default"));
    // Not the first tab's terminal again.
    expect(screen.getAllByTestId("terminal")).toHaveLength(1);
    await user.click(second.getByRole("button", { name: "Start Codex" }));

    await waitFor(() => expect(tabs().map((tab) => tab.ref)).toEqual(["s1", "s9"]));
    expect(screen.getAllByTestId("terminal").map((node) => node.textContent)).toEqual(["t1", "t9"]);
  });

  it("is not taken by the tab that follows the workspace while another tab starts it", async () => {
    const user = userEvent.setup();
    signedIn();
    await show();
    act(() => newAgentTab());
    await settle();
    await user.click(screen.getByRole("button", { name: "Change model" }));
    await user.click(row("Codex", "Default"));
    // Every binding any tab ever had, also one it loses again at once.
    const bound: (string | undefined)[] = [];
    const stop = useWorkspace.subscribe(() => bound.push(tabs()[0]?.ref));
    // Both tabs offer it now: the harness picked last is every empty tab's.
    const pinned = within(screen.getByTestId(`view-${tabs()[1]?.id}`));
    await user.click(pinned.getByRole("button", { name: "Start Codex" }));

    await waitFor(() => expect(tabs()[1]?.ref).toBe("s9"));
    await settle();
    stop();
    expect(bound.filter((ref) => ref !== undefined)).toEqual([]);
    expect(tabs()[0]?.ref).toBeUndefined();
    expect(screen.getAllByTestId("terminal")).toHaveLength(1);
  });

  it("is left for an empty chat when another harness is picked", async () => {
    const user = userEvent.setup();
    signedIn();
    daemon.sessions = [running("s1", WT, 1)];
    await show();
    expect(await screen.findByTestId("terminal")).toHaveTextContent("t1");

    await user.click(selector("Codex, Default"));
    await user.click(row("Claude Code", "Default, Opus 5.5"));

    await waitFor(() => expect(onlyTab().ref).toBeUndefined());
    expect(box()).toHaveAttribute("placeholder", "Ask anything");
    expect(screen.queryByTestId("terminal")).toBeNull();
  });

  it("picks by binding, then the newest free session, and never for a pinned or cleared tab", () => {
    const sessions = [
      running("s1", WT, 1),
      running("s2", WT, 2),
      running("s3", WT2, 3),
      running("s4", WT, 4, { status: "finished" }),
      running("s5", WT, 5, { provider: "gemini" }),
    ];
    const choice = { chats: [], sessions, taken: new Set<string>(), fresh: false };
    expect(agentForTab({ id: "t", ref: "s1" }, WT, choice)).toBe("s1");
    expect(agentForTab({ id: "t" }, WT, choice)).toBe("s5");
    expect(agentForTab({ id: "t" }, WT, { ...choice, picked: "codex" })).toBe("s2");
    expect(agentForTab({ id: "t" }, WT, { ...choice, last: "s1" })).toBe("s1");
    expect(agentForTab({ id: "t" }, WT, { ...choice, taken: new Set(["s5", "s2"]) })).toBe("s1");
    // Ended, or of another workspace: not kept.
    expect(agentForTab({ id: "t", ref: "s4" }, WT, { ...choice, picked: "codex" })).toBe("s2");
    expect(
      agentForTab({ id: "t", ref: "s3" }, WT, { ...choice, picked: "claude" }),
    ).toBeUndefined();
    expect(agentForTab({ id: "t", ws: WT }, WT, choice)).toBeUndefined();
    expect(agentForTab({ id: "t" }, WT, { ...choice, fresh: true })).toBeUndefined();
    // A chat of the workspace comes first.
    expect(agentForTab({ id: "t" }, WT, { ...choice, chats: [chat()] })).toBe("c1");
    // Not known yet what the id is: it stays.
    expect(agentForTab({ id: "t", ref: "s9" }, WT, { ...choice, sessions: null })).toBe("s9");
  });
});

/**
 * Draws the views of every stage, as the stage does: the selected one's on
 * screen, the others' mounted but hidden. A tab that moves between stages
 * keeps its view.
 */
function StageViews() {
  const panes = useWorkspace((state) => state.panes);
  const parked = useWorkspace((state) => state.parked);
  const draw = (list: typeof panes, live: boolean) =>
    list.flatMap((pane) =>
      pane.tabs.map((tab) => (
        <section key={tab.id} data-testid={`view-${tab.id}`} hidden={!live}>
          <View
            tab={tab}
            paneId={pane.id}
            visible={live && pane.active === tab.id}
            focused={false}
          />
        </section>
      )),
    );
  return [
    ...draw(panes, true),
    ...Object.values(parked).flatMap((stage) => draw(stage.panes, false)),
  ];
}

function StageWindow() {
  useWorkspaceSync();
  return <StageViews />;
}

describe("an agent that moved into a worktree it made for itself", () => {
  const CART = "/code/app-cart";
  const withCart: RepoWorktrees = {
    ...APP,
    worktrees: [...APP.worktrees, worktree(CART, "fix/cart")],
  };
  const settle = () => act(async () => {});
  const staying = () => useAgentData.getState().staying;
  const inMain = () => ({ session: chat({ status: "working" }), items: [said("i1", "In main")] });
  const moved = chat({ status: "working", spawned: [CART], home: CART, seq: 5 });
  /** The daemon says the chat's home is the new worktree: its session first, as it does. */
  const move = () => {
    hold({ session: moved, items: [said("i1", "In main")] });
    emit("session", moved);
  };
  /** The new workspace is listed. */
  const list = () => act(() => workspace().syncDaemon([withCart], null));
  /** The agent's tabs go to the new workspace, as `worktreeSpawned` has them (app/workspace/sync.ts). */
  const carry = (id = "c1") => {
    list();
    act(() => {
      takeAgentTabsAlong(id, WT, CART);
      useAgentData.getState().release(id);
    });
  };
  /** And the window follows. */
  const follow = (id = "c1") => {
    carry(id);
    act(() => workspace().selectWorkspace(CART));
  };
  const cartTabs = () =>
    (workspace().workspaceId === CART
      ? workspace().panes
      : (workspace().parked[CART]?.panes ?? [])
    ).flatMap((pane) => pane.tabs);
  const visible = () => screen.getByRole("textbox", { name: "Message" });
  const render$ = async () => {
    render(<StageViews />);
    await waitFor(() => expect(calls("GET", "/api/agents/chats").length).toBeGreaterThan(0));
    await act(async () => {});
  };
  /** The only tab is one opened for the main workspace, bound to `ref`. */
  const pinTo = (ref: string) =>
    act(() => {
      const pane = workspace().panes[0];
      const only = onlyTab();
      workspace().openTab("agent", { ws: WT, fresh: true, ref });
      if (pane) workspace().closeTab(pane.id, only.id, true);
    });

  it("is held by the tab that shows it only in the workspace it left, and only that tab", () => {
    expect(staysIn("c1", { path: `${WT}/` }, { c1: WT })).toBe(true);
    expect(staysIn("c1", { path: WT2 }, { c1: WT })).toBe(false);
    expect(staysIn("c2", { path: WT }, { c1: WT })).toBe(false);
    expect(staysIn(undefined, { path: WT }, { c1: WT })).toBe(false);
    // A draft stands on the main worktree's path, and holds only its own chats.
    expect(staysIn("c1", { path: WT, draft: { chats: [] } }, { c1: WT })).toBe(false);
    const choice = { chats: [moved], sessions: [], taken: new Set<string>(), fresh: false };
    expect(agentForTab({ id: "t", ref: "c1" }, WT, choice)).toBeUndefined();
    expect(agentForTab({ id: "t", ref: "c1" }, WT, { ...choice, held: true })).toBe("c1");
    expect(agentForTab({ id: "t" }, WT, { ...choice, held: true })).toBeUndefined();
  });

  it("keeps its tab, chat and typed text when the tab goes with it and the window follows", async () => {
    const user = userEvent.setup();
    hold(inMain());
    await render$();
    await screen.findByText("In main");
    const id = onlyTab().id;
    await user.type(visible(), "and the totals");

    move();
    await settle();
    // Not gone from the tab in the workspace it left: its tabs have not moved yet.
    expect(staying()).toEqual({ c1: WT });
    expect(onlyTab().ref).toBe("c1");
    expect(screen.getByText("In main")).toBeInTheDocument();

    follow();
    await settle();
    expect(workspace().workspaceId).toBe(CART);
    expect(onlyTab()).toMatchObject({ id, ref: "c1" });
    expect(screen.getByText("In main")).toBeInTheDocument();
    expect(visible()).toHaveValue("and the totals");
    expect(pills).toHaveBeenCalledWith(expect.objectContaining({ worktree: CART }));
    expect(staying()).toEqual({});

    // Back in main it is not there: main's stage has an empty chat in its place.
    act(() => workspace().selectWorkspace(WT));
    await settle();
    expect(onlyTab().id).not.toBe(id);
    expect(onlyTab().ref).toBeUndefined();
    expect(visible()).toHaveValue("");
  });

  it("keeps its tab when the event comes before the list of chats says so", async () => {
    hold(inMain());
    await render$();
    await screen.findByText("In main");

    // `worktree_spawned` first: the list still has the chat in main.
    act(() => useAgentData.getState().agentMoved("chat", "c1", CART, WT));
    await settle();
    expect(useAgentData.getState().chats?.[0]).toMatchObject({ home: CART });
    expect(onlyTab().ref).toBe("c1");
    follow();
    await settle();
    expect(onlyTab().ref).toBe("c1");
    expect(screen.getByText("In main")).toBeInTheDocument();

    // The daemon's own word, when it comes, changes nothing.
    move();
    await settle();
    expect(onlyTab().ref).toBe("c1");
    expect(screen.getByText("In main")).toBeInTheDocument();
  });

  it("goes to the new workspace's stage while the window stays, typed text and all", async () => {
    const user = userEvent.setup();
    hold(inMain());
    await render$();
    await screen.findByText("In main");
    const id = onlyTab().id;
    await user.type(visible(), "for the cart");
    move();
    carry();
    await settle();
    // Main is still selected, with an empty chat: the agent is not there any more.
    expect(workspace().workspaceId).toBe(WT);
    expect(onlyTab().id).not.toBe(id);
    expect(onlyTab().ref).toBeUndefined();
    expect(visible()).toHaveValue("");
    // The tab waits in fix/cart's stage with its chat, and keeps it after the hold.
    expect(cartTabs().map((tab) => [tab.id, tab.ref])).toEqual([[id, "c1"]]);

    // Shown later (the toast's Show): the same tab, chat and text.
    act(() => workspace().selectWorkspace(CART));
    await settle();
    expect(onlyTab()).toMatchObject({ id, ref: "c1" });
    expect(screen.getByText("In main")).toBeInTheDocument();
    expect(visible()).toHaveValue("for the cart");
  });

  it("is let go where it was after a while if its tabs never move", async () => {
    hold(inMain());
    await render$();
    await screen.findByText("In main");
    vi.useFakeTimers();
    try {
      move();
      expect(staying()).toEqual({ c1: WT });
      await act(() => vi.advanceTimersByTimeAsync(STAY_MS));
      expect(staying()).toEqual({});
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => expect(onlyTab().ref).toBeUndefined());
  });

  it("takes a tab opened for the workspace it left along, pinned to the new one", async () => {
    const user = userEvent.setup();
    hold(inMain());
    pinTo("c1");
    await render$();
    await screen.findByText("In main");
    expect(onlyTab()).toMatchObject({ ws: WT, ref: "c1" });
    const id = onlyTab().id;
    await user.type(visible(), "and the totals");

    move();
    await settle();
    expect(onlyTab()).toMatchObject({ ws: WT, ref: "c1" });
    follow();
    await settle();
    expect(onlyTab()).toMatchObject({ id, ws: CART, ref: "c1" });
    expect(screen.getByText("In main")).toBeInTheDocument();
    expect(visible()).toHaveValue("and the totals");
    expect(pills).toHaveBeenCalledWith(expect.objectContaining({ worktree: CART }));
  });

  describe("with the window's own sync, from the daemon's events alone", () => {
    const open = async () => {
      const answer = api.getMockImplementation();
      api.mockImplementation(async (path: string, options?: unknown) => {
        if (path === "/api/worktrees") return [withCart];
        if (path === "/api/agents/spawned") return [];
        return answer?.(path, options);
      });
      useShell.setState({ daemonStatus: "online" });
      render(<StageWindow />);
      await waitFor(() => expect(calls("GET", "/api/agents/chats").length).toBeGreaterThan(0));
      await waitFor(() => expect(workspace().workspaces).toHaveLength(3));
      await settle();
    };
    const spawnedBy = (kind: "chat" | "terminal", id: string, provider: string, moved = true) => ({
      repo: WT,
      path: CART,
      branch: "fix/cart",
      agent: { kind, id, provider, worktree: WT },
      moved,
      from: WT,
    });
    const wait = async () => {
      await act(() => vi.advanceTimersByTimeAsync(SPAWN_SETTLE_MS));
      vi.useRealTimers();
    };

    it("a chat in front takes the window, its tab and the typed text to its new workspace", async () => {
      const user = userEvent.setup();
      hold(inMain());
      await open();
      await screen.findByText("In main");
      const id = onlyTab().id;
      await user.type(visible(), "and the totals");

      vi.useFakeTimers();
      try {
        // The daemon's order: the session with its new home, then the worktree.
        move();
        emit("worktree_spawned", spawnedBy("chat", "c1", "claude"), "agents");
        await act(async () => {});
        expect(workspace().workspaceId).toBe(WT);
        expect(onlyTab().ref).toBe("c1");
        expect(screen.getByText("In main")).toBeInTheDocument();
        await wait();
      } finally {
        vi.useRealTimers();
      }
      await waitFor(() => expect(workspace().workspaceId).toBe(CART));
      await settle();
      expect(workspace().panes.flatMap((pane) => pane.tabs)).toHaveLength(1);
      expect(onlyTab()).toMatchObject({ id, ref: "c1" });
      expect(screen.getByText("In main")).toBeInTheDocument();
      expect(visible()).toHaveValue("and the totals");
      expect(staying()).toEqual({});
      // Main's stage no longer has a tab of it.
      const main = workspace().parked[WT]?.panes.flatMap((pane) => pane.tabs) ?? [];
      expect(main.some((tab) => tab.ref === "c1")).toBe(false);
    });

    it("a chat behind another tab moves its tab and leaves the window alone", async () => {
      hold(inMain());
      await open();
      await screen.findByText("In main");
      const id = onlyTab().id;
      act(() => workspace().openTab("term"));

      move();
      emit("worktree_spawned", spawnedBy("chat", "c1", "claude"), "agents");
      await waitFor(() => expect(cartTabs().map((tab) => tab.id)).toEqual([id]), {
        timeout: 3000,
      });
      expect(workspace().workspaceId).toBe(WT);
      expect(workspace().panes.flatMap((pane) => pane.tabs.map((tab) => tab.kind))).toEqual([
        "term",
      ]);
      expect(cartTabs()[0]?.ref).toBe("c1");
    });

    it("a chat that only created the worktree stays, and so do its tab and the window", async () => {
      hold(inMain());
      await open();
      await screen.findByText("In main");

      vi.useFakeTimers();
      try {
        emit("worktree_spawned", spawnedBy("chat", "c1", "claude", false), "agents");
        await wait();
      } finally {
        vi.useRealTimers();
      }
      await settle();
      expect(workspace().workspaceId).toBe(WT);
      expect(onlyTab().ref).toBe("c1");
      expect(cartTabs().some((tab) => tab.ref === "c1")).toBe(false);
      expect(screen.getByText("In main")).toBeInTheDocument();
    });

    it("a terminal agent in front takes the window and its terminal along", async () => {
      const usable = { ...codex, auth: "signed_in", chat: false } as Provider;
      daemon.providers = [claude, usable, gemini];
      daemon.models = [listed(claude, [FABLE, OPUS], "Opus 5.5"), listed(usable, [GPT])];
      const session: Session = {
        id: "s1",
        provider: "codex",
        worktree: WT,
        terminal_id: "t1",
        title: "Codex",
        status: "running",
        exit_code: null,
        started_at_ms: 1,
        spawned: [],
        model: null,
      };
      daemon.sessions = [session];
      await open();
      expect(await screen.findByTestId("terminal")).toHaveTextContent("t1");
      await waitFor(() => expect(onlyTab().ref).toBe("s1"));
      const id = onlyTab().id;

      vi.useFakeTimers();
      try {
        daemon.sessions = [{ ...session, spawned: [CART], home: CART }];
        emit("moved", { id: "s1", provider: "codex", home: CART }, "agents");
        emit("worktree_spawned", spawnedBy("terminal", "s1", "codex"), "agents");
        await act(async () => {});
        expect(workspace().workspaceId).toBe(WT);
        expect(onlyTab().ref).toBe("s1");
        expect(screen.getByTestId("terminal")).toHaveTextContent("t1");
        await wait();
      } finally {
        vi.useRealTimers();
      }
      await waitFor(() => expect(workspace().workspaceId).toBe(CART));
      await settle();
      expect(onlyTab()).toMatchObject({ id, ref: "s1" });
      expect(screen.getAllByTestId("terminal")).toHaveLength(1);
      expect(screen.getByTestId("terminal")).toHaveTextContent("t1");
      expect(workspace().workspaces.map((each) => [each.id, each.status])).toEqual([
        [WT, "idle"],
        [WT2, "idle"],
        [CART, "working"],
      ]);
    });
  });

  describe("in a terminal", () => {
    const session = (home?: string): Session => ({
      id: "s1",
      provider: "codex",
      worktree: WT,
      terminal_id: "t1",
      title: "Codex",
      status: "running",
      exit_code: null,
      started_at_ms: 1,
      spawned: home ? [home] : [],
      model: null,
      ...(home ? { home } : {}),
    });
    const signedIn = () => {
      const usable = { ...codex, auth: "signed_in", chat: false } as Provider;
      daemon.providers = [claude, usable, gemini];
      daemon.models = [listed(claude, [FABLE, OPUS], "Opus 5.5"), listed(usable, [GPT])];
      daemon.sessions = [session()];
    };
    /** `agents`/`moved`, as `useWorkspaceSync` hands it on before any list is answered. */
    const moveTerminal = () => {
      daemon.sessions = [session(CART)];
      act(() => useAgentData.getState().agentMoved("terminal", "s1", CART));
    };

    it("keeps its terminal in the tab that goes with it", async () => {
      signedIn();
      await render$();
      expect(await screen.findByTestId("terminal")).toHaveTextContent("t1");
      expect(onlyTab().ref).toBe("s1");
      const id = onlyTab().id;

      moveTerminal();
      await settle();
      expect(staying()).toEqual({ s1: WT });
      expect(onlyTab().ref).toBe("s1");
      expect(screen.getByTestId("terminal")).toHaveTextContent("t1");

      follow("s1");
      await settle();
      expect(staying()).toEqual({});
      expect(onlyTab()).toMatchObject({ id, ref: "s1" });
      expect(screen.getByTestId("terminal")).toHaveTextContent("t1");

      // Back in main it is not there: an empty chat.
      act(() => workspace().selectWorkspace(WT));
      await settle();
      expect(onlyTab().ref).toBeUndefined();
    });

    it("says so from the list too, when that is what comes first", async () => {
      signedIn();
      await render$();
      expect(await screen.findByTestId("terminal")).toHaveTextContent("t1");

      daemon.sessions = [session(CART)];
      emit("moved", { id: "s1", provider: "codex", home: CART }, "agents");
      await waitFor(() => expect(staying()).toEqual({ s1: WT }));
      expect(onlyTab().ref).toBe("s1");
      expect(screen.getByTestId("terminal")).toHaveTextContent("t1");
    });
  });
});

describe("in a workspace with no worktree yet", () => {
  const CART = "/code/app-cart";
  const withCart: RepoWorktrees = {
    ...APP,
    worktrees: [...APP.worktrees, worktree(CART, "fix/cart")],
  };

  it("is an empty chat, whatever the main worktree's chat is", async () => {
    hold({ session: chat({ status: "done" }), items: [said("i1", "In main")] });
    await show();
    expect(await screen.findByText("In main")).toBeInTheDocument();

    act(() => void workspace().newDraft());
    await waitFor(() => expect(screen.queryByText("In main")).toBeNull());
    expect(onlyTab().ref).toBeUndefined();
    expect(box()).toHaveAttribute("placeholder", "Ask anything");

    // Back in the main workspace its chat is there again.
    act(() => workspace().selectWorkspace(WT));
    expect(await screen.findByText("In main")).toBeInTheDocument();
  });

  it("starts the chat in the main worktree and has the agent asked to make one", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "done" }), items: [said("i1", "In main")] });
    await show();
    act(() => void workspace().newDraft());
    await waitFor(() => expect(onlyTab().ref).toBeUndefined());

    await user.type(box(), "Fix the cart{Enter}");

    await waitFor(() => expect(onlyTab().ref).toBe("new2"));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({
      body: { provider: "claude", worktree: WT, prompt: "Fix the cart", make_worktree: true },
    });
    expect(workspace().workspaces.find((ws) => ws.draft)?.draft).toEqual({ chats: ["new2"] });
    expect(await screen.findByText("Fix the cart")).toHaveClass("ag-user");
    // It stays this draft's chat: the list of chats coming again does not take it away.
    emit("session", daemon.chats.get("new2")?.session);
    expect(onlyTab().ref).toBe("new2");
  });

  it("has no terminal agent: not the main worktree's, and none can be started until it has a name", async () => {
    const user = userEvent.setup();
    const usable = { ...codex, auth: "signed_in" } as Provider;
    daemon.providers = [claude, usable];
    daemon.models = [listed(claude, [FABLE, OPUS], "Opus 5.5"), listed(usable, [GPT])];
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
    ];
    await show();
    expect(await screen.findByTestId("terminal")).toHaveTextContent("t1");

    act(() => void workspace().newDraft());
    await waitFor(() => expect(screen.queryByTestId("terminal")).toBeNull());
    await user.click(selector("Claude Code, Default"));
    await user.click(row("Codex", "Default"));
    // It would run in the main worktree: nobody can ask it to make one, as a chat is asked.
    expect(screen.getByRole("button", { name: "Start Codex" })).toBeDisabled();
    expect(screen.getByText(/needs a worktree to run in. Name this workspace/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Start Codex" }));
    expect(calls("POST", "/api/agents/sessions")).toEqual([]);

    // Named: it has its worktree, and the agent starts there.
    act(() => {
      workspace().syncDaemon([withCart], []);
      expect(workspace().resolveDraft("draft:1", CART)).toBe(true);
    });
    await user.click(screen.getByRole("button", { name: "Start Codex" }));
    expect(calls("POST", "/api/agents/sessions")[0]?.[1]).toMatchObject({
      body: { provider: "codex", worktree: CART },
    });
    await waitFor(() => expect(onlyTab().ref).toBe("s9"));
    expect(screen.getByTestId("terminal")).toHaveTextContent("t9");
  });

  it("does not ask an agent in a real workspace to make a worktree", async () => {
    const user = userEvent.setup();
    await show();
    await user.type(box(), "Hello{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new1"));
    const request = calls("POST", "/api/agents/chats")[0]?.[1] as { body: object } | undefined;
    expect(request?.body).toMatchObject({ prompt: "Hello" });
    expect(request?.body).not.toHaveProperty("make_worktree");
  });

  it("keeps the chat, and what was being typed, when the draft becomes its worktree", async () => {
    const user = userEvent.setup();
    await show();
    act(() => void workspace().newDraft());
    await user.type(box(), "Fix the cart{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new1"));
    await screen.findByText("Fix the cart");
    await user.type(box(), "and the totals");

    // The agent made the worktree: its session lists it, the daemon lists it, the draft resolves.
    const session = {
      ...(daemon.chats.get("new1") as ChatTranscript).session,
      spawned: [CART],
      seq: 5,
    };
    hold({ session, items: [said("u1", "Fix the cart")] });
    emit("session", session);
    act(() => {
      workspace().syncDaemon([withCart], null);
      expect(workspace().resolveDraft("draft:1", CART)).toBe(true);
    });
    await act(async () => {});

    expect(workspace().workspaceId).toBe(CART);
    expect(onlyTab().ref).toBe("new1");
    expect(screen.getByText("Fix the cart")).toBeInTheDocument();
    expect(box()).toHaveValue("and the totals");
    expect(pills).toHaveBeenLastCalledWith(expect.objectContaining({ worktree: CART }));
  });
  it("hands the chat its worktree when the draft was named while the chat was starting", async () => {
    const user = userEvent.setup();
    await show();
    act(() => void workspace().newDraft());
    let answer: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    api.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
      if (path === "/api/agents/chats" && options?.method === "POST") await held;
      if (path === "/api/agents/chats/new1/worktrees") {
        const transcript = daemon.chats.get("new1") as ChatTranscript;
        const session = { ...transcript.session, home: CART, spawned: [CART], seq: 3 };
        hold({ ...transcript, session });
        return session;
      }
      return route(path, options);
    });
    await user.type(box(), "Fix the cart{Enter}");

    // The row's name field was left meanwhile: the draft has its worktree.
    act(() => {
      workspace().syncDaemon([withCart], null);
      expect(workspace().resolveDraft("draft:1", CART)).toBe(true);
    });
    await act(async () => answer());

    await waitFor(() => expect(onlyTab().ref).toBe("new1"));
    expect(calls("POST", "/api/agents/chats/new1/worktrees")[0]?.[1]).toMatchObject({
      body: { path: CART },
    });
    expect(workspace().workspaceId).toBe(CART);
    expect(await screen.findByText("Fix the cart")).toHaveClass("ag-user");
  });
});

/** A promise settled by hand, to hold a request of the stand-in daemon open. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (cause: unknown) => void = () => {};
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("the text bar and its queue", () => {
  const first = said("i1", "Fix the redirect.");
  const running = (more: Partial<ChatSession> = {}) => chat({ status: "working", seq: 5, ...more });

  beforeEach(() => {
    hold({ session: running(), items: [first] });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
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
  const queued = () =>
    [...document.querySelectorAll(".ag-queued-text")].map((row) => row.textContent);
  const paused = () => screen.queryByRole("group", { name: "Queue paused" });
  const pausedButton = (name: string) =>
    within(paused() as HTMLElement).getByRole("button", { name });
  const ready = async () => {
    await show();
    await screen.findByText("Fix the redirect.");
  };

  it("has the agents' panel and the paused queue where a short window limits them", async () => {
    const user = userEvent.setup();
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === "/api/agents/chats/c1/messages") throw new DaemonError(400, "invalid", "No");
      return route(path, options);
    });
    await ready();
    await user.type(box(), "First{Enter}");
    emit("item", {
      session_id: "c1",
      seq: 6,
      item: {
        id: "wf",
        at_ms: 5,
        type: "workflow",
        name: "audit",
        description: null,
        status: "done",
        phases: [],
        agents: [{ index: 1, label: "read:a", status: "done" }],
      },
    });
    ends(7);
    await vi.waitFor(() => expect(paused()).not.toBeNull());

    const foot = document.querySelector(".ag-foot");
    expect(screen.getByRole("region", { name: "Agents at work" }).parentElement).toBe(foot);
    expect(paused()?.parentElement).toBe(foot);
    // jsdom has no layout: these are the rules that leave the chat its room (#407).
    const css = readFileSync("src/features/agents/agent.css", "utf8");
    const short = css.split("@media (max-height: 500px) {")[1];
    expect(short).toMatch(/\.ag-foot > \.sw \{\s+max-height: 28vh;\s+overflow: hidden auto;/);
    expect(short).toMatch(/\.ag-foot:has\(> \[role="group"\]\) > \.sw \{\s+max-height: max\(/);
  });

  it("keeps a queued message that cannot be sent: first in the queue again, which waits", async () => {
    const user = userEvent.setup();
    let fail = true;
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === "/api/agents/chats/c1/messages" && fail) {
        throw new DaemonError(400, "invalid", "A turn is running");
      }
      return route(path, options);
    });
    await ready();
    await user.type(box(), "First{Enter}");
    await user.type(box(), "Second{Enter}");
    await user.type(box(), "half a thought");

    ends(6);
    expect(await screen.findByRole("alert")).toHaveTextContent("A turn is running");
    // In its place, in order; what is being typed is left alone.
    expect(queued()).toEqual(["First", "Second"]);
    expect(box()).toHaveValue("half a thought");
    expect(paused()).not.toBeNull();
    expect(messages()).toHaveLength(1);

    fail = false;
    await user.click(pausedButton("Send"));
    await vi.waitFor(() => expect(messages()).toHaveLength(2));
    expect(messages()[1]?.[1]).toMatchObject({ body: { text: "First" } });
    expect(queued()).toEqual(["Second"]);
    expect(paused()).toBeNull();
    expect(box()).toHaveFocus();
  });

  it("puts a message that cannot be sent first in the queue when the bar has other text by then", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "idle", seq: 5 }), items: [first] });
    const gate = deferred<never>();
    api.mockImplementation(async (path: string, options?: { method?: string }) =>
      path === "/api/agents/chats/c1/messages" ? gate.promise : route(path, options),
    );
    await ready();

    await user.type(box(), "Do this{Enter}");
    await user.type(box(), "and then");
    await act(async () => gate.reject(new DaemonError(500, "internal", "No luck")));

    expect(screen.getByRole("alert")).toHaveTextContent("No luck");
    expect(box()).toHaveValue("and then");
    expect(queued()).toEqual(["Do this"]);
    expect(paused()).not.toBeNull();
  });

  it("holds the queue after Stop, until Send", async () => {
    const user = userEvent.setup();
    await ready();
    await user.type(box(), "Later{Enter}");

    await user.click(screen.getByRole("button", { name: "Stop" }));
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(1);
    expect(box()).toHaveFocus();
    ends(6, true);
    await act(async () => {});
    expect(messages()).toHaveLength(0);
    expect(queued()).toEqual(["Later"]);
    expect(paused()).not.toBeNull();

    // A message written now is not one of the queue: it goes, the queue stays.
    await user.type(box(), "Not that way{Enter}");
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]?.[1]).toMatchObject({ body: { text: "Not that way" } });
    expect(queued()).toEqual(["Later"]);
    expect(paused()).not.toBeNull();
  });

  it("sends a held queue on Send, and empties it on Clear", async () => {
    const user = userEvent.setup();
    await ready();
    await user.type(box(), "One{Enter}");
    await user.type(box(), "Two{Enter}");
    await user.type(box(), "{Escape}");
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(1);
    ends(6, true);

    await user.click(pausedButton("Send"));
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]?.[1]).toMatchObject({ body: { text: "One" } });
    expect(queued()).toEqual(["Two"]);

    // Its turn is stopped too: the rest is not wanted after all.
    emit("item", { session_id: "c1", seq: 8, item: said("u-next", "One") });
    await user.type(box(), "{Escape}");
    await user.click(pausedButton("Clear"));
    expect(queued()).toEqual([]);
    expect(paused()).toBeNull();
    expect(box()).toHaveFocus();
  });

  it("stops the turn on Escape in the text bar, and only a turn", async () => {
    const user = userEvent.setup();
    await ready();
    await user.type(box(), "{Escape}");
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Stop" })).toHaveAttribute(
      "title",
      expect.stringContaining("Escape"),
    );

    ends(6, true);
    await user.type(box(), "{Escape}");
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(1);
  });

  it("does not start a new chat with a queued message when the agent dies in its turn", async () => {
    const user = userEvent.setup();
    await ready();
    await user.type(box(), "Later{Enter}");

    emit("session", running({ status: "failed", running: false, seq: 6 }));
    await act(async () => {});
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);
    expect(queued()).toEqual(["Later"]);
    expect(paused()).not.toBeNull();

    // On the person's say-so it is the first message of the next chat.
    await user.click(pausedButton("Send"));
    await waitFor(() => expect(onlyTab().ref).toBe("new2"));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({ body: { prompt: "Later" } });
  });

  describe("after a usage limit", () => {
    const limit_stop = { resets_at_ms: Date.now() + 3_600_000, continues_at_ms: null };
    const stopped = (seq: number, limit_stops = 1) =>
      emit("session", running({ status: "failed", seq, limit_stop, limit_stops }));
    /** The chat goes on by itself, and that turn goes well. */
    const goesOn = async (seq: number, limit_stops = 1) => {
      emit("session", running({ seq, limit_stops }));
      await act(async () => {});
      emit("session", running({ status: "idle", seq: seq + 1, limit_stops }));
      await act(async () => {});
    };

    it("holds the queue when the chat went on by itself, and one press sends it all", async () => {
      const user = userEvent.setup();
      await ready();
      await user.type(box(), "One{Enter}");
      await user.type(box(), "Two{Enter}");
      stopped(6);
      await goesOn(7);
      expect(messages()).toHaveLength(0);
      expect(paused()).toHaveTextContent("Usage limit: 2 messages are waiting");

      await user.click(pausedButton("Send"));
      await vi.waitFor(() => expect(messages()).toHaveLength(1));
      emit("item", { session_id: "c1", seq: 9, item: said("u-next", "One") });
      emit("session", running({ seq: 10 }));
      ends(11);
      await vi.waitFor(() => expect(messages()).toHaveLength(2));
      expect(messages().map(([, options]) => options)).toMatchObject([
        { body: { text: "One" } },
        { body: { text: "Two" } },
      ]);
    });

    it("holds it too in a window that was not open meanwhile", async () => {
      hold({ session: running({ status: "idle", limit_stops: 1 }), items: [first] });
      const key = draftKey(onlyTab().id, workspace().workspaceId);
      editDraft(key, (draft) => ({ ...draft, queue: [{ id: 1, text: "Later" }] }));
      await ready();
      await act(async () => {});
      expect(messages()).toHaveLength(0);
      expect(paused()).toHaveTextContent("1 message is waiting");
    });

    it("holds it again at the next limit, also after Send was pressed", async () => {
      const user = userEvent.setup();
      await ready();
      await user.type(box(), "One{Enter}");
      stopped(6);
      emit("session", running({ seq: 7, limit_stops: 1 }));
      // While the agent works: it goes when that turn is over.
      await user.click(pausedButton("Send"));
      expect(paused()).toBeNull();
      stopped(8, 2);
      await goesOn(9, 2);
      expect(messages()).toHaveLength(0);
      expect(queued()).toEqual(["One"]);
    });

    it("keeps it held when the person writes something else", async () => {
      const user = userEvent.setup();
      await ready();
      await user.type(box(), "One{Enter}");
      stopped(6);
      await goesOn(7);
      await user.type(box(), "First this{Enter}");
      await vi.waitFor(() => expect(messages()).toHaveLength(1));
      emit("item", { session_id: "c1", seq: 9, item: said("u-next", "First this") });
      emit("session", running({ seq: 10 }));
      ends(11);
      await act(async () => {});
      expect(messages()).toHaveLength(1);
      expect(queued()).toEqual(["One"]);
      expect(paused()).toHaveTextContent("Queue paused");
    });

    it("sends one from its row, and still holds the others", async () => {
      const user = userEvent.setup();
      await ready();
      await user.type(box(), "One{Enter}");
      await user.type(box(), "Two{Enter}");
      stopped(6);
      await goesOn(7);
      await user.click(screen.getByRole("button", { name: "Send queued message now: Two" }));
      await vi.waitFor(() => expect(messages()).toHaveLength(1));
      emit("item", { session_id: "c1", seq: 9, item: said("u-next", "Two") });
      emit("session", running({ seq: 10 }));
      ends(11);
      await act(async () => {});
      expect(messages()).toHaveLength(1);
      expect(queued()).toEqual(["One"]);
    });

    it("sends a message at once that the person sends now", async () => {
      const user = userEvent.setup();
      await ready();
      await user.type(box(), "One{Enter}");
      stopped(6);
      emit("session", running({ seq: 7, limit_stops: 1 }));
      await user.click(screen.getByRole("button", { name: "Send queued message now: One" }));
      emit("session", running({ status: "idle", seq: 8, limit_stops: 1 }));
      await vi.waitFor(() => expect(messages()).toHaveLength(1));
    });
  });

  it("does not send the next queued message into the turn the one before it began", async () => {
    const user = userEvent.setup();
    await ready();
    await user.type(box(), "One{Enter}");
    await user.type(box(), "Two{Enter}");
    ends(6);
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    await act(async () => {});

    // The daemon says the message first, and only then that the agent works.
    emit("item", { session_id: "c1", seq: 8, item: said("u-next", "One") });
    await act(async () => {});
    expect(messages()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(document.querySelectorAll(".ag-user")).toHaveLength(2);

    emit("session", running({ seq: 9 }));
    ends(10);
    await vi.waitFor(() => expect(messages()).toHaveLength(2));
    expect(messages()[1]?.[1]).toMatchObject({ body: { text: "Two" } });
  });

  it("queues a message written while the chat still loads, and sends it once it has", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "idle", seq: 5 }), items: [first] });
    const gate = deferred<void>();
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === "/api/agents/chats/c1" && !options?.method) await gate.promise;
      return route(path, options);
    });
    await show();

    await user.type(box(), "Hello{Enter}");
    expect(box()).toHaveValue("");
    expect(queued()).toEqual(["Hello"]);
    expect(messages()).toHaveLength(0);

    await act(async () => gate.resolve());
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);
  });

  it("gives the text bar the focus back after a queued message is removed", async () => {
    const user = userEvent.setup();
    await ready();
    await user.type(box(), "Later{Enter}");
    await user.click(screen.getByRole("button", { name: /Remove queued message/ }));
    expect(box()).toHaveFocus();
  });

  it("keeps what is typed and what is queued for each workspace, over a reload, until the tab closes", async () => {
    const user = userEvent.setup();
    hold({
      session: chat({ id: "c2", worktree: WT2, status: "done" }),
      items: [said("i1", "In login")],
    });
    await ready();
    await user.type(box(), "And the tests{Enter}");
    await user.type(box(), "half a thought");

    act(() => workspace().selectWorkspace(WT2));
    await screen.findByText("In login");
    expect(box()).toHaveValue("");
    expect(queued()).toEqual([]);
    await user.type(box(), "for login");

    act(() => workspace().selectWorkspace(WT));
    await screen.findByText("Fix the redirect.");
    expect(box()).toHaveValue("half a thought");
    expect(queued()).toEqual(["And the tests"]);

    // The window is reloaded: the tab and its drafts are as they were.
    cleanup();
    await show();
    await screen.findByText("Fix the redirect.");
    expect(box()).toHaveValue("half a thought");
    expect(queued()).toEqual(["And the tests"]);
    expect(messages()).toHaveLength(0);

    // Each workspace has its own stage, and so its own agent tab.
    const tab = onlyTab();
    const parked = workspace().parked[WT2]?.panes[0];
    const other = parked?.tabs[0];
    expect(Object.keys(useDrafts.getState().drafts).sort()).toEqual(
      [draftKey(tab.id, WT), draftKey(other?.id ?? "", WT2)].sort(),
    );
    act(() => workspace().closeTab(workspace().panes[0]?.id ?? "", tab.id));
    expect(Object.keys(useDrafts.getState().drafts)).toEqual([draftKey(other?.id ?? "", WT2)]);
    act(() => workspace().closeTab(parked?.id ?? "", other?.id ?? ""));
    expect(useDrafts.getState().drafts).toEqual({});
    expect(localStorage.getItem("agents.drafts")).toBeNull();
  });

  it("shows another chat of the same workspace from its own end", async () => {
    hold({
      session: chat({ id: "c3", status: "done", updated_at_ms: 0 }),
      items: [said("i1", "Another one")],
    });
    await ready();
    const log = screen.getByRole("log");

    act(() => workspace().updateTab(onlyTab().id, { ref: "c3" }));
    await screen.findByText("Another one");
    // A new transcript, not the old one's scroll position with other content.
    expect(screen.getByRole("log")).not.toBe(log);
  });
});

describe("what the text bar adds for the keyboard", () => {
  const first = said("i1", "Fix the redirect.");
  const idle = (more: Partial<ChatSession> = {}) => chat({ status: "idle", seq: 5, ...more });
  const messages = () => calls("POST", "/api/agents/chats/c1/messages");
  const queued = () =>
    [...document.querySelectorAll(".ag-queued-text")].map((row) => row.textContent);
  const options = () => screen.getAllByRole("option").map((option) => option.textContent);
  const bind = (session: ChatSession, items: ChatItem[] = [first]) => {
    hold({ session, items });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
  };
  const ready = async () => {
    await show();
    await screen.findByText("Fix the redirect.");
  };

  it("sends to a chat whose agent has gone when the daemon can start it again", async () => {
    const user = userEvent.setup();
    bind(idle({ status: "done", running: false, resumable: true, mode: "ask" }));
    await ready();

    await user.type(box(), "And the tests{Enter}");
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]?.[1]).toMatchObject({ body: { text: "And the tests" } });
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);
    expect(onlyTab().ref).toBe("c1");

    // Its mode and its model are changed in place too, for when it starts again.
    await user.click(screen.getByRole("button", { name: /^Mode: / }));
    expect(calls("POST", "/api/agents/chats/c1/mode")[0]?.[1]).toMatchObject({
      body: { mode: "accept_edits" },
    });
  });

  it("goes on with its queue in a chat that is asleep, which did not end", async () => {
    const asleep = { status: "done", running: false, resumable: true, asleep: true } as const;
    bind(idle(asleep));
    const key = draftKey(onlyTab().id, workspace().workspaceId);
    editDraft(key, (draft) => ({ ...draft, queue: [{ id: 1, text: "And the tests" }] }));
    await ready();
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]?.[1]).toMatchObject({ body: { text: "And the tests" } });
    expect(screen.queryByText("Queue paused")).toBeNull();
  });

  it("starts a new chat from one that has ended on a daemon that cannot start it again", async () => {
    const user = userEvent.setup();
    bind(idle({ status: "done", running: false }));
    await ready();

    await user.type(box(), "And the tests{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new2"));
    expect(messages()).toHaveLength(0);
  });

  it("goes back through earlier messages with Up, and forward to what was being typed with Down", async () => {
    const user = userEvent.setup();
    bind(idle(), [first, said("i2", "Now the tests.")]);
    await ready();
    await user.type(box(), "/plan{Enter}");
    await user.type(box(), "half");
    const field = box() as HTMLTextAreaElement;

    // Not from the middle of the text: there Up is the caret's.
    await user.keyboard("{ArrowUp}");
    expect(field).toHaveValue("half");

    field.setSelectionRange(0, 0);
    await user.keyboard("{ArrowUp}");
    // What was sent from here counts too, and its menu stays shut.
    expect(field).toHaveValue("/plan");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.keyboard("{ArrowUp}");
    expect(field).toHaveValue("Now the tests.");
    await user.keyboard("{ArrowUp}{ArrowUp}{ArrowUp}");
    expect(field).toHaveValue("Fix the redirect.");

    await user.keyboard("{ArrowDown}");
    expect(field).toHaveValue("Now the tests.");
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(field).toHaveValue("half");
    await user.keyboard("{ArrowDown}");
    expect(field).toHaveValue("half");

    // A message brought back and changed is the one being written.
    field.setSelectionRange(0, 0);
    await user.keyboard("{ArrowUp}{ArrowUp}!");
    expect(field).toHaveValue("Now the tests.!");
    await user.keyboard("{ArrowDown}");
    expect(field).toHaveValue("Now the tests.!");
  });

  it("edits a queued message in place on a press, and keeps what was typed for after", async () => {
    const user = userEvent.setup();
    bind(idle({ status: "working" }));
    await ready();
    await user.type(box(), "One{Enter}");
    await user.type(box(), "Two{Enter}");
    await user.type(box(), "half a thought");

    await user.click(screen.getByRole("button", { name: "Edit queued message: Two" }));
    expect(box()).toHaveValue("Two");
    expect(box()).toHaveFocus();
    // It keeps its place, and says it is being changed.
    expect(queued()).toEqual(["One", "Two"]);
    expect(screen.getByRole("button", { name: "Edit queued message: Two" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    await user.type(box(), " and three{Enter}");
    expect(queued()).toEqual(["One", "Two and three"]);
    expect(box()).toHaveValue("half a thought");
  });

  it("goes through queued messages with Up and Down, saving with Enter and dropping with Escape", async () => {
    const user = userEvent.setup();
    bind(idle({ status: "working" }));
    await ready();
    await user.type(box(), "One{Enter}");
    await user.type(box(), "Two{Enter}");
    await user.type(box(), "half");
    const field = box() as HTMLTextAreaElement;

    // From the start of the text, Up is the newest queued message; then the one before it.
    field.setSelectionRange(0, 0);
    await user.keyboard("{ArrowUp}");
    expect(field).toHaveValue("Two");
    await user.keyboard("{ArrowUp}");
    expect(field).toHaveValue("One");
    // The oldest: Up goes no further, and not into the messages sent before.
    await user.keyboard("{ArrowUp}");
    expect(field).toHaveValue("One");

    // A change is saved on moving on; Down past the newest is what was being typed.
    await user.type(field, "!");
    await user.keyboard("{ArrowDown}");
    expect(field).toHaveValue("Two");
    expect(queued()).toEqual(["One!", "Two"]);
    await user.keyboard("{ArrowDown}");
    expect(field).toHaveValue("half");

    // Escape drops a change, and does not stop the turn.
    field.setSelectionRange(0, 0);
    await user.keyboard("{ArrowUp}");
    await user.type(field, " nope");
    await user.keyboard("{Escape}");
    expect(field).toHaveValue("half");
    expect(queued()).toEqual(["One!", "Two"]);
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(0);

    // Emptied and saved, it leaves the queue.
    field.setSelectionRange(0, 0);
    await user.keyboard("{ArrowUp}");
    await user.clear(field);
    await user.keyboard("{Enter}");
    expect(queued()).toEqual(["One!"]);
    expect(field).toHaveValue("half");
  });

  it("moves the caret through a queued message of many lines before going on", async () => {
    const user = userEvent.setup();
    bind(idle({ status: "working" }));
    await ready();
    await user.type(box(), "One{Enter}");
    await user.type(box(), "Line one{Shift>}{Enter}{/Shift}line two{Enter}");
    const field = box() as HTMLTextAreaElement;

    await user.keyboard("{ArrowUp}");
    expect(field).toHaveValue("Line one\nline two");
    // The caret is on the last line: Up is the caret's.
    await user.keyboard("{ArrowUp}");
    expect(field).toHaveValue("Line one\nline two");
    field.setSelectionRange(2, 2);
    await user.keyboard("{ArrowUp}");
    expect(field).toHaveValue("One");
  });

  it("sends a queued message now from its row: first in the queue, and the turn is stopped", async () => {
    const user = userEvent.setup();
    bind(idle({ status: "working" }));
    await ready();
    await user.type(box(), "One{Enter}");
    await user.type(box(), "Two{Enter}");

    await user.click(screen.getByRole("button", { name: "Send queued message now: Two" }));
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(1);
    expect(queued()).toEqual(["Two", "One"]);
    expect(messages()).toHaveLength(0);

    emit("session", idle({ seq: 6 }));
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]?.[1]).toMatchObject({ body: { text: "Two" } });
    expect(queued()).toEqual(["One"]);
  });

  it("lists the worktree's files for a word that starts with @, and writes the one picked", async () => {
    const user = userEvent.setup();
    daemon.files = ["README.md", "src/main.ts", "src/app/main menu.tsx", "docs/plan.md"];
    bind(idle());
    await ready();

    await user.type(box(), "Look at @ma");
    await waitFor(() => expect(screen.getByRole("listbox", { name: "Files" })).toBeInTheDocument());
    expect(options()).toEqual(["main.tssrc", "main menu.tsxsrc/app"]);
    expect(box()).toHaveAttribute(
      "aria-activedescendant",
      screen.getByRole("option", { selected: true }).id,
    );
    const asked = api.mock.calls.filter(([path]) => path === "/api/fs/files");
    expect(asked[0]?.[1]).toMatchObject({ query: { root: WT } });

    // More letters narrow the same list: it is asked for once for each opening.
    await user.type(box(), "in");
    expect(api.mock.calls.filter(([path]) => path === "/api/fs/files")).toHaveLength(1);

    await user.keyboard("{ArrowDown}{Enter}");
    expect(box()).toHaveValue('Look at "src/app/main menu.tsx" ');
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(messages()).toHaveLength(0);

    // Tab picks too; Escape closes the list and leaves the text.
    await user.type(box(), "and @read");
    await screen.findByRole("option", { name: "README.md" });
    await user.keyboard("{Tab}");
    expect(box()).toHaveValue('Look at "src/app/main menu.tsx" and README.md ');
    await user.type(box(), "@pl");
    await screen.findByRole("option", { name: "docs/plan.md" });
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(box()).toHaveValue('Look at "src/app/main menu.tsx" and README.md @pl');
    // An address is not a file.
    await user.clear(box());
    await user.type(box(), "mail me@ma");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("runs the app's own commands: /mode, /plan, /stop and /model", async () => {
    const user = userEvent.setup();
    bind(idle({ mode: "auto" }));
    await ready();
    const mode = () => screen.getByRole("button", { name: /^Mode: / });

    await user.type(box(), "/plan{Enter}");
    expect(mode()).toHaveAccessibleName("Mode: Plan");
    expect(calls("POST", "/api/agents/chats/c1/mode")[0]?.[1]).toMatchObject({
      body: { mode: "plan" },
    });
    expect(box()).toHaveValue("");

    // Its choices are the modes, starting on the one in use.
    await user.type(box(), "/mode ");
    expect(options()).toEqual(["auto", "ask", "accept-edits", "plan"]);
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("plan");
    await user.type(box(), "acc{Enter}");
    expect(mode()).toHaveAccessibleName("Mode: Accept edits");
    await user.type(box(), "/mode sideways{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent('"sideways" is not a mode');
    expect(mode()).toHaveAccessibleName("Mode: Accept edits");

    // A model by its name; one the list does not have is the agent's to take.
    await user.type(box(), "/model fable 5.2{Enter}");
    await waitFor(() => expect(calls("POST", "/api/agents/chats/c1/model")).toHaveLength(1));
    expect(calls("POST", "/api/agents/chats/c1/model")[0]?.[1]).toMatchObject({
      body: { model: FABLE.id },
    });
    expect(messages()).toHaveLength(0);

    // /stop is Stop.
    emit("session", idle({ status: "working", mode: "accept_edits", seq: 6 }));
    await user.type(box(), "/stop{Enter}");
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(1);
    expect(messages()).toHaveLength(0);
    expect(queued()).toEqual([]);
  });

  it("opens the model menu for /model with nothing named", async () => {
    const user = userEvent.setup();
    daemon.models = [listed(claude, [], null)];
    await show();
    await user.type(box(), "/model");
    await screen.findByRole("option");
    // Nothing to choose from in place: Enter completes it, Enter again runs it.
    await user.keyboard("{Enter}{Enter}");
    expect(await screen.findByRole("menu", { name: "Agent model" })).toBeInTheDocument();
    expect(box()).toHaveValue("");
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);
  });

  it("says what a command takes while its arguments are typed", async () => {
    const user = userEvent.setup();
    daemon.commands = [
      {
        name: "compact",
        description: "Does compact",
        argument_hint: "[instructions]",
        aliases: [],
      },
    ];
    await show();
    await user.type(box(), "/comp");
    await screen.findByRole("option");
    await user.keyboard("{Tab}");
    expect(screen.getByRole("note")).toHaveTextContent("/compact [instructions]Does compact");
    await user.type(box(), "keep the plan");
    expect(screen.getByRole("note")).toHaveTextContent("/compact [instructions]");
    // The room above the bar caps the list's height.
    const bar = box().closest(".ag-bar") as HTMLElement;
    expect(bar.style.getPropertyValue("--ag-menu-room")).toMatch(/^\d+px$/);
  });
});

/** A second provider that is signed in: Codex, which runs in a terminal unless `chat`. */
function withCodex(chat = false) {
  const signedIn = { ...codex, auth: "signed_in", chat } as Provider;
  daemon.providers = [claude, signedIn, gemini];
  daemon.models = [listed(claude, [FABLE, OPUS], "Opus 5.5"), listed(signedIn, [GPT])];
}

const selector = (name: string) => screen.getByRole("button", { name: `Agent model: ${name}` });
const section = (name: string) => within(screen.getByRole("group", { name }));
const row = (provider: string, name: string) =>
  section(provider).getByRole("menuitemradio", { name });

describe("the model", () => {
  it("is on the text bar when the tab is alone: a section for each provider, its default first", async () => {
    const user = userEvent.setup();
    withCodex();
    await show();

    const button = selector("Claude Code, Default");
    expect(button).toHaveTextContent("Claude Code");
    await user.click(button);

    const menu = screen.getByRole("menu", { name: "Agent model" });
    expect(within(menu).getAllByRole("group")).toHaveLength(2);
    expect(
      section("Claude Code")
        .getAllByRole("menuitemradio")
        .map((item) => item.textContent),
    ).toEqual(["DefaultOpus 5.5", "Fable 5.2", "Opus 5.5"]);
    expect(
      section("Codex")
        .getAllByRole("menuitemradio")
        .map((item) => item.textContent),
    ).toEqual(["Default", "GPT-5.2 Codex"]);
    // The provider's name is a heading, not a choice.
    expect(within(menu).queryByRole("menuitemradio", { name: "Claude Code" })).toBeNull();
    expect(row("Claude Code", "Default, Opus 5.5")).toHaveAttribute("aria-checked", "true");
    expect(within(menu).getAllByRole("menuitemradio", { checked: true })).toHaveLength(1);
    expect(row("Claude Code", "Fable 5.2")).toHaveAttribute("title", "Most capable");

    // The Escape is the menu's alone: nothing behind it closes with it.
    expect(fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })).toBe(
      false,
    );
    expect(button).toHaveAttribute("aria-expanded", "false");
    // Focus is back on a button that opens the menu.
    expect(document.activeElement).toHaveAttribute("data-ag-menu", onlyTab().id);
  });

  it("leaves out a provider that is signed out or not installed", async () => {
    const user = userEvent.setup();
    await show();

    await user.click(selector("Claude Code, Default"));
    const menu = screen.getByRole("menu", { name: "Agent model" });
    expect(within(menu).getAllByRole("group")).toHaveLength(1);
    expect(menu).not.toHaveTextContent("Codex");
    expect(menu).not.toHaveTextContent("Gemini CLI");
  });

  it("waits for the models, and says so when there is no agent to use", async () => {
    const user = userEvent.setup();
    let answer: (models: ProviderModels[]) => void = () => {};
    api.mockImplementation(async (path: string, options?: { method?: string }) =>
      path === "/api/agents/models"
        ? new Promise<ProviderModels[]>((resolve) => {
            answer = resolve;
          })
        : route(path, options),
    );
    await show();

    await user.click(selector("Claude Code, Default"));
    const menu = screen.getByRole("menu", { name: "Agent model" });
    expect(within(menu).getByRole("status")).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitemradio")).toBeNull();

    await act(async () => answer([]));
    expect(menu).toHaveTextContent("No agents available");
    await user.click(within(menu).getByRole("menuitem", { name: /Settings > Accounts/ }));
    expect(useShell.getState().settings).toBe("accounts");
  });

  it("lists only the models chosen for the menu, the one in use among them, and says where the rest are", async () => {
    const user = userEvent.setup();
    const old = { ...model("claude-old-1", "Old 1"), shown: false };
    const older = { ...model("claude-old-0", "Old 0"), shown: false };
    daemon.models = [listed(claude, [FABLE, OPUS, old, older], "Opus 5.5")];
    localStorage.setItem("agents.harness", "claude");
    localStorage.setItem("agents.model", older.id);
    await show();

    await user.click(selector("Claude Code, Old 0"));
    const menu = screen.getByRole("menu", { name: "Agent model" });
    expect(
      section("Claude Code")
        .getAllByRole("menuitemradio")
        .map((item) => item.textContent),
    ).toEqual(["DefaultOpus 5.5", "Fable 5.2", "Opus 5.5", "Old 0"]);
    expect(row("Claude Code", "Old 0")).toHaveAttribute("aria-checked", "true");

    await user.click(within(menu).getByRole("menuitem", { name: "More models…" }));
    expect(useShell.getState().settings).toBe("accounts");
  });

  it("has no link to more models when every model is in the menu", async () => {
    const user = userEvent.setup();
    await show();
    await user.click(selector("Claude Code, Default"));
    const menu = screen.getByRole("menu", { name: "Agent model" });
    expect(within(menu).queryByRole("menuitem")).toBeNull();
  });

  it("shows on the tab too: the mark and the model, the harness unwritten, never the branch", async () => {
    localStorage.setItem("agents.harness", "claude");
    localStorage.setItem("agents.model", FABLE.id);
    await show();
    const tab = screen.getByTestId(`view-${onlyTab().id}`);
    expect(tab.querySelector(".ag-tab-model")).toHaveTextContent("Fable 5.2");
    // The harness is its mark: the name is there for a screen reader only.
    expect(tab.querySelector(".st-tab-title")).toBeNull();
    expect(tab.querySelector(".ag-tab-mark .ag-logo")).toHaveAttribute("data-brand", "claude");
    expect(tab.querySelector(".ag-tab-mark .sr-only")).toHaveTextContent("Claude Code");
    expect(
      within(tab.querySelector(".ag-tab-mark") as HTMLElement).getByText(/Claude Code/),
    ).toHaveClass("sr-only");
    expect(tab).not.toHaveTextContent("main");
    expect(selector("Claude Code, Fable 5.2")).toHaveTextContent("Fable 5.2");
    expect(screen.getByRole("button", { name: "Change model" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("stays on the text bar under a tab strip, and the menu opens beside the button pressed", async () => {
    const user = userEvent.setup();
    await show();
    act(() => workspace().openTab("term"));
    act(() => workspace().activateTab(workspace().panes[0]?.id ?? "", onlyTab().id));
    expect(workspace().panes).toHaveLength(1);
    expect(workspace().panes[0]?.tabs).toHaveLength(2);

    const view = screen.getByTestId(`view-${onlyTab().id}`);
    expect(view.querySelector(".ag-root")).toHaveAttribute("data-solo", "false");
    expect(view.querySelector(".ag-root")).toHaveAttribute("data-sel", "true");
    const onBar = within(view).getByRole("button", {
      name: "Agent model: Claude Code, Default",
    });
    const onTab = screen.getByRole("button", { name: "Change model" });
    expect(onBar).not.toHaveAttribute("tabindex");

    await user.click(onBar);
    expect(screen.getByRole("menu", { name: "Agent model" })).toHaveClass("ag-menu-up");
    expect(onBar).toHaveAttribute("aria-expanded", "true");
    expect(onTab).toHaveAttribute("aria-expanded", "false");

    // The other button moves the menu to itself: it does not close it.
    await user.click(onTab);
    expect(screen.getByRole("menu", { name: "Agent model" })).toHaveClass("ag-menu-down");
    expect(onBar).toHaveAttribute("aria-expanded", "false");
    expect(onTab).toHaveAttribute("aria-expanded", "true");

    await user.click(onTab);
    expect(onTab).toHaveAttribute("aria-expanded", "false");
    expect(useAgentData.getState().menu).toBeNull();

    // From either one, a pick is the tab's.
    await user.click(onBar);
    await user.click(row("Claude Code", "Fable 5.2"));
    expect(
      within(view).getByRole("button", { name: "Agent model: Claude Code, Fable 5.2" }),
    ).toHaveTextContent("Fable 5.2");
  });

  it("is on the tab alone in a pane beside another", async () => {
    await show();
    const agent = onlyTab().id;
    act(() => workspace().openTab("term"));
    const term = workspace().panes[0]?.tabs[1]?.id ?? "";
    act(() => workspace().splitPane(workspace().panes[0]?.id ?? "", "right", term));
    expect(workspace().panes).toHaveLength(2);
    expect(screen.getByTestId(`view-${agent}`).querySelector(".ag-root")).toHaveAttribute(
      "data-sel",
      "false",
    );
    expect(
      within(screen.getByTestId(`view-${agent}`)).getByRole("button", {
        name: "Agent model: Claude Code, Default",
        hidden: true,
      }),
    ).toHaveAttribute("tabindex", "-1");
  });

  it("is on the tab alone under a phone's tab strip", async () => {
    stubViewport(true);
    try {
      await show();
      act(() => workspace().openTab("term"));
      expect(workspace().panes).toHaveLength(1);
      expect(screen.getByTestId(`view-${onlyTab().id}`).querySelector(".ag-root")).toHaveAttribute(
        "data-sel",
        "false",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("starts the chat with the model picked, and remembers the pick", async () => {
    const user = userEvent.setup();
    await show();

    await user.click(screen.getByRole("button", { name: "Change model" }));
    await user.click(row("Claude Code", "Fable 5.2"));

    expect(selector("Claude Code, Fable 5.2")).toHaveTextContent("Fable 5.2");
    expect(localStorage.getItem("agents.harness")).toBe("claude");
    expect(localStorage.getItem("agents.model")).toBe(FABLE.id);

    await user.type(box(), "Hi{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new1"));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({
      body: { provider: "claude", worktree: WT, prompt: "Hi", model: FABLE.id },
    });
    expect(calls("POST", "/api/agents/chats/new1/model")).toHaveLength(0);
  });

  it("starts a chat on the default without a model", async () => {
    const user = userEvent.setup();
    await show();

    await user.type(box(), "Hi{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new1"));
    const started = calls("POST", "/api/agents/chats")[0]?.[1] as { body?: object } | undefined;
    expect(started?.body).toMatchObject({ provider: "claude" });
    expect(started?.body).not.toHaveProperty("model");
  });

  it("offers the last pick in the next empty chat", async () => {
    const user = userEvent.setup();
    localStorage.setItem("agents.harness", "claude");
    localStorage.setItem("agents.model", OPUS.id);
    await show();

    await user.click(selector("Claude Code, Opus 5.5"));
    expect(row("Claude Code", "Opus 5.5")).toHaveAttribute("aria-checked", "true");
    expect(row("Claude Code", "Opus 5.5")).toHaveFocus();
  });

  it("goes back to the default when the remembered model is gone", async () => {
    const user = userEvent.setup();
    localStorage.setItem("agents.harness", "claude");
    localStorage.setItem("agents.model", "claude-old-1");
    await show();

    expect(selector("Claude Code, Default")).toBeInTheDocument();
    await user.type(box(), "Hi{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new1"));
    const started = calls("POST", "/api/agents/chats")[0]?.[1] as { body?: object } | undefined;
    expect(started?.body).toMatchObject({ provider: "claude" });
    expect(started?.body).not.toHaveProperty("model");
  });

  it("goes to another provider when the remembered one is signed out", async () => {
    localStorage.setItem("agents.harness", "codex");
    localStorage.setItem("agents.model", GPT.id);
    await show();

    expect(selector("Claude Code, Default")).toBeInTheDocument();
  });

  it("changes the model of the chat that runs, in place", async () => {
    const user = userEvent.setup();
    hold({
      session: chat({ status: "idle", requested_model: OPUS.id }),
      items: [said("i1", "Earlier")],
    });
    await show();
    await screen.findByText("Earlier");

    // The chat's own model, whatever was picked last.
    await user.click(selector("Claude Code, Opus 5.5"));
    expect(row("Claude Code", "Opus 5.5")).toHaveAttribute("aria-checked", "true");
    await user.click(row("Claude Code", "Fable 5.2"));

    expect(selector("Claude Code, Fable 5.2")).toBeInTheDocument();
    expect(calls("POST", "/api/agents/chats/c1/model")[0]?.[1]).toMatchObject({
      body: { model: FABLE.id },
    });
    // The same chat: nothing was started and the transcript stays.
    expect(onlyTab().ref).toBe("c1");
    expect(screen.getByText("Earlier")).toBeInTheDocument();
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);

    // Back to the default: no model.
    await user.click(selector("Claude Code, Fable 5.2"));
    await user.click(row("Claude Code", "Default, Opus 5.5"));
    expect(calls("POST", "/api/agents/chats/c1/model")[1]?.[1]).toMatchObject({
      body: { model: null },
    });
    expect(selector("Claude Code, Default")).toBeInTheDocument();
  });

  it("leaves the chat for another harness, and keeps it for the list of agents", async () => {
    const user = userEvent.setup();
    withCodex(true);
    hold({
      session: chat({ status: "idle", requested_model: OPUS.id }),
      items: [said("i1", "Earlier")],
    });
    await show();
    await screen.findByText("Earlier");

    await user.click(selector("Claude Code, Opus 5.5"));
    await user.click(section("Codex").getAllByRole("menuitemradio")[0] as HTMLElement);

    await waitFor(() => expect(onlyTab().ref).toBeUndefined());
    expect(useLeftChats.getState().ids).toEqual(["c1"]);
  });

  it("follows a model changed in another window", async () => {
    const session = chat({ status: "idle", requested_model: null, seq: 1 });
    hold({ session, items: [said("i1", "Earlier")] });
    await show();
    await screen.findByText("Earlier");

    emit("session", { ...session, requested_model: FABLE.id, seq: 2 });
    expect(selector("Claude Code, Fable 5.2")).toBeInTheDocument();
  });

  it("goes back and says why when the chat's model cannot change", async () => {
    const user = userEvent.setup();
    hold({
      session: chat({ status: "idle", requested_model: null }),
      items: [said("i1", "Earlier")],
    });
    daemon.modelError = "The agent refused the model";
    await show();
    await screen.findByText("Earlier");

    await user.click(selector("Claude Code, Default"));
    await user.click(row("Claude Code", "Fable 5.2"));

    expect(await screen.findByRole("alert")).toHaveTextContent("The agent refused the model");
    expect(selector("Claude Code, Default")).toBeInTheDocument();
    expect(localStorage.getItem("agents.model")).toBeNull();
  });

  it("keeps a pick on a chat that has ended for the chat after it", async () => {
    const user = userEvent.setup();
    hold({
      session: chat({ status: "done", running: false, requested_model: null }),
      items: [said("i1", "Earlier")],
    });
    await show();
    await screen.findByText("Earlier");

    await user.click(selector("Claude Code, Default"));
    await user.click(row("Claude Code", "Fable 5.2"));
    expect(calls("POST", "/api/agents/chats/c1/model")).toHaveLength(0);
    expect(onlyTab().ref).toBe("c1");

    await user.type(box(), "Again{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new2"));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({
      body: { provider: "claude", prompt: "Again", model: FABLE.id },
    });
  });

  it("gives a chat a new, empty chat when a model of another provider is picked", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "done" }), items: [said("i1", "Earlier")] });
    withCodex(true);
    await show();
    await screen.findByText("Earlier");

    await user.click(selector("Claude Code, Default"));
    await user.click(row("Codex", "GPT-5.2 Codex"));

    expect(screen.queryByText("Earlier")).toBeNull();
    expect(onlyTab().ref).toBeUndefined();
    expect(calls("POST", "/api/agents/chats/c1/model")).toHaveLength(0);
    // The agent it leaves is idle: it is stopped, as `/clear` stops it.
    expect(calls("POST", "/api/agents/chats/c1/stop")).toHaveLength(1);
    expect(selector("Codex, GPT-5.2 Codex")).toBeInTheDocument();
    await user.type(box(), "Hi{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new2"));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({
      body: { provider: "codex", worktree: WT, prompt: "Hi", model: GPT.id },
    });
  });

  it("starts a terminal agent with the model picked; it has no text bar", async () => {
    const user = userEvent.setup();
    withCodex();
    await show();

    await user.click(screen.getByRole("button", { name: "Change model" }));
    await user.click(row("Codex", "GPT-5.2 Codex"));

    expect(selector("Codex, GPT-5.2 Codex")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "Message" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Start Codex" }));
    expect(calls("POST", "/api/agents/sessions")[0]?.[1]).toMatchObject({
      body: { provider: "codex", worktree: WT, model: GPT.id },
    });
    expect(await screen.findByTestId("terminal")).toHaveTextContent("t9");
  });

  it("shows a terminal agent's running session, and the model it started with", async () => {
    const user = userEvent.setup();
    withCodex();
    const running = (id: string, path: string, started: number): Session => ({
      id,
      provider: "codex",
      worktree: path,
      terminal_id: id.replace("s", "t"),
      title: "Codex",
      status: "running",
      exit_code: null,
      started_at_ms: started,
      model: GPT.id,
    });
    daemon.sessions = [running("s2", WT2, 2)];
    await show();

    await user.click(selector("Claude Code, Default"));
    await user.click(row("Codex", "Default"));
    expect(await screen.findByRole("button", { name: "Start Codex" })).toBeInTheDocument();

    act(() => workspace().selectWorkspace(WT2));
    expect(await screen.findByTestId("terminal")).toHaveTextContent("t2");
    expect(onlyTab().ref).toBe("s2");
    // The session keeps the model it has, whatever is picked for the next one.
    expect(selector("Codex, GPT-5.2 Codex")).toBeInTheDocument();
  });

  it("still offers the sign-in of a tab's provider that was signed out since", async () => {
    await show();
    // Not in the menu any more, but the tab was on it.
    act(() => useAgentData.getState().pick(onlyTab().id, "codex"));

    expect(selector("Codex, Default")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
  });

  it("lists the installed providers with their default on a daemon from before models", async () => {
    const user = userEvent.setup();
    const other = { ...codex, id: "other", name: "Other", auth: "unknown" } as Provider;
    daemon.models = null;
    // Codex is signed out and Gemini CLI is not installed: neither is listed.
    daemon.providers = [claude, codex, gemini, other];
    await show();

    await user.click(selector("Claude Code, Default"));
    const menu = screen.getByRole("menu", { name: "Agent model" });
    expect(within(menu).getAllByRole("group")).toHaveLength(2);
    expect(within(menu).getAllByRole("menuitemradio")).toHaveLength(2);
    expect(row("Claude Code", "Default")).toHaveAttribute("aria-checked", "true");

    await user.click(row("Other", "Default"));
    expect(selector("Other, Default")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Start Other" }));
    const started = calls("POST", "/api/agents/sessions")[0]?.[1] as { body?: object } | undefined;
    expect(started?.body).toMatchObject({ provider: "other", worktree: WT });
    expect(started?.body).not.toHaveProperty("model");
  });

  it("moves with the arrow keys through every section", async () => {
    const user = userEvent.setup();
    withCodex();
    await show();

    await user.click(selector("Claude Code, Default"));
    expect(row("Claude Code", "Default, Opus 5.5")).toHaveFocus();
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(row("Claude Code", "Opus 5.5")).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(row("Codex", "Default")).toHaveFocus();
    await user.keyboard("{End}");
    expect(row("Codex", "GPT-5.2 Codex")).toHaveFocus();
    await user.keyboard("{ArrowDown}");
    expect(row("Claude Code", "Default, Opus 5.5")).toHaveFocus();
    await user.keyboard("{ArrowUp}{Home}{ArrowDown}{Enter}");
    expect(selector("Claude Code, Fable 5.2")).toBeInTheDocument();
  });

  it("changes the model under a turn that runs", async () => {
    const user = userEvent.setup();
    hold({
      session: chat({ status: "working", requested_model: null }),
      items: [said("i1", "Go")],
    });
    withCodex();
    await show();
    await screen.findByText("Go");

    await user.click(selector("Claude Code, Default"));
    expect(row("Codex", "Default")).toBeEnabled();
    await user.click(row("Claude Code", "Fable 5.2"));

    expect(calls("POST", "/api/agents/chats/c1/model")[0]?.[1]).toMatchObject({
      body: { model: FABLE.id },
    });
    // The same chat, and its turn goes on.
    expect(onlyTab().ref).toBe("c1");
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(0);
    await user.click(selector("Claude Code, Fable 5.2"));
    expect(row("Claude Code", "Fable 5.2")).toHaveAttribute("aria-checked", "true");
  });

  it("leaves a turn that runs to finish when another harness is picked", async () => {
    const user = userEvent.setup();
    hold({ session: chat({ status: "working" }), items: [said("i1", "Go")] });
    withCodex(true);
    await show();
    await screen.findByText("Go");

    await user.click(selector("Claude Code, Default"));
    await user.click(row("Codex", "GPT-5.2 Codex"));

    expect(selector("Codex, GPT-5.2 Codex")).toBeInTheDocument();
    expect(onlyTab().ref).toBeUndefined();
    expect(calls("POST", "/api/agents/chats/c1/model")).toHaveLength(0);
    expect(calls("POST", "/api/agents/chats/c1/stop")).toHaveLength(0);
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(0);
  });

  it("cannot change while the first message is on its way to a chat that is not there yet", async () => {
    const user = userEvent.setup();
    withCodex();
    await show();
    // The daemon does not answer the start yet, and says nothing of the chat.
    let answer: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    api.mockImplementation(async (path: string, options?: { method?: string; body?: unknown }) => {
      if (path !== "/api/agents/chats" || options?.method !== "POST") return route(path, options);
      await gate;
      return route(path, options);
    });
    await user.type(box(), "Go{Enter}");
    await waitFor(() => expect(calls("POST", "/api/agents/chats")).toHaveLength(1));

    await user.click(selector("Claude Code, Default"));
    expect(row("Codex", "Default")).toBeDisabled();
    expect(row("Claude Code", "Fable 5.2")).toBeDisabled();
    expect(row("Claude Code", "Default, Opus 5.5")).toBeEnabled();

    // Once the chat is there, they can be picked again.
    await act(async () => answer());
    await waitFor(() => expect(row("Claude Code", "Fable 5.2")).toBeEnabled());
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

  it("puts the caret after the path, and says so when a folder is dropped", async () => {
    const user = userEvent.setup();
    await show();
    await user.type(box(), "Look now");
    const field = box() as HTMLTextAreaElement;
    field.setSelectionRange(4, 4);

    const bar = field.closest(".ag-bar") as HTMLElement;
    fireEvent.drop(bar, { dataTransfer: transfer([shot]) });
    await waitFor(() => expect(field).toHaveValue("Look /data/drops/1/shot.png  now"));
    expect(field.selectionStart).toBe("Look /data/drops/1/shot.png ".length);
    expect(field).toHaveFocus();

    const folder = new File([], "src");
    fireEvent.drop(bar, {
      dataTransfer: {
        ...transfer([folder]),
        items: [{ kind: "file", webkitGetAsEntry: () => ({ isDirectory: true }) }],
      },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("A folder cannot be added");
  });

  it("waits with Enter for a file that is still being added", async () => {
    const user = userEvent.setup();
    let added: () => void = () => {};
    drops.gate = new Promise<void>((resolve) => {
      added = resolve;
    });
    await show();
    await user.type(box(), "Look at");
    fireEvent.drop(box().closest(".ag-bar") as HTMLElement, { dataTransfer: transfer([shot]) });
    expect(screen.getByRole("status")).toHaveTextContent("Adding file…");

    await user.keyboard("{Enter}");
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);
    expect(screen.getByRole("status")).toHaveTextContent("Adding file, then sending…");

    await act(async () => added());
    await waitFor(() => expect(calls("POST", "/api/agents/chats")).toHaveLength(1));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({
      body: { prompt: "Look at /data/drops/1/shot.png" },
    });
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

describe("pictures in a message", () => {
  const transfer = (files: File[]) => ({
    files,
    types: ["Files"],
    items: [],
    getData: () => "",
  });
  const picture = (name: string) => new File(["png"], name, { type: "image/png" });
  const bar = () => box().closest(".ag-bar") as HTMLElement;
  const add = async (...files: File[]) => {
    fireEvent.drop(bar(), { dataTransfer: transfer(files) });
    await act(async () => {});
  };
  const sent = (path: string) =>
    calls("POST", path).map(([, options]) => (options as { body: unknown }).body);
  const inBar = () =>
    within(bar())
      .queryAllByRole("button", { name: /^Remove picture/ })
      .map((button) => button.getAttribute("aria-label")?.slice("Remove picture: ".length));
  const kept = (name: string) => ({ path: `/data/drops/1/${name}`, name });
  /** The tab's chat, with its last message sent with a picture. */
  const looked = (overrides: Partial<ChatSession> = {}, ...more: ChatItem[]) => {
    hold({
      session: chat({ status: "done", ...overrides }),
      items: [
        {
          id: "u1",
          at_ms: 1,
          type: "user",
          text: "What is this?",
          images: [{ ...kept("old.png"), media_type: "image/png", width: 4, height: 3 }],
        },
        ...more,
      ],
    });
  };

  beforeEach(() => {
    daemon.providers = [{ ...claude, images: true }, codex, gemini];
    // What a picture looks like is not looked at here (Pictures.test.tsx).
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("shows a dropped picture over the text and sends it as one", async () => {
    const user = userEvent.setup();
    await show();
    await user.type(box(), "What is this?");
    await add(picture("a.png"), picture("b.png"), new File(["x"], "notes.txt"));
    // Only the file that is no picture goes in as a path.
    expect(box()).toHaveValue("What is this? /data/drops/1/notes.txt ");
    expect(inBar()).toEqual(["a.png", "b.png"]);
    await user.click(screen.getByRole("button", { name: "Remove picture: a.png" }));
    expect(inBar()).toEqual(["b.png"]);

    await user.keyboard("{Enter}");
    expect(sent("/api/agents/chats")).toMatchObject([
      { prompt: "What is this? /data/drops/1/notes.txt", images: [kept("b.png")] },
    ]);
    expect(inBar()).toEqual([]);
  });

  it("sends pictures alone, picked with the button", async () => {
    looked();
    const user = userEvent.setup();
    await show();
    const send = screen.getByRole("button", { name: "Send" });
    expect(send).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add files" })).toBeEnabled();
    await user.upload(screen.getByLabelText("Files to add"), picture("a.png"));
    await waitFor(() => expect(inBar()).toEqual(["a.png"]));
    await user.click(send);
    expect(sent("/api/agents/chats/c1/messages")).toEqual([{ text: "", images: [kept("a.png")] }]);
  });

  it("keeps them with a queued message, also while it is changed", async () => {
    looked({ status: "working" });
    const user = userEvent.setup();
    await show();
    await add(picture("a.png"));
    await user.keyboard("{Enter}");
    expect(inBar()).toEqual([]);
    const edit = screen.getByRole("button", { name: "Edit queued message: 1 picture" });

    // Something else is being written when it is changed.
    await user.type(box(), "Later");
    await add(picture("later.png"));
    await user.click(edit);
    expect(inBar()).toEqual(["a.png"]);
    await user.type(box(), "And this?");
    await add(picture("b.png"));
    await user.keyboard("{Enter}");
    expect(box()).toHaveValue("Later");
    expect(inBar()).toEqual(["later.png"]);
    const key = draftKey(onlyTab().id, WT);
    expect(useDrafts.getState().drafts[key]?.queue).toMatchObject([
      { text: "And this?", images: [kept("a.png"), kept("b.png")] },
    ]);
    // A reload finds all of it.
    expect(localStorage.getItem("agents.drafts")).toContain("later.png");
  });

  it("puts them back with a message that could not be sent", async () => {
    looked();
    const user = userEvent.setup();
    await show();
    await user.type(box(), "And this?");
    await add(picture("a.png"));
    api.mockImplementationOnce(async () => {
      throw new DaemonError(400, "invalid", "a.png is damaged");
    });
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("a.png is damaged");
    expect(box()).toHaveValue("And this?");
    expect(inBar()).toEqual(["a.png"]);
  });

  it("sends them again with Retry, and brings them back with Up", async () => {
    looked(
      {},
      {
        id: "r1",
        at_ms: 1,
        type: "result",
        ok: false,
        interrupted: false,
        error: "Overloaded",
        duration_ms: 1,
      },
    );
    const user = userEvent.setup();
    await show();
    await add(picture("mine.png"));
    await user.click(box());
    await user.keyboard("{ArrowUp}");
    expect(box()).toHaveValue("What is this?");
    expect(inBar()).toEqual(["old.png"]);
    await user.keyboard("{ArrowDown}");
    expect(box()).toHaveValue("");
    expect(inBar()).toEqual(["mine.png"]);

    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(sent("/api/agents/chats/c1/messages")).toEqual([
      { text: "What is this?", images: [kept("old.png")] },
    ]);
  });

  it("refuses more than a message can have", async () => {
    await show();
    await add(...Array.from({ length: 20 }, (_, at) => picture(`${at}.png`)));
    await waitFor(() => expect(inBar()).toHaveLength(20));
    await add(picture("more.png"));
    expect(await screen.findByRole("alert")).toHaveTextContent("at most 20 pictures");
    expect(inBar()).toHaveLength(20);
  });

  it("says so when the harness cannot be sent pictures, and gives it the path", async () => {
    daemon.providers = [claude, codex, gemini];
    const user = userEvent.setup();
    await show();
    await add(picture("a.png"));
    await waitFor(() => expect(box()).toHaveValue("/data/drops/1/a.png "));
    expect(inBar()).toEqual([]);
    expect(screen.getByText(/Claude Code cannot be sent pictures here/)).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(sent("/api/agents/chats")).toMatchObject([{ prompt: "/data/drops/1/a.png" }]);
    expect(sent("/api/agents/chats")[0]).not.toHaveProperty("images");
    expect(screen.queryByText(/cannot be sent pictures/)).toBeNull();
  });

  /** The models of the harness: one that sees, one that does not. */
  const oneBlind = () => {
    const both = [
      { id: "sees", name: "Sees", description: null },
      { id: "reads", name: "Reads", description: null, text_only: true },
    ];
    daemon.models = [
      { provider: "claude", name: "Claude Code", chat: true, default_label: null, models: both },
    ];
  };

  it("keeps a picture in the bar while the model takes none, and says so", async () => {
    oneBlind();
    const user = userEvent.setup();
    hold({
      session: chat({ status: "done", model: "reads", requested_model: "reads" }),
      items: [],
    });
    await show();
    await user.type(box(), "What is this?");
    await add(picture("a.png"));
    const why = "Reads takes no pictures. Choose another model, or remove them.";
    expect(await screen.findByText(why)).toBeInTheDocument();
    await user.keyboard("{Enter}");
    expect(sent("/api/agents/chats/c1/messages")).toEqual([]);
    expect(box()).toHaveValue("What is this?");
    expect(inBar()).toEqual(["a.png"]);
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    // With another model it goes, picture and all.
    act(() =>
      emit("session", chat({ status: "done", model: "sees", requested_model: "sees", seq: 2 })),
    );
    expect(screen.queryByText(why)).toBeNull();
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(sent("/api/agents/chats/c1/messages")).toMatchObject([
      { text: "What is this?", images: [kept("a.png")] },
    ]);
  });

  it("puts a queued picture back when its model has become one that takes none", async () => {
    oneBlind();
    const user = userEvent.setup();
    hold({
      session: chat({ status: "working", model: "sees", requested_model: "sees" }),
      items: [],
    });
    await show();
    await user.type(box(), "What is this?");
    await add(picture("a.png"));
    await user.click(box());
    await user.keyboard("{Enter}");
    expect(inBar()).toEqual([]);
    const turnOver = { status: "done", model: "reads", requested_model: "reads", seq: 2 } as const;
    act(() => emit("session", chat(turnOver)));
    expect(await screen.findByRole("alert")).toHaveTextContent("Reads takes no pictures.");
    expect(sent("/api/agents/chats/c1/messages")).toEqual([]);
    // It waits there, picture and all, and can be changed.
    await user.click(screen.getByRole("button", { name: /^Edit queued message: What is this/ }));
    expect(inBar()).toEqual(["a.png"]);
    expect(box()).toHaveValue("What is this?");
  });

  it("sends the text once the picture is out", async () => {
    oneBlind();
    const user = userEvent.setup();
    // No model was asked for: it is the one the chat says it is on.
    hold({ session: chat({ status: "done", model: "reads", requested_model: null }), items: [] });
    await show();
    await user.type(box(), "Hello");
    await add(picture("a.png"));
    expect(await screen.findByText(/^Reads takes no pictures/)).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Remove picture: a.png" }));
    expect(screen.queryByText(/takes no pictures/)).toBeNull();
    await user.type(box(), "{Enter}");
    expect(sent("/api/agents/chats/c1/messages")).toMatchObject([{ text: "Hello" }]);
  });
});

describe("the chat history", () => {
  const MIN = 60_000;
  const first = said("i1", "Fix the redirect.");
  /** The chat on the tab, and two more of the workspace; one of another workspace. */
  const three = () => {
    const now = Date.now();
    hold(
      {
        session: chat({ status: "idle", title: "Fix the redirect", updated_at_ms: now - 2 * MIN }),
        items: [first],
      },
      {
        session: chat({
          id: "c2",
          status: "done",
          running: false,
          resumable: true,
          title: "Add the login page",
          updated_at_ms: now - 5 * MIN,
        }),
        items: [said("j1", "Add a login page.")],
      },
      {
        session: chat({
          id: "c3",
          status: "working",
          title: "Write the tests",
          updated_at_ms: now,
        }),
        items: [said("k1", "Write the tests.")],
      },
      {
        session: chat({ id: "other", worktree: WT2, title: "Elsewhere", updated_at_ms: now }),
        items: [],
      },
    );
    workspace().updateTab(onlyTab().id, { ref: "c1" });
  };
  const ready = async () => {
    await show();
    await screen.findByText("Fix the redirect.");
  };
  const list = () => screen.getByRole("dialog", { name: "Chat history" });
  const filter = () => within(list()).getByRole("combobox", { name: "Filter chats by title" });
  const titles = () =>
    within(list())
      .getAllByRole("option")
      .map((option) => option.querySelector(".ag-history-title")?.textContent);
  const asked = () => useOverlays.getState().confirm;
  const answer = async (sure: boolean) => {
    await act(async () => settleConfirm(sure));
    await act(async () => {});
  };

  beforeEach(() => {
    settleConfirm(false);
  });

  it("lists the workspace's chats on /resume, newest first, with what each is doing", async () => {
    const user = userEvent.setup();
    three();
    await ready();

    await user.type(box(), "/resume{Enter}");

    expect(titles()).toEqual(["Write the tests", "Fix the redirect", "Add the login page"]);
    expect(box()).toHaveValue("");
    expect(filter()).toHaveFocus();
    const rows = within(list()).getAllByRole("option");
    expect(rows[0]).toHaveTextContent("Working");
    expect(rows[0]).toHaveTextContent("Claude Code");
    expect(rows[0]).toHaveTextContent("now");
    // The chat on this tab is marked, and has nothing to say of itself.
    expect(rows[1]).toHaveAttribute("aria-current", "true");
    expect(rows[1]).toHaveTextContent("This tab");
    expect(rows[1]).toHaveTextContent("2m ago");
    expect(rows[2]).toHaveTextContent("Ended");
    expect(rows[2]).toHaveTextContent("5m ago");
    expect(rows[2]).not.toHaveAttribute("aria-current");
  });

  it("lists a chat that moved into another worktree there only, ended, and continues it there", async () => {
    const user = userEvent.setup();
    three();
    // Started in main, moved into feat/login, which it made; its tab was closed, so it ended.
    hold({
      session: chat({
        id: "moved",
        worktree: WT,
        home: WT2,
        spawned: [WT2],
        status: "done",
        running: false,
        resumable: true,
        title: "Moved away",
        updated_at_ms: Date.now() - MIN,
      }),
      items: [said("m1", "Work on the login.")],
    });
    await ready();

    await user.type(box(), "/resume{Enter}");
    expect(titles()).not.toContain("Moved away");
    await user.keyboard("{Escape}");

    act(() => workspace().selectWorkspace(WT2));
    await act(async () => {});
    await user.type(box(), "/resume{Enter}");
    expect(titles()).toEqual(["Elsewhere", "Moved away"]);
    await user.click(within(list()).getByRole("option", { name: /Moved away/ }));

    expect(onlyTab().ref).toBe("moved");
    await screen.findByText("Work on the login.");
    // Its next message continues it: the daemon starts its agent again, in its home.
    await user.type(box(), "And the sign-up page{Enter}");
    await waitFor(() => expect(calls("POST", "/api/agents/chats/moved/messages")).toHaveLength(1));
  });

  it("opens the chat picked with the keys in this tab, and stops the idle agent it leaves", async () => {
    const user = userEvent.setup();
    three();
    await ready();

    await user.type(box(), "/history{Enter}");
    expect(within(list()).getByRole("option", { selected: true })).toHaveTextContent(
      "Write the tests",
    );
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(filter()).toHaveAttribute(
      "aria-activedescendant",
      within(list()).getByRole("option", { selected: true }).id,
    );
    await user.keyboard("{Enter}");

    expect(onlyTab().ref).toBe("c2");
    expect(screen.queryByRole("dialog", { name: "Chat history" })).toBeNull();
    await screen.findByText("Add a login page.");
    expect(screen.queryByText("Fix the redirect.")).toBeNull();
    expect(box()).toHaveFocus();
    expect(calls("POST", "/api/agents/chats/c1/stop")).toHaveLength(1);

    // Its next message goes to that chat: the daemon starts its agent again.
    await user.type(box(), "And a sign-up page{Enter}");
    await waitFor(() => expect(calls("POST", "/api/agents/chats/c2/messages")).toHaveLength(1));
  });

  it("leaves an agent in the middle of a turn to finish it, and holds what was queued for it", async () => {
    const user = userEvent.setup();
    three();
    hold({
      session: chat({ status: "working", title: "Fix the redirect", updated_at_ms: 5 }),
      items: [first],
    });
    await ready();
    await user.type(box(), "Then the tests{Enter}");
    expect(document.querySelectorAll(".ag-queued-text")).toHaveLength(1);

    await user.type(box(), "/chats{Enter}");
    await user.click(within(list()).getByRole("option", { name: /Add the login page/ }));

    expect(onlyTab().ref).toBe("c2");
    expect(calls("POST", "/api/agents/chats/c1/stop")).toHaveLength(0);
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(0);
    await screen.findByText("Add a login page.");
    // Written for the chat it left: it is not sent into this one by itself.
    expect(screen.getByRole("group", { name: "Queue paused" })).toBeInTheDocument();
    expect(calls("POST", "/api/agents/chats/c2/messages")).toHaveLength(0);
  });

  it("narrows by title as it is typed, and closes on Escape", async () => {
    const user = userEvent.setup();
    three();
    await ready();

    // What follows the command is what the filter starts with.
    await user.type(box(), "/resume LOGIN{Enter}");
    expect(filter()).toHaveValue("LOGIN");
    expect(titles()).toEqual(["Add the login page"]);

    await user.clear(filter());
    await user.type(filter(), "te");
    expect(titles()).toEqual(["Write the tests"]);
    await user.type(filter(), "zz");
    expect(within(list()).queryAllByRole("option")).toHaveLength(0);
    expect(within(list()).getByRole("status")).toHaveTextContent("No chat has that in its title");

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Chat history" })).toBeNull();
    expect(box()).toHaveFocus();
    expect(onlyTab().ref).toBe("c1");

    // A press anywhere else closes it too.
    await user.type(box(), "/resume{Enter}");
    await user.click(screen.getByRole("log", { name: "Chat" }));
    expect(screen.queryByRole("dialog", { name: "Chat history" })).toBeNull();
  });

  it("brings the tab that already shows a chat to the front instead of showing it twice", async () => {
    const user = userEvent.setup();
    three();
    await ready();
    act(() => newAgentTab());
    const [mine, other] = workspace().panes.flatMap((pane) => pane.tabs);
    if (!mine || !other) throw new Error("no tabs");
    act(() => {
      workspace().updateTab(other.id, { ref: "c2" });
      workspace().activateTab(workspace().panes[0]?.id ?? "", mine.id);
    });
    await act(async () => {});
    const view = within(screen.getByTestId(`view-${mine.id}`));

    await user.type(view.getByRole("textbox", { name: "Message" }), "/resume{Enter}");
    const row = within(list()).getByRole("option", { name: /Add the login page/ });
    expect(row).toHaveTextContent("In another tab");
    await user.click(row);

    expect(workspace().panes[0]?.active).toBe(other.id);
    const tabs = workspace().panes.flatMap((pane) => pane.tabs);
    expect(tabs.map((tab) => tab.ref)).toEqual(["c1", "c2"]);
    expect(calls("POST", "/api/agents/chats/c1/stop")).toHaveLength(0);
  });

  it("shows only its own chats in a workspace with no worktree yet", async () => {
    const user = userEvent.setup();
    three();
    await show();
    act(() => {
      workspace().newDraft();
    });
    await act(async () => {});

    await user.type(box(), "/resume{Enter}");
    expect(within(list()).queryAllByRole("option")).toHaveLength(0);
    expect(within(list()).getByRole("status")).toHaveTextContent("No chats in this workspace yet");
  });

  it("deletes a chat after asking, and says so first when it is in the middle of a turn", async () => {
    const user = userEvent.setup();
    three();
    await ready();
    await user.type(box(), "/resume{Enter}");

    await user.click(within(list()).getByRole("button", { name: "Delete Add the login page" }));
    expect(asked()).toMatchObject({
      title: 'Delete "Add the login page"?',
      confirmLabel: "Delete",
      danger: true,
    });
    expect(asked()?.body).not.toMatch(/turn/);
    // Not sure after all: nothing is removed.
    await answer(false);
    expect(calls("DELETE", "/api/agents/chats/c2")).toHaveLength(0);
    expect(titles()).toContain("Add the login page");

    await user.click(within(list()).getByRole("button", { name: "Delete Add the login page" }));
    await answer(true);
    expect(calls("DELETE", "/api/agents/chats/c2")).toHaveLength(1);
    expect(titles()).toEqual(["Write the tests", "Fix the redirect"]);
    expect(filter()).toHaveFocus();
    expect(onlyTab().ref).toBe("c1");

    await user.click(within(list()).getByRole("button", { name: "Delete Write the tests" }));
    expect(asked()?.body).toMatch(/in the middle of a turn and is stopped/);
    expect(asked()?.confirmLabel).toBe("Stop and delete");
    await answer(true);
    expect(titles()).toEqual(["Fix the redirect"]);
  });

  it("leaves the tab an empty chat when its own chat is deleted", async () => {
    const user = userEvent.setup();
    three();
    await ready();
    await user.type(box(), "/resume{Enter}");

    await user.click(within(list()).getByRole("button", { name: "Delete Fix the redirect" }));
    await answer(true);
    emit("removed", { id: "c1" });

    expect(calls("DELETE", "/api/agents/chats/c1")).toHaveLength(1);
    // Not the workspace's next chat in its place: an empty one, as after /clear.
    expect(onlyTab().ref).toBeUndefined();
    expect(screen.queryByText("Fix the redirect.")).toBeNull();
    expect(titles()).toEqual(["Write the tests", "Add the login page"]);
  });

  it("keeps a chat that cannot be deleted, and says why", async () => {
    const user = userEvent.setup();
    three();
    daemon.removeError = "the disk is full";
    await ready();
    await user.type(box(), "/resume{Enter}");

    await user.click(within(list()).getByRole("button", { name: "Delete Fix the redirect" }));
    await answer(true);

    expect(screen.getByRole("alert")).toHaveTextContent("the disk is full");
    expect(onlyTab().ref).toBe("c1");
    expect(titles()).toHaveLength(3);
    expect(screen.getByText("Fix the redirect.")).toBeInTheDocument();
  });

  it("renames a chat from its row", async () => {
    const user = userEvent.setup();
    three();
    await ready();
    await user.type(box(), "/resume{Enter}");

    await user.click(within(list()).getByRole("button", { name: "Rename Add the login page" }));
    const name = within(list()).getByRole("textbox", { name: "New title for Add the login page" });
    expect(name).toHaveValue("Add the login page");
    // Escape gives the title up, not the list.
    await user.keyboard("{Escape}");
    expect(list()).toBeInTheDocument();
    expect(calls("POST", "/api/agents/chats/c2/title")).toHaveLength(0);

    await user.click(within(list()).getByRole("button", { name: "Rename Add the login page" }));
    await user.clear(
      within(list()).getByRole("textbox", { name: "New title for Add the login page" }),
    );
    await user.keyboard("  Login   page {Enter}");

    await waitFor(() => expect(calls("POST", "/api/agents/chats/c2/title")).toHaveLength(1));
    expect(calls("POST", "/api/agents/chats/c2/title")[0]?.[1]).toMatchObject({
      body: { title: "Login page" },
    });
    await waitFor(() => expect(titles()).toContain("Login page"));
    expect(filter()).toHaveFocus();
  });

  it("is a command too, and so is renaming", async () => {
    three();
    const tab = onlyTab();
    render(<View tab={tab} paneId={workspace().panes[0]?.id ?? ""} visible focused />);
    await screen.findByText("Fix the redirect.");

    // A command runs a moment after it is asked for.
    expect(runCommand("agents.history")).toBe(true);
    await screen.findByRole("dialog", { name: "Chat history" });
    expect(titles()).toHaveLength(3);
    await userEvent.keyboard("{Escape}");

    expect(runCommand("agents.rename")).toBe(true);
    await waitFor(() => expect(box()).toHaveValue("/rename Fix the redirect"));
  });
});

describe("a chat's title", () => {
  const first = said("i1", "Fix the redirect.");
  const bind = (session: ChatSession) => {
    hold({ session, items: [first] });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
  };
  const ready = async () => {
    await show();
    await screen.findByText("Fix the redirect.");
  };
  const renames = () => calls("POST", "/api/agents/chats/c1/title");

  it("is on the tab after the model, and in full when pointed at", async () => {
    bind(chat({ status: "idle", title: "Fix the redirect" }));
    await ready();
    const tab = screen.getByTestId(`view-${onlyTab().id}`);
    expect(tab.querySelector(".ag-tab-model")).toHaveTextContent("Default");
    expect(tab.querySelector(".ag-tab-chat")).toHaveTextContent("Fix the redirect");
    expect(tab.querySelector(".ag-tab-model")).toHaveAttribute(
      "title",
      "Claude Code: Fix the redirect\nModel: Default",
    );
    // The model menu's button is still the tab's.
    expect(screen.getByRole("button", { name: "Change model" })).toBeInTheDocument();

    // Renamed anywhere: the tab says so.
    emit("session", chat({ status: "idle", title: "Redirects", seq: 2 }));
    expect(tab.querySelector(".ag-tab-chat")).toHaveTextContent("Redirects");
  });

  it("is not said when it only repeats the harness, or there is no chat", async () => {
    bind(chat({ status: "idle", title: "Claude Code" }));
    await ready();
    expect(document.querySelector(".ag-tab-chat")).toBeNull();
    expect(document.querySelector(".ag-tab-model")).toHaveAttribute(
      "title",
      "Claude Code\nModel: Default",
    );
  });

  it("comes after the mark, the model it reports and the arrow, which are together", async () => {
    // Asked for Opus; the agent says that it runs another.
    bind(
      chat({
        status: "idle",
        title: "Fix the redirect",
        running: true,
        requested_model: "opus",
        model: "claude-sonnet-5-5",
      }),
    );
    await ready();
    const tab = screen.getByTestId(`view-${onlyTab().id}`);
    const arrow = screen.getByRole("button", { name: "Change model" });
    expect(arrow.previousElementSibling).toHaveClass("ag-tab-model");
    expect(arrow.previousElementSibling).toHaveTextContent("Sonnet 5.5");
    expect(arrow.previousElementSibling?.previousElementSibling).toHaveClass("ag-tab-mark");
    expect(arrow.nextElementSibling).toBe(tab.querySelector(".ag-tab-chat"));
    // The selector on the text bar says the same.
    expect(selector("Claude Code, Sonnet 5.5")).toHaveTextContent("Claude CodeSonnet 5.5");
  });

  it("changes with /rename, which starts from the title in use when none is given", async () => {
    const user = userEvent.setup();
    bind(chat({ status: "idle", title: "Fix the redirect" }));
    await ready();

    // Enter on the command's row writes it with the title, to be changed.
    await user.type(box(), "/rena{Enter}");
    expect(box()).toHaveValue("/rename Fix the redirect");
    expect(renames()).toHaveLength(0);

    await user.clear(box());
    await user.type(box(), "/rename   Redirect   after login {Enter}");
    await waitFor(() => expect(renames()).toHaveLength(1));
    expect(renames()[0]?.[1]).toMatchObject({ body: { title: "Redirect after login" } });
    expect(box()).toHaveValue("");
    expect(calls("POST", "/api/agents/chats/c1/messages")).toHaveLength(0);
    await waitFor(() =>
      expect(document.querySelector(".ag-tab-chat")).toHaveTextContent("Redirect after login"),
    );

    // Too long for the daemon: said here, and nothing is sent.
    await user.type(box(), `/rename ${"x".repeat(121)}{Enter}`);
    expect(screen.getByRole("alert")).toHaveTextContent("at most 120 characters");
    expect(renames()).toHaveLength(1);
  });

  it("cannot be given before there is a chat", async () => {
    const user = userEvent.setup();
    await show();
    await user.type(box(), "/rename Something{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent("There is no chat to rename yet.");
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);
  });
});

describe("retry", () => {
  const first = said("i1", "Fix the redirect.");
  const ended = (more: Partial<Extract<ChatItem, { type: "result" }>> = {}): ChatItem => ({
    id: "r1",
    at_ms: 2,
    type: "result",
    ok: false,
    interrupted: false,
    error: "The provider is overloaded.",
    duration_ms: 10,
    ...more,
  });
  const bind = (session: ChatSession, items: ChatItem[]) => {
    hold({ session, items });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
  };
  const ready = async () => {
    await show();
    await screen.findByText("Fix the redirect.");
  };
  const messages = () => calls("POST", "/api/agents/chats/c1/messages");
  const retry = () => screen.queryByRole("button", { name: "Retry" });

  it("sends the last message again when the turn failed, without touching what is typed", async () => {
    const user = userEvent.setup();
    bind(chat({ status: "failed", seq: 5 }), [first, ended()]);
    await ready();
    await user.type(box(), "half a thought");

    await user.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]?.[1]).toMatchObject({ body: { text: "Fix the redirect." } });
    expect(box()).toHaveValue("half a thought");
    // The turn runs again: nothing to retry meanwhile.
    emit("item", { session_id: "c1", seq: 6, item: said("u-next", "Fix the redirect.") });
    emit("session", chat({ status: "working", seq: 7 }));
    expect(retry()).toBeNull();
  });

  it("is offered after Stop, and for a chat whose agent died in its turn", async () => {
    const user = userEvent.setup();
    bind(chat({ status: "failed", running: false, resumable: true, seq: 5 }), [
      first,
      ended({ interrupted: true, error: null }),
      { id: "e1", at_ms: 3, type: "error", message: "Claude Code stopped unexpectedly." },
    ]);
    await ready();

    // On the last row only.
    expect(screen.getAllByRole("button", { name: "Retry" })).toHaveLength(1);
    expect(screen.getByRole("alert")).toContainElement(retry());
    await user.click(screen.getByRole("button", { name: "Retry" }));
    // The daemon starts the agent again on the same chat.
    await waitFor(() => expect(messages()).toHaveLength(1));
    expect(onlyTab().ref).toBe("c1");
  });

  it("is not offered on a turn that ended well, an older turn, or one that runs", async () => {
    bind(chat({ status: "working", seq: 9 }), [
      first,
      ended({ interrupted: true, error: null }),
      said("i2", "Try another way."),
    ]);
    await ready();
    expect(screen.getByText("Stopped")).toBeInTheDocument();
    expect(retry()).toBeNull();

    emit("item", {
      session_id: "c1",
      seq: 10,
      item: ended({ id: "r2", ok: true, error: null }),
    });
    emit("session", chat({ status: "done", seq: 11 }));
    expect(screen.getByText("Done")).toBeInTheDocument();
    expect(retry()).toBeNull();
  });
});

describe("an agent tab in a workspace of several worktrees", () => {
  it("starts its chat in the tab's own worktree, not the workspace's current one", async () => {
    const user = userEvent.setup();
    workspace().syncDaemon([GROUPED], []);
    workspace().openRepo("r1");
    act(() => workspace().selectWorkspace("ws_a"));
    // "New agent in worktree…" gave the tab the swarm worktree; auth-rework stays current.
    act(() => workspace().updateTab(onlyTab().id, { wt: SWARM_PATH }));
    await show();

    await user.type(box(), "Split the swarm{Enter}");
    await waitFor(() => expect(onlyTab().ref).toBe("new1"));
    expect(calls("POST", "/api/agents/chats")[0]?.[1]).toMatchObject({
      body: { provider: "claude", worktree: SWARM_PATH, prompt: "Split the swarm" },
    });
    expect(workspace().workspaces.find((each) => each.id === "ws_a")?.path).toBe(AUTH_PATH);
  });
});

describe("a queue whose agent holds messages", () => {
  const first = said("i1", "Fix the redirect.");
  const working = (more: Partial<ChatSession> = {}) =>
    chat({ status: "working", seq: 5, holds: true, ...more });
  type Options = { method?: string; body?: { text?: string; queue_id?: string } };
  /** The daemon refuses a message sent into the turn. */
  let refuses = false;

  beforeEach(() => {
    refuses = false;
    hold({ session: working(), items: [first] });
    workspace().updateTab(onlyTab().id, { ref: "c1" });
    api.mockImplementation(async (path: string, options?: Options) => {
      if (path === "/api/agents/chats/c1/messages" && options?.body?.queue_id) {
        if (refuses) throw new DaemonError(400, "invalid", "the agent is still working");
        // The agent works and holds it: no item yet.
        return null;
      }
      if (path.startsWith("/api/agents/chats/c1/queue/")) return undefined;
      return route(path, options);
    });
  });

  const messages = () =>
    calls("POST", "/api/agents/chats/c1/messages").map(
      ([, options]) => (options as Options).body ?? {},
    );
  const takenBack = () =>
    api.mock.calls
      .filter(
        ([path, options]) =>
          String(path).startsWith("/api/agents/chats/c1/queue/") &&
          (options as Options | undefined)?.method === "DELETE",
      )
      .map(([path]) => String(path).split("/").pop());
  const queued = () =>
    [...document.querySelectorAll(".ag-queued-text")].map((row) => row.textContent);
  const ready = async () => {
    await show();
    await screen.findByText("Fix the redirect.");
  };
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
    emit("session", chat({ status: "idle", seq: seq + 1, holds: true }));
  };

  it("gives the agent a queued message while it works, and the row goes when the agent reads it", async () => {
    const user = userEvent.setup();
    await ready();
    await user.type(box(), "Later{Enter}");
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    expect(messages()[0]).toMatchObject({ text: "Later", queue_id: expect.any(String) });
    // Not read yet: it is still a queued row, which can be changed.
    expect(queued()).toEqual(["Later"]);

    const id = messages()[0]?.queue_id;
    emit("item", {
      session_id: "c1",
      seq: 6,
      item: { ...said("i6", "Later"), queue_id: id },
    });
    await vi.waitFor(() => expect(queued()).toEqual([]));
    // The turn that read it ends: it is not sent again.
    ends(7);
    await act(async () => {});
    expect(messages()).toHaveLength(1);
  });

  it("gives the agent the queue in order", async () => {
    const user = userEvent.setup();
    await ready();
    await user.type(box(), "One{Enter}");
    await user.type(box(), "Two{Enter}");
    await vi.waitFor(() => expect(messages()).toHaveLength(2));
    expect(messages().map((message) => message.text)).toEqual(["One", "Two"]);
    expect(queued()).toEqual(["One", "Two"]);
  });

  it("takes a message back from the agent when it is removed", async () => {
    const user = userEvent.setup();
    await ready();
    await user.type(box(), "Later{Enter}");
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: /Remove queued message/ }));
    expect(takenBack()).toEqual([messages()[0]?.queue_id]);
    expect(queued()).toEqual([]);
    ends(6);
    await act(async () => {});
    expect(messages()).toHaveLength(1);
  });

  it("takes a message back to change it, and gives the agent the change once it is saved", async () => {
    const user = userEvent.setup();
    await ready();
    await user.type(box(), "Later{Enter}");
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    const id = messages()[0]?.queue_id;

    await user.type(box(), "{ArrowUp}");
    expect(box()).toHaveValue("Later");
    expect(takenBack()).toEqual([id]);
    // While it is being changed the agent is not given it.
    await act(async () => {});
    expect(messages()).toHaveLength(1);

    await user.type(box(), " on{Enter}");
    await vi.waitFor(() => expect(messages()).toHaveLength(2));
    expect(messages()[1]).toEqual({ text: "Later on", queue_id: id });
  });

  it("takes the queue back on Stop, and sends nothing until Send", async () => {
    const user = userEvent.setup();
    await ready();
    await user.type(box(), "Later{Enter}");
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    await user.click(screen.getByRole("button", { name: "Stop" }));
    await vi.waitFor(() => expect(takenBack()).toEqual([messages()[0]?.queue_id]));
    ends(6, true);
    await act(async () => {});
    expect(messages()).toHaveLength(1);
    expect(queued()).toEqual(["Later"]);
    expect(screen.queryByRole("group", { name: "Queue paused" })).not.toBeNull();
  });

  it("sends what the agent did not read when the turn ends, as the same message", async () => {
    const user = userEvent.setup();
    await ready();
    await user.type(box(), "Later{Enter}");
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    // The daemon restarted, say: no item came for it.
    ends(6);
    await vi.waitFor(() => expect(messages()).toHaveLength(2));
    expect(messages()[1]).toEqual(messages()[0]);
  });

  it("leaves the queue for the turn's end when the daemon refuses a message", async () => {
    const user = userEvent.setup();
    refuses = true;
    await ready();
    await user.type(box(), "One{Enter}");
    await vi.waitFor(() => expect(messages()).toHaveLength(1));
    await user.type(box(), "Two{Enter}");
    await act(async () => {});
    // Not tried again in this turn.
    expect(messages()).toHaveLength(1);
    expect(queued()).toEqual(["One", "Two"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the queue until the turn ends in a chat that does not hold messages", async () => {
    hold({ session: working({ holds: false }), items: [first] });
    const user = userEvent.setup();
    await ready();
    await user.type(box(), "Later{Enter}");
    await act(async () => {});
    expect(messages()).toHaveLength(0);
    expect(queued()).toEqual(["Later"]);
  });
});
