import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonEvent } from "../../lib/events";
import type { ChatItem, ChatSession, ChatTranscript } from "./chat";
import type { Provider } from "./types";

const api = vi.fn();
let deliver: (event: DaemonEvent) => void = () => {};
const unsubscribe = vi.fn();

vi.mock("../../lib/daemon", () => ({ api: (...args: unknown[]) => api(...args) }));
vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: DaemonEvent) => void) => {
    deliver = handler;
    return unsubscribe;
  },
}));

const chat = await import("./chat");

function session(overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    id: "c1",
    provider: "claude",
    worktree: "/repo/wt",
    title: "Fix it",
    status: "working",
    running: true,
    model: null,
    cost_usd: null,
    pending: [],
    subagents: [],
    started_at_ms: 1,
    updated_at_ms: 1,
    seq: 2,
    ...overrides,
  };
}

const user: ChatItem = { id: "i1", at_ms: 1, type: "user", text: "Fix it" };

function transcript(overrides: Partial<ChatSession> = {}, items: ChatItem[] = [user]) {
  return { session: session(overrides), items } satisfies ChatTranscript;
}

function event(kind: string, payload: unknown): DaemonEvent {
  return { topic: "agent_chat", kind, payload, ts_ms: 0 };
}

function itemEvent(seq: number, item: ChatItem, sessionId = "c1") {
  return event("item", { session_id: sessionId, seq, item });
}

function deltaEvent(seq: number, text: string, itemId = "i2") {
  return event("delta", { session_id: "c1", seq, item_id: itemId, text });
}

const answer: ChatItem = { id: "i2", at_ms: 2, type: "assistant", text: "Loo", streaming: true };

