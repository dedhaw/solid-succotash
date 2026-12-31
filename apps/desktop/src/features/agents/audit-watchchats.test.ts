/**
 * audit: the one list of chats every per-workspace list is made from (the
 * sidebar's status, the tray's Agents tab, the bell, the agent tabs).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonEvent } from "../../lib/events";
import type { ChatSession } from "./chat";

const api = vi.fn();
let deliver: (event: DaemonEvent) => void = () => {};

vi.mock("../../lib/daemon", () => ({ api: (...args: unknown[]) => api(...args) }));
vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: DaemonEvent) => void) => {
    deliver = handler;
    return () => {};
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

const event = (kind: string, payload: unknown): DaemonEvent => ({
  topic: chat.CHAT_TOPIC,
  kind,
  payload,
  ts_ms: 1,
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  api.mockReset();
});

describe("audit: watchChats after a request for the list failed", () => {
  it("still tells its watchers about a chat that starts afterwards", async () => {
    api.mockResolvedValueOnce([session()]);
    const seen: ChatSession[][] = [];
    const stop = chat.watchChats((sessions) => seen.push(sessions));
    await settle();
    expect(seen.at(-1)?.map((each) => each.id)).toEqual(["c1"]);

    // The stream reconnects; the list is asked for again and that one request fails
    // (the daemon is still starting, a proxy hiccup).
    api.mockRejectedValueOnce(new Error("503"));
    deliver({ topic: "connection", kind: "open", payload: {}, ts_ms: 2 });
    await settle();

    // The stream itself is fine: a new chat is announced on it.
    deliver(event("session", session({ id: "c2", seq: 1 })));
    await settle();
    expect(seen.at(-1)?.map((each) => each.id)).toContain("c2");
    stop();
  });
});
