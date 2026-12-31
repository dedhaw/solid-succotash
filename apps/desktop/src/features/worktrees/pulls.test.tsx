import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import type { PullRequest, RepoPulls } from "./api";
import {
  describePull,
  PULLS_POLL_MS,
  pullOf,
  refreshPulls,
  resetPulls,
  usePull,
  usePulls,
} from "./pulls";

/** Handlers registered with the event stream, by topic. */
const handlers = new Map<string, Set<(event: DaemonEvent) => void>>();

vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: DaemonEvent) => void, topic = "*") => {
    const set = handlers.get(topic) ?? new Set();
    handlers.set(topic, set);
    set.add(handler);
    return () => set.delete(handler);
  },
}));

function emit(topic: string, kind: string) {
  for (const handler of handlers.get(topic) ?? []) handler({ topic, kind, payload: {}, ts_ms: 1 });
}

const pull = (over: Partial<PullRequest> = {}): PullRequest => ({
  number: 108,
  title: "Watch the checkout",
  url: "https://github.com/acme/app/pull/108",
  state: "open",
  draft: false,
  checks: "none",
  auto_merge: false,
  conflicts: false,
  review: null,
  ...over,
});

const repoPulls = (pulls: Record<string, PullRequest>, repo = "r1"): RepoPulls => ({
  repo,
  pulls: Object.entries(pulls).map(([path, value]) => ({ path, branch: "feat/x", pull: value })),
  unavailable: null,
});

const PULLS = "/api/worktrees/pulls";

/**
 * A fake daemon whose answers to the pull requests are given by the test, one
 * request at a time: `answer` settles the oldest request still waiting.
 */
function daemon() {
  const asked: URL[] = [];
  const waiting: ((response: Response | Error) => void)[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname !== PULLS) return Promise.resolve(new Response("[]", { status: 200 }));
      asked.push(url);
      return new Promise<Response>((resolve, reject) => {
        waiting.push((reply) => (reply instanceof Error ? reject(reply) : resolve(reply)));
      });
    }),
  );
  const settle = async (reply: Response | Error) => {
    const next = waiting.shift();
    if (!next) throw new Error("no request for the pull requests is waiting");
    await act(async () => {
      next(reply);
      // The reply is read, parsed and shown over a few turns.
      for (let turn = 0; turn < 8; turn++) await Promise.resolve();
    });
  };
  return {
    asked,
    waiting: () => waiting.length,
    answer: (body: unknown, status = 200) => settle(new Response(JSON.stringify(body), { status })),
    fail: () => settle(new TypeError("Failed to fetch")),
  };
}

/** Lets a request that was just asked for reach `fetch`. */
const turn = () =>
  act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });

function visibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  handlers.clear();
  resetPulls();
  setDaemon({ url: "http://daemon.test" });
});

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
  resetPulls();
});

