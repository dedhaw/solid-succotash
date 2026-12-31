import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "../../features/agents/types";
import type { RepoWorktrees, Worktree } from "../../features/worktrees/api";
import { resetDaemon, setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import { useOverlays } from "../overlays";
import { Overlays } from "../overlays/Overlays";
import { useShell } from "../store";
import { resetWorkspace, useWorkspace } from "./store";
import { useWorkspaceSync } from "./sync";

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
let asked: string[] = [];

const app = (...worktrees: Worktree[]): RepoWorktrees => ({
  repo: { id: "r1", path: "/code/app", name: "app" },
  worktrees,
  error: null,
});

const SITE: RepoWorktrees = {
  repo: { id: "r2", path: "/code/site", name: "site" },
  worktrees: [
    worktree("/code/site", "main", true, "r2"),
    worktree("/code/site-docs", "docs", false, "r2"),
  ],
  error: null,
};

const running = (path: string, spawned: string[] = []): Session => ({
  id: "s1",
  provider: "claude",
  worktree: path,
  terminal_id: "t1",
  title: "",
  status: "running",
  exit_code: null,
  started_at_ms: 5,
  spawned,
});

const spawned = (path: string, branch: string | null, from = "/code/app") => ({
  repo: "/code/app",
  path,
  branch,
  agent: { kind: "terminal", id: "s1", provider: "claude", worktree: from },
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
            : [];
      return new Response(JSON.stringify(body), { status: 200 });
    }),
  );
  useShell.setState({ activeWorktree: null, welcomeDismissed: false, daemonStatus: "online" });
  resetWorkspace();
});

afterEach(() => {
  events.handlers.clear();
  useOverlays.setState({ toasts: [], confirm: null });
  vi.unstubAllGlobals();
  resetDaemon();
});

describe("a worktree made or removed outside the app", () => {
  it("is listed when the daemon says it was created, and goes when it was removed", async () => {
    await openWindow();
    expect(ids()).toEqual(["/code/app", "/code/app-login"]);

    listed = [app(MAIN, LOGIN, CART)];
    emit("worktrees", "created", {
      repo: "/code/app",
      repo_id: "r1",
      path: "/code/app-cart",
      branch: "fix/cart",
      origin: "external",
      worktrees: ["/code/app", "/code/app-login", "/code/app-cart"],
    });
    await waitFor(() => expect(ids()).toEqual(["/code/app", "/code/app-login", "/code/app-cart"]));
    // The user stays where they were, and a plain new worktree says nothing.
    expect(store().workspaceId).toBe("/code/app-login");
    expect(useOverlays.getState().toasts).toEqual([]);

    listed = [app(MAIN, LOGIN)];
    emit("worktrees", "removed", { repo: "/code/app", repo_id: "r1", path: "/code/app-cart" });
    await waitFor(() => expect(ids()).toEqual(["/code/app", "/code/app-login"]));
    expect(store().workspaceId).toBe("/code/app-login");
  });
});

