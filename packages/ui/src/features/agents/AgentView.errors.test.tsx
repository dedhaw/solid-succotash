/**
 * What an agent tab does when the daemon refuses, when something is pressed at
 * an awkward moment, and with the pointer. The rest is in AgentView.test.tsx,
 * whose stand-in daemon this one is a smaller copy of.
 */
import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settleConfirm } from "../../app/overlays";
import { useShell } from "../../app/store";
import type { Tab } from "../../app/workspace/model";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import type { DaemonEvent } from "../../lib/events";
import type { RepoWorktrees, Worktree } from "../worktrees/api";
import { resetAgentData } from "./agentData";
import type { ChatCommand, ChatItem, ChatSession, ChatTranscript } from "./chat";
import { resetDrafts } from "./drafts";
import tabKind from "./tab";
import type { Provider, ProviderModels } from "./types";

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
const keepFiles = vi.hoisted(() => vi.fn());
vi.mock("../../lib/drops", async (original) => ({
  ...(await original<typeof import("../../lib/drops")>()),
  keepFiles,
}));

const { DaemonError } = await import("../../lib/daemon");
const { View } = tabKind;

const WT = "/code/app";
const CART = "/code/app-cart";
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
  worktrees: [worktree(WT, "main", true)],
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
const MODELS: ProviderModels[] = [
  {
    provider: "claude",
    name: "Claude Code",
    chat: true,
    default_label: null,
    models: [
      { id: "claude-fable-5-2", name: "Fable 5.2", description: null },
      { id: "claude-opus-5-5", name: "Opus 5.5", description: null },
    ],
  },
];
const command = (name: string, argument_hint: string | null = null): ChatCommand => ({
  name,
  description: `Does ${name}`,
  argument_hint,
  aliases: [],
});

const chat = (more: Partial<ChatSession> = {}): ChatSession => ({
  id: "c1",
  provider: "claude",
  worktree: WT,
  title: "Fix it",
  status: "idle",
  running: true,
  model: null,
  mode: "auto",
  cost_usd: null,
  pending: [],
  subagents: [],
  started_at_ms: 1,
  updated_at_ms: 1,
  seq: 1,
  ...more,
});
const said = (id: string, text: string): ChatItem => ({ id, at_ms: 1, type: "user", text });

let chats: Map<string, ChatTranscript>;
let commands: ChatCommand[];
let files: string[];
/** What the daemon refuses, by `METHOD path`, and with what. */
let refuse: Map<string, unknown>;

type Options = { method?: string; body?: Record<string, unknown> };
function route(path: string, options: Options = {}): unknown {
  const method = options.method ?? "GET";
  const refused = refuse.get(`${method} ${path}`);
  if (refused !== undefined) throw refused;
  if (path === "/api/agents/providers") return [claude];
  if (path === "/api/agents/models") return MODELS;
  if (path === "/api/agents/sessions") return [];
  if (path.startsWith("/api/agents/commands?")) return commands;
  if (path === "/api/fs/files") return { files, truncated: false };
  if (path === "/api/agents/chats" && method === "GET") {
    return [...chats.values()].map((transcript) => transcript.session);
  }
  if (path === "/api/agents/chats") {
    const session = chat({ id: "new1", status: "working" });
    chats.set("new1", { session, items: [said("u1", String(options.body?.prompt))] });
    return session;
  }
  const [, id = "", rest] = /^\/api\/agents\/chats\/([^/]+)(\/.*)?$/.exec(path) ?? [];
  const transcript = chats.get(id);
  if (!transcript) throw new DaemonError(404, "not_found", "no such chat");
  if (method === "GET") return transcript;
  // The first message sent is "m1", the next "m2".
  if (rest === "/model") {
    const model = (options.body?.model ?? null) as string | null;
    const session = { ...transcript.session, requested_model: model };
    chats.set(id, { ...transcript, session });
    return session;
  }
  if (rest === "/messages") return said(`m${sentTexts().length}`, String(options.body?.text));
  return undefined;
}

const calls = (method: string, path: string) =>
  api.mock.calls.filter(
    ([called, options]) =>
      called === path && ((options as Options | undefined)?.method ?? "GET") === method,
  );
