/**
 * What a relaunch brings back: the repositories that were open, the workspace
 * last selected in each, and their tabs. Every `openWindow` loads the stores
 * afresh, as a newly started window does, with what localStorage holds.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoWorktrees, Worktree } from "../../features/worktrees/api";
import { FakeBroadcastChannel } from "../../test/fakeBroadcastChannel";

const A = "http://machine-a:7433";
const B = "http://machine-b:7433";

const worktree = (repo: string, path: string, branch: string, main = false): Worktree => ({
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

const APP: RepoWorktrees = {
  repo: { id: "r1", path: "/code/app", name: "app" },
  worktrees: [
    worktree("r1", "/code/app", "main", true),
    worktree("r1", "/code/app-login", "feat/login"),
    worktree("r1", "/code/app-cart", "fix/cart"),
  ],
  error: null,
};
const SITE: RepoWorktrees = {
  repo: { id: "r2", path: "/code/site", name: "site" },
  worktrees: [
    worktree("r2", "/code/site", "main", true),
    worktree("r2", "/code/site-blog", "blog"),
  ],
  error: null,
};
const without = (entry: RepoWorktrees, path: string): RepoWorktrees => ({
  ...entry,
  worktrees: entry.worktrees.filter((candidate) => candidate.path !== path),
});

async function openWindow(target: { url: string; embedded?: boolean }, search = "") {
  // A launch finds no window of the one before it; a pop-out opens beside its window.
  if (search === "") FakeBroadcastChannel.reset();
  window.history.replaceState(null, "", `/${search}`);
  vi.resetModules();
  const daemon = await import("../../lib/daemon");
  const { useShell } = await import("../store");
  const { useWorkspace, forgetDaemon } = await import("./store");
  // What `initDaemon` does once it knows the target.
  daemon.setDaemon(target);
  return {
    daemon,
    shell: () => useShell.getState(),
    workspace: () => useWorkspace.getState(),
    /** The daemon's list arrives. */
    list: (...entries: RepoWorktrees[]) => useWorkspace.getState().syncDaemon(entries, []),
    /** What `useWorkspaceSync` does when the window is pointed at another daemon. */
    switchTo: (next: { url: string; embedded?: boolean }) => {
      daemon.setDaemon(next);
      forgetDaemon();
    },
  };
}

/** A further full workspace window: see `app/store.test.ts`. */
async function openExtraWindow(target: { url: string }) {
  vi.stubGlobal("opener", {});
  try {
    return await openWindow(target);
  } finally {
    vi.stubGlobal("opener", null);
  }
}

/** A session that leaves app (in feat/login, with a terminal tab) and site (in blog) open, app in front. */
async function workedInBoth(target: { url: string; embedded?: boolean } = { url: A }) {
  const first = await openWindow(target);
  first.list(APP, SITE);
  first.workspace().openRepo("r2");
  first.workspace().selectWorkspace("/code/site-blog");
  first.workspace().openRepo("r1");
  first.workspace().selectWorkspace("/code/app-cart");
  first.workspace().selectWorkspace("/code/app-login");
  first.workspace().openTab("term", { ref: "term-7" });
  return first;
}

beforeEach(() => {
  FakeBroadcastChannel.reset();
  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
});