describe("describePull", () => {
  const says = (over: Partial<PullRequest>) => {
    const { icon, tone, status } = describePull(pull(over));
    return `${icon} ${tone} ${status}`;
  };

  it("says merged, closed and draft whatever else is true", () => {
    expect(says({ state: "merged", checks: "failing", conflicts: true })).toBe(
      "merged merged merged",
    );
    expect(says({ state: "closed", checks: "passing" })).toBe("closed muted closed");
    expect(says({ draft: true, checks: "failing" })).toBe("draft muted draft");
  });

  it("says one thing about an open pull request", () => {
    expect(says({})).toBe("open plain open");
    expect(says({ checks: "passing" })).toBe("open ok checks passing");
    expect(says({ review: "approved" })).toBe("open ok approved");
    expect(says({ review: "review_required" })).toBe("open plain open");
    expect(says({ review: "changes_requested" })).toBe("open warn changes requested");
    expect(says({ checks: "pending" })).toBe("open busy checks running");
    expect(says({ auto_merge: true })).toBe("merged busy merging");
    expect(says({ checks: "failing" })).toBe("open danger checks failing");
    expect(says({ conflicts: true })).toBe("open danger conflicts");
  });

  it("lets the most pressing thing win", () => {
    // conflicts > failing > merging > running > changes requested > passing
    expect(says({ conflicts: true, checks: "failing", auto_merge: true })).toBe(
      "open danger conflicts",
    );
    expect(says({ checks: "failing", auto_merge: true })).toBe("open danger checks failing");
    expect(says({ auto_merge: true, checks: "pending", review: "changes_requested" })).toBe(
      "merged busy merging",
    );
    expect(says({ checks: "pending", review: "changes_requested" })).toBe(
      "open busy checks running",
    );
    expect(says({ checks: "passing", review: "changes_requested" })).toBe(
      "open warn changes requested",
    );
    expect(says({ checks: "passing", review: "approved" })).toBe("open ok checks passing");
  });

  it("puts the number, the title and the rest in the tooltip's words", () => {
    expect(describePull(pull({ checks: "passing" }))).toMatchObject({
      label: "#108",
      words: "#108 Watch the checkout — checks passing",
    });
    expect(describePull(pull({ checks: "passing", review: "approved" })).words).toBe(
      "#108 Watch the checkout — checks passing, approved",
    );
    expect(describePull(pull({ checks: "failing", review: "changes_requested" })).words).toBe(
      "#108 Watch the checkout — checks failing, changes requested",
    );
    expect(describePull(pull({ auto_merge: true, checks: "pending" })).words).toBe(
      "#108 Watch the checkout — merging, checks running",
    );
    expect(describePull(pull({ draft: true, conflicts: true })).words).toBe(
      "#108 Watch the checkout — draft, conflicts",
    );
    // Nothing about reviews or checks once it is over.
    expect(describePull(pull({ state: "merged", review: "approved", title: " " })).words).toBe(
      "#108 — merged",
    );
  });
});