const sentTexts = () =>
  calls("POST", "/api/agents/chats/c1/messages").map(([, options]) => options.body.text);
function emit(kind: string, payload: unknown) {
  act(() => {
    for (const handler of [...handlers]) handler({ topic: "agent_chat", kind, payload, ts_ms: 1 });
  });
}

const workspace = () => useWorkspace.getState();
const onlyTab = (): Tab => {
  const tab = workspace().panes[0]?.tabs[0];
  if (!tab) throw new Error("no tab");
  return tab;
};
function Views() {
  const panes = useWorkspace((state) => state.panes);
  return panes.flatMap((pane) =>
    pane.tabs.map((tab) => (
      <View
        key={tab.id}
        tab={tab}
        paneId={pane.id}
        visible={pane.active === tab.id}
        focused={false}
      />
    )),
  );
}
async function show() {
  render(<Views />);
  await waitFor(() => expect(calls("GET", "/api/agents/chats").length).toBeGreaterThan(0));
  await act(async () => {});
}
/** Draws the tab on a chat whose one message is "Go". */
async function showChat(more: Partial<ChatSession> = {}, items: ChatItem[] = []) {
  chats.set("c1", { session: chat(more), items: [said("i1", "Go"), ...items] });
  workspace().updateTab(onlyTab().id, { ref: "c1" });
  await show();
  await screen.findByText("Go");
}

const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
const bar = () => box().closest(".ag-bar") as HTMLElement;
const queued = () =>
  [...document.querySelectorAll(".ag-queued-text")].map((row) => row.textContent);
const paused = () => screen.queryByRole("group", { name: "Queue paused" });
const alert = () => screen.findByRole("alert");

beforeEach(() => {
  handlers.clear();
  chats = new Map();
  commands = [];
  files = [];
  refuse = new Map();
  api.mockReset();
  api.mockImplementation(async (path: string, options?: Options) => route(path, options));
  keepFiles.mockReset();
  localStorage.clear();
  resetAgentData();
  resetDrafts();
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  workspace().syncDaemon([APP], []);
  workspace().openRepo("r1");
});
afterEach(() => vi.unstubAllGlobals());