describe("reopening the app", () => {
  it("comes back in the last workspace of the last repository, with its tabs", async () => {
    const before = await workedInBoth();
    const panes = before.workspace().panes;
    expect(panes[0]?.tabs.map((tab) => [tab.kind, tab.ref])).toEqual([
      ["agent", undefined],
      ["term", "term-7"],
    ]);

    const again = await openWindow({ url: A });
    // Until the daemon has listed it, the worktree stands in for its repository.
    expect(again.shell().activeWorktree).toBe("/code/app-login");
    expect(again.workspace().repo).toMatchObject({ provisional: true });
    expect(again.workspace().openRepos).toEqual(["/code/app", "/code/site"]);

    again.list(APP, SITE);
    expect(again.workspace().repo).toEqual({ id: "r1", path: "/code/app", name: "app" });
    expect(again.workspace().workspaceId).toBe("/code/app-login");
    // The same tabs, bound to the same terminal: the tab attaches to it again.
    expect(again.workspace().panes).toEqual(panes);
    expect(again.workspace().focusedPane).toBe(before.workspace().focusedPane);
  });

  it("keeps the other repositories open: their order, last workspace and tabs", async () => {
    const before = await workedInBoth();
    before.workspace().openRepo("r2");
    before.workspace().openTab("browser");
    const sitePanes = before.workspace().panes;
    before.workspace().openRepo("r1");

    const again = await openWindow({ url: A });
    again.list(APP, SITE);
    expect(again.workspace().openRepos).toEqual(["/code/app", "/code/site"]);
    again.workspace().closeRepo();
    expect(again.workspace().repo?.id).toBe("r2");
    expect(again.workspace().workspaceId).toBe("/code/site-blog");
    expect(again.workspace().panes).toEqual(sitePanes);

    // Closed stays closed.
    const third = await openWindow({ url: A });
    third.list(APP, SITE);
    expect(third.workspace().repo?.id).toBe("r2");
    expect(third.workspace().openRepos).toEqual(["/code/site"]);
  });

  it("lands in the workspace used before one that is gone, not on a dead repository", async () => {
    await workedInBoth();
    const again = await openWindow({ url: A });
    expect(again.workspace().repo).toMatchObject({ provisional: true, path: "/code/app-login" });

    again.list(without(APP, "/code/app-login"), SITE);
    expect(again.workspace().repo).toEqual({ id: "r1", path: "/code/app", name: "app" });
    expect(again.workspace().workspaceId).toBe("/code/app-cart");
    expect(again.shell().activeWorktree).toBe("/code/app-cart");
    // Which is where the launch after this one starts.
    const third = await openWindow({ url: A });
    expect(third.shell().activeWorktree).toBe("/code/app-cart");
  });

  it("lands in another open repository when the last one is gone altogether", async () => {
    await workedInBoth();
    const again = await openWindow({ url: A });
    again.list(SITE);
    expect(again.workspace().repo?.id).toBe("r2");
    expect(again.workspace().workspaceId).toBe("/code/site-blog");
    expect(again.workspace().openRepos).toEqual(["/code/site"]);
    expect(again.shell().welcomeDismissed).toBe(false);
  });

  it("shows the welcome screen when nothing that was open is left", async () => {
    await workedInBoth();
    const again = await openWindow({ url: A });
    again.list();
    expect(again.workspace().repo).toBeNull();
    expect(again.shell().activeWorktree).toBeNull();
    expect(again.workspace().openRepos).toEqual([]);
    expect((await openWindow({ url: A })).shell().activeWorktree).toBeNull();
  });

  it("waits for the list: nothing is dropped while the daemon is offline or cannot read a repository", async () => {
    await workedInBoth();
    const again = await openWindow({ url: A });
    // Agent sessions alone say nothing about repositories.
    again.workspace().syncDaemon(null, []);
    again.list({ ...APP, worktrees: [], error: "git: index.lock exists" }, SITE);
    expect(again.shell().activeWorktree).toBe("/code/app-login");
    expect(again.workspace().openRepos).toEqual(["/code/app", "/code/site"]);
    again.list(APP, SITE);
    expect(again.workspace().repo).toEqual({ id: "r1", path: "/code/app", name: "app" });
    expect(again.workspace().workspaceId).toBe("/code/app-login");
  });

  it("closing before the list has come closes the repository the worktree belongs to", async () => {
    await workedInBoth();
    const again = await openWindow({ url: A });
    again.workspace().closeRepo();
    expect(again.workspace().openRepos).toEqual(["/code/site"]);
    // As remembered, until the list confirms it.
    expect(again.shell().activeWorktree).toBe("/code/site-blog");
    again.list(APP, SITE);
    expect(again.workspace().repo).toEqual({ id: "r2", path: "/code/site", name: "site" });
  });

  it("shows the welcome screen after the last repository was closed", async () => {
    const before = await workedInBoth();
    before.workspace().closeRepo();
    expect(before.workspace().repo?.id).toBe("r2");
    before.workspace().closeRepo();
    expect(before.workspace().repo).toBeNull();

    const again = await openWindow({ url: A });
    again.list(APP, SITE);
    expect(again.shell().activeWorktree).toBeNull();
    expect(again.workspace().repo).toBeNull();
    expect(again.workspace().openRepos).toEqual([]);
    // The daemon still knows them: they are a click away on the welcome screen.
    expect(again.workspace().repos).toHaveLength(2);
  });

  it("survives unreadable saved state", async () => {
    await workedInBoth();
    localStorage.setItem("workspace.layout", "{ not json");
    const again = await openWindow({ url: A });
    expect(again.workspace().openRepos).toEqual([]);
    again.list(APP, SITE);
    // The worktree is remembered apart (`workspace.shell`), and opens its repository.
    expect(again.workspace().repo?.id).toBe("r1");
    expect(again.workspace().openRepos).toEqual(["/code/app"]);

    localStorage.setItem(
      "workspace.layout",
      JSON.stringify({ repos: 3, open: { [A]: [null, { path: 7 }, { path: "/code/site" }] } }),
    );
    const third = await openWindow({ url: A });
    expect(third.workspace().openRepos).toEqual(["/code/site"]);
  });
});