/** Lets resolved fetches run their callbacks. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  api.mockReset();
  unsubscribe.mockReset();
});

describe("applyChatEvent", () => {
  it("adds new items, replaces known ones and appends streamed text", () => {
    let state: ChatTranscript = transcript();
    state = chat.applyChatEvent(state, itemEvent(3, answer));
    state = chat.applyChatEvent(state, deltaEvent(4, "king"));
    expect(state.items).toEqual([user, { ...answer, text: "Looking" }]);
    expect(state.session.seq).toBe(4);

    state = chat.applyChatEvent(
      state,
      itemEvent(5, { ...answer, text: "Looking.", streaming: false }),
    );
    expect(state.items).toHaveLength(2);
    expect(state.items[1]).toMatchObject({ text: "Looking.", streaming: false });
  });

  it("ignores what the transcript already includes, other sessions and other topics", () => {
    const state = transcript({ seq: 5 });
    expect(chat.applyChatEvent(state, itemEvent(5, answer))).toBe(state);
    expect(chat.applyChatEvent(state, deltaEvent(4, "x", "i1"))).toBe(state);
    expect(chat.applyChatEvent(state, itemEvent(9, answer, "other"))).toBe(state);
    expect(chat.applyChatEvent(state, event("session", session({ seq: 5, status: "done" })))).toBe(
      state,
    );
    expect(
      chat.applyChatEvent(state, { topic: "agents", kind: "item", payload: {}, ts_ms: 0 }),
    ).toBe(state);
    expect(chat.applyChatEvent(state, event("item", null))).toBe(state);
  });

  it("keeps its items over a kind of event it does not know", () => {
    const state = transcript();
    const after = chat.applyChatEvent(
      state,
      event("hologram", { session_id: "c1", seq: 3, item: answer }),
    );
    expect(after.items).toEqual([user]);
    expect(after.session.status).toBe("working");
  });

  it("is working from a new message of the user on, before the daemon says so", () => {
    const idle = transcript({ status: "idle" });
    const next: ChatItem = { id: "i9", at_ms: 9, type: "user", text: "And the tests" };
    const state = chat.applyChatEvent(idle, itemEvent(3, next));
    expect(state.session).toMatchObject({ status: "working", seq: 3 });
    expect(idle.session.status).toBe("idle");
    // Any other item, and a user item it already has, say nothing about a turn.
    expect(chat.applyChatEvent(idle, itemEvent(3, answer)).session.status).toBe("idle");
    expect(chat.applyChatEvent(idle, itemEvent(3, user)).session.status).toBe("idle");
  });

  it("takes a newer session as it is, and does not mutate its input", () => {
    const state = transcript();
    const needs = session({
      seq: 3,
      status: "needs",
      pending: [
        {
          request_id: "r1",
          item_id: "i2",
          tool: "Bash",
          kind: "command",
          target: "npm i",
          at_ms: 3,
        },
      ],
    });
    const next = chat.applyChatEvent(state, event("session", needs));
    expect(next.session).toEqual(needs);
    expect(next.items).toBe(state.items);
    expect(state.session.status).toBe("working");
  });
});

describe("applyChatListEvent", () => {
  it("adds, updates and removes sessions", () => {
    let list: ChatSession[] = [];
    list = chat.applyChatListEvent(list, event("session", session({ seq: 1 })));
    list = chat.applyChatListEvent(list, event("session", session({ id: "c2", seq: 1 })));
    list = chat.applyChatListEvent(list, event("session", session({ seq: 4, status: "needs" })));
    expect(list.map((s) => [s.id, s.status])).toEqual([
      ["c1", "needs"],
      ["c2", "working"],
    ]);
    // An older event that arrives late changes nothing.
    expect(chat.applyChatListEvent(list, event("session", session({ seq: 3 })))).toBe(list);
    expect(chat.applyChatListEvent(list, itemEvent(9, answer))).toBe(list);
    list = chat.applyChatListEvent(list, event("removed", { id: "c1" }));
    expect(list.map((s) => s.id)).toEqual(["c2"]);
    expect(chat.applyChatListEvent(list, event("removed", { id: "gone" }))).toBe(list);
  });
});

describe("watchChat", () => {
  it("applies events that arrived during the fetch, without repeating the snapshot's", async () => {
    let resolve: (value: ChatTranscript) => void = () => {};
    api.mockReturnValueOnce(new Promise<ChatTranscript>((r) => (resolve = r)));
    const seen: (ChatTranscript | null)[] = [];
    const stop = chat.watchChat("c1", (next) => seen.push(next));

    // seq 3 is already in the snapshot below; seq 4 is not.
    deliver(itemEvent(3, answer));
    deliver(deltaEvent(4, "king"));
    resolve(transcript({ seq: 3 }, [user, answer]));
    await settle();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.items[1]).toMatchObject({ text: "Looking" });

    deliver(deltaEvent(5, "!"));
    expect(seen[1]?.items[1]).toMatchObject({ text: "Looking!" });
    // Another chat's events are not this watcher's business.
    deliver(itemEvent(1, answer, "other"));
    expect(seen).toHaveLength(2);

    stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
    deliver(deltaEvent(6, "?"));
    expect(seen).toHaveLength(2);
  });

  it("refetches after a reconnect and after a gap, and reports removal", async () => {
    api.mockResolvedValue(transcript({ seq: 2 }));
    const seen: (ChatTranscript | null)[] = [];
    chat.watchChat("c1", (next) => seen.push(next));
    await settle();
    expect(api).toHaveBeenCalledTimes(1);

    deliver({ topic: "connection", kind: "open", payload: {}, ts_ms: 0 });
    await settle();
    expect(api).toHaveBeenCalledTimes(2);

    // seq 3 never arrived.
    deliver(deltaEvent(4, "lost"));
    await settle();
    expect(api).toHaveBeenCalledTimes(3);
    expect(seen).toHaveLength(3);

    deliver(event("removed", { id: "c1" }));
    expect(seen.at(-1)).toBeNull();
  });

  it("takes an event of a kind it does not know as seen, not as a gap", async () => {
    api.mockResolvedValue(transcript({ seq: 2 }));
    const seen: (ChatTranscript | null)[] = [];
    chat.watchChat("c1", (next) => seen.push(next));
    await settle();

    // From a newer daemon.
    deliver(event("brand_new", { session_id: "c1", seq: 3 }));
    deliver(itemEvent(4, answer));
    await settle();
    expect(api).toHaveBeenCalledTimes(1);
    expect(seen.at(-1)?.items).toContainEqual(answer);
  });

  it("hands a failed fetch to onError", async () => {
    const failure = new Error("not found");
    api.mockRejectedValueOnce(failure);
    const onChange = vi.fn();
    const onError = vi.fn();
    const stop = chat.watchChat("nope", onChange, onError);
    await settle();
    expect(onError).toHaveBeenCalledWith(failure);
    expect(onChange).not.toHaveBeenCalled();
    // Or it asks again half a second later, in the middle of another test.
    stop();
  });
});

describe("watchChat, when a fetch fails", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  /** Lets settled fetches run their callbacks, without moving the clock. */
  const flush = () => vi.advanceTimersByTimeAsync(0);

  it("fetches again, waiting longer each time, until it works", async () => {
    api.mockRejectedValueOnce(new Error("offline"));
    api.mockRejectedValueOnce(new Error("offline"));
    api.mockResolvedValueOnce(transcript({ seq: 3 }, [user, answer]));
    const seen: (ChatTranscript | null)[] = [];
    const onError = vi.fn();
    const stop = chat.watchChat("c1", (next) => seen.push(next), onError);
    await flush();
    expect(api).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);

    // What arrives meanwhile is kept for the fetch that works.
    deliver(deltaEvent(4, "king"));
    await vi.advanceTimersByTimeAsync(499);
    expect(api).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(api).toHaveBeenCalledTimes(2);
    // The second wait is twice the first.
    await vi.advanceTimersByTimeAsync(999);
    expect(api).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(api).toHaveBeenCalledTimes(3);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.items[1]).toMatchObject({ text: "Looking" });

    // It worked: nothing more is fetched.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api).toHaveBeenCalledTimes(3);
    stop();
  });

  it("does not ask again for a chat the daemon does not have", async () => {
    api.mockRejectedValueOnce(Object.assign(new Error("no such chat"), { code: "not_found" }));
    const onError = vi.fn();
    chat.watchChat("nope", vi.fn(), onError);
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("stops trying once it is stopped, the chat is removed, or a newer fetch starts", async () => {
    api.mockRejectedValue(new Error("offline"));
    const stop = chat.watchChat("c1", vi.fn());
    await flush();
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api).toHaveBeenCalledTimes(1);

    api.mockClear();
    const seen: (ChatTranscript | null)[] = [];
    chat.watchChat("c1", (next) => seen.push(next));
    await flush();
    deliver(event("removed", { id: "c1" }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([null]);

    // A reconnect starts a new fetch: the old one's retry is not also run.
    api.mockClear();
    const stopThird = chat.watchChat("c1", vi.fn());
    await flush();
    api.mockResolvedValue(transcript());
    deliver({ topic: "connection", kind: "open", payload: {}, ts_ms: 0 });
    await flush();
    expect(api).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(api).toHaveBeenCalledTimes(2);
    stopThird();
  });

  it("reads the transcript again when the daemon says events were missed", async () => {
    api.mockResolvedValue(transcript());
    const stop = chat.watchChat("c1", vi.fn());
    await flush();
    api.mockClear();
    deliver({ topic: "connection", kind: "lagged", payload: { missed: 12 }, ts_ms: 0 });
    await flush();
    expect(api).toHaveBeenCalledTimes(1);
    stop();
  });

  it("keeps a bounded number of events while it waits, and fetches again over the gap", async () => {
    let resolve: (value: ChatTranscript) => void = () => {};
    api.mockReturnValueOnce(new Promise<ChatTranscript>((r) => (resolve = r)));
    const seen: (ChatTranscript | null)[] = [];
    const stop = chat.watchChat("c1", (next) => seen.push(next));
    // Other chats' events are not kept at all.
    for (let seq = 1; seq <= 5000; seq += 1) deliver(itemEvent(seq, answer, "other"));
    for (let seq = 3; seq <= 2503; seq += 1) deliver(deltaEvent(seq, "."));
    // The oldest were dropped, so the snapshot does not join up with the rest.
    api.mockResolvedValueOnce(transcript({ seq: 2503 }, [user, answer]));
    resolve(transcript({ seq: 2 }, [user, answer]));
    await flush();
    expect(api).toHaveBeenCalledTimes(2);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.session.seq).toBe(2503);
    stop();
  });
});

