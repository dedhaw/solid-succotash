/**
 * Audit: the `worktree_spawned` handler and drafts. A failing test is a finding.
 * The harness is the one of sync.test.tsx.
 */
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session, SpawnedWorktree } from "../../features/agents/types";
import type { RepoWorktrees, Worktree } from "../../features/worktrees/api";
import { resetDaemon, setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import { useOverlays } from "../overlays";
import { Overlays } from "../overlays/Overlays";
import { useShell } from "../store";
import { focusedTab } from "./model";
import { resetWorkspace, useWorkspace } from "./store";
import { SPAWN_SETTLE_MS, useWorkspaceSync } from "./sync";

const events = vi.hoisted(() => ({ handlers: new Set<(event: DaemonEvent) => void>() }));
vi.mock("../../lib/events", () => ({
  subscribe: (handler: (event: DaemonEvent) => void, topic?: string) => {
    const wrapped = (event: DaemonEvent) => {
      if (!topic || event.topic === topic) handler(event);
    };
    events.handlers.add(wrapped);
    return () => events.handlers.delete(wrapped);
  },
}));

function emit(topic: string, kind: string, payload: unknown) {
  act(() => {
    for (const handler of events.handlers) handler({ topic, kind, payload, ts_ms: 1 });
  });
}

const worktree = (path: string, branch: string, main = false, repo = "r1"): Worktree => ({
  repo,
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

const MAIN = worktree("/code/app", "main", true);
const LOGIN = worktree("/code/app-login", "feat/login");
const CART = worktree("/code/app-cart", "fix/cart");

/** What the fake daemon answers; a test changes it, then sends the event. */
let listed: RepoWorktrees[] = [];
let sessions: Session[] = [];
let remembered: SpawnedWorktree[] = [];
let asked: string[] = [];

const app = (...worktrees: Worktree[]): RepoWorktrees => ({
  repo: { id: "r1", path: "/code/app", name: "app" },
  worktrees,
  error: null,
});

const spawned = (path: string, branch: string | null, from = "/code/app") => ({
  repo: "/code/app",
  path,
  branch,
  agent: { kind: "terminal", id: "s1", provider: "claude", worktree: from },
});

/** As `spawned`, by the chat `c1` that runs in `from`. */
const byChat = (path: string, branch: string | null, from: string) => ({
  ...spawned(path, branch, from),
  agent: { kind: "chat", id: "c1", provider: "claude", worktree: from },
});

function Window() {
  useWorkspaceSync();
  return <Overlays />;
}

const store = () => useWorkspace.getState();
const ids = () => store().workspaces.map((workspace) => workspace.id);
const count = (path: string) => asked.filter((each) => each === path).length;

/** A window on the app repository, with feat/login selected. */
async function openWindow() {
  render(<Window />);
  await waitFor(() => expect(store().repos).toHaveLength(listed.length));
  act(() => {
    store().openRepo("r1");
    store().selectWorkspace("/code/app-login");
  });
}

beforeEach(() => {
  setDaemon({ url: "http://daemon.test" });
  listed = [app(MAIN, LOGIN)];
  sessions = [];
  remembered = [];
  asked = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input));
      asked.push(pathname);
      const body =
        pathname === "/api/worktrees"
          ? listed
          : pathname === "/api/agents/sessions"
            ? sessions
            : pathname === "/api/agents/spawned"
              ? remembered
              : [];
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
  useShell.setState({ activeWorktree: null, welcomeDismissed: false, daemonStatus: "online" });
  resetWorkspace();
});

afterEach(() => {
  vi.useRealTimers();
  events.handlers.clear();
  useOverlays.setState({ toasts: [], confirm: null });
  vi.unstubAllGlobals();
  resetDaemon();
});

/** A window on the app repository with a draft selected, whose chat is `c1`. */
async function openDraft() {
  await openWindow();
  act(() => {
    store().newDraft();
    store().noteDraftChat("draft:1", "c1");
    const tab = focusedTab(store());
    if (tab) store().updateTab(tab.id, { ref: "c1" });
  });
}

const DOCS = worktree("/code/app-docs", "docs");
const drafts = () => store().workspaces.filter((workspace) => workspace.draft);

describe("audit: a draft whose agent creates worktrees", () => {
  it("S1 becomes the first of two worktrees made one after the other, not the second", async () => {
    await openDraft();
    // A swarm: both are on disk and both events are out before any list is back.
    listed = [app(MAIN, LOGIN, CART, DOCS)];
    // As over a socket: each answer arrives on its own, a few ms after it was asked for.
    const fetched = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return fetched(input, init);
    });
    act(() => {
      for (const handler of events.handlers) {
        handler({
          topic: "agents",
          kind: "worktree_spawned",
          payload: byChat("/code/app-cart", "fix/cart", "/code/app"),
          ts_ms: 1,
        });
        handler({
          topic: "agents",
          kind: "worktree_spawned",
          payload: byChat("/code/app-docs", "docs", "/code/app"),
          ts_ms: 2,
        });
      }
    });
    await waitFor(() => expect(drafts()).toEqual([]));
    // Both waits are over (each ends with its toast): nothing runs on into the next test.
    await waitFor(() => expect(useOverlays.getState().toasts).toHaveLength(2));
    // Fails: the first wait's list request was overtaken and thrown away, so
    // the second event's wait sees the list first and takes the draft.
    expect(store().workspaceId).toBe("/code/app-cart");
  });

  it("S2 still becomes the worktree when the list was late to hold it", async () => {
    await openDraft();
    // The event is out, the list does not hold the worktree for a while.
    const before = count("/api/worktrees");
    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app"));
    // The event's own request, then `worktreeListed` asks eight times, 150 ms apart, and gives up.
    await waitFor(() => expect(count("/api/worktrees")).toBeGreaterThanOrEqual(before + 9), {
      timeout: 4000,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    listed = [app(MAIN, LOGIN, CART)];
    emit("worktrees", "created", { repo: "/code/app", repo_id: "r1", path: "/code/app-cart" });
    await waitFor(() => expect(ids()).toContain("/code/app-cart"));
    // Fails: the draft is a draft for good, beside the worktree its agent made.
    expect(drafts()).toEqual([]);
    expect(store().workspaceId).toBe("/code/app-cart");
  });
});

describe("audit: who is watching an agent that began in a draft", () => {
  it("S3 its later worktree does not pull a person out of the main workspace", async () => {
    await openDraft();
    listed = [app(MAIN, LOGIN, CART)];
    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app"));
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    // The person goes to main to do something else; the agent lives in fix/cart.
    act(() => store().selectWorkspace("/code/app"));

    vi.useFakeTimers();
    listed = [app(MAIN, LOGIN, CART, DOCS)];
    emit("agents", "worktree_spawned", byChat("/code/app-docs", "docs", "/code/app"));
    await act(() => vi.advanceTimersByTimeAsync(SPAWN_SETTLE_MS));
    vi.useRealTimers();
    await waitFor(() => expect(ids()).toContain("/code/app-docs"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Fails: the chat's `worktree` is main for life, so main counts as "watching it".
    expect(store().workspaceId).toBe("/code/app");
  });
});