describe("the pull requests", () => {
  it("asks nothing while nobody reads", async () => {
    const fake = daemon();
    vi.useFakeTimers();
    emit("worktrees", "created");
    window.dispatchEvent(new Event("focus"));
    refreshPulls(true);
    await vi.advanceTimersByTimeAsync(3 * PULLS_POLL_MS);
    expect(fake.asked).toHaveLength(0);
  });

  it("serves every reader from one request, by worktree path", async () => {
    const fake = daemon();
    const all = renderHook(() => usePulls());
    const login = renderHook(() => usePull("/code/app-login/"));
    const cart = renderHook(() => usePull("/code/app-cart"));
    const none = renderHook(() => usePull(null));
    await turn();
    expect(fake.asked).toHaveLength(1);
    expect(fake.asked[0]?.search).toBe("");
    expect(login.result.current).toBeUndefined();

    await fake.answer([
      repoPulls({ "/code/app-login": pull() }),
      repoPulls({ "/code/other/": pull({ number: 7 }) }, "r2"),
    ]);
    expect(fake.asked).toHaveLength(1);
    expect(login.result.current?.number).toBe(108);
    expect(cart.result.current).toBeUndefined();
    expect(none.result.current).toBeUndefined();
    expect([...all.result.current.keys()]).toEqual(["/code/app-login", "/code/other"]);
    expect(pullOf("/code/other")?.number).toBe(7);
  });

  it("shows nothing for a repository GitHub cannot be asked about", async () => {
    const fake = daemon();
    const all = renderHook(() => usePulls());
    await turn();
    await fake.answer([
      { repo: "r1", pulls: [], unavailable: "gh is not installed" },
      repoPulls({ "/code/b": pull({ number: 2 }) }, "r2"),
    ]);
    expect([...all.result.current.keys()]).toEqual(["/code/b"]);
  });

  it("asks again when something has probably changed", async () => {
    const fake = daemon();
    renderHook(() => usePulls());
    await turn();
    await fake.answer([]);
    let expected = 1;
    const asksAgain = async (cause: () => void) => {
      act(cause);
      await turn();
      expected += 1;
      expect(fake.asked).toHaveLength(expected);
      await fake.answer([]);
    };
    const quiet = async (cause: () => void) => {
      act(cause);
      await turn();
      expect(fake.asked).toHaveLength(expected);
    };

    await asksAgain(() => emit("worktrees", "created"));
    await asksAgain(() => emit("worktrees", "removed"));
    await asksAgain(() => emit("agents", "finished"));
    await asksAgain(() => emit("terminal", "exited"));
    await asksAgain(() => emit("connection", "open"));
    await asksAgain(() => window.dispatchEvent(new Event("focus")));
    await asksAgain(() => visibility("visible"));
    await asksAgain(() => refreshPulls());

    // What says nothing about a branch or its pull request.
    await quiet(() => emit("agents", "started"));
    await quiet(() => emit("agents", "output"));
    await quiet(() => emit("terminal", "started"));
    await quiet(() => visibility("hidden"));
    await quiet(() => window.dispatchEvent(new Event("focus")));
  });

  it("asks once a minute while the window shows, and not while it is hidden", async () => {
    vi.useFakeTimers();
    const fake = daemon();
    const view = renderHook(() => usePulls());
    await turn();
    await fake.answer([]);
    expect(fake.asked).toHaveLength(1);

    await act(() => vi.advanceTimersByTimeAsync(PULLS_POLL_MS - 1));
    expect(fake.asked).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fake.asked).toHaveLength(2);
    await fake.answer([]);

    visibility("hidden");
    await act(() => vi.advanceTimersByTimeAsync(3 * PULLS_POLL_MS));
    expect(fake.asked).toHaveLength(2);

    // Coming back asks at once, then the minutes count again.
    visibility("visible");
    await turn();
    expect(fake.asked).toHaveLength(3);
    await fake.answer([]);

    view.unmount();
    await act(() => vi.advanceTimersByTimeAsync(3 * PULLS_POLL_MS));
    emit("worktrees", "created");
    window.dispatchEvent(new Event("focus"));
    await turn();
    expect(fake.asked).toHaveLength(3);
    for (const topic of ["worktrees", "agents", "terminal", "connection"]) {
      expect(handlers.get(topic)?.size).toBe(0);
    }
  });

  it("follows a request in flight with one more, however much happened meanwhile", async () => {
    const fake = daemon();
    const login = renderHook(() => usePull("/code/app-login"));
    await turn();
    expect(fake.asked).toHaveLength(1);

    act(() => {
      emit("worktrees", "created");
      emit("agents", "finished");
      emit("terminal", "exited");
      emit("connection", "open");
    });
    // The window coming back is answered by the request already on its way.
    act(() => window.dispatchEvent(new Event("focus")));
    await turn();
    expect(fake.asked).toHaveLength(1);

    await fake.answer([repoPulls({ "/code/app-login": pull({ checks: "pending" }) })]);
    expect(login.result.current?.checks).toBe("pending");
    expect(fake.asked).toHaveLength(2);
    await fake.answer([repoPulls({ "/code/app-login": pull({ checks: "passing" }) })]);
    expect(login.result.current?.checks).toBe("passing");
    await turn();
    expect(fake.asked).toHaveLength(2);
    expect(fake.waiting()).toBe(0);
  });

  it("asks GitHub afresh after an agent or a terminal ended, which may have pushed", async () => {
    const fake = daemon();
    renderHook(() => usePulls());
    await turn();
    await fake.answer([]);
    for (const [topic, kind] of [
      ["agents", "finished"],
      ["terminal", "exited"],
      ["worktrees", "changed"],
      ["connection", "open"],
    ] as const) {
      act(() => emit(topic, kind));
      await turn();
      await fake.answer([]);
    }
    expect(fake.asked.map((url) => url.search)).toEqual(["", "?fresh=true", "?fresh=true", "", ""]);
  });

  it("asks GitHub afresh for a refresh that says so, and not for the one after", async () => {
    const fake = daemon();
    renderHook(() => usePulls());
    await turn();
    // Asked for while the first request is on its way: the one that follows is fresh.
    act(() => refreshPulls(true));
    await fake.answer([]);
    expect(fake.asked.map((url) => url.search)).toEqual(["", "?fresh=true"]);
    await fake.answer([]);
    act(() => emit("worktrees", "created"));
    await turn();
    expect(fake.asked[2]?.search).toBe("");
  });

  it("keeps what it knew when a request fails", async () => {
    const fake = daemon();
    const login = renderHook(() => usePull("/code/app-login"));
    await turn();
    await fake.answer([repoPulls({ "/code/app-login": pull() })]);
    const known = login.result.current;
    expect(known?.number).toBe(108);

    act(() => emit("worktrees", "created"));
    await turn();
    await fake.fail();
    expect(login.result.current).toBe(known);

    act(() => emit("worktrees", "created"));
    await turn();
    await fake.answer({ code: "internal", message: "gh timed out" }, 500);
    expect(login.result.current).toBe(known);

    // Something that is not a list (a proxy's page) says nothing either.
    act(() => emit("worktrees", "created"));
    await turn();
    await fake.answer({ html: true });
    expect(login.result.current).toBe(known);

    // The same answer again is the same object: nothing is drawn again.
    act(() => emit("worktrees", "created"));
    await turn();
    await fake.answer([repoPulls({ "/code/app-login": pull() })]);
    expect(login.result.current).toBe(known);

    // A pull request that is gone (the branch changed) does go.
    act(() => emit("worktrees", "created"));
    await turn();
    await fake.answer([repoPulls({})]);
    expect(login.result.current).toBeUndefined();
  });

  it("drops everything at once when the daemon changes, and ignores the old one's answer", async () => {
    const fake = daemon();
    const login = renderHook(() => usePull("/code/app-login"));
    await turn();
    await fake.answer([repoPulls({ "/code/app-login": pull() })]);
    expect(login.result.current?.number).toBe(108);

    // A request to the old daemon is on its way when the window moves.
    act(() => emit("worktrees", "created"));
    await turn();
    expect(fake.asked).toHaveLength(2);
    act(() => setDaemon({ url: "http://other.test" }));
    expect(login.result.current).toBeUndefined();

    // The old daemon's answer is not shown; the new daemon is asked.
    await fake.answer([repoPulls({ "/code/app-login": pull({ number: 1 }) })]);
    expect(login.result.current).toBeUndefined();
    expect(fake.asked).toHaveLength(3);
    expect(fake.asked[2]?.origin).toBe("http://other.test");
    await fake.answer([repoPulls({ "/code/app-login": pull({ number: 2 }) })]);
    expect(login.result.current?.number).toBe(2);
  });

  it("drops what another daemon said while nobody was reading", async () => {
    const fake = daemon();
    const first = renderHook(() => usePull("/code/app-login"));
    await turn();
    await fake.answer([repoPulls({ "/code/app-login": pull() })]);
    first.unmount();

    // Rows that mount again on the same daemon have their badges at once.
    const again = renderHook(() => usePull("/code/app-login"));
    expect(again.result.current?.number).toBe(108);
    await turn();
    await fake.answer([repoPulls({ "/code/app-login": pull() })]);
    again.unmount();

    setDaemon({ url: "http://other.test" });
    const moved = renderHook(() => usePull("/code/app-login"));
    expect(moved.result.current).toBeUndefined();
  });

  it("shows nothing and stops asking a daemon from before pull requests", async () => {
    vi.useFakeTimers();
    const fake = daemon();
    const all = renderHook(() => usePulls());
    await turn();
    await fake.answer({ code: "not_found", message: "no such route" }, 404);
    expect(all.result.current.size).toBe(0);

    act(() => emit("worktrees", "created"));
    act(() => window.dispatchEvent(new Event("focus")));
    await act(() => vi.advanceTimersByTimeAsync(3 * PULLS_POLL_MS));
    expect(fake.asked).toHaveLength(1);

    // The stream reopening may mean a newer daemon: it is asked once more.
    act(() => emit("connection", "open"));
    await turn();
    expect(fake.asked).toHaveLength(2);
    await fake.answer([repoPulls({ "/code/app-login": pull() })]);
    expect(all.result.current.size).toBe(1);
  });
});
