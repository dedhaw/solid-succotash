/**
 * Shell commands from the text bar (`!git status`), and their rows. And going
 * on after a usage limit, switched from there.
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import type { DaemonEvent } from "../../lib/events";
import { resetAgentData } from "./agentData";
import type { ChatItem, ChatSession, ChatTranscript, ShellItem } from "./chat";
import { draftKey, draftOf, editDraft, queuedMessage, resetDrafts } from "./drafts";
import tabKind from "./tab";
import { fenced } from "./textBar";
import type { Provider } from "./types";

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
vi.mock("../statusline/StatusPills", () => ({ StatusPills: () => null }));

const { DaemonError } = await import("../../lib/daemon");
const { View } = tabKind;

const WT = "/code/app";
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

const chat = (more: Partial<ChatSession> = {}): ChatSession => ({
  id: "c1",
  provider: "claude",
  worktree: WT,
  title: "Fix it",
  status: "done",
  running: true,
  model: null,
  cost_usd: null,
  pending: [],
  subagents: [],
  started_at_ms: 1,
  updated_at_ms: 1,
  seq: 1,
  ...more,
});
const said = (id: string, text: string): ChatItem => ({ id, at_ms: 1, type: "user", text });
const ran = (more: Partial<ShellItem> = {}): ShellItem => ({
  id: "i9",
  at_ms: 1,
  type: "shell",
  command: "git status",
  cwd: WT,
  status: "done",
  exit_code: 0,
  output: "nothing to commit",
  ...more,
});

let chats: Map<string, ChatTranscript>;
/** Running a command fails with this. */
let refusal: InstanceType<typeof DaemonError> | null;

const posts = (path: string) =>
  api.mock.calls
    .filter(([called, options]) => called === path && options?.method === "POST")
    .map(([, options]) => options.body);

beforeEach(() => {
  handlers.clear();
  localStorage.clear();
  chats = new Map();
  refusal = null;
  api.mockReset();
  api.mockImplementation(
    async (path: string, options: { method?: string; body?: { prompt?: string } } = {}) => {
      if (path === "/api/agents/providers") return [claude];
      if (path === "/api/agents/chats" && options.method === "POST") {
        const session = chat({ id: `new${chats.size + 1}`, status: "idle" });
        chats.set(session.id, { session, items: [] });
        return session;
      }
      if (path === "/api/agents/chats") return [...chats.values()].map((each) => each.session);
      const [, id = "", rest] = /^\/api\/agents\/chats\/([^/]+)(\/.*)?$/.exec(path) ?? [];
      if (rest === "/shell" && refusal) throw refusal;
      if (rest === "/messages") return said("i20", "sent");
      if (rest === "/continue-at-reset") {
        if (refusal) throw refusal;
        const { on } = options.body as { on: boolean };
        const seq = (chats.get("c1")?.session.seq ?? 0) + 1;
        const session = { ...chat({ seq }), ...(on ? { continue_at_reset: true } : {}) };
        chats.set("c1", { session, items: [] });
        const event = { topic: "agent_chat", kind: "session", payload: session, ts_ms: 1 };
        for (const handler of [...handlers]) handler(event as DaemonEvent);
        return session;
      }
      if (rest === "/fork") return chats.get("c2")?.session;
      if (id && !rest) return chats.get(id);
      if (path === "/api/fs/files") return { files: ["src/main.ts"], truncated: false };
      return path.startsWith("/api/agents/chats/") ? undefined : [];
    },
  );
  resetAgentData();
  resetDrafts();
  resetWorkspace();
  const worktree = {
    repo: "r1",
    path: WT,
    branch: "main",
    head: "abc",
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
    main: true,
    dirty: false,
  };
  const repo = { id: "r1", path: WT, name: "app" };
  useWorkspace.getState().syncDaemon([{ repo, worktrees: [worktree], error: null }], []);
  useWorkspace.getState().openRepo("r1");
});

const box = () => screen.getByRole("textbox", { name: "Message" });
const tab = () => useWorkspace.getState().panes[0]?.tabs[0];

function Views() {
  const pane = useWorkspace((state) => state.panes[0]);
  const shown = pane?.tabs[0];
  return pane && shown ? <View tab={shown} paneId={pane.id} visible focused={false} /> : null;
}