describe("when the daemon refuses", () => {
  it("goes back to the mode the chat is in, and says why", async () => {
    const user = userEvent.setup();
    refuse.set("POST /api/agents/chats/c1/mode", new DaemonError(400, "invalid", "Not mid-turn"));
    await showChat({ mode: "ask" });
    const mode = () => screen.getByRole("button", { name: /^Mode: / });
    expect(mode()).toHaveAttribute("data-mode", "ask");
    await user.click(mode());
    expect(calls("POST", "/api/agents/chats/c1/mode")).toHaveLength(1);
    expect(await alert()).toHaveTextContent("Not mid-turn");
    expect(mode()).toHaveAttribute("data-mode", "ask");
  });

  const asks: ChatItem = {
    id: "p1",
    at_ms: 2,
    type: "permission",
    request_id: "r1",
    tool: "Bash",
    kind: "command",
    target: "npm i",
    status: "pending",
  };
  const ANSWER = "POST /api/agents/chats/c1/permissions/r1";

  it("says why an answer to a request did not arrive, and the request can be answered again", async () => {
    const user = userEvent.setup();
    refuse.set(ANSWER, new DaemonError(500, "internal", "The agent is stuck"));
    await showChat({ status: "needs" }, [asks]);
    await user.click(screen.getByRole("button", { name: "Allow" }));
    expect(await alert()).toHaveTextContent("The agent is stuck");
    refuse.clear();
    await user.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("does not complain about a request that was answered in another window", async () => {
    const user = userEvent.setup();
    refuse.set(ANSWER, new DaemonError(404, "not_found", "no such request"));
    await showChat({ status: "needs" }, [asks]);
    await user.click(screen.getByRole("button", { name: "Allow" }));
    await act(async () => {});
    expect(calls("POST", "/api/agents/chats/c1/permissions/r1")).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks the daemon for all of a request it cut, and says so when that is gone", async () => {
    const user = userEvent.setup();
    refuse.set(ANSWER.replace("POST", "GET"), new DaemonError(404, "not_found", "gone"));
    const detail = { type: "command" as const, text: "npm", truncated: true };
    await showChat({ status: "needs" }, [{ ...asks, detail } as ChatItem]);
    await user.click(screen.getByRole("button", { name: "Show all of it" }));
    expect(await screen.findByText(/no longer has the rest/)).toBeInTheDocument();
    expect(calls("GET", "/api/agents/chats/c1/permissions/r1")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  });

  it("says so when the agent cannot be stopped, from the button and from a queued message", async () => {
    const user = userEvent.setup();
    refuse.set("POST /api/agents/chats/c1/interrupt", new DaemonError(500, "internal", "No luck"));
    await showChat({ status: "working" });
    await user.click(screen.getByRole("button", { name: "Stop" }));
    expect(await alert()).toHaveTextContent("No luck");

    await user.type(box(), "Next{Enter}");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Send queued message now: Next" }));
    expect(await alert()).toHaveTextContent("No luck");
    // It is not lost: it still waits for the turn to end.
    expect(queued()).toEqual(["Next"]);

    await user.type(box(), "First{Control>}{Enter}{/Control}");
    expect(await alert()).toHaveTextContent("No luck");
    expect(queued()).toEqual(["First", "Next"]);
  });

  it("lets go of a chat that was deleted in another window meanwhile, without an error", async () => {
    const user = userEvent.setup();
    refuse.set("DELETE /api/agents/chats/c1", new DaemonError(404, "not_found", "no such chat"));
    await showChat();
    await user.type(box(), "/resume{Enter}");
    const history = screen.getByRole("dialog", { name: "Chat history" });
    await user.click(within(history).getByRole("button", { name: "Delete Fix it" }));
    await act(async () => settleConfirm(true));
    await act(async () => {});
    expect(calls("DELETE", "/api/agents/chats/c1")).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(within(history).queryByRole("option")).toBeNull();
    expect(onlyTab().ref).toBeUndefined();
  });

  it("keeps a new chat whose worktree an older daemon cannot hand over", async () => {
    const user = userEvent.setup();
    let answer: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    refuse.set(
      "POST /api/agents/chats/new1/worktrees",
      new DaemonError(404, "not_found", "no such route"),
    );
    api.mockImplementation(async (path: string, options?: Options) => {
      if (path === "/api/agents/chats" && options?.method === "POST") await held;
      return route(path, options);
    });
    await show();
    act(() => void workspace().newDraft());
    await user.type(box(), "Fix the cart{Enter}");
    // The draft was named, and got its worktree, while the chat was starting.
    act(() => {
      workspace().syncDaemon(
        [{ ...APP, worktrees: [...APP.worktrees, worktree(CART, "fix/cart")] }],
        null,
      );
      expect(workspace().resolveDraft("draft:1", CART)).toBe(true);
    });
    await act(async () => answer());
    await waitFor(() => expect(calls("POST", "/api/agents/chats/new1/worktrees")).toHaveLength(1));
    await act(async () => {});
    // Its message went: nothing failed for the person, and nothing is sent twice.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(box()).toHaveValue("");
    act(() => workspace().selectWorkspace(WT));
    expect(await screen.findByText("Fix the cart")).toBeInTheDocument();
    expect(calls("POST", "/api/agents/chats")).toHaveLength(1);
  });
});

describe("a file that cannot be added", () => {
  const shot = new File(["png"], "shot.png", { type: "image/png" });
  const transfer = { files: [shot], types: ["Files"], items: [], getData: () => "" };

  it("holds back the message that waited for it, and says why", async () => {
    const user = userEvent.setup();
    let fail: (cause: Error) => void = () => {};
    keepFiles.mockReturnValue(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    await showChat();
    await user.type(box(), "Look at");
    fireEvent.drop(bar(), { dataTransfer: transfer });
    await user.keyboard("{Enter}");
    expect(screen.getByText("Adding file, then sending…")).toBeInTheDocument();

    await act(async () => fail(new Error("the disk is full")));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not add the file: the disk is full");
    expect(sentTexts()).toEqual([]);
    expect(box()).toHaveValue("Look at");
    // Another Enter sends it without the file.
    await user.keyboard("{Enter}");
    await waitFor(() => expect(sentTexts()).toEqual(["Look at"]));
  });

  it("marks the text bar while files are over it, and not for text", async () => {
    await show();
    fireEvent.dragEnter(bar(), { dataTransfer: { types: ["text/plain"], files: [] } });
    expect(bar()).not.toHaveAttribute("data-dropping");
    // Text dropped on the bar is the text field's own business.
    expect(fireEvent.dragOver(bar(), { dataTransfer: { types: ["text/plain"], files: [] } })).toBe(
      true,
    );
    fireEvent.dragEnter(bar(), { dataTransfer: transfer });
    expect(bar()).toHaveAttribute("data-dropping");
    // jsdom's drag events carry no `relatedTarget` of their own.
    const leave = (to: Element) => {
      const event = createEvent.dragLeave(bar());
      Object.defineProperty(event, "relatedTarget", { value: to });
      fireEvent(bar(), event);
    };
    // Onto the text field, which is in the bar: still over it.
    leave(box());
    expect(bar()).toHaveAttribute("data-dropping");
    leave(document.body);
    expect(bar()).not.toHaveAttribute("data-dropping");
  });
});

describe("the queue at awkward moments", () => {
  /** Two messages wait, and the turn was stopped: the queue is paused, the agent idle. */
  const held = async (user: ReturnType<typeof userEvent.setup>) => {
    await showChat({ status: "working" });
    await user.type(box(), "First{Enter}");
    await user.type(box(), "Second{Enter}");
    await user.click(screen.getByRole("button", { name: "Stop" }));
    emit("session", chat({ status: "idle", seq: 2 }));
    expect(paused()).not.toBeNull();
    expect(sentTexts()).toEqual([]);
  };

  it("sends one message of a paused queue from its row, and leaves the others paused", async () => {
    const user = userEvent.setup();
    await held(user);
    await user.click(screen.getByRole("button", { name: "Send queued message now: Second" }));
    await waitFor(() => expect(sentTexts()).toEqual(["Second"]));
    expect(queued()).toEqual(["First"]);
    expect(paused()).not.toBeNull();
    // No turn ran, so there was none to stop.
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(1);
  });

  it("lets a queue go on by itself when Send is pressed while a turn runs", async () => {
    const user = userEvent.setup();
    await held(user);
    // Typed and sent past the paused queue: that turn runs now.
    await user.type(box(), "By the way{Enter}");
    await waitFor(() => expect(sentTexts()).toEqual(["By the way"]));
    emit("item", { session_id: "c1", seq: 3, item: said("m1", "By the way") });
    expect(paused()).not.toBeNull();

    await user.click(within(paused() as HTMLElement).getByRole("button", { name: "Send" }));
    expect(paused()).toBeNull();
    // Not into the turn that runs.
    expect(sentTexts()).toEqual(["By the way"]);
    expect(queued()).toEqual(["First", "Second"]);
    emit("session", chat({ status: "idle", seq: 4 }));
    await waitFor(() => expect(sentTexts()).toEqual(["By the way", "First"]));
    expect(queued()).toEqual(["Second"]);
  });
});

describe("commands at awkward moments", () => {
  it("says there is nothing to rename for /rename in an empty chat", async () => {
    const user = userEvent.setup();
    await show();
    // The menu writes the name out, for a title to follow; none does.
    await user.type(box(), "/rename{Enter}");
    expect(box()).toHaveValue("/rename ");
    await user.keyboard("{Enter}");
    expect(await alert()).toHaveTextContent("There is no chat to rename yet.");
    expect(calls("POST", "/api/agents/chats")).toHaveLength(0);
  });

  it("changes the model under a turn that runs, from its list", async () => {
    const user = userEvent.setup();
    commands = [command("model", "<model>")];
    await showChat({ status: "working" });
    await user.type(box(), "/model opus");
    await waitFor(() => expect(screen.getAllByRole("option")).toHaveLength(1));
    await user.click(screen.getByRole("option", { name: /Opus 5\.5/ }));
    await waitFor(() => expect(calls("POST", "/api/agents/chats/c1/model")).toHaveLength(1));
    expect(calls("POST", "/api/agents/chats/c1/model")[0]?.[1]).toMatchObject({
      body: { model: "claude-opus-5-5" },
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(box()).toHaveValue("");
    expect(calls("POST", "/api/agents/chats/c1/interrupt")).toHaveLength(0);
    expect(queued()).toEqual([]);
  });
});

describe("the pointer in the text bar", () => {
  it("goes to the text field from the bar's padding, and is left alone in the field", async () => {
    await show();
    box().blur();
    expect(fireEvent.pointerDown(box())).toBe(true);
    expect(box()).not.toHaveFocus();
    expect(fireEvent.pointerDown(bar())).toBe(false);
    expect(box()).toHaveFocus();
  });

  const options = () => screen.getAllByRole("option");
  const highlighted = () => options().findIndex((row) => row.ariaSelected === "true");

  it("moves the highlight that Enter then takes, in each of the lists", async () => {
    const user = userEvent.setup();
    commands = [command("effort", "[low|medium|high]")];
    files = ["src/one.ts", "src/two.ts"];
    await showChat();

    await user.type(box(), "/");
    await waitFor(() => expect(options().length).toBeGreaterThan(2));
    fireEvent.pointerMove(options()[2] as HTMLElement);
    expect(highlighted()).toBe(2);
    await user.clear(box());

    await user.type(box(), "/effort ");
    await waitFor(() => expect(options()).toHaveLength(3));
    fireEvent.pointerMove(options()[1] as HTMLElement);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(sentTexts()).toEqual(["/effort medium"]));

    await user.type(box(), "See @src");
    await waitFor(() => expect(options()).toHaveLength(2));
    const second = options()[1] as HTMLElement;
    const path = second.getAttribute("aria-label");
    fireEvent.pointerMove(second);
    await user.keyboard("{Enter}");
    expect(box()).toHaveValue(`See ${path} `);
  });
});

describe("a pane that changes size", () => {
  const watching = new Map<Element, Set<() => void>>();
  class FakeResizeObserver {
    constructor(private readonly changed: () => void) {}
    observe(element: Element) {
      watching.set(element, (watching.get(element) ?? new Set()).add(this.changed));
    }
    disconnect() {
      for (const changed of watching.values()) changed.delete(this.changed);
    }
  }
  const resized = (element: Element) =>
    act(() => {
      for (const changed of [...(watching.get(element) ?? [])]) changed();
    });
  beforeEach(() => {
    watching.clear();
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  });

  it("fits the text field to its text again when it wraps differently, not when it only grew", async () => {
    const size = { width: 400, height: 40 };
    vi.spyOn(HTMLTextAreaElement.prototype, "clientWidth", "get").mockImplementation(
      () => size.width,
    );
    vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockImplementation(
      () => size.height,
    );
    await show();
    expect(box().style.height).toBe("40px");
    size.height = 60;
    resized(box());
    expect(box().style.height).toBe("40px");
    size.width = 200;
    resized(box());
    expect(box().style.height).toBe("60px");
    // A very long text scrolls in the field instead of filling the pane.
    size.width = 100;
    size.height = 5000;
    resized(box());
    expect(box().style.overflowY).toBe("auto");
    expect(Number.parseFloat(box().style.height)).toBeLessThan(1000);
  });

  it("keeps a list over the text bar inside the pane", async () => {
    const user = userEvent.setup();
    let top = 500;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return { top: this.classList.contains("ag-bar") ? top : 100 } as DOMRect;
    });
    await show();
    await user.type(box(), "/");
    const room = () => bar().style.getPropertyValue("--ag-menu-room");
    // 400 between the pane's top and the bar's, less a gap at both ends.
    expect(room()).toBe("384px");
    top = 300;
    resized(document.querySelector(".ag-root") as Element);
    expect(room()).toBe("184px");
    // Closed: nobody looks any more.
    await user.clear(box());
    top = 250;
    resized(document.querySelector(".ag-root") as Element);
    expect(room()).toBe("184px");
  });
});