describe("the open repositories belong to one daemon", () => {
  it("another daemon has its own, and each comes back with its daemon", async () => {
    const window = await workedInBoth();
    window.switchTo({ url: B });
    expect(window.workspace().openRepos).toEqual([]);
    expect(window.workspace().repo).toBeNull();

    const OTHER: RepoWorktrees = {
      repo: { id: "x1", path: "/srv/api", name: "api" },
      worktrees: [worktree("x1", "/srv/api", "main", true)],
      error: null,
    };
    window.list(OTHER);
    window.workspace().openRepo("x1");
    expect(window.workspace().openRepos).toEqual(["/srv/api"]);

    window.switchTo({ url: A });
    expect(window.workspace().openRepos).toEqual(["/code/app", "/code/site"]);
    expect(window.shell().activeWorktree).toBe("/code/app-login");
    window.list(APP, SITE);
    expect(window.workspace().repo?.id).toBe("r1");
    // The first daemon's repositories were not dropped for being unknown to the second.
    expect(window.workspace().openRepos).toEqual(["/code/app", "/code/site"]);

    const onB = await openWindow({ url: B });
    expect(onB.workspace().openRepos).toEqual(["/srv/api"]);
    expect(onB.shell().activeWorktree).toBe("/srv/api");
  });

  it("the embedded daemon is the same one at every launch, whatever its port", async () => {
    await workedInBoth({ url: "http://127.0.0.1:50001", embedded: true });
    const again = await openWindow({ url: "http://127.0.0.1:50002", embedded: true });
    expect(again.workspace().openRepos).toEqual(["/code/app", "/code/site"]);
    expect(again.shell().activeWorktree).toBe("/code/app-login");
  });
});

describe("another full workspace window", () => {
  it("starts with nothing open and is not remembered", async () => {
    await workedInBoth();
    const extra = await openExtraWindow({ url: A });
    expect(extra.workspace().openRepos).toEqual([]);
    expect(extra.workspace().repo).toBeNull();

    extra.list(APP, SITE);
    extra.workspace().openRepo("r2");
    extra.workspace().openRepo("r1");
    extra.workspace().openTab("draw");
    // Within the window, closing still goes to the repository used before.
    extra.workspace().closeRepo();
    expect(extra.workspace().repo?.id).toBe("r2");
    expect(extra.workspace().workspaceId).toBe("/code/site");
    extra.workspace().closeRepo();
    expect(extra.workspace().repo).toBeNull();

    // The first window's state is what the next launch finds.
    const again = await openWindow({ url: A });
    again.list(APP, SITE);
    expect(again.workspace().openRepos).toEqual(["/code/app", "/code/site"]);
    expect(again.workspace().workspaceId).toBe("/code/app-login");
    expect(again.workspace().panes[0]?.tabs.map((tab) => tab.kind)).toEqual(["agent", "term"]);
  });
});