async function show(session?: Partial<ChatSession>, items: ChatItem[] = []) {
  if (session) chats.set("c1", { session: chat(session), items });
  render(<Views />);
  await act(async () => {});
  await waitFor(() => expect(api.mock.calls.map(([path]) => path)).toContain("/api/agents/chats"));
  if (session) await waitFor(() => expect(tab()?.ref).toBe("c1"));
  await act(async () => {});
}

describe("a shell command in the text bar", () => {
  it("says what it is and runs at once, also while the agent works", async () => {
    const user = userEvent.setup();
    await show({ status: "working" }, [said("i1", "Fix it")]);
    // The turn's Stop, until what is typed is a command.
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    await user.type(box(), "!");
    expect(screen.getByText("Shell")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run command" })).toBeDisabled();
    // Nothing to run yet.
    await user.keyboard("{Enter}");
    expect(box()).toHaveValue("!");

    await user.keyboard("git status{Enter}");
    await waitFor(() =>
      expect(posts("/api/agents/chats/c1/shell")).toEqual([{ command: "git status" }]),
    );
    expect(box()).toHaveValue("");
    expect(screen.queryByText("Shell")).toBeNull();
    expect(posts("/api/agents/chats/c1/messages")).toEqual([]);
    expect(posts("/api/agents/chats/c1/interrupt")).toEqual([]);

    // Up brings it back as it was typed.
    await user.keyboard("{ArrowUp}");
    expect(box()).toHaveValue("!git status");
  });

  it("is a message again after Escape, which stops nothing", async () => {
    const user = userEvent.setup();
    await show({ status: "working" }, [said("i1", "Fix it")]);
    await user.type(box(), "!wow{Escape}");
    expect(box()).toHaveValue("wow");
    expect(screen.queryByText("Shell")).toBeNull();
    expect(posts("/api/agents/chats/c1/interrupt")).toEqual([]);
  });

  it("opens no slash menu, and completes files", async () => {
    const user = userEvent.setup();
    await show({}, [said("i1", "Fix it")]);
    await user.type(box(), "!/bin");
    expect(screen.queryByRole("listbox")).toBeNull();
    await user.clear(box());
    await user.type(box(), "!cat @mai");
    await screen.findByRole("listbox");
    await user.keyboard("{Enter}");
    expect(box()).toHaveValue("!cat src/main.ts ");
  });

  it("is a message with a space before the !", async () => {
    const user = userEvent.setup();
    await show({}, [said("i1", "!important")]);
    await user.type(box(), " !really{Enter}");
    await waitFor(() =>
      expect(posts("/api/agents/chats/c1/messages")).toEqual([{ text: "!really" }]),
    );
    expect(posts("/api/agents/chats/c1/shell")).toEqual([]);
    // Brought back, such a message still is one.
    await user.keyboard("{ArrowUp}");
    expect(box()).toHaveValue(" !really");
    await user.keyboard("{ArrowUp}");
    expect(box()).toHaveValue(" !important");
  });

  it("stays a message when the chat is rewound to one that starts with a !", async () => {
    const user = userEvent.setup();
    chats.set("c2", { session: chat({ id: "c2", running: false, resumable: true }), items: [] });
    await show({ can_fork: true, rewindable_from: "i1", updated_at_ms: 9 }, [said("i1", "!wow")]);
    await user.click(await screen.findByRole("button", { name: /rewind/i }));
    await waitFor(() => expect(tab()?.ref).toBe("c2"));
    expect(box()).toHaveValue(" !wow");
    expect(screen.queryByText("Shell")).toBeNull();
  });

  it("starts a chat that has said nothing in an empty tab", async () => {
    const user = userEvent.setup();
    await show();
    await user.type(box(), "!ls{Enter}");
    await waitFor(() => expect(posts("/api/agents/chats/new1/shell")).toEqual([{ command: "ls" }]));
    const [start] = posts("/api/agents/chats");
    expect(start).toMatchObject({ provider: "claude", worktree: WT, title: "!ls" });
    expect(start).not.toHaveProperty("prompt");
    expect(tab()?.ref).toBe("new1");
    expect(posts("/api/agents/chats")).toHaveLength(1);
  });

  it("starts one chat when a message follows before it is there", async () => {
    const user = userEvent.setup();
    let answer = () => {};
    const gate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const usual = api.getMockImplementation();
    api.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === "/api/agents/chats" && options?.method === "POST") await gate;
      return usual?.(path, options);
    });
    await show();
    await user.type(box(), "!ls{Enter}");
    await user.type(box(), "What is here?{Enter}");
    await act(async () => answer());
    await waitFor(() =>
      expect(posts("/api/agents/chats/new1/messages")).toEqual([{ text: "What is here?" }]),
    );
    expect(posts("/api/agents/chats")).toHaveLength(1);
    expect(posts("/api/agents/chats/new1/shell")).toEqual([{ command: "ls" }]);
  });

  it("runs in an ended chat that can be continued without a message", async () => {
    const user = userEvent.setup();
    await show({ running: false, resumable: true }, [said("i1", "Fix it")]);
    await user.type(box(), "!ls{Enter}");
    await waitFor(() => expect(posts("/api/agents/chats/c1/shell")).toEqual([{ command: "ls" }]));
    expect(posts("/api/agents/chats")).toEqual([]);
  });

  it("is in the text bar again when it could not run, with the reason", async () => {
    const user = userEvent.setup();
    await show({}, [said("i1", "Fix it")]);
    refusal = new DaemonError(400, "invalid", "a shell command is still running in this chat");
    await user.type(box(), "!ls{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("still running");
    expect(box()).toHaveValue("!ls");
    refusal = new DaemonError(404, "not_found", "no such route");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("too old"));
  });
});