describe("a worktree that is gone", () => {
  it("closed here or removed outside, gives way to the workspace used before it", async () => {
    listed = [app(MAIN, LOGIN, CART)];
    await openWindow();
    act(() => store().selectWorkspace("/code/app-cart"));

    listed = [app(MAIN, LOGIN)];
    emit("worktrees", "removed", { repo: "/code/app", repo_id: "r1", path: "/code/app-cart" });
    await waitFor(() => expect(ids()).toEqual(["/code/app", "/code/app-login"]));
    expect(store().workspaceId).toBe("/code/app-login");
    expect(store().repo?.id).toBe("r1");

    // With nothing used before it, that is main: still not the welcome screen.
    listed = [app(MAIN)];
    emit("worktrees", "removed", { repo: "/code/app", repo_id: "r1", path: "/code/app-login" });
    await waitFor(() => expect(ids()).toEqual(["/code/app"]));
    expect(useShell.getState().activeWorktree).toBe("/code/app");
  });

  it("a list that was on its way when a worktree was selected does not take it away", async () => {
    await openWindow();
    // The list is asked for, and answered only after the selection changed.
    let answer: (() => void) | null = null;
    const fetched = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    vi.mocked(fetch).mockImplementationOnce(async (input, init) => {
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return fetched(input, init);
    });
    emit("worktrees", "changed", {});
    await waitFor(() => expect(answer).not.toBeNull());
    const before = count("/api/worktrees");
    // What the Worktrees page does with a worktree it just created.
    act(() => useShell.getState().setActiveWorktree("/code/app-new"));
    listed = [app(MAIN, LOGIN, worktree("/code/app-new", "new"))];
    await act(async () => answer?.());

    // The old list does not say it is gone: the list is asked for again, and that answer counts.
    expect(useShell.getState().activeWorktree).toBe("/code/app-new");
    // The answer that was held, and one more request.
    await waitFor(() => expect(count("/api/worktrees")).toBe(before + 2));
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-new"));
    expect(store().repo).toEqual({ id: "r1", path: "/code/app", name: "app" });
  });

  it("selected at launch and no longer listed, gives way to what is open, else to welcome", async () => {
    useShell.setState({ activeWorktree: "/code/app-gone" });
    render(<Window />);
    await waitFor(() => expect(store().repos).toHaveLength(1));
    await waitFor(() => expect(useShell.getState().activeWorktree).toBeNull());
    expect(store().repo).toBeNull();
  });
});

describe("an agent creating a worktree", () => {
  it("adds its row with the agent working there, and says so without switching to it", async () => {
    await openWindow();
    const before = { worktrees: count("/api/worktrees"), sessions: count("/api/agents/sessions") };

    listed = [app(MAIN, LOGIN, CART)];
    sessions = [running("/code/app", ["/code/app-cart"])];
    emit("agents", "worktree_spawned", spawned("/code/app-cart", "fix/cart"));

    await waitFor(() =>
      expect(store().workspaces[2]).toMatchObject({
        id: "/code/app-cart",
        harness: "claude",
        status: "working",
        opener: "claude",
      }),
    );
    expect(count("/api/worktrees")).toBe(before.worktrees + 1);
    expect(count("/api/agents/sessions")).toBe(before.sessions + 1);
    expect(screen.getByText("Claude Code opened fix/cart")).toBeInTheDocument();
    expect(store().workspaceId).toBe("/code/app-login");
    expect(useShell.getState().activeWorktree).toBe("/code/app-login");
  });

  it("shows the new workspace when the toast's Show is pressed", async () => {
    await openWindow();
    listed = [app(MAIN, LOGIN, CART)];
    sessions = [running("/code/app", ["/code/app-cart"])];
    emit("agents", "worktree_spawned", spawned("/code/app-cart", "fix/cart"));

    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(useShell.getState().activeWorktree).toBe("/code/app-cart");
  });

  it("names the folder when there is no branch, and opens another repository on Show", async () => {
    listed = [app(MAIN, LOGIN), SITE];
    await openWindow();
    emit("agents", "worktree_spawned", {
      ...spawned("/code/site-docs/", null, "/code/site"),
      repo: "/code/site",
    });
    expect(screen.getByText("Claude Code opened site-docs")).toBeInTheDocument();
    expect(store().repo?.id).toBe("r1");

    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(store().repo?.id).toBe("r2"));
    expect(store().workspaceId).toBe("/code/site-docs");
  });

  it("says the workspace is gone when Show comes too late", async () => {
    await openWindow();
    emit("agents", "worktree_spawned", spawned("/code/app-cart", "fix/cart"));
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(await screen.findByText("That workspace is gone.")).toBeInTheDocument();
    expect(store().workspaceId).toBe("/code/app-login");
  });

  it("ignores an event that does not say which worktree or agent", async () => {
    await openWindow();
    emit("agents", "worktree_spawned", null);
    emit("agents", "worktree_spawned", { path: "/code/app-cart" });
    expect(useOverlays.getState().toasts).toEqual([]);
  });
});
