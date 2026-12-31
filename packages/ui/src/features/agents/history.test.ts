import { describe, expect, it } from "vitest";
import type { ChatItem, ChatSession } from "./chat";
import { chatMark, chatTitle, cleanTitle, historyRows, midTurn, retryOf } from "./history";

const chat = (more: Partial<ChatSession> = {}): ChatSession => ({
  id: "c1",
  provider: "claude",
  worktree: "/code/app",
  title: "Fix it",
  status: "idle",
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

const said = (id: string, text: string): ChatItem => ({ id, at_ms: 0, type: "user", text });
const says = (id: string): ChatItem => ({
  id,
  at_ms: 0,
  type: "assistant",
  text: "On it.",
  streaming: false,
});
const ends = (id: string, ok: boolean, interrupted = false): ChatItem => ({
  id,
  at_ms: 0,
  type: "result",
  ok,
  interrupted,
  error: ok || interrupted ? null : "It failed.",
  duration_ms: 1,
});
const dies = (id: string): ChatItem => ({ id, at_ms: 0, type: "error", message: "It died." });

describe("historyRows", () => {
  const chats = [
    chat({ id: "old", title: "Add the login page", updated_at_ms: 10 }),
    chat({ id: "new", title: "Fix the redirect", updated_at_ms: 30 }),
    chat({ id: "mid", title: "Login tests", updated_at_ms: 20 }),
  ];

  it("puts the chat updated last first, and leaves the list given as it was", () => {
    expect(historyRows(chats, "").map((row) => row.id)).toEqual(["new", "mid", "old"]);
    expect(chats.map((row) => row.id)).toEqual(["old", "new", "mid"]);
  });

  it("keeps the chats whose title has what is typed, in any case", () => {
    expect(historyRows(chats, " LOGIN ").map((row) => row.id)).toEqual(["mid", "old"]);
    expect(historyRows(chats, "nothing")).toEqual([]);
  });
});

describe("chatMark", () => {
  it("says who works, who waits for a person, and whose agent has gone", () => {
    expect(chatMark(chat({ status: "working" }))).toBe("working");
    expect(chatMark(chat({ status: "needs" }))).toBe("needs");
    expect(chatMark(chat({ status: "done", running: false }))).toBe("ended");
    expect(chatMark(chat({ status: "failed", running: false }))).toBe("ended");
    // Between turns with its agent alive: nothing to say.
    expect(chatMark(chat({ status: "idle" }))).toBeNull();
    expect(chatMark(chat({ status: "done" }))).toBeNull();
    // Shut down while idle: it did not end.
    expect(chatMark(chat({ status: "done", running: false, asleep: true }))).toBeNull();
  });

  it("says that a chat works while its sub-agent goes on after the turn", () => {
    expect(chatMark(chat({ status: "done", still_working: true }))).toBe("working");
  });

  it("reads a request nobody answered as waiting, whatever the status says", () => {
    const pending = [{ request_id: "r", tool: "Bash", kind: "command", target: "ls" }];
    expect(chatMark(chat({ status: "working", pending } as Partial<ChatSession>))).toBe("needs");
  });

  it("knows the middle of a turn", () => {
    expect(midTurn(chat({ status: "working" }))).toBe(true);
    expect(midTurn(chat({ status: "needs" }))).toBe(true);
    expect(midTurn(chat({ status: "done" }))).toBe(false);
  });
});

describe("titles", () => {
  it("are not said where they only repeat the harness", () => {
    expect(chatTitle(chat({ title: "Fix it" }), "Claude Code")).toBe("Fix it");
    expect(chatTitle(chat({ title: "Claude Code" }), "Claude Code")).toBeNull();
    expect(chatTitle(chat({ title: "  " }), "Claude Code")).toBeNull();
    expect(chatTitle(undefined, "Claude Code")).toBeNull();
  });

  it("are one line with no white space around them", () => {
    expect(cleanTitle("  Fix\n the   redirect ")).toBe("Fix the redirect");
  });
});

describe("retryOf", () => {
  it("is the last message when its turn failed or was stopped", () => {
    expect(retryOf([said("u", "go"), says("a"), ends("r", false)])).toBe("go");
    expect(retryOf([said("u", "go"), ends("r", false, true)])).toBe("go");
    expect(
      retryOf([said("u1", "one"), ends("r1", true), said("u2", "two"), ends("r2", false)]),
    ).toBe("two");
  });

  it("is the last message when the agent died in its turn", () => {
    expect(retryOf([said("u", "go"), says("a"), dies("e")])).toBe("go");
    expect(retryOf([said("u", "go"), ends("r", false, true), dies("e")])).toBe("go");
  });

  it("is nothing when the last turn ended well, still runs, or is empty", () => {
    expect(retryOf([])).toBeNull();
    expect(retryOf([said("u", "go"), ends("r", true)])).toBeNull();
    expect(retryOf([said("u", "go"), says("a")])).toBeNull();
    // The agent died after a turn that was over: nothing to do again.
    expect(retryOf([said("u", "go"), ends("r", true), dies("e")])).toBeNull();
    // An older turn failed; a newer message is on its way.
    expect(retryOf([said("u1", "one"), ends("r", false), said("u2", "two")])).toBeNull();
  });

  it("is nothing when the transcript has no message of the person to send again", () => {
    expect(retryOf([dies("e")])).toBeNull();
    expect(retryOf([says("a"), ends("r", false)])).toBeNull();
  });

  it("is nothing for a turn the agent began by itself", () => {
    expect(retryOf([said("u", "go"), ends("r1", true), says("a"), ends("r2", false)])).toBeNull();
  });
});
