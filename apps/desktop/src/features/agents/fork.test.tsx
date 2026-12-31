/**
 * Forking and rewinding a chat from its tab, against a stand-in daemon that
 * makes the copies.
 */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands, runCommand } from "../../app/commands";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import type { DaemonEvent } from "../../lib/events";
import type { RepoWorktrees } from "../worktrees/api";
import { resetAgentData, useAgentData } from "./agentData";
import type { ChatItem, ChatSession, ChatTranscript } from "./chat";
import { draftKey, draftOf, editDraft, queuedMessage, resetDrafts } from "./drafts";
import { canRewindTo, copyOf, rewindPoints } from "./fork";
import { chatMark } from "./history";
import { useStarting } from "./starting";
import { showSubagent, useSubagentView } from "./subagent";
import tabKind from "./tab";
import type { Provider } from "./types";

vi.mock("../../lib/events", () => ({
  subscribe: (_handler: (event: DaemonEvent) => void) => () => {},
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
const APP: RepoWorktrees = {
  repo: { id: "r1", path: WT, name: "app" },
  worktrees: [
    {
      repo: "r1",
      path: WT,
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
  images: true,
} as Provider;

const chat = (more: Partial<ChatSession> = {}): ChatSession => ({
  id: "c1",
  provider: "claude",
  worktree: WT,
  title: "Fix it",
  status: "done",
  running: true,
  model: null,
  mode: "auto",
  cost_usd: 1,
  pending: [],
  subagents: [],
  started_at_ms: 1,
  updated_at_ms: 1,
  seq: 1,
  can_fork: true,
  rewindable_from: "i1",
  ...more,
});
const user = (id: string, text: string): ChatItem => ({ id, at_ms: 1, type: "user", text });
const says = (id: string, text: string): ChatItem => ({
  id,
  at_ms: 1,
  type: "assistant",
  text,
  streaming: false,
  subagent: null,
});
const ITEMS = [
  user("i1", "Say one"),
  says("i2", "One"),
  user("i3", "Say two"),
  says("i4", "Two"),
  user("i10", "Say ten"),
  says("i11", "Ten"),
];

let chats: Map<string, ChatTranscript>;
let refusal: InstanceType<typeof DaemonError> | null;

type Options = { method?: string; body?: Record<string, unknown> };
function route(path: string, options: Options = {}): unknown {
  const method = options.method ?? "GET";
  if (path === "/api/agents/providers") return [claude];
  if (path === "/api/agents/models") return [];
  if (path === "/api/agents/sessions") return [];
  if (path.startsWith("/api/agents/commands?")) return [];
  if (path === "/api/agents/chats") return [...chats.values()].map((one) => one.session);
  const [, id = "", rest] = /^\/api\/agents\/chats\/([^/]+)(\/.*)?$/.exec(path) ?? [];
  const source = chats.get(id);
  if (!source) throw new DaemonError(404, "not_found", "no such chat");
  if (method === "GET") return source;
  if (rest === "/fork") {
    if (refusal) throw refusal;
    const before = options.body?.before_item as string | undefined;
    const end = before ? source.items.findIndex((item) => item.id === before) : undefined;
    const rewound = before !== undefined;
    const session = chat({
      id: `copy${chats.size}`,
      title: `${source.session.title} (${rewound ? "rewound" : "copy"})`,
      status: "idle",
      running: false,
      resumable: true,
      cost_usd: null,
      forked_from: { id, title: source.session.title, rewound },
    });
    chats.set(session.id, { session, items: source.items.slice(0, end) });
    return session;
  }
  if (rest === "/messages") return user("i99", String(options.body?.text));
  return undefined;
}
/** Whether the palette offers the command now. */
const offered = (id: string) => listCommands().some((command) => command.id === id);
const posts = (path: string) =>
  api.mock.calls.filter(([called, options]) => called === path && options?.method === "POST");
const FORK = "/api/agents/chats/c1/fork";

const workspace = () => useWorkspace.getState();
const tabs = () => workspace().panes.flatMap((pane) => pane.tabs);
function Views() {
  const panes = useWorkspace((state) => state.panes);
  return panes.flatMap((pane) =>
    pane.tabs.map((tab) => (
      <section key={tab.id} data-testid={tab.id}>
        <View
          tab={tab}
          paneId={pane.id}
          visible={pane.active === tab.id}
          focused={pane.active === tab.id}
        />
      </section>
    )),
  );
}
const front = () => within(screen.getByTestId(workspace().panes[0]?.active ?? ""));
const box = () => front().getByRole("textbox", { name: "Message" });
const list = () => screen.queryByRole("dialog", { name: "Rewind chat" });
const rows = () =>
  screen.getAllByRole("option").map((row) => row.querySelector(".ag-history-title")?.textContent);

async function show(session = chat(), items = ITEMS) {
  chats.set("c1", { session, items });
  workspace().updateTab(tabs()[0]?.id ?? "", { ref: "c1" });
  render(<Views />);
  await screen.findByText(items[0]?.type === "user" ? items[0].text : "");
}
const key = () => draftKey(tabs()[0]?.id ?? "", workspace().workspaceId);

beforeEach(() => {
  chats = new Map();
  refusal = null;
  localStorage.clear();
  useSubagentView.setState({ open: {} });
  api.mockReset();
  api.mockImplementation(async (path: string, options?: Options) => route(path, options));
  resetAgentData();
  resetDrafts();
  resetWorkspace();
  workspace().syncDaemon([APP], []);
  workspace().openRepo("r1");
});

describe("forking a chat", () => {
  it("opens the copy in a tab of its own and leaves this one alone", async () => {
    const keys = userEvent.setup();
    await show();
    await keys.type(box(), "/fork{Enter}");
    await waitFor(() => expect(tabs()).toHaveLength(2));
    expect(posts(FORK).map(([, options]) => options.body)).toEqual([{}]);
    expect(tabs().map((tab) => tab.ref)).toEqual(["c1", "copy1"]);
    expect(workspace().panes[0]?.active).toBe(tabs()[1]?.id);
    expect(await front().findByText("Ten")).toBeInTheDocument();
    expect(posts("/api/agents/chats/c1/stop")).toHaveLength(0);
    // What is said there goes to the copy.
    await keys.type(box(), "Go on{Enter}");
    expect(posts("/api/agents/chats/copy1/messages")).toHaveLength(1);
  });

  it("is a command too, and works while the agent does", async () => {
    await show(chat({ status: "working" }));
    expect(offered("agents.rewind")).toBe(false);
    expect(offered("agents.fork")).toBe(true);
    await act(async () => {
      runCommand("agents.fork");
      // Pressed twice: one copy.
      runCommand("agents.fork");
    });
    expect(posts(FORK)).toHaveLength(1);
    expect(tabs()).toHaveLength(2);
  });

  it("says why when the daemon refuses", async () => {
    refusal = new DaemonError(400, "invalid", "the agent is still working");
    const keys = userEvent.setup();
    await show();
    await keys.type(box(), "/fork{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("the agent is still working");
    expect(tabs()).toHaveLength(1);
  });

  it("is not offered where it cannot be done, and says so when typed", async () => {
    const keys = userEvent.setup();
    await show(chat({ can_fork: false }));
    expect(offered("agents.fork")).toBe(false);
    expect(screen.queryByRole("button", { name: "Rewind to here" })).toBeNull();
    await keys.type(box(), "/fo");
    expect(screen.queryByRole("option")).toBeNull();
    await keys.type(box(), "rk{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent("cannot copy a conversation");
    expect(posts(FORK)).toHaveLength(0);
  });

  it("is not offered over a sub-agent's view", async () => {
    const agent: ChatItem = {
      id: "i12",
      at_ms: 1,
      type: "subagent",
      name: "Explore",
      description: "Look",
      status: "done",
    };
    await show(chat(), [...ITEMS, agent]);
    expect(offered("agents.fork")).toBe(true);
    act(() => showSubagent("c1", "i12"));
    expect(offered("agents.fork")).toBe(false);
    expect(offered("agents.rewind")).toBe(false);
  });
});

describe("rewinding a chat", () => {
  it("lists the person's messages, newest first, and goes back to the one chosen", async () => {
    const keys = userEvent.setup();
    await show();
    await keys.type(box(), "/rewind{Enter}");
    expect(list()).toHaveTextContent("Files in the worktree stay as they are now.");
    expect(rows()).toEqual(["Say ten", "Say two", "Say one"]);
    await keys.keyboard("{ArrowDown}{Enter}");

    await waitFor(() => expect(tabs()[0]?.ref).toBe("copy1"));
    expect(posts(FORK)[0]?.[1].body).toEqual({ before_item: "i3" });
    expect(tabs()).toHaveLength(1);
    expect(list()).toBeNull();
    // Its text is there to be changed, and is not sent by itself.
    expect(box()).toHaveValue("Say two");
    expect(box()).toHaveFocus();
    expect(posts("/api/agents/chats/copy1/messages")).toHaveLength(0);
    await waitFor(() => expect(screen.queryByText("Two")).toBeNull());
    expect(screen.getByText("One")).toBeInTheDocument();
    // The chat it left is still there, its idle agent stopped.
    expect(chats.has("c1")).toBe(true);
    expect(posts("/api/agents/chats/c1/stop")).toHaveLength(1);
    await keys.keyboard(" and a half{Enter}");
    expect(posts("/api/agents/chats/copy1/messages")[0]?.[1].body).toMatchObject({
      text: "Say two and a half",
    });
  });

  it("narrows the list, and closes with Escape or a press elsewhere", async () => {
    const keys = userEvent.setup();
    await show();
    await keys.type(box(), "/rewind{Enter}");
    await keys.keyboard("TW");
    expect(rows()).toEqual(["Say two"]);
    await keys.keyboard("x");
    expect(screen.getByText("No message has that in it")).toBeInTheDocument();
    await keys.keyboard("{Enter}{ArrowDown}{Escape}");
    expect(list()).toBeNull();
    expect(box()).toHaveFocus();
    await act(async () => {
      runCommand("agents.rewind");
    });
    expect(list()).not.toBeNull();
    await keys.click(screen.getByText("One"));
    expect(list()).toBeNull();
    expect(posts(FORK)).toHaveLength(0);
  });

  it("goes back from the message itself, and keeps what was typed and queued", async () => {
    const keys = userEvent.setup();
    await show(chat({ rewindable_from: "i3" }));
    // Not to a message from before the daemon kept what that takes.
    const buttons = screen.getAllByRole("button", { name: "Rewind to here" });
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toHaveAttribute("title", expect.stringContaining("Files in the worktree"));
    await keys.type(box(), "half a thought");
    act(() =>
      editDraft(key(), (draft) => ({ ...draft, queue: [queuedMessage("Later")], held: true })),
    );
    await keys.click(buttons[1] as HTMLElement);
    await waitFor(() => expect(box()).toHaveValue("Say ten"));
    expect(draftOf(key())).toMatchObject({ queue: [{ text: "Later" }], held: true });
    // Up, at the start, brings back what was being typed.
    (box() as HTMLTextAreaElement).setSelectionRange(0, 0);
    act(() => editDraft(key(), (draft) => ({ ...draft, queue: [], text: "" })));
    await keys.keyboard("{ArrowUp}");
    expect(box()).toHaveValue("half a thought");
  });

  it("puts the message's pictures back too, beside those already in the bar", async () => {
    const image = (name: string) => ({
      path: `/data/${name}`,
      name,
      media_type: "image/png",
      width: 4,
      height: 4,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    const keys = userEvent.setup();
    await show(chat(), [
      user("i1", "Say one"),
      says("i2", "One"),
      { ...user("i3", ""), images: [image("a.png"), image("b.png")] } as ChatItem,
    ]);
    act(() => editDraft(key(), (draft) => ({ ...draft, images: [image("c.png")] })));
    await keys.type(box(), "/rewind{Enter}");
    expect(rows()).toEqual(["2 pictures", "Say one"]);
    await keys.keyboard("{Enter}");
    await waitFor(() => expect(tabs()[0]?.ref).toBe("copy1"));
    expect(draftOf(key()).images?.map((each) => each.name)).toEqual(["a.png", "b.png", "c.png"]);
    await keys.type(box(), "What are these?{Enter}");
    expect(posts("/api/agents/chats/copy1/messages")[0]?.[1].body).toMatchObject({
      images: [{ path: "/data/a.png" }, { path: "/data/b.png" }, { path: "/data/c.png" }],
    });
  });

  it("waits for the agent to be stopped", async () => {
    const keys = userEvent.setup();
    await show(chat({ status: "working" }));
    expect(screen.queryByRole("button", { name: "Rewind to here" })).toBeNull();
    await keys.type(box(), "/rewind{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent("Stop it first");
    expect(list()).toBeNull();
  });

  it("has no other tab take the copy before the answer is here", async () => {
    let answer: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      answer = resolve;
    });
    api.mockImplementation(async (path: string, options?: Options) => {
      const result = route(path, options);
      if (path === FORK) await waiting;
      return result;
    });
    const keys = userEvent.setup();
    await show();
    act(() => workspace().openTab("agent", { fresh: true }));
    const [mine, other] = tabs();
    act(() => workspace().activateTab(workspace().panes[0]?.id ?? "", mine?.id ?? ""));
    await keys.click(screen.getAllByRole("button", { name: "Rewind to here" })[1] as HTMLElement);
    // The daemon's event comes first.
    const copy = chats.get("copy1")?.session as ChatSession;
    act(() => useAgentData.getState().noteChat(copy));
    expect(tabs().find((tab) => tab.id === other?.id)?.ref).toBeUndefined();
    await act(async () => answer());
    // The other tab may follow the chat this one has left, as ever.
    await waitFor(() => expect(tabs().map((tab) => tab.ref)).toEqual(["copy1", "c1"]));
    expect(useStarting.getState().starts).toEqual([]);
  });

  it("does not move a tab that shows another chat by then", async () => {
    chats.set("c2", { session: chat({ id: "c2", title: "Other" }), items: [says("i1", "Hi")] });
    await show();
    let answer: () => void = () => {};
    const waiting = new Promise<void>((resolve) => {
      answer = resolve;
    });
    api.mockImplementation(async (path: string, options?: Options) => {
      if (path === FORK) await waiting;
      return route(path, options);
    });
    const keys = userEvent.setup();
    await keys.click(screen.getAllByRole("button", { name: "Rewind to here" })[1] as HTMLElement);
    act(() => workspace().updateTab(tabs()[0]?.id ?? "", { ref: "c2" }));
    await act(async () => answer());
    expect(tabs()[0]?.ref).toBe("c2");
    expect(box()).toHaveValue("");
  });
});

describe("a copy in the history", () => {
  it("says what it is a copy of", async () => {
    const keys = userEvent.setup();
    const forked_from = { id: "gone", title: "Plan", rewound: false };
    await show(chat({ forked_from }));
    await keys.type(box(), "/resume{Enter}");
    expect(within(screen.getByRole("dialog")).getByText("Copy")).toHaveAttribute(
      "title",
      'Copy of "Plan"',
    );
    expect(copyOf({ ...forked_from, title: " ", rewound: true })).toBe('Rewound from "Untitled"');
  });

  it("has not ended before it was spoken to", () => {
    const copy = chat({
      status: "idle",
      running: false,
      resumable: true,
      cost_usd: null,
      forked_from: { id: "c1", title: "Fix it", rewound: false },
    });
    expect(chatMark(copy)).toBeNull();
    expect(chatMark({ ...copy, cost_usd: 1 })).toBe("ended");
    expect(chatMark({ ...copy, status: "working" })).toBe("working");
  });
});

it("a chat can be rewound to its messages from the first one the daemon names", () => {
  // Ids are numbered: i10 comes after i3.
  expect(rewindPoints(chat({ rewindable_from: "i3" }), ITEMS).map((item) => item.id)).toEqual([
    "i10",
    "i3",
  ]);
  const { rewindable_from: _none, ...old } = chat();
  expect(canRewindTo(old, "i1")).toBe(false);
  expect(canRewindTo(chat({ can_fork: false }), "i1")).toBe(false);
  expect(canRewindTo(null, "i1")).toBe(false);
});