describe("watchChats", () => {
  it("keeps the session list current from events", async () => {
    api.mockResolvedValueOnce([session({ seq: 2 })]);
    const seen: ChatSession[][] = [];
    const stop = chat.watchChats((sessions) => seen.push(sessions));
    deliver(event("session", session({ seq: 3, status: "needs" })));
    await settle();
    expect(seen.at(-1)?.map((s) => s.status)).toEqual(["needs"]);

    deliver(event("session", session({ id: "c2", seq: 1 })));
    expect(seen.at(-1)?.map((s) => s.id)).toEqual(["c1", "c2"]);
    deliver(event("removed", { id: "c1" }));
    expect(seen.at(-1)?.map((s) => s.id)).toEqual(["c2"]);
    stop();
  });

  it("asks the daemon once however many watch, and tells them all", async () => {
    api.mockClear();
    api.mockResolvedValueOnce([session({ seq: 2 })]);
    const first = vi.fn();
    const second = vi.fn();
    const late = vi.fn();
    const stopFirst = chat.watchChats(first);
    const stopSecond = chat.watchChats(second);
    await settle();
    expect(api).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    // One that starts later gets the list that is already known.
    const stopLate = chat.watchChats(late);
    await settle();
    expect(api).toHaveBeenCalledTimes(1);
    expect(late.mock.calls.at(-1)?.[0]).toHaveLength(1);

    stopFirst();
    deliver(event("session", session({ id: "c2", seq: 1 })));
    expect(first).toHaveBeenCalledTimes(1);
    expect(second.mock.calls.at(-1)?.[0]).toHaveLength(2);
    expect(late.mock.calls.at(-1)?.[0]).toHaveLength(2);
    stopSecond();
    stopLate();

    // With nobody left the next watcher starts from a new request.
    api.mockResolvedValueOnce([]);
    const again = vi.fn();
    const stopAgain = chat.watchChats(again);
    await settle();
    expect(api).toHaveBeenCalledTimes(2);
    expect(again).toHaveBeenLastCalledWith([]);
    stopAgain();
  });
});

