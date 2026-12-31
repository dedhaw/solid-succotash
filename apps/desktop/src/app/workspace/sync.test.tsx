import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAgentData, STAY_MS, useAgentData } from "../../features/agents/agentData";
import type { ChatSession } from "../../features/agents/chat";
import type { Session, SpawnedWorktree } from "../../features/agents/types";
import { chatSession } from "../../features/attention/testing";
import type { RepoWorktrees, Worktree } from "../../features/worktrees/api";
import { resetDaemon, setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import * as native from "../../lib/native";
import { useOverlays } from "../overlays";
import { Overlays } from "../overlays/Overlays";
import { useShell } from "../store";
import { focusedTab, type Tab } from "./model";
import { resetWorkspace, useWorkspace } from "./store";
import {
  askForRepository,
  offerWorktrees,
  openRepoByPath,
  SPAWN_SETTLE_MS,
  useRepoOpening,
  useRepoPrompt,
  useWorkspaceSync,
} from "./sync";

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

/** What this window is: a test may make it a pop-out. */
const role = vi.hoisted(() => ({ now: "main" }));
vi.mock("../store", async (original) => ({
  ...(await original<typeof import("../store")>()),
  windowRole: () => role.now,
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

/** The same event from a daemon that says this made the worktree the agent's home, which was `from`. */
const moving = <T extends ReturnType<typeof spawned>>(event: T, from: string) => ({
  ...event,
  moved: true,
  from,
});

/** The chat `c1`, by Claude Code, at work. */
const chatIn = (path: string, home?: string): ChatSession =>
  chatSession({ provider: "claude", worktree: path, ...(home ? { home } : {}) });

/** The window knows the chat `c1`, as the daemon's list of chats has it. */
function knowChat(chat: ChatSession) {
  act(() => {
    useAgentData.setState({ chats: [chat] });
    useWorkspace.getState().syncChats([chat]);
  });
}

const tabs = () => useWorkspace.getState().panes.flatMap((pane) => pane.tabs);
const agentTab = (): Tab => {
  const tab = tabs().find((each) => each.kind === "agent");
  if (!tab) throw new Error("no agent tab");
  return tab;
};
const rowOf = (path: string) =>
  useWorkspace.getState().workspaces.find((workspace) => workspace.id === path);
const staying = () => useAgentData.getState().staying;
/** The tabs of a workspace's stage, shown or parked. */
const stageTabs = (id: string): Tab[] =>
  (useWorkspace.getState().workspaceId === id
    ? useWorkspace.getState().panes
    : (useWorkspace.getState().parked[id]?.panes ?? [])
  ).flatMap((pane) => pane.tabs);
/** The toast's Show, which comes once the window has waited to see whether more worktrees follow. */
const showButton = () => screen.findByRole("button", { name: "Show" }, { timeout: 3000 });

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
  role.now = "main";
  resetWorkspace();
  resetAgentData();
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

describe("ignored files copied into a new worktree", () => {
  const copied = (overrides: object) =>
    emit("worktrees", "copied", {
      repo: "/code/app",
      repo_id: "r1",
      path: "/code/app-login",
      copied: 2,
      skipped: [],
      skipped_total: 0,
      error: null,
      ...overrides,
    });
  const said = () => useOverlays.getState().toasts.map((toast) => toast.text);

  it("says nothing when all were, and what is missing when not", async () => {
    await openWindow();
    copied({});
    expect(said()).toEqual([]);
    copied({
      skipped: [{ path: "data", reason: "a link that leaves the repository" }],
      skipped_total: 3,
    });
    expect(said()).toEqual([
      "Not copied into app-login: data (a link that leaves the repository) and 2 more",
    ]);
    copied({ error: "git did not finish in time" });
    expect(said()).toContain(
      "Could not copy ignored files into app-login: git did not finish in time",
    );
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

  it("asks for the list without the slow look for uncommitted changes, which it does not show", async () => {
    await openWindow();
    const lists = vi
      .mocked(fetch)
      .mock.calls.map(([input]) => new URL(String(input)))
      .filter((url) => url.pathname === "/api/worktrees");
    expect(lists.length).toBeGreaterThan(0);
    for (const url of lists) expect(url.searchParams.get("dirty")).toBe("false");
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
  it("names a provider of the user's own as the rest of the window does", async () => {
    await openWindow();
    act(() => {
      useAgentData.setState({
        providers: [{ id: "standin", name: "Stand-in agent" }] as never,
      });
    });
    listed = [app(MAIN, LOGIN, CART)];
    const event = spawned("/code/app-cart", "fix/cart");
    emit("agents", "worktree_spawned", {
      ...event,
      agent: { ...event.agent, provider: "standin" },
    });

    expect(await screen.findByText("Stand-in agent opened fix/cart")).toBeInTheDocument();
  });

  it("lists a terminal agent that moved into it there only, before any list says so", async () => {
    sessions = [running("/code/app")];
    await openWindow();
    await waitFor(() => expect(rowOf("/code/app")).toMatchObject({ status: "working" }));

    listed = [app(MAIN, LOGIN, CART)];
    sessions = [{ ...running("/code/app", ["/code/app-cart"]), home: "/code/app-cart" }];
    emit("agents", "moved", { id: "s1", provider: "claude", home: "/code/app-cart" });
    // At once: no list has been answered yet, and the worktree is not listed either.
    expect(rowOf("/code/app")).toMatchObject({ harness: null, status: "idle" });
    emit("agents", "worktree_spawned", moving(spawned("/code/app-cart", "fix/cart"), "/code/app"));

    await waitFor(() =>
      expect(rowOf("/code/app-cart")).toMatchObject({
        harness: "claude",
        status: "working",
        opener: "claude",
      }),
    );
    expect(rowOf("/code/app")).toMatchObject({ harness: null, status: "idle" });
    // Another workspace is selected: the window stays, and the toast offers to show it.
    expect(await showButton()).toBeInTheDocument();
    expect(store().workspaceId).toBe("/code/app-login");
  });

  it("a list that was asked for before the move does not take the agent back", async () => {
    sessions = [running("/code/app")];
    listed = [app(MAIN, LOGIN, CART)];
    await openWindow();
    await waitFor(() => expect(rowOf("/code/app")).toMatchObject({ status: "working" }));

    // The sessions are asked for, and that answer is held back.
    let answer: (() => void) | null = null;
    const fetched = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (answer === null && String(input).endsWith("/api/agents/sessions")) {
        const old = JSON.stringify(sessions);
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
        return new Response(old, { status: 200 });
      }
      return fetched(input, init);
    });
    emit("agents", "started", {});
    await waitFor(() => expect(answer).not.toBeNull());

    sessions = [{ ...running("/code/app", ["/code/app-cart"]), home: "/code/app-cart" }];
    emit("agents", "moved", { id: "s1", provider: "claude", home: "/code/app-cart" });
    await waitFor(() => expect(rowOf("/code/app-cart")).toMatchObject({ status: "working" }));
    await act(async () => answer?.());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rowOf("/code/app-cart")).toMatchObject({ harness: "claude", status: "working" });
    expect(rowOf("/code/app")).toMatchObject({ harness: null, status: "idle" });
  });

  it("takes the agent back where it was when the worktree it moved into is removed", async () => {
    sessions = [{ ...running("/code/app", ["/code/app-cart"]), home: "/code/app-cart" }];
    listed = [app(MAIN, LOGIN, CART)];
    await openWindow();
    await waitFor(() => expect(rowOf("/code/app-cart")).toMatchObject({ status: "working" }));

    listed = [app(MAIN, LOGIN)];
    sessions = [{ ...running("/code/app"), home: "/code/app" }];
    emit("worktrees", "removed", { repo: "/code/app", repo_id: "r1", path: "/code/app-cart" });
    emit("agents", "moved", { id: "s1", provider: "claude", home: "/code/app" });
    expect(rowOf("/code/app")).toMatchObject({ harness: "claude", status: "working" });
    await waitFor(() => expect(ids()).toEqual(["/code/app", "/code/app-login"]));
    expect(rowOf("/code/app")).toMatchObject({ harness: "claude", status: "working" });
  });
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

  it("brings the tab of an agent that moved there to the front on Show", async () => {
    await openWindow();
    knowChat(chatIn("/code/app"));
    act(() => store().openTab("term"));
    listed = [app(MAIN, LOGIN, CART)];
    knowChat(chatIn("/code/app", "/code/app-cart"));
    emit(
      "agents",
      "worktree_spawned",
      moving(byChat("/code/app-cart", "fix/cart", "/code/app"), "/code/app"),
    );

    await userEvent.click(await showButton());
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "c1" });
  });

  it("shows the workspace alone on Show when the agent did not move there", async () => {
    await openWindow();
    knowChat(chatIn("/code/app"));
    act(() => store().openTab("term"));
    listed = [app(MAIN, LOGIN, CART)];
    emit("agents", "worktree_spawned", {
      ...byChat("/code/app-cart", "fix/cart", "/code/app"),
      moved: false,
      from: "/code/app",
    });

    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    // Its chat is still main's: no tab here is given it, and the workspace has its own stage.
    expect(focusedTab(store())).toMatchObject({ kind: "agent" });
    expect(tabs().some((tab) => tab.ref === "c1")).toBe(false);
  });

  it("shows the workspace alone on Show for an agent the window does not know either", async () => {
    await openWindow();
    act(() => store().openTab("term"));
    listed = [app(MAIN, LOGIN, CART)];
    emit("agents", "worktree_spawned", byChat("/code/app-cart", "fix/cart", "/code/app"));

    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(tabs().some((tab) => tab.ref === "c1")).toBe(false);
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

describe("the agent in front moving into a worktree it created", () => {
  const DOCS = worktree("/code/app-docs", "docs");
  const settled = async () => {
    await act(() => vi.advanceTimersByTimeAsync(SPAWN_SETTLE_MS));
    vi.useRealTimers();
  };
  /** The chat `c1` made fix/cart for itself: the daemon says so in its session first, then here. */
  const toCart = () =>
    moving(byChat("/code/app-cart", "fix/cart", "/code/app-login"), "/code/app-login/");
  /** The daemon's order for a chat: its session with the new home, then the event. */
  const chatMoves = (event: ReturnType<typeof toCart>) => {
    knowChat(chatIn("/code/app-login", event.path));
    emit("agents", "worktree_spawned", event);
  };

  /** A window on feat/login whose agent tab, in front, shows the chat `c1` that lives there. */
  async function watchChat() {
    await openWindow();
    knowChat(chatIn("/code/app-login"));
    act(() => store().updateTab(agentTab().id, { ref: "c1" }));
  }

  it("takes the window to the new workspace, with the agent's tab in front", async () => {
    await watchChat();
    const id = agentTab().id;
    listed = [app(MAIN, LOGIN, CART)];
    vi.useFakeTimers();
    chatMoves(toCart());

    // Not at once: more worktrees may follow. Its tab keeps the chat meanwhile.
    expect(store().workspaceId).toBe("/code/app-login");
    expect(useOverlays.getState().toasts).toEqual([]);
    expect(staying()).toEqual({ c1: "/code/app-login/" });
    // The agent is not listed where it was any more.
    expect(rowOf("/code/app-login")).toMatchObject({ harness: null, status: "idle" });

    await settled();
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(useShell.getState().activeWorktree).toBe("/code/app-cart");
    // The same tab: it went with its agent into the new workspace's stage.
    expect(focusedTab(store())).toMatchObject({ id, kind: "agent", ref: "c1" });
    expect(tabs()).toHaveLength(1);
    expect(stageTabs("/code/app-login").some((tab) => tab.ref === "c1")).toBe(false);
    expect(stageTabs("/code/app-login")).toHaveLength(1);
    expect(rowOf("/code/app-cart")).toMatchObject({ harness: "claude", status: "working" });
    expect(staying()).toEqual({});
    // It says why the view changed; there is nothing left to show.
    expect(screen.getByText("Claude Code opened fix/cart")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show" })).not.toBeInTheDocument();
  });

  it("does so when only the event says the agent moved: no list has it yet", async () => {
    await watchChat();
    listed = [app(MAIN, LOGIN, CART)];
    vi.useFakeTimers();
    emit("agents", "worktree_spawned", toCart());

    // Both stores heard it from the event.
    expect(rowOf("/code/app-login")).toMatchObject({ harness: null, status: "idle" });
    expect(useAgentData.getState().chats?.[0]).toMatchObject({ home: "/code/app-cart" });
    expect(staying()).toEqual({ c1: "/code/app-login/" });

    await settled();
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "c1" });
  });

  it("follows it again from there when it moves on", async () => {
    await watchChat();
    listed = [app(MAIN, LOGIN, CART)];
    vi.useFakeTimers();
    chatMoves(toCart());
    await settled();
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));

    listed = [app(MAIN, LOGIN, CART, DOCS)];
    vi.useFakeTimers();
    chatMoves(moving(byChat("/code/app-docs", "docs", "/code/app-login"), "/code/app-cart"));
    expect(store().workspaceId).toBe("/code/app-cart");
    await settled();
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-docs"));
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "c1" });
    // A → B → C: the tab is in C only.
    expect(stageTabs("/code/app-cart").some((tab) => tab.ref === "c1")).toBe(false);
    expect(stageTabs("/code/app-login").some((tab) => tab.ref === "c1")).toBe(false);
    expect(rowOf("/code/app-cart")).toMatchObject({ harness: null, status: "idle" });
    expect(rowOf("/code/app-docs")).toMatchObject({ harness: "claude", status: "working" });
  });

  it("stays when another tab is in front of the agent's, and the agent's tab goes alone", async () => {
    await watchChat();
    const id = agentTab().id;
    act(() => store().openTab("term"));
    listed = [app(MAIN, LOGIN, CART)];
    chatMoves(toCart());

    expect(await showButton()).toBeInTheDocument();
    await waitFor(() => expect(rowOf("/code/app-cart")).toMatchObject({ status: "working" }));
    expect(store().workspaceId).toBe("/code/app-login");
    expect(focusedTab(store())).toMatchObject({ kind: "term" });
    expect(tabs().map((tab) => tab.kind)).toEqual(["term"]);
    expect(stageTabs("/code/app-cart").map((tab) => [tab.id, tab.ref])).toEqual([[id, "c1"]]);
    expect(staying()).toEqual({});

    // Show: the new workspace, with the same tab in front.
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(focusedTab(store())).toMatchObject({ id, ref: "c1" });
  });

  it("stays when another workspace is selected; the agent's tab moves all the same", async () => {
    await watchChat();
    const id = agentTab().id;
    act(() => store().selectWorkspace("/code/app"));
    listed = [app(MAIN, LOGIN, CART)];
    vi.useFakeTimers();
    chatMoves(toCart());

    await settled();
    expect(await showButton()).toBeInTheDocument();
    expect(store().workspaceId).toBe("/code/app");
    expect(stageTabs("/code/app-login").some((tab) => tab.ref === "c1")).toBe(false);
    expect(stageTabs("/code/app-cart").map((tab) => tab.id)).toEqual([id]);
  });

  it("stays when the agent is fanning out, or the daemon does not say it moved", async () => {
    await watchChat();
    listed = [app(MAIN, LOGIN, CART, DOCS)];
    vi.useFakeTimers();
    emit("agents", "worktree_spawned", { ...toCart(), moved: false });
    await settled();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Show" })).toHaveLength(1));
    expect(store().workspaceId).toBe("/code/app-login");

    vi.useFakeTimers();
    emit("agents", "worktree_spawned", byChat("/code/app-docs", "docs", "/code/app-login"));
    await settled();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Show" })).toHaveLength(2));
    expect(store().workspaceId).toBe("/code/app-login");
    // The agent is where it was.
    expect(rowOf("/code/app-login")).toMatchObject({ harness: "claude", status: "working" });
    expect(rowOf("/code/app-cart")).toMatchObject({ harness: null, status: "idle" });
    expect(agentTab().ref).toBe("c1");
    expect(staying()).toEqual({});
  });

  it("stays in a pop-out, which never picks a workspace nor moves a tab", async () => {
    await watchChat();
    const id = agentTab().id;
    role.now = "pop-out";
    listed = [app(MAIN, LOGIN, CART)];
    vi.useFakeTimers();
    chatMoves(toCart());

    await settled();
    expect(screen.getByRole("button", { name: "Show" })).toBeInTheDocument();
    expect(store().workspaceId).toBe("/code/app-login");
    expect(agentTab().id).toBe(id);
  });

  it("stays where it is when the agent creates several at once", async () => {
    await watchChat();
    listed = [app(MAIN, LOGIN, CART, DOCS)];
    vi.useFakeTimers();
    chatMoves(toCart());
    await act(() => vi.advanceTimersByTimeAsync(SPAWN_SETTLE_MS / 2));
    // A swarm: the daemon takes the agent back home, and says the second one moved nobody.
    knowChat(chatIn("/code/app-login", "/code/app-login"));
    emit("agents", "worktree_spawned", {
      ...byChat("/code/app-docs", "docs", "/code/app-login"),
      moved: false,
      from: "/code/app-login",
    });

    await settled();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Show" })).toHaveLength(2));
    expect(screen.getByText("Claude Code opened fix/cart")).toBeInTheDocument();
    expect(screen.getByText("Claude Code opened docs")).toBeInTheDocument();
    expect(store().workspaceId).toBe("/code/app-login");
    expect(agentTab().ref).toBe("c1");
    // Nothing moved: the tab is still the old workspace's.
    expect(stageTabs("/code/app-cart").some((tab) => tab.ref === "c1")).toBe(false);
    expect(rowOf("/code/app-login")).toMatchObject({ harness: "claude", status: "working" });
    await waitFor(() => expect(staying()).toEqual({}));
  });

  it("stays when the daemon took the agent back home before the wait was over", async () => {
    await watchChat();
    listed = [app(MAIN, LOGIN, CART)];
    vi.useFakeTimers();
    chatMoves(toCart());
    knowChat(chatIn("/code/app-login", "/code/app-login"));

    await settled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Show" })).toBeInTheDocument());
    expect(store().workspaceId).toBe("/code/app-login");
  });

  it("stays where the user went in the meantime; the agent's tab still goes along", async () => {
    await watchChat();
    const id = agentTab().id;
    listed = [app(MAIN, LOGIN, CART)];
    vi.useFakeTimers();
    chatMoves(toCart());
    act(() => store().selectWorkspace("/code/app"));
    // The tab, parked now, keeps its agent until it has moved.
    expect(staying()).toEqual({ c1: "/code/app-login/" });

    await settled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Show" })).toBeInTheDocument());
    expect(store().workspaceId).toBe("/code/app");
    expect(stageTabs("/code/app-cart").map((tab) => [tab.id, tab.ref])).toEqual([[id, "c1"]]);
    expect(staying()).toEqual({});
  });

  it("stays when the user brought another tab to the front in the meantime", async () => {
    await watchChat();
    listed = [app(MAIN, LOGIN, CART)];
    vi.useFakeTimers();
    chatMoves(toCart());
    act(() => store().openTab("term"));

    await settled();
    await waitFor(() => expect(screen.getByRole("button", { name: "Show" })).toBeInTheDocument());
    expect(store().workspaceId).toBe("/code/app-login");
  });

  it("lets go of an agent nobody decided about, after a while", async () => {
    await watchChat();
    vi.useFakeTimers();
    // Its session says it moved; the event never comes.
    act(() => {
      useAgentData.setState({ chats: [] });
      useAgentData.getState().noteChat(chatIn("/code/app-login"));
      useAgentData.getState().noteChat({ ...chatIn("/code/app-login", "/code/app-cart"), seq: 2 });
    });
    expect(staying()).toEqual({ c1: "/code/app-login" });
    await act(() => vi.advanceTimersByTimeAsync(STAY_MS));
    expect(staying()).toEqual({});
  });

  describe("in a terminal", () => {
    /** The terminal agent `s1` made fix/cart for itself: `moved`, then the worktree. */
    const termMoves = () => {
      emit("agents", "moved", { id: "s1", provider: "claude", home: "/code/app-cart" });
      emit(
        "agents",
        "worktree_spawned",
        moving(spawned("/code/app-cart", "fix/cart", "/code/app-login"), "/code/app-login"),
      );
    };
    const inCart = (): Session => ({
      ...running("/code/app-login", ["/code/app-cart"]),
      home: "/code/app-cart",
    });

    /** A window on feat/login whose agent tab, in front, shows the terminal agent `s1`. */
    async function watchTerminal() {
      sessions = [running("/code/app-login")];
      await openWindow();
      act(() => {
        useAgentData.setState({ sessions, chats: [] });
        store().updateTab(agentTab().id, { ref: "s1" });
      });
    }

    it("takes the window along, the tab still on its terminal", async () => {
      await watchTerminal();
      listed = [app(MAIN, LOGIN, CART)];
      sessions = [inCart()];
      vi.useFakeTimers();
      termMoves();
      // Before any list is answered: it lives in the new worktree, and is still on show in the old.
      expect(useAgentData.getState().sessions?.[0]).toMatchObject({ home: "/code/app-cart" });
      expect(staying()).toEqual({ s1: "/code/app-login" });
      expect(rowOf("/code/app-login")).toMatchObject({ harness: null, status: "idle" });
      expect(store().workspaceId).toBe("/code/app-login");

      await settled();
      await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
      expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "s1" });
      expect(tabs().filter((tab) => tab.kind === "agent")).toHaveLength(1);
      expect(rowOf("/code/app-cart")).toMatchObject({ harness: "claude", status: "working" });
      expect(rowOf("/code/app-login")).toMatchObject({ harness: null, status: "idle" });
      expect(staying()).toEqual({});
    });

    it("stays when the tab in front shows another agent", async () => {
      await watchTerminal();
      act(() => store().updateTab(agentTab().id, { ref: "s2" }));
      listed = [app(MAIN, LOGIN, CART)];
      sessions = [inCart()];
      termMoves();
      expect(await showButton()).toBeInTheDocument();
      expect(store().workspaceId).toBe("/code/app-login");
      await waitFor(() => expect(staying()).toEqual({}));
    });
  });
});

