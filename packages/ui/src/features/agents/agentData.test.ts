import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonEvent } from "../../lib/events";
import {
  harnessFor,
  lastMode,
  modelFor,
  rememberMode,
  resetAgentData,
  useAgentData,
  useAgentFeed,
} from "./agentData";
import type { ChatSession } from "./chat";
import type { Provider, ProviderModels, Session } from "./types";

const handlers = vi.hoisted(() => new Set<(event: DaemonEvent) => void>());
vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: DaemonEvent) => void) => {
    handlers.add(handler);
    return () => handlers.delete(handler);
  },
}));
const api = vi.hoisted(() => vi.fn());
vi.mock("../../lib/daemon", async (original) => ({
  ...(await original<typeof import("../../lib/daemon")>()),
  api: (...args: unknown[]) => api(...args),
}));
const { DaemonError } = await import("../../lib/daemon");

const provider = (id: string, more: Partial<Provider & { chat: boolean }> = {}) =>
  ({
    id,
    name: id,
    installed: true,
    version: null,
    auth: "signed_in",
    can_login: true,
    can_logout: true,
    builtin: true,
    chat: true,
    ...more,
  }) as Provider;
const section = (id: string, models: string[] = []): ProviderModels => ({
  provider: id,
  name: id,
  chat: true,
  default_label: null,
  models: models.map((model) => ({ id: model, name: model, description: null })),
});
const session = (id: string): Session => ({
  id,
  provider: "codex",
  worktree: "/a",
  terminal_id: `t-${id}`,
  title: "Codex",
  status: "running",
  exit_code: null,
  started_at_ms: 1,
});
const chat = (id: string, seq = 1, title = "Fix it"): ChatSession => ({
  id,
  provider: "claude",
  worktree: "/a",
  title,
  status: "idle",
  running: true,
  model: null,
  cost_usd: null,
  pending: [],
  subagents: [],
  started_at_ms: 1,
  updated_at_ms: 1,
  seq,
});

const data = () => useAgentData.getState();
const asked = (path: string) => api.mock.calls.filter(([called]) => called === path).length;
const settle = () => act(async () => {});
const emit = async (topic: string, kind: string) => {
  await act(async () => {
    for (const handler of [...handlers]) handler({ topic, kind, payload: {}, ts_ms: 1 });
  });
};

/** What the daemon answers, by path. An error is thrown. */
let answers: Record<string, unknown>;