describe("watchChats when a request for the list fails", () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const ids = (sessions: ChatSession[] | undefined | null) => sessions?.map((each) => each.id);

  it("keeps the list it had and goes on applying events", async () => {
    api.mockResolvedValueOnce([session()]);
    const seen: ChatSession[][] = [];
    const errors: unknown[] = [];
    const stop = chat.watchChats(
      (sessions) => seen.push(sessions),
      (error) => errors.push(error),
    );
    await settle();
    expect(ids(seen.at(-1))).toEqual(["c1"]);

    // The stream reconnects and the one request that follows fails.
    api.mockRejectedValueOnce(new Error("503"));
    deliver({ topic: "connection", kind: "open", payload: {}, ts_ms: 2 });
    await settle();
    expect(errors).toHaveLength(1);
    expect(ids(chat.knownChats())).toEqual(["c1"]);

    // The stream itself is fine: a new chat is announced on it.
    deliver({ topic: chat.CHAT_TOPIC, kind: "session", payload: session({ id: "c2" }), ts_ms: 3 });
    expect(ids(seen.at(-1))).toEqual(["c1", "c2"]);
    stop();
  });

  it("asks again by itself, later each time, until the daemon answers", async () => {
    vi.useFakeTimers();
    try {
      api.mockRejectedValue(new Error("starting"));
      const seen: ChatSession[][] = [];
      const stop = chat.watchChats((sessions) => seen.push(sessions));
      await vi.advanceTimersByTimeAsync(0);
      expect(api).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(api).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1000);
      expect(api).toHaveBeenCalledTimes(2);
      api.mockResolvedValue([session()]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(api).toHaveBeenCalledTimes(3);
      expect(ids(seen.at(-1))).toEqual(["c1"]);
      // Answered: nothing more is asked.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(api).toHaveBeenCalledTimes(3);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets the list at once when the window talks to another daemon", async () => {
    api.mockResolvedValueOnce([session()]);
    const seen: ChatSession[][] = [];
    const stop = chat.watchChats((sessions) => seen.push(sessions));
    await settle();
    expect(ids(seen.at(-1))).toEqual(["c1"]);

    api.mockResolvedValueOnce([session({ id: "theirs" })]);
    chat.reloadChats();
    // One that joins before the answer is not handed the old daemon's chats.
    expect(chat.knownChats()).toBeNull();
    const joined = vi.fn();
    const leave = chat.watchChats(joined);
    await settle();
    expect(ids(seen.at(-1))).toEqual(["theirs"]);
    expect(joined).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id: "theirs" })]);
    leave();
    stop();
  });

  it("does not hand back a chat its own route said is gone", async () => {
    api.mockResolvedValueOnce([session(), session({ id: "c2" })]);
    const seen: ChatSession[][] = [];
    const stop = chat.watchChats((sessions) => seen.push(sessions));
    await settle();

    chat.forgetChat("c1");
    deliver({
      topic: chat.CHAT_TOPIC,
      kind: "session",
      payload: session({ id: "c2", seq: 9 }),
      ts_ms: 3,
    });
    expect(ids(seen.at(-1))).toEqual(["c2"]);
    stop();
    expect(chat.knownChats()).toBeNull();
  });
});