describe("an agent's worktree joining the workspace it is in", () => {
  const DOCS = worktree("/code/app-docs", "docs");
  /** The app repository as a daemon that keeps workspaces lists it. */
  const grouped = (...groups: [string, Worktree[]][]): RepoWorktrees => ({
    ...app(...groups.flatMap(([, members]) => members)),
    worktrees: groups.flatMap(([id, members]) =>
      members.map((member) => ({ ...member, workspace: id })),
    ),
    workspaces: groups.map(([id, members], at) => ({
      id,
      name: null,
      worktrees: members.map((member) => member.path),
      created_ms: at,
    })),
  });
  const settled = async () => {
    await act(() => vi.advanceTimersByTimeAsync(SPAWN_SETTLE_MS));
    vi.useRealTimers();
  };
  const group = () => store().workspaces.find((each) => each.id === "ws_l");
  /** The chat `c1` made fix/cart for itself, which joined its workspace `ws_l`. */
  const toCart = () => ({
    ...moving(byChat("/code/app-cart", "fix/cart", "/code/app-login"), "/code/app-login"),
    workspace: "ws_l",
  });
  const chatMoves = (event: ReturnType<typeof toCart>) => {
    knowChat(chatIn("/code/app-login", event.path));
    emit("agents", "worktree_spawned", event);
  };

  /** A window on the workspace of feat/login, whose agent tab in front shows the chat `c1`. */
  async function watchChat() {
    listed = [grouped(["main:r1", [MAIN]], ["ws_l", [LOGIN]])];
    render(<Window />);
    await waitFor(() => expect(store().repos).toHaveLength(1));
    act(() => {
      store().openRepo("r1");
      store().selectWorkspace("ws_l");
    });
    knowChat(chatIn("/code/app-login"));
    act(() => store().updateTab(agentTab().id, { ref: "c1" }));
  }

  it("makes the new worktree current when the person watches the agent; nothing to show", async () => {
    await watchChat();
    const id = agentTab().id;
    listed = [grouped(["main:r1", [MAIN]], ["ws_l", [LOGIN, CART]])];
    vi.useFakeTimers();
    chatMoves(toCart());
    expect(useOverlays.getState().toasts).toEqual([]);

    await settled();
    await waitFor(() => expect(group()?.path).toBe("/code/app-cart"));
    expect(store().workspaceId).toBe("ws_l");
    expect(useShell.getState().activeWorktree).toBe("/code/app-cart");
    // The same tab, on the same stage, working in the agent's new worktree.
    expect(focusedTab(store())).toMatchObject({ id, ref: "c1", wt: "/code/app-cart" });
    expect(group()?.worktrees.map((each) => each.path)).toEqual([
      "/code/app-login",
      "/code/app-cart",
    ]);
    expect(await screen.findByText("Claude Code added fix/cart to feat/login")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show" })).not.toBeInTheDocument();
    expect(staying()).toEqual({});
  });

  it("leaves the current worktree when another tab is in front; the agent's tab follows its chat", async () => {
    await watchChat();
    const id = agentTab().id;
    act(() => store().openTab("term"));
    listed = [grouped(["main:r1", [MAIN]], ["ws_l", [LOGIN, CART]])];
    vi.useFakeTimers();
    chatMoves(toCart());

    await settled();
    expect(await screen.findByText("Claude Code added fix/cart to feat/login")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show" })).not.toBeInTheDocument();
    expect(group()?.path).toBe("/code/app-login");
    expect(focusedTab(store())).toMatchObject({ kind: "term" });
    expect(tabs().find((tab) => tab.id === id)).toMatchObject({ ref: "c1", wt: "/code/app-cart" });
  });

  it("offers Show when the workspace it joined is not the selected one", async () => {
    await watchChat();
    const id = agentTab().id;
    act(() => store().selectWorkspace("main:r1"));
    listed = [grouped(["main:r1", [MAIN]], ["ws_l", [LOGIN, CART]])];
    vi.useFakeTimers();
    chatMoves(toCart());

    await settled();
    expect(await showButton()).toBeInTheDocument();
    expect(screen.getByText("Claude Code opened fix/cart")).toBeInTheDocument();
    expect(store().workspaceId).toBe("main:r1");
    expect(stageTabs("ws_l").find((tab) => tab.id === id)).toMatchObject({
      wt: "/code/app-cart",
    });

    // Show: the workspace, with the new worktree current and the agent's tab in front.
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(store().workspaceId).toBe("ws_l"));
    expect(group()?.path).toBe("/code/app-cart");
    expect(focusedTab(store())).toMatchObject({ id, ref: "c1" });
  });

  it("a swarm within the wait is said, and nothing moves", async () => {
    await watchChat();
    const id = agentTab().id;
    listed = [grouped(["main:r1", [MAIN]], ["ws_l", [LOGIN, CART, DOCS]])];
    vi.useFakeTimers();
    chatMoves(toCart());
    await act(() => vi.advanceTimersByTimeAsync(SPAWN_SETTLE_MS / 2));
    knowChat(chatIn("/code/app-login", "/code/app-login"));
    emit("agents", "worktree_spawned", {
      ...byChat("/code/app-docs", "docs", "/code/app-login"),
      moved: false,
      from: "/code/app-login",
      workspace: "ws_l",
    });

    await settled();
    expect(await screen.findByText("Claude Code added fix/cart to feat/login")).toBeInTheDocument();
    expect(screen.getByText("Claude Code added docs to feat/login")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Show" })).not.toBeInTheDocument();
    expect(group()?.path).toBe("/code/app-login");
    expect(tabs().find((tab) => tab.id === id)?.wt).not.toBe("/code/app-cart");
    await waitFor(() => expect(staying()).toEqual({}));
  });

  it("an agent in main starting a workspace of its own is offered with Show", async () => {
    await watchChat();
    act(() => store().selectWorkspace("main:r1"));
    listed = [grouped(["main:r1", [MAIN]], ["ws_l", [LOGIN]], ["ws_n", [DOCS]])];
    emit("agents", "worktree_spawned", {
      ...byChat("/code/app-docs", "docs", "/code/app"),
      agent: { kind: "chat", id: "c2", provider: "claude", worktree: "/code/app" },
      moved: false,
      from: "/code/app",
      workspace: "ws_n",
    });
    expect(await showButton()).toBeInTheDocument();
    expect(screen.getByText("Claude Code opened docs")).toBeInTheDocument();
    expect(store().workspaceId).toBe("main:r1");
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

describe("the event stream coming back", () => {
  it("asks for everything again: what happened meanwhile sent no event", async () => {
    await openWindow();
    listed = [app(MAIN, LOGIN, CART)];
    sessions = [running("/code/app-cart")];
    remembered = [{ path: "/code/app-login", provider: "codex", kind: "chat", at_ms: 4 }];
    emit("connection", "open", {});
    await waitFor(() => expect(ids()).toContain("/code/app-cart"));
    await waitFor(() => expect(store().workspaces[2]).toMatchObject({ status: "working" }));
    await waitFor(() => expect(store().workspaces[1]).toMatchObject({ opener: "codex" }));
    expect(store().workspaceId).toBe("/code/app-login");
  });
});

describe("the first list while the window starts", () => {
  /** Holds every answer to a list request until it is let go, oldest first. */
  function holdLists() {
    const held: (() => void)[] = [];
    const fetched = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const answer = await fetched(input, init);
      if (new URL(String(input)).pathname === "/api/worktrees") {
        await new Promise<void>((resolve) => held.push(resolve));
      }
      return answer;
    });
    const release = async (index: number) => act(async () => held[index]?.());
    return { held, release };
  }

  it("shows at once, though the window has asked again since", async () => {
    const { held, release } = holdLists();
    render(<Window />);
    emit("connection", "open", {});
    await waitFor(() => expect(held).toHaveLength(2));
    await release(0);
    expect(store().repos).toHaveLength(1);

    // From then on an answer that was overtaken is dropped, as always.
    listed = [app(MAIN), { ...app(MAIN), repo: { id: "r2", path: "/code/old", name: "old" } }];
    emit("worktrees", "changed", {});
    await waitFor(() => expect(held).toHaveLength(3));
    listed = [app(MAIN, LOGIN)];
    emit("worktrees", "changed", {});
    await waitFor(() => expect(held).toHaveLength(4));
    await release(2);
    expect(store().repos).toHaveLength(1);
    await release(3);
    expect(store().repos).toHaveLength(1);
  });

  it("does not say the worktree selected at launch is gone", async () => {
    useShell.setState({ activeWorktree: "/code/app-new" });
    const { held, release } = holdLists();
    render(<Window />);
    listed = [app(MAIN, LOGIN, worktree("/code/app-new", "new"))];
    emit("connection", "open", {});
    await waitFor(() => expect(held).toHaveLength(2));
    await release(0);
    expect(useShell.getState().activeWorktree).toBe("/code/app-new");
    await release(1);
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-new"));
  });

  it("is never one from the daemon the window has left", async () => {
    const { held, release } = holdLists();
    render(<Window />);
    await waitFor(() => expect(held).toHaveLength(1));
    listed = [{ ...app(MAIN), repo: { id: "r2", path: "/srv/site", name: "site" } }];
    act(() => setDaemon({ url: "http://other.test" }));
    await waitFor(() => expect(held).toHaveLength(2));
    await release(0);
    expect(store().repos).toEqual([]);
    await release(1);
    expect(store().repos).toMatchObject([{ id: "r2" }]);
  });
});

describe("an answer that is not a list of worktrees", () => {
  it("changes nothing, read here or handed over by another part of the window", async () => {
    await openWindow();
    const before = count("/api/worktrees");
    act(() => offerWorktrees({ error: "bad gateway" } as never));
    expect(count("/api/worktrees")).toBe(before);
    listed = { error: "bad gateway" } as never;
    emit("worktrees", "created", {});
    await waitFor(() => expect(count("/api/worktrees")).toBe(before + 1));
    await act(async () => {});
    expect(ids()).toEqual(["/code/app", "/code/app-login"]);
    expect(store().workspaceId).toBe("/code/app-login");
  });
});

describe("who is told of a new worktree", () => {
  it("on the welcome screen nobody is watching: it is offered, not shown", async () => {
    render(<Window />);
    await waitFor(() => expect(store().repos).toHaveLength(1));
    listed = [app(MAIN, LOGIN, CART)];
    emit("agents", "worktree_spawned", spawned("/code/app-cart", "fix/cart"));
    expect(await screen.findByRole("button", { name: "Show" })).toBeInTheDocument();
    expect(store().repo).toBeNull();
  });

  it("an event with no more than a path and a provider is still offered", async () => {
    await openWindow();
    listed = [app(MAIN, LOGIN, CART)];
    emit("agents", "worktree_spawned", { path: "/code/app-cart", agent: { provider: "claude" } });
    expect(await screen.findByText("Claude Code opened app-cart")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show" }));
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
  });

  it("follows a chat that made a worktree to work in itself, from where it was started", async () => {
    await openWindow();
    // The person watches the chat: its tab is in front where it was started.
    knowChat(chatIn("/code/app-login"));
    act(() => store().updateTab(agentTab().id, { ref: "c1" }));
    listed = [app(MAIN, LOGIN, CART)];
    // The daemon already says the chat belongs to the worktree it made.
    act(() =>
      store().syncChats([chatSession({ worktree: "/code/app-login", home: "/code/app-cart" })]),
    );
    vi.useFakeTimers();
    emit(
      "agents",
      "worktree_spawned",
      moving(byChat("/code/app-cart", "fix/cart", "/code/app-login"), "/code/app-login"),
    );
    await act(() => vi.advanceTimersByTimeAsync(SPAWN_SETTLE_MS));
    vi.useRealTimers();
    await waitFor(() => expect(store().workspaceId).toBe("/code/app-cart"));
    expect(focusedTab(store())).toMatchObject({ kind: "agent", ref: "c1" });
  });

  it("a window closed while it waits goes nowhere", async () => {
    const { unmount } = render(<Window />);
    await waitFor(() => expect(store().repos).toHaveLength(1));
    act(() => {
      store().openRepo("r1");
      store().selectWorkspace("/code/app-login");
    });
    // Watched, so the window waits before it follows.
    knowChat(chatIn("/code/app-login"));
    act(() => store().updateTab(agentTab().id, { ref: "c1" }));
    listed = [app(MAIN, LOGIN, CART)];
    vi.useFakeTimers();
    emit(
      "agents",
      "worktree_spawned",
      moving(byChat("/code/app-cart", "fix/cart", "/code/app-login"), "/code/app-login"),
    );
    unmount();
    await vi.advanceTimersByTimeAsync(SPAWN_SETTLE_MS * 2);
    expect(store().workspaceId).toBe("/code/app-login");
    expect(useOverlays.getState().toasts).toEqual([]);
  });
});

describe("asking for a repository to open", () => {
  /** Answers the daemon's "register this path" as `add` does. */
  function daemonAdds(add: (path: string) => Response | Promise<Response>) {
    const answered = vi.mocked(fetch).getMockImplementation() as typeof fetch;
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      init?.method === "POST" ? add(JSON.parse(String(init.body)).path) : answered(input, init),
    );
  }
  const said = () => useOverlays.getState().toasts.map((toast) => toast.text);

  beforeEach(() => {
    useRepoPrompt.setState({ open: false });
    useRepoOpening.setState({ opening: null });
  });

  it("asks for a path to be typed where there is no folder dialog", async () => {
    useShell.setState({ welcomeDismissed: true });
    await askForRepository();
    expect(useRepoPrompt.getState().open).toBe(true);
    // The field is on the welcome screen, which has to come back for it.
    expect(useShell.getState().welcomeDismissed).toBe(false);

    // With a repository open the switcher has the field: the panes stay.
    await openWindow();
    act(() => useShell.setState({ welcomeDismissed: true }));
    await act(() => askForRepository());
    expect(useShell.getState().welcomeDismissed).toBe(true);
  });

  it("opens the folder that was picked, and nothing when the dialog is cancelled", async () => {
    listed = [app(MAIN, LOGIN), SITE];
    vi.spyOn(native, "canPickFolder").mockReturnValue(true);
    const pick = vi.spyOn(native, "pickFolder").mockResolvedValue(null);
    const added = vi.fn(() => new Response(JSON.stringify(SITE.repo), { status: 200 }));
    daemonAdds(added);
    await askForRepository();
    expect(added).not.toHaveBeenCalled();
    expect(store().repo).toBeNull();

    pick.mockResolvedValue("/code/site");
    await askForRepository();
    expect(added).toHaveBeenCalledWith("/code/site");
    expect(store().repo?.id).toBe("r2");
    expect(useRepoPrompt.getState().open).toBe(false);
  });

  it("says why, when the dialog fails or the daemon refuses the folder", async () => {
    vi.spyOn(native, "canPickFolder").mockReturnValue(true);
    const pick = vi.spyOn(native, "pickFolder").mockRejectedValue("no dialog");
    await askForRepository();
    expect(said()).toEqual(["Could not open that repository."]);

    pick.mockResolvedValue("/tmp");
    daemonAdds(
      () =>
        new Response(
          JSON.stringify({ code: "bad_request", message: "/tmp is not a git repository" }),
          {
            status: 400,
          },
        ),
    );
    await askForRepository();
    expect(said()).toContain("/tmp is not a git repository");
    expect(useRepoOpening.getState().opening).toBeNull();
  });

  it("an open that was overtaken leaves the newer one's loader up", async () => {
    listed = [app(MAIN, LOGIN), SITE];
    const answers = new Map<string, (response: Response) => void>();
    daemonAdds((path) => new Promise((resolve) => answers.set(path, resolve)));
    const first = openRepoByPath("/code/app");
    const second = openRepoByPath("/code/site/");
    await waitFor(() => expect(answers.size).toBe(2));
    answers.get("/code/app")?.(new Response("{}", { status: 500 }));
    await expect(first).rejects.toThrow();
    expect(useRepoOpening.getState().opening).toEqual({ name: "site" });
    answers.get("/code/site/")?.(new Response(JSON.stringify(SITE.repo), { status: 200 }));
    await second;
    expect(useRepoOpening.getState().opening).toBeNull();
    expect(store().repo?.id).toBe("r2");
  });
});