describe("a text with a quote the app put in the text bar", () => {
  const QUOTE = `Failed check:\n${fenced("echo ran > file", "text")}`;
  const put = (text: string) => {
    const key = draftKey(tab()?.id ?? "", WT);
    act(() => editDraft(key, (draft) => ({ ...draft, text })));
    return key;
  };
  const nothingWent = () => {
    expect(posts("/api/agents/chats/c1/shell")).toEqual([]);
    expect(posts("/api/agents/chats/c1/messages")).toEqual([]);
    expect(posts("/api/agents/chats")).toEqual([]);
  };

  it.each(["!", "!npm test\n\n", "/", "/clear ", " /review "])(
    "is no command with %j put before it, and stays in the bar",
    async (before) => {
      const user = userEvent.setup();
      await show({}, [said("i1", "Fix it")]);
      put(`${before}${QUOTE}`);
      expect(screen.queryByText("Shell")).toBeNull();
      await user.click(box());
      await user.keyboard("{Enter}");
      expect(await screen.findByRole("alert")).toHaveTextContent("not run as a command");
      expect(box()).toHaveValue(`${before}${QUOTE}`);
      nothingWent();

      put(QUOTE);
      await user.keyboard("{Enter}");
      await waitFor(() =>
        expect(posts("/api/agents/chats/c1/messages")).toEqual([{ text: QUOTE }]),
      );
      // Sent once and brought back, it is no command either.
      await user.keyboard("{ArrowUp}");
      expect(box()).toHaveValue(QUOTE);
      put(`!${QUOTE}`);
      await user.keyboard("{Enter}");
      expect(posts("/api/agents/chats/c1/shell")).toEqual([]);
    },
  );

  it("is not sent from the queue as a command", async () => {
    const user = userEvent.setup();
    await show({}, [said("i1", "Fix it")]);
    const entry = queuedMessage(`/review ${QUOTE}`);
    const key = put("");
    act(() => editDraft(key, (draft) => ({ ...draft, queue: [entry], held: true })));
    await user.click(await screen.findByRole("button", { name: /^Send queued message now/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("not run as a command");
    expect(draftOf(key)).toMatchObject({ queue: [entry], held: true });
    nothingWent();
  });
});

describe("a shell command in the transcript", () => {
  it("shows its output open, and shuts", async () => {
    const user = userEvent.setup();
    await show({}, [ran()]);
    expect(await screen.findByText("nothing to commit")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy output" })).toBeInTheDocument();
    expect(screen.queryByText(/exit code/)).toBeNull();
    await user.click(screen.getByRole("button", { name: /git status/ }));
    expect(screen.queryByText("nothing to commit")).toBeNull();
  });

  it("stops while it runs, and then says how it ended", async () => {
    const user = userEvent.setup();
    await show({}, [ran({ status: "running", exit_code: undefined, output: "tick" } as ShellItem)]);
    await user.click(await screen.findByRole("button", { name: "Stop git status" }));
    expect(posts("/api/agents/chats/c1/shell/i9/stop")).toHaveLength(1);
    const { exit_code: _, ...stopped } = ran({ status: "stopped", output: "tick" });
    act(() => {
      const payload = { session_id: "c1", seq: 2, item: stopped };
      for (const handler of [...handlers])
        handler({ topic: "agent_chat", kind: "item", payload, ts_ms: 1 });
    });
    expect(await screen.findByText("stopped")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop git status" })).toBeNull();
  });

  it("says what failed, what printed nothing and what ran in the main worktree", async () => {
    await show({}, [
      ran({ id: "i1", status: "failed", exit_code: 2 }),
      ran({ id: "i2", command: "true", output: "", main_worktree: true }),
    ]);
    expect(await screen.findByText("exit code 2")).toBeInTheDocument();
    expect(screen.getByText("no output")).toBeInTheDocument();
    expect(screen.getByText("in the main worktree")).toBeInTheDocument();
  });

  it("leaves Retry on the turn that failed before it", async () => {
    const failed: ChatItem = {
      id: "i2",
      at_ms: 1,
      type: "result",
      ok: false,
      interrupted: false,
      error: "Overloaded",
      duration_ms: null,
    };
    const user = userEvent.setup();
    await show({ status: "failed" }, [said("i1", "Fix it"), failed, ran()]);
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    expect(posts("/api/agents/chats/c1/messages")).toEqual([{ text: "Fix it" }]);
  });
});

describe("going on after a usage limit", () => {
  const path = "/api/agents/chats/c1/continue-at-reset";
  const resets_at_ms = Date.now() + 3_600_000;
  const limit_stop = { resets_at_ms, continues_at_ms: null };

  it("is switched on where the limit is told, and off again", async () => {
    const user = userEvent.setup();
    await show({ status: "failed", limit_stop }, [said("i1", "Fix it")]);
    await user.click(await screen.findByRole("button", { name: "Continue then" }));
    expect(posts(path)).toEqual([{ on: true }]);
    await user.click(await screen.findByRole("button", { name: "Turn off" }));
    expect(posts(path)).toEqual([{ on: true }, { on: false }]);
    await waitFor(() => expect(screen.queryByRole("group", { name: "Usage limit" })).toBeNull());
    // Nothing is said to the agent by any of it.
    expect(posts("/api/agents/chats/c1/messages")).toEqual([]);
  });

  it("is a command too, which is not sent to the agent", async () => {
    const user = userEvent.setup();
    await show({}, [said("i1", "Fix it")]);
    await user.type(box(), "/auto-continue on{Enter}");
    await waitFor(() => expect(posts(path)).toEqual([{ on: true }]));
    expect(await screen.findByText("Continues by itself after a usage limit")).toBeInTheDocument();
    // Without a word it is the other way round.
    await user.type(box(), "/auto-continue {Enter}");
    await waitFor(() => expect(posts(path)).toEqual([{ on: true }, { on: false }]));
    await user.type(box(), "/auto-continue maybe{Enter}");
    expect(await screen.findByText('"maybe" is not on or off.')).toBeInTheDocument();
    expect(posts(path)).toHaveLength(2);
    expect(posts("/api/agents/chats/c1/messages")).toEqual([]);
  });

  it("says so when it cannot be switched, and stays as it was", async () => {
    const user = userEvent.setup();
    await show({ status: "failed", limit_stop }, [said("i1", "Fix it")]);
    refusal = new DaemonError(404, "not_found", "no such chat");
    await user.click(await screen.findByRole("button", { name: "Continue then" }));
    expect(await screen.findByText(/no such chat/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue then" })).toBeInTheDocument();
  });
});
