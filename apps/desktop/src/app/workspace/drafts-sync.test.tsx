/**
 * Drafts and the `worktree_spawned` handler against a daemon whose answers
 * arrive late, out of order or not at all, and who counts as watching an
 * agent. The harness is the one of sync.test.tsx.
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session, SpawnedWorktree } from "../../features/agents/types";
import { chatSession } from "../../features/attention/testing";
import type { RepoWorktrees, Worktree } from "../../features/worktrees/api";
import { resetDaemon, setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import { useOverlays } from "../overlays";
import { Overlays } from "../overlays/Overlays";
import { useShell } from "../store";
import { focusedTab } from "./model";
import { resetWorkspace, useWorkspace } from "./store";
import { offerWorktrees, refreshWorktrees, SPAWN_SETTLE_MS, useWorkspaceSync } from "./sync";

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

describe("a draft whose agent creates worktrees", () => {
  it("becomes the first of two worktrees made one after the other, not the second", async () => {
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
    // A list request that was overtaken waits for the one that overtook it,
    // and the draft's worktrees are looked at in the order they were announced.
    expect(store().workspaceId).toBe("/code/app-cart");
  });

  it("still becomes the worktree when the list was late to hold it", async () => {
    await openDraft();
    // The event is out, the list does not hold the worktree for a while.
    const before = count("/api/worktrees");
    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app"));
    // The event's own request, then `worktreeListed` asks eight times, 150 ms apart, and gives up.
    // The store was told which worktree is the draft's: a later list settles it.
    await waitFor(() => expect(count("/api/worktrees")).toBeGreaterThanOrEqual(before + 9), {
      timeout: 4000,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    listed = [app(MAIN, LOGIN, CART)];
    emit("worktrees", "created", { repo: "/code/app", repo_id: "r1", path: "/code/app-cart" });
    await waitFor(() => expect(ids()).toContain("/code/app-cart"));
    expect(drafts()).toEqual([]);
    expect(store().workspaceId).toBe("/code/app-cart");
  });
});

describe("who is watching an agent that began in a draft", () => {
  it("its later worktree does not pull a person out of the main workspace", async () => {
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
    // The agent belongs to fix/cart: nobody in main is watching it.
    expect(store().workspaceId).toBe("/code/app");
    expect(screen.getByRole("button", { name: "Show" })).toBeInTheDocument();
  });

  it("a later worktree it only created leaves a person in the workspace it became there", async () => {
    await openDraft();
    listed = [app(MAIN, LOGIN, CART)];
    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app"));
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));

    vi.useFakeTimers();
    listed = [app(MAIN, LOGIN, CART, DOCS)];
    emit("agents", "worktree_spawned", byChat("/code/app-docs", "docs", "/code/app"));
    await act(() => vi.advanceTimersByTimeAsync(SPAWN_SETTLE_MS));
    vi.useRealTimers();
    await waitFor(() => expect(ids()).toContain("/code/app-docs"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The agent still lives in fix/cart, and so does its tab.
    expect(store().workspaceId).toBe("/code/app-cart");
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "c1" });
    expect(screen.getByRole("button", { name: "Show" })).toBeInTheDocument();
  });

  it("a later worktree it moves into takes along a person who has its tab in front", async () => {
    await openDraft();
    listed = [app(MAIN, LOGIN, CART)];
    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app"));
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "c1" });

    vi.useFakeTimers();
    listed = [app(MAIN, LOGIN, CART, DOCS)];
    emit("agents", "worktree_spawned", {
      ...byChat("/code/app-docs", "docs", "/code/app"),
      moved: true,
      from: "/code/app-cart",
    });
    await act(() => vi.advanceTimersByTimeAsync(SPAWN_SETTLE_MS));
    vi.useRealTimers();
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-docs"));
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "c1" });
  });
});

describe("a draft the lists resolved before the event came", () => {
  it("says so at once, with the agent's tab in front and nothing to show", async () => {
    await openDraft();
    listed = [app(MAIN, LOGIN, CART)];
    emit("worktrees", "created", { repo: "/code/app", repo_id: "r1", path: "/code/app-cart" });
    await waitFor(() => expect(ids()).toContain("/code/app-cart"));
    act(() =>
      store().syncChats([
        chatSession({ id: "c1", worktree: "/code/app", spawned: ["/code/app-cart"] }),
      ]),
    );
    expect(store().workspaceId).toBe("/code/app-cart");
    expect(drafts()).toEqual([]);

    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app"));
    expect(await screen.findByText("Claude Code opened fix/cart")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show" })).not.toBeInTheDocument();
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "c1" });
    expect(store().workspaceId).toBe("/code/app-cart");
  });
});

describe("a draft that became its worktree while another workspace is selected", () => {
  it("offers to show it, and leaves the selection alone until asked", async () => {
    await openDraft();
    act(() => store().selectWorkspace("/code/app-login"));
    listed = [app(MAIN, LOGIN, CART)];
    act(() => store().syncChats([chatSession({ worktree: "/code/app", spawned: [CART.path] })]));
    await act(() => refreshWorktrees());
    expect(drafts()).toEqual([]);

    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app"));
    expect(store().workspaceId).toBe("/code/app-login");
    act(() => screen.getByRole("button", { name: "Show" }).click());
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "c1" });
  });
});

describe("a list of worktrees read by another part of the window", () => {
  it("cannot take the selected workspace away, and the store asks the daemon itself", async () => {
    listed = [app(MAIN, LOGIN, CART)];
    await openWindow();
    act(() => store().selectWorkspace("/code/app-cart"));
    const before = count("/api/worktrees");

    // Read before fix/cart was made, handed over after.
    act(() => offerWorktrees([app(MAIN, LOGIN)]));
    expect(store().workspaceId).toBe("/code/app-cart");
    await waitFor(() => expect(count("/api/worktrees")).toBe(before + 1));
    await waitFor(() => expect(ids()).toEqual(["/code/app", "/code/app-login", "/code/app-cart"]));
    expect(store().workspaceId).toBe("/code/app-cart");
  });
});

describe("asking for the list while another request is on its way", () => {
  it("resolves only once the store holds the newest answer", async () => {
    await openWindow();
    const fetched = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    let delay = 5;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const wait = delay;
      delay = 40;
      await new Promise((resolve) => setTimeout(resolve, wait));
      return fetched(input, init);
    });
    listed = [app(MAIN, LOGIN, CART)];
    // The first is answered early but was overtaken: its caller must not read an older store.
    const first = refreshWorktrees();
    const second = refreshWorktrees();
    await act(async () => {
      await first;
    });
    expect(ids()).toContain("/code/app-cart");
    await act(async () => {
      await second;
    });
  });
});
