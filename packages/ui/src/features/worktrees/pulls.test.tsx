import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import type { PullRequest, RepoPulls } from "./api";
import {
  describePull,
  openPull,
  PULLS_POLL_MS,
  PULLS_SETTLE_MS,
  PULLS_TIMEOUT_MS,
  PULLS_UNSUPPORTED_MS,
  pullLink,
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
 * request at a time: `answer` settles the oldest request still waiting. A
 * request that is aborted rejects and no longer waits, as with the real
 * `fetch`; `deaf` is a `fetch` that does not hear of it (the answer was
 * already on its way).
 */
function daemon({ deaf = false } = {}) {
  const asked: URL[] = [];
  const waiting: ((response: Response | Error) => void)[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname !== PULLS) return Promise.resolve(new Response("[]", { status: 200 }));
      asked.push(url);
      return new Promise<Response>((resolve, reject) => {
        const settle = (reply: Response | Error) =>
          reply instanceof Error ? reject(reply) : resolve(reply);
        waiting.push(settle);
        if (deaf) return;
        init?.signal?.addEventListener("abort", () => {
          const at = waiting.indexOf(settle);
          if (at >= 0) waiting.splice(at, 1);
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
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
    /** An answer that is not the daemon's: a page from whatever stands in between. */
    page: (text: string, status: number) => settle(new Response(text, { status })),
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
    // Set to merge by itself is not merging: it may wait on a review for days.
    expect(says({ auto_merge: true })).toBe("open busy auto-merge on");
    expect(says({ checks: "failing" })).toBe("open danger checks failing");
    expect(says({ conflicts: true })).toBe("open danger conflicts");
  });

  it("lets the most pressing thing win", () => {
    // conflicts > failing > auto-merge > running > changes requested > passing
    expect(says({ conflicts: true, checks: "failing", auto_merge: true })).toBe(
      "open danger conflicts",
    );
    expect(says({ checks: "failing", auto_merge: true })).toBe("open danger checks failing");
    expect(says({ auto_merge: true, checks: "pending", review: "changes_requested" })).toBe(
      "open busy auto-merge on",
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
      "#108 Watch the checkout — auto-merge on, checks running",
    );
    expect(describePull(pull({ draft: true, conflicts: true })).words).toBe(
      "#108 Watch the checkout — draft, conflicts",
    );
    // Nothing about reviews or checks once it is over.
    expect(describePull(pull({ state: "merged", review: "approved", title: " " })).words).toBe(
      "#108 — merged",
    );
  });

  it("keeps the merge mark for what has merged", () => {
    const merged = (["open", "merged", "closed"] as const).flatMap((state) =>
      [true, false].map((auto_merge) => describePull(pull({ state, auto_merge })).icon),
    );
    expect(merged).toEqual(["open", "open", "merged", "merged", "closed", "closed"]);
  });

  it("does not throw on a pull request without a title", () => {
    expect(describePull(pull({ title: "" })).words).toBe("#108 — open");
    const untitled = { ...pull(), title: null } as unknown as PullRequest;
    expect(describePull(untitled).words).toBe("#108 — open");
  });
});

describe("pullLink", () => {
  /** The addresses `openPull` asked a browser tab for. */
  function opened(): string[] {
    const urls: string[] = [];
    const listener = (event: Event) => urls.push((event as CustomEvent).detail.url);
    window.addEventListener("workspace:open-url", listener);
    stopListening = () => window.removeEventListener("workspace:open-url", listener);
    return urls;
  }
  let stopListening = () => {};
  afterEach(() => stopListening());

  it("is the address of a page a browser tab can show, on any host", () => {
    expect(pullLink(pull())).toBe("https://github.com/acme/app/pull/108");
    // GitHub Enterprise, also without TLS inside a company.
    expect(pullLink(pull({ url: "https://git.acme.example/acme/app/pull/1" }))).toBe(
      "https://git.acme.example/acme/app/pull/1",
    );
    expect(pullLink(pull({ url: "http://git.acme.example/acme/app/pull/1" }))).not.toBeNull();
  });

  it("is nothing for what is not such an address, and opening it does nothing", () => {
    const urls = opened();
    for (const url of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<p>hi</p>",
      "/acme/app/pull/108",
      "github.com/acme/app/pull/108",
      "",
    ]) {
      expect(pullLink(pull({ url })), url).toBeNull();
      openPull(pull({ url }));
    }
    expect(urls).toEqual([]);

    openPull(pull());
    expect(urls).toEqual(["https://github.com/acme/app/pull/108"]);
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
      emit("worktrees", "changed");
      emit("connection", "open");
      refreshPulls();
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

  it("asks GitHub afresh a moment after an agent or a terminal ended, which may have pushed", async () => {
    vi.useFakeTimers();
    const fake = daemon();
    renderHook(() => usePulls());
    await turn();
    await fake.answer([]);

    act(() => emit("agents", "finished"));
    await act(() => vi.advanceTimersByTimeAsync(PULLS_SETTLE_MS - 1));
    expect(fake.asked).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(fake.asked).toHaveLength(2);
    await fake.answer([]);

    act(() => emit("terminal", "exited"));
    await act(() => vi.advanceTimersByTimeAsync(PULLS_SETTLE_MS));
    await fake.answer([]);

    // What the daemon itself announces is answered from what it remembers.
    for (const [topic, kind] of [
      ["worktrees", "changed"],
      ["connection", "open"],
    ] as const) {
      act(() => emit(topic, kind));
      await turn();
      await fake.answer([]);
    }
    expect(fake.asked.map((url) => url.search)).toEqual(["", "?fresh=true", "?fresh=true", "", ""]);
  });

  it("asks GitHub once for one agent ending, which is two events", async () => {
    vi.useFakeTimers();
    const fake = daemon();
    renderHook(() => usePulls());
    await turn();
    await fake.answer([]);

    act(() => {
      emit("terminal", "exited");
      emit("agents", "finished");
    });
    await act(() => vi.advanceTimersByTimeAsync(PULLS_SETTLE_MS));
    expect(fake.asked.map((url) => url.search)).toEqual(["", "?fresh=true"]);
    await fake.answer([]);
    await act(() => vi.advanceTimersByTimeAsync(PULLS_SETTLE_MS));
    expect(fake.asked).toHaveLength(2);
    expect(fake.waiting()).toBe(0);
  });

  it("asks GitHub once for any number of endings in a moment, and again for a later one", async () => {
    vi.useFakeTimers();
    const fake = daemon();
    renderHook(() => usePulls());
    await turn();
    await fake.answer([]);

    for (let ending = 0; ending < 10; ending++) {
      act(() => emit("terminal", "exited"));
      await act(() => vi.advanceTimersByTimeAsync(PULLS_SETTLE_MS / 20));
    }
    expect(fake.asked).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(PULLS_SETTLE_MS));
    expect(fake.asked.map((url) => url.search)).toEqual(["", "?fresh=true"]);
    await fake.answer([]);

    // The wait is over: the next ending starts another.
    act(() => emit("agents", "finished"));
    await act(() => vi.advanceTimersByTimeAsync(PULLS_SETTLE_MS));
    expect(fake.asked.map((url) => url.search)).toEqual(["", "?fresh=true", "?fresh=true"]);
  });

  it("drops the wait when the last reader leaves", async () => {
    vi.useFakeTimers();
    const fake = daemon();
    const view = renderHook(() => usePulls());
    await turn();
    await fake.answer([]);

    act(() => emit("agents", "finished"));
    view.unmount();
    await act(() => vi.advanceTimersByTimeAsync(2 * PULLS_SETTLE_MS));
    expect(fake.asked).toHaveLength(1);

    // Nor is it left over for the next reader, whose first request is an ordinary one.
    renderHook(() => usePulls());
    await turn();
    await fake.answer([]);
    await act(() => vi.advanceTimersByTimeAsync(2 * PULLS_SETTLE_MS));
    expect(fake.asked.map((url) => url.search)).toEqual(["", ""]);
  });

  it("asks nothing for what ends in a hidden window, and GitHub afresh once it is back", async () => {
    vi.useFakeTimers();
    const fake = daemon();
    renderHook(() => usePulls());
    await turn();
    await fake.answer([]);

    visibility("hidden");
    act(() => {
      emit("agents", "finished");
      emit("terminal", "exited");
      emit("terminal", "exited");
    });
    await act(() => vi.advanceTimersByTimeAsync(3 * PULLS_POLL_MS));
    expect(fake.asked).toHaveLength(1);

    visibility("visible");
    await turn();
    expect(fake.asked.map((url) => url.search)).toEqual(["", "?fresh=true"]);
    await fake.answer([]);

    // Caught up: coming back again is an ordinary request.
    visibility("hidden");
    visibility("visible");
    await turn();
    expect(fake.asked[2]?.search).toBe("");
  });

  it("does not ask from a window that was hidden during the wait", async () => {
    vi.useFakeTimers();
    const fake = daemon();
    renderHook(() => usePulls());
    await turn();
    await fake.answer([]);

    act(() => emit("agents", "finished"));
    visibility("hidden");
    await act(() => vi.advanceTimersByTimeAsync(PULLS_SETTLE_MS));
    expect(fake.asked).toHaveLength(1);

    act(() => window.dispatchEvent(new Event("focus")));
    expect(fake.asked).toHaveLength(1);
    visibility("visible");
    await turn();
    expect(fake.asked.map((url) => url.search)).toEqual(["", "?fresh=true"]);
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

  it("leaves out an entry that is not a pull request, and keeps the rest", async () => {
    const fake = daemon();
    const all = renderHook(() => usePulls());
    await turn();
    const entry = (path: string, value: unknown) => ({ path, branch: "feat/x", pull: value });
    await fake.answer([
      {
        repo: "r1",
        unavailable: null,
        pulls: [
          entry("/code/good", pull({ number: 1 })),
          entry("/code/no-title", { ...pull(), title: null }),
          entry("/code/no-url", { ...pull(), url: undefined }),
          entry("/code/url-object", { ...pull(), url: { href: "https://github.com" } }),
          entry("/code/number-text", { ...pull(), number: "108" }),
          entry("/code/number-missing", { ...pull(), number: null }),
          entry("/code/nothing", null),
          entry("/code/text", "#108"),
          { path: 12, branch: "feat/x", pull: pull() },
          null,
          entry("/code/empty-title", pull({ number: 2, title: "" })),
        ],
      },
    ]);
    expect([...all.result.current.keys()]).toEqual(["/code/good", "/code/empty-title"]);
    // What was kept can be drawn.
    for (const kept of all.result.current.values()) expect(() => describePull(kept)).not.toThrow();
  });

  it("drops everything at once when the daemon changes, and gives up the request to the old one", async () => {
    const fake = daemon();
    const login = renderHook(() => usePull("/code/app-login"));
    await turn();
    await fake.answer([repoPulls({ "/code/app-login": pull() })]);
    expect(login.result.current?.number).toBe(108);

    // A request to the old daemon is on its way when the window moves.
    act(() => emit("worktrees", "created"));
    await turn();
    expect(fake.asked).toHaveLength(2);
    expect(fake.waiting()).toBe(1);
    act(() => setDaemon({ url: "http://other.test" }));
    expect(login.result.current).toBeUndefined();

    // It was aborted, and the new daemon is asked: the only request waiting.
    await turn();
    expect(fake.asked.map((url) => url.origin)).toEqual([
      "http://daemon.test",
      "http://daemon.test",
      "http://other.test",
    ]);
    expect(fake.waiting()).toBe(1);
    await fake.answer([repoPulls({ "/code/app-login": pull({ number: 2 }) })]);
    expect(login.result.current?.number).toBe(2);
  });

  it("ignores the old daemon's answer when it comes all the same", async () => {
    const fake = daemon({ deaf: true });
    const login = renderHook(() => usePull("/code/app-login"));
    await turn();
    await fake.answer([repoPulls({ "/code/app-login": pull() })]);

    act(() => emit("worktrees", "created"));
    await turn();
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

  it("does not take the old daemon's answer for the new one's when nobody was reading", async () => {
    const fake = daemon({ deaf: true });
    const first = renderHook(() => usePull("/code/app-login"));
    await turn();
    expect(fake.waiting()).toBe(1);
    // Nobody reads, so nobody hears of the daemon changing; then the answer comes.
    first.unmount();
    setDaemon({ url: "http://other.test" });
    await fake.answer([repoPulls({ "/code/app-login": pull({ number: 1 }) })]);
    expect(pullOf("/code/app-login")).toBeUndefined();

    const moved = renderHook(() => usePull("/code/app-login"));
    expect(moved.result.current).toBeUndefined();
    await turn();
    expect(fake.asked.at(-1)?.origin).toBe("http://other.test");
    await fake.answer([repoPulls({ "/code/app-login": pull({ number: 2 }) })]);
    expect(moved.result.current?.number).toBe(2);
  });

  it("gives up a request that takes too long, keeps what it knew, and asks again later", async () => {
    vi.useFakeTimers();
    const fake = daemon();
    const login = renderHook(() => usePull("/code/app-login"));
    await turn();
    await fake.answer([repoPulls({ "/code/app-login": pull() })]);

    await act(() => vi.advanceTimersByTimeAsync(PULLS_POLL_MS));
    expect(fake.asked).toHaveLength(2);
    expect(fake.waiting()).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(PULLS_TIMEOUT_MS - 1));
    expect(fake.waiting()).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    // Aborted: nothing waits, nothing was asked in its place, the badge stays.
    expect(fake.waiting()).toBe(0);
    expect(fake.asked).toHaveLength(2);
    expect(login.result.current?.number).toBe(108);

    // The request that hung was not the last one: the next minute asks.
    await act(() => vi.advanceTimersByTimeAsync(PULLS_POLL_MS - PULLS_TIMEOUT_MS));
    expect(fake.asked).toHaveLength(3);
    await fake.answer([repoPulls({ "/code/app-login": pull({ number: 3 }) })]);
    expect(login.result.current?.number).toBe(3);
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

  it("asks a daemon from before pull requests again after ten minutes, or on Refresh", async () => {
    vi.useFakeTimers();
    const fake = daemon();
    const all = renderHook(() => usePulls());
    await turn();
    await fake.answer({ code: "not_found", message: "no such route" }, 404);

    await act(() => vi.advanceTimersByTimeAsync(PULLS_UNSUPPORTED_MS - PULLS_POLL_MS));
    expect(fake.asked).toHaveLength(1);
    // The daemon was replaced by a newer one without the stream saying so.
    await act(() => vi.advanceTimersByTimeAsync(PULLS_POLL_MS));
    expect(fake.asked).toHaveLength(2);
    await fake.answer({ code: "not_found", message: "no such route" }, 404);

    // Still the old one: left alone again, until Refresh is pressed.
    await act(() => vi.advanceTimersByTimeAsync(3 * PULLS_POLL_MS));
    expect(fake.asked).toHaveLength(2);
    act(() => refreshPulls());
    await turn();
    expect(fake.asked).toHaveLength(2);
    act(() => refreshPulls(true));
    await turn();
    expect(fake.asked).toHaveLength(3);
    await fake.answer([repoPulls({ "/code/app-login": pull() })]);
    expect(all.result.current.size).toBe(1);
  });

  it("takes a 404 that is not the daemon's own for a failed request", async () => {
    vi.useFakeTimers();
    const fake = daemon();
    const login = renderHook(() => usePull("/code/app-login"));
    await turn();
    await fake.answer([repoPulls({ "/code/app-login": pull() })]);
    const known = login.result.current;

    // A relay's or a proxy's page, and a 404 the daemon gives for another reason.
    act(() => emit("worktrees", "created"));
    await turn();
    await fake.page("<html><h1>404 Not Found</h1></html>", 404);
    expect(login.result.current).toBe(known);
    act(() => emit("worktrees", "created"));
    await turn();
    await fake.answer({ code: "unavailable", message: "no route to the machine" }, 404);
    expect(login.result.current).toBe(known);
    expect(fake.asked).toHaveLength(3);

    // Nothing was latched: the next minute asks as ever.
    await act(() => vi.advanceTimersByTimeAsync(PULLS_POLL_MS));
    expect(fake.asked).toHaveLength(4);
    await fake.answer([repoPulls({ "/code/app-login": pull({ number: 9 }) })]);
    expect(login.result.current?.number).toBe(9);
  });
});