describe("fetchChatCommands", () => {
  it("asks for a provider's commands in a worktree", async () => {
    const commands = [{ name: "compact", description: "", argument_hint: null, aliases: [] }];
    api.mockResolvedValueOnce(commands);
    await expect(chat.fetchChatCommands("claude", "/code/my app")).resolves.toEqual(commands);
    expect(api).toHaveBeenLastCalledWith(
      "/api/agents/commands?provider=claude&worktree=%2Fcode%2Fmy+app",
    );
    // An older daemon's or a proxy's page counts as none.
    api.mockResolvedValueOnce("<html>");
    await expect(chat.fetchChatCommands("claude", "/w")).resolves.toEqual([]);
  });
});

describe("chat API calls", () => {
  it("call the documented routes", async () => {
    api.mockResolvedValue(undefined);
    await chat.startChat({ provider: "claude", worktree: "/w", prompt: "hi" });
    await chat.fetchChat("a/b");
    await chat.sendChatMessage("c1", "more");
    await chat.interruptChat("c1");
    await chat.stopChat("c1");
    await chat.removeChat("c1");
    await chat.answerPermission("c1", "r 1", "allow");
    await chat.answerPermission("c1", "r1", "deny", "not now");
    await chat.answerPermission("c1", "r2", "allow", undefined, "s0");
    await chat.wholeRequest("c1", "r 3");
    await chat.answerQuestion("c1", "q 1", {
      "Which colour?": "blue",
      "Toppings?": ["ham", "cheese"],
    });
    await chat.dismissQuestion("c1", "q2");
    await chat.renameChat("c1", "A new name");
    expect(api.mock.calls).toEqual([
      [
        "/api/agents/chats",
        { method: "POST", body: { provider: "claude", worktree: "/w", prompt: "hi" } },
      ],
      ["/api/agents/chats/a%2Fb"],
      ["/api/agents/chats/c1/messages", { method: "POST", body: { text: "more" } }],
      ["/api/agents/chats/c1/interrupt", { method: "POST" }],
      ["/api/agents/chats/c1/stop", { method: "POST" }],
      ["/api/agents/chats/c1", { method: "DELETE" }],
      ["/api/agents/chats/c1/permissions/r%201", { method: "POST", body: { decision: "allow" } }],
      [
        "/api/agents/chats/c1/permissions/r1",
        { method: "POST", body: { decision: "deny", message: "not now" } },
      ],
      [
        "/api/agents/chats/c1/permissions/r2",
        { method: "POST", body: { decision: "allow", suggestion: "s0" } },
      ],
      ["/api/agents/chats/c1/permissions/r%203"],
      [
        "/api/agents/chats/c1/questions/q%201",
        {
          method: "POST",
          body: { answers: { "Which colour?": "blue", "Toppings?": ["ham", "cheese"] } },
        },
      ],
      ["/api/agents/chats/c1/questions/q2", { method: "POST", body: { dismiss: true } }],
      ["/api/agents/chats/c1/title", { method: "POST", body: { title: "A new name" } }],
    ]);
  });

  it("treats anything that is not a list of chats as none", async () => {
    api.mockResolvedValueOnce({ code: "not_found" });
    expect(await chat.fetchChats()).toEqual([]);
    api.mockResolvedValueOnce([session()]);
    expect(await chat.fetchChats()).toHaveLength(1);
  });
});

describe("providerSupportsChat", () => {
  const provider: Provider = {
    id: "codex",
    name: "Codex",
    installed: true,
    version: null,
    auth: "unknown",
    can_login: true,
    can_logout: true,
    builtin: true,
  };

  it("is true only when the daemon says so", () => {
    expect(chat.providerSupportsChat(provider)).toBe(false);
    expect(chat.providerSupportsChat({ ...provider, chat: false } as Provider)).toBe(false);
    expect(chat.providerSupportsChat({ ...provider, chat: true } as Provider)).toBe(true);
  });
});