describe("a pop-out", () => {
  it("follows the first window, and leaves its saved state alone", async () => {
    await workedInBoth();
    const saved = localStorage.getItem("workspace.layout");
    const popOut = await openWindow({ url: A }, "?view=worktrees");
    expect(popOut.shell().activeWorktree).toBe("/code/app-login");
    popOut.list(APP, SITE);
    // Removing the worktree on screen from a pop-out is the first window's to answer.
    const { leaveWorktree } = await import("./store");
    leaveWorktree("/code/app-login");
    expect(popOut.shell().activeWorktree).toBe("/code/app-login");
    expect(localStorage.getItem("workspace.layout")).toBe(saved);
  });

  it("does not send its window to the welcome screen over a list it read itself", async () => {
    const main = await workedInBoth();
    const popOut = await openWindow({ url: A }, "?view=worktrees");
    // The Worktrees pop-out feeds what it reads into its own workspace store.
    popOut.list(without(APP, "/code/app-login"), SITE);
    expect(popOut.shell().activeWorktree).toBe("/code/app-login");
    popOut.list();
    expect(popOut.shell().activeWorktree).toBe("/code/app-login");
    expect(main.shell().activeWorktree).toBe("/code/app-login");

    // The first window answers from its own list, and the pop-out follows.
    main.list(without(APP, "/code/app-login"), SITE);
    expect(main.shell().activeWorktree).toBe("/code/app-cart");
    expect(popOut.shell().activeWorktree).toBe("/code/app-cart");
  });
});

describe("saved state other windows and launches wrote", () => {
  const read = () => JSON.parse(localStorage.getItem("workspace.layout") ?? "{}");

  it("reads each open repository once, and none from a value that is no list", async () => {
    localStorage.setItem(
      "workspace.layout",
      JSON.stringify({
        repos: {},
        open: {
          [A]: [
            { path: "/code/app", recent: ["/code/app-login", 3, ""] },
            { path: "/code/app", recent: ["/code/app"] },
            { path: "/code/site", recent: "blog" },
          ],
          [B]: "everything",
        },
      }),
    );
    const again = await openWindow({ url: A });
    expect(again.workspace().openRepos).toEqual(["/code/app", "/code/site"]);
    again.list(APP, SITE);
    // The first entry's last workspace, without what is no path.
    again.workspace().openRepo("r1");
    expect(again.workspace().workspaceId).toBe("/code/app-login");
    again.switchTo({ url: B });
    expect(again.workspace().openRepos).toEqual([]);
  });

  it("two first windows at once keep each other's repositories and choices", async () => {
    // Two tabs of a browser on the same daemon: neither opened the other.
    const one = await openWindow({ url: A });
    one.list(APP, SITE);
    one.workspace().openRepo("r1");
    const two = await openWindow({ url: A });
    two.list(APP, SITE);
    two.workspace().openRepo("r2");
    two.workspace().openTab("term", { ref: "t-site" });
    two.workspace().setTrayOpen(false);

    one.workspace().openTab("term", { ref: "t-app" });
    one.workspace().setSidebarOpen(false);
    const saved = read();
    expect(JSON.stringify(saved.repos[`${A}|/code/app`])).toContain("t-app");
    expect(JSON.stringify(saved.repos[`${A}|/code/site`])).toContain("t-site");
    expect(saved).toMatchObject({ trayOpen: false, sidebarOpen: false });
  });

  it("a tray handed back to the window's size is not remembered as a choice", async () => {
    const first = await openWindow({ url: A });
    first.workspace().setTrayOpen(true);
    expect((await openWindow({ url: A })).workspace().trayOpen).toBe(true);
    first.workspace().setTrayOpen(null);
    expect(read()).not.toHaveProperty("trayOpen");
    expect((await openWindow({ url: A })).workspace().trayOpen).toBeNull();
  });

  it("goes on for this session when nothing can be stored", async () => {
    const first = await openWindow({ url: A });
    first.list(APP, SITE);
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    first.workspace().openRepo("r1");
    first.workspace().openTab("term", { ref: "t1" });
    first.workspace().setSidebarOpen(false);
    expect(full).toHaveBeenCalled();
    full.mockRestore();
    expect(first.workspace().repo?.id).toBe("r1");
    expect(first.workspace().panes[0]?.tabs).toHaveLength(2);
    expect(first.workspace().sidebarOpen).toBe(false);
  });

  it("a pop-out that removes a repository leaves what shows to its window", async () => {
    await workedInBoth();
    const saved = localStorage.getItem("workspace.layout");
    const popOut = await openWindow({ url: A }, "?view=worktrees");
    popOut.list(APP, SITE);
    const { leaveRepo } = await import("./store");
    leaveRepo("/code/app", ["/code/app-login"]);
    popOut.workspace().closeRepo();
    expect(popOut.shell().activeWorktree).toBe("/code/app-login");
    expect(localStorage.getItem("workspace.layout")).toBe(saved);
  });
});