beforeEach(() => {
  handlers.clear();
  localStorage.clear();
  resetAgentData();
  answers = {
    "/api/agents/providers": [provider("claude")],
    "/api/agents/models": [section("claude")],
    "/api/agents/sessions": [],
    "/api/agents/chats": [],
  };
  api.mockReset();
  api.mockImplementation(async (path: string) => {
    const answer = answers[path];
    if (answer instanceof Error) throw answer;
    return answer;
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("what the tabs share", () => {
  it("is asked for once for all of them, and watched until the last one has gone", async () => {
    const first = renderHook(() => useAgentFeed());
    const second = renderHook(() => useAgentFeed());
    await settle();
    expect(asked("/api/agents/providers")).toBe(1);
    expect(data().providers).toHaveLength(1);
    first.unmount();
    expect(handlers.size).toBeGreaterThan(0);
    second.unmount();
    expect(handlers.size).toBe(0);
  });

  it("is read again when the connection is back, and after a sign-in's terminal has ended", async () => {
    const { unmount } = renderHook(() => useAgentFeed());
    await settle();
    const counts = () =>
      ["providers", "models", "sessions"].map((what) => asked(`/api/agents/${what}`));
    expect(counts()).toEqual([1, 1, 1]);
    await emit("connection", "close");
    await emit("terminal", "created");
    expect(counts()).toEqual([1, 1, 1]);
    await emit("connection", "open");
    expect(counts()).toEqual([2, 2, 2]);
    await emit("connection", "lagged");
    expect(counts()).toEqual([3, 3, 3]);
    await emit("terminal", "exited");
    expect(counts()).toEqual([4, 4, 3]);
    await emit("agents", "finished");
    expect(counts()).toEqual([4, 4, 4]);
    unmount();
  });

  it("stays as it was when the daemon does not answer", async () => {
    await data().loadProviders();
    await data().loadModels();
    await data().loadSessions();
    const { providers, models, sessions } = data();
    for (const path of Object.keys(answers)) answers[path] = new Error("offline");
    await data().loadProviders();
    await data().loadModels();
    await data().loadSessions();
    expect(data()).toMatchObject({ providers, models, sessions });
  });

  it("offers the providers themselves, less the signed-out ones, on a daemon without models", async () => {
    answers["/api/agents/models"] = new DaemonError(404, "not_found", "no such route");
    answers["/api/agents/providers"] = [
      provider("claude"),
      provider("codex", { auth: "signed_out" }),
      provider("gemini", { installed: false }),
    ];
    // The models are answered first: the providers are then asked for.
    await data().loadModels();
    expect(data().models?.map((entry) => entry.provider)).toEqual(["claude"]);
    // And they follow the providers from then on.
    answers["/api/agents/providers"] = [provider("claude"), provider("codex")];
    await data().loadProviders();
    expect(data().models?.map((entry) => entry.provider)).toEqual(["claude", "codex"]);
  });
});

describe("the terminal agents", () => {
  it("are what the newest request says, whichever answer comes last", async () => {
    const late: ((sessions: Session[]) => void)[] = [];
    api.mockImplementation(
      () =>
        new Promise((resolve) => {
          late.push(resolve);
        }),
    );
    const old = data().loadSessions();
    const now = data().loadSessions();
    late[1]?.([session("new")]);
    await now;
    late[0]?.([session("old")]);
    await old;
    expect(data().sessions?.map((each) => each.id)).toEqual(["new"]);
  });

  it("have one that was just started at once, and once", () => {
    data().noteSession(session("s1"));
    expect(data().sessions?.map((each) => each.id)).toEqual(["s1"]);
    const before = data().sessions;
    data().noteSession(session("s1"));
    expect(data().sessions).toBe(before);
    data().noteSession(session("s2"));
    expect(data().sessions?.map((each) => each.id)).toEqual(["s1", "s2"]);
  });
});

describe("the list of chats", () => {
  it("has a chat started before the list came, until the list has it itself", async () => {
    data().noteChat(chat("mine"));
    // One chat is not the list.
    expect(data().chats).toBeNull();
    answers["/api/agents/chats"] = [chat("other")];
    const { unmount } = renderHook(() => useAgentFeed());
    await settle();
    expect(data().chats?.map((each) => each.id)).toEqual(["other", "mine"]);

    answers["/api/agents/chats"] = [chat("other"), chat("mine", 4, "From the daemon")];
    await emit("connection", "open");
    expect(data().chats?.map((each) => each.title)).toEqual(["Fix it", "From the daemon"]);
    // Gone from the daemon since: it is not kept on this window's word.
    answers["/api/agents/chats"] = [chat("other")];
    await emit("connection", "open");
    expect(data().chats?.map((each) => each.id)).toEqual(["other"]);
    unmount();
  });

  it("takes a newer word on a chat, not an older one", () => {
    useAgentData.setState({ chats: [chat("a", 5, "now"), chat("b")] });
    data().noteChat(chat("a", 4, "before"));
    data().noteChat(chat("a", 5, "same"));
    expect(data().chats?.[0]?.title).toBe("now");
    data().noteChat(chat("a", 6, "newer"));
    expect(data().chats?.map((each) => each.title)).toEqual(["newer", "Fix it"]);
  });

  it("is empty on a daemon from before chats, and not known on one that does not answer", async () => {
    answers["/api/agents/chats"] = new DaemonError(503, "internal", "starting");
    const starting = renderHook(() => useAgentFeed());
    await settle();
    expect(data().chats).toBeNull();
    starting.unmount();
    answers["/api/agents/chats"] = new DaemonError(404, "not_found", "no such route");
    const old = renderHook(() => useAgentFeed());
    await settle();
    expect(data().chats).toEqual([]);
    old.unmount();
  });
});

describe("what was picked last", () => {
  it("is offered to the next tab, unless it cannot be used any more", () => {
    data().pick("t1", "codex", "gpt");
    const both = [provider("claude"), provider("codex")];
    const models = [section("claude"), section("codex", ["gpt"])];
    expect(harnessFor("t2", { ...data(), providers: both, models })).toBe("codex");
    expect(modelFor("t2", "codex", { ...data(), models })).toBe("gpt");
    // Signed out since: it has no section. Then: it was removed.
    expect(harnessFor("t2", { ...data(), providers: both, models: [section("claude")] })).toBe(
      "claude",
    );
    expect(harnessFor("t2", { ...data(), providers: [provider("claude")], models: null })).toBe(
      "claude",
    );
    // The model is gone from the harness's list: its default.
    expect(modelFor("t2", "codex", { ...data(), models: [section("codex")] })).toBeNull();
  });

  it("falls back on one that can chat, then the workspace's, then any there is", () => {
    const terminalOnly = (id: string) => provider(id, { chat: false });
    const state = { picked: {}, models: null };
    expect(
      harnessFor("t", { ...state, providers: [terminalOnly("codex"), provider("claude")] }),
    ).toBe("claude");
    const none = [terminalOnly("codex"), terminalOnly("gemini")];
    expect(harnessFor("t", { ...state, providers: none }, "gemini")).toBe("gemini");
    expect(harnessFor("t", { ...state, providers: none }, "unknown")).toBe("codex");
    expect(harnessFor("t", { ...state, providers: [] })).toBe("claude");
  });

  it("gives way to the agent and model set under Settings, which a pick in a tab does not change", () => {
    const both = [provider("claude"), provider("codex")];
    const models = [section("claude", ["opus"]), section("codex", ["gpt"])];
    data().pick("t1", "codex", "gpt");
    data().setUsual({ provider: "claude", model: "opus" });
    expect(harnessFor("t2", { ...data(), providers: both, models })).toBe("claude");
    expect(modelFor("t2", "claude", { ...data(), models })).toBe("opus");
    // The tab it was picked in keeps its own, and the next tab does not follow it.
    expect(harnessFor("t1", { ...data(), providers: both, models })).toBe("codex");
    expect(modelFor("t1", "codex", { ...data(), models })).toBe("gpt");
    data().pick("t3", "codex", "gpt");
    expect(harnessFor("t4", { ...data(), providers: both, models })).toBe("claude");
    // Another harness in a tab is on what was picked last with it, not on the set model.
    expect(modelFor("t4", "codex", { ...data(), models })).toBe("gpt");

    // Kept for the next launch.
    resetAgentData();
    expect(data().usual).toEqual({ provider: "claude", model: "opus" });

    // Signed out since: what was picked last, until it is back.
    const signedOut = [section("codex", ["gpt"])];
    expect(harnessFor("t2", { ...data(), providers: both, models: signedOut })).toBe("codex");
    expect(modelFor("t2", "codex", { ...data(), models: signedOut })).toBe("gpt");
    // Its model is no longer listed: the harness's own default.
    expect(modelFor("t2", "claude", { ...data(), models: [section("claude")] })).toBeNull();

    data().setUsual(null);
    expect(localStorage.getItem("agents.default")).toBeNull();
    expect(harnessFor("t2", { ...data(), providers: both, models })).toBe("codex");
  });

  it("draws the empty chats again when the setting changes, here or in another window", () => {
    const before = data().picked;
    data().setUsual({ provider: "claude", model: null });
    expect(data().picked).not.toBe(before);
    expect(modelFor("t", "claude", { ...data(), models: null })).toBeNull();

    const then = data().picked;
    localStorage.setItem("agents.default", JSON.stringify({ provider: "codex", model: "gpt" }));
    window.dispatchEvent(new StorageEvent("storage", { key: "agents.default" }));
    expect(data().usual).toEqual({ provider: "codex", model: "gpt" });
    expect(data().picked).not.toBe(then);
  });

  it("ignores a stored setting that is not one", () => {
    for (const junk of ["{", "7", '"claude"', '{"provider":""}', '{"model":"opus"}']) {
      localStorage.setItem("agents.default", junk);
      resetAgentData();
      expect(data().usual).toBeNull();
    }
  });

  it("starts the next chat in auto when what is remembered is no mode", () => {
    localStorage.setItem("agents.mode", "root");
    expect(lastMode()).toBe("auto");
    rememberMode("plan", "claude");
    expect(lastMode()).toBe("plan");
  });

  it("lasts for the window when nothing can be stored", () => {
    const refuse = () => {
      throw new DOMException("denied", "SecurityError");
    };
    vi.stubGlobal("localStorage", {
      getItem: refuse,
      setItem: refuse,
      removeItem: refuse,
      clear: () => {},
    });
    expect(lastMode()).toBe("auto");
    expect(() => rememberMode("plan", "claude")).not.toThrow();
    data().pick("t1", "codex", "gpt");
    expect(harnessFor("t1", { ...data(), providers: [provider("codex")], models: null })).toBe(
      "codex",
    );
    expect(modelFor("t1", "codex", { ...data(), models: null })).toBe("gpt");
  });
});
