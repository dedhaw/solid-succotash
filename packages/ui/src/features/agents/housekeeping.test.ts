import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => vi.fn());
vi.mock("../../lib/daemon", async (original) => ({
  ...(await original<typeof import("../../lib/daemon")>()),
  api,
}));

import { DaemonError } from "../../lib/daemon";
import { chatAlive, fetchChatSettings, noteTyping, TYPING_EVERY_MS } from "./housekeeping";

beforeEach(() => {
  api.mockReset();
  api.mockResolvedValue(undefined);
});

describe("chatAlive", () => {
  it("counts a chat that is asleep, and not one that ended", () => {
    expect(chatAlive({ running: true })).toBe(true);
    expect(chatAlive({ running: false, asleep: true })).toBe(true);
    expect(chatAlive({ running: false })).toBe(false);
  });
});

describe("noteTyping", () => {
  it("tells the daemon at most once a minute for each chat", () => {
    noteTyping({ id: "a", running: true }, 0);
    noteTyping({ id: "a", running: true }, TYPING_EVERY_MS - 1);
    noteTyping({ id: "b/c", running: true }, 1);
    noteTyping({ id: "a", running: true }, TYPING_EVERY_MS);
    expect(api.mock.calls.map(([path]) => path)).toEqual([
      "/api/agents/chats/a/typing",
      "/api/agents/chats/b%2Fc/typing",
      "/api/agents/chats/a/typing",
    ]);
  });

  it("says nothing of a chat without a process, and does not mind a refusal", () => {
    noteTyping({ id: "asleep", running: false }, 0);
    expect(api).not.toHaveBeenCalled();
    api.mockRejectedValue(new Error("no such route"));
    noteTyping({ id: "older", running: true }, 0);
    expect(api).toHaveBeenCalledTimes(1);
  });
});

describe("fetchChatSettings", () => {
  it("is null on a daemon that has none, and fails for any other reason", async () => {
    api.mockRejectedValue(new DaemonError(404, "not_found", "no route"));
    expect(await fetchChatSettings()).toBeNull();
    api.mockRejectedValue(new Error("down"));
    await expect(fetchChatSettings()).rejects.toThrow("down");
  });
});
