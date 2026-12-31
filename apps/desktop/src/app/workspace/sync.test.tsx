import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
  it("adds its row, opened by the agent, and says so without switching to it", async () => {
    await openWindow();
    const before = { worktrees: count("/api/worktrees"), sessions: count("/api/agents/sessions") };

    listed = [app(MAIN, LOGIN, CART)];
    sessions = [running("/code/app", ["/code/app-cart"])];
    emit("agents", "worktree_spawned", spawned("/code/app-cart", "fix/cart"));

    await waitFor(() =>
      expect(store().workspaces[2]).toMatchObject({
        id: "/code/app-cart",
        opener: "claude",
      }),
    );
    // The agent is listed where it belongs, not also in what it made.
    await waitFor(() =>
      expect(store().workspaces[0]).toMatchObject({ harness: "claude", status: "working" }),
    );
    expect(store().workspaces[2]).toMatchObject({ harness: null, status: "idle" });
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

  it("brings the agent's tab to the front there on Show", async () => {
    await openWindow();
    act(() => store().openTab("term"));
    listed = [app(MAIN, LOGIN, CART)];
    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app"));

    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "c1" });
  });

  it("is still marked as the agent's when the daemon has forgotten the session", async () => {
    listed = [app(MAIN, LOGIN, CART)];
    remembered = [{ path: "/code/app-cart", provider: "codex", kind: "chat", at_ms: 4 }];
    await openWindow();
    await waitFor(() => expect(store().workspaces[2]).toMatchObject({ opener: "codex" }));

    // Removed and made again by hand: nobody opened it.
    remembered = [];
    emit("worktrees", "removed", { repo: "/code/app", repo_id: "r1", path: "/code/app-cart" });
    await waitFor(() => expect(store().workspaces[2]).toMatchObject({ opener: null }));
  });
});

describe("the agent on screen creating a worktree", () => {
  const settled = async () => {
    await act(() => vi.advanceTimersByTimeAsync(SPAWN_SETTLE_MS));
    vi.useRealTimers();
  };

  it("takes the window to the new workspace, with the agent's tab in front", async () => {
    await openWindow();
    act(() => store().openTab("term"));
    listed = [app(MAIN, LOGIN, CART)];
    vi.useFakeTimers();
    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app-login/"));

    // Not at once: more worktrees may follow.
    expect(store().workspaceId).toBe("/code/app-login");
    expect(useOverlays.getState().toasts).toEqual([]);

    await settled();
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(useShell.getState().activeWorktree).toBe("/code/app-cart");
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "c1" });
    // It says why the view changed; there is nothing left to show.
    expect(screen.getByText("Claude Code opened fix/cart")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show" })).not.toBeInTheDocument();
  });

  it("stays where it is when the agent creates several at once", async () => {
    const DOCS = worktree("/code/app-docs", "docs");
    await openWindow();
    listed = [app(MAIN, LOGIN, CART, DOCS)];
    vi.useFakeTimers();
    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app-login"));
    await act(() => vi.advanceTimersByTimeAsync(SPAWN_SETTLE_MS / 2));
    emit("agents", "worktree_spawned", byChat("/code/app-docs", "docs", "/code/app-login"));

    await settled();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Show" })).toHaveLength(2));
    expect(screen.getByText("Claude Code opened fix/cart")).toBeInTheDocument();
    expect(screen.getByText("Claude Code opened docs")).toBeInTheDocument();
    expect(store().workspaceId).toBe("/code/app-login");
  });

  it("stays where the user went in the meantime", async () => {
    await openWindow();
    listed = [app(MAIN, LOGIN, CART)];
    vi.useFakeTimers();
    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app-login"));
    act(() => store().selectWorkspace("/code/app"));

    await settled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Show" })).toBeInTheDocument());
    expect(store().workspaceId).toBe("/code/app");
  });
});

describe("the agent of a workspace with no worktree yet creating one", () => {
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

  it("turns the draft into that workspace at once, under the agent's name for it", async () => {
    await openDraft();
    expect(ids()).toEqual(["/code/app", "/code/app-login", "draft:1"]);
    listed = [app(MAIN, LOGIN, CART)];
    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app"));

    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(ids()).toEqual(["/code/app", "/code/app-login", "/code/app-cart"]);
    expect(store().workspaces[2]).toMatchObject({ branch: "fix/cart" });
    expect(useShell.getState().activeWorktree).toBe("/code/app-cart");
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "c1" });
    expect(await screen.findByText("Claude Code opened fix/cart")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show" })).not.toBeInTheDocument();
  });

  it("does so without moving the window when another workspace is selected", async () => {
    await openDraft();
    act(() => store().selectWorkspace("/code/app-login"));
    listed = [app(MAIN, LOGIN, CART)];
    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app"));

    await waitFor(() => expect(ids()).toEqual(["/code/app", "/code/app-login", "/code/app-cart"]));
    expect(store().workspaceId).toBe("/code/app-login");
    await userEvent.click(await screen.findByRole("button", { name: "Show" }));
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
  });

  it("leaves a second worktree of the same agent to the usual rules", async () => {
    const DOCS = worktree("/code/app-docs", "docs");
    await openDraft();
    listed = [app(MAIN, LOGIN, CART)];
    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app"));
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));

    // The agent belongs to fix/cart now. Someone in another workspace is not watching it.
    act(() => store().selectWorkspace("/code/app-login"));
    listed = [app(MAIN, LOGIN, CART, DOCS)];
    emit("agents", "worktree_spawned", byChat("/code/app-docs", "docs", "/code/app"));
    expect(await screen.findByText("Claude Code opened docs")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Show" }).length).toBeGreaterThan(0);
    expect(store().workspaceId).toBe("/code/app-login");
    // The draft stays what it became: only its first worktree is the draft's.
    expect(ids()).toEqual(["/code/app", "/code/app-login", "/code/app-cart", "/code/app-docs"]);
  });
});
