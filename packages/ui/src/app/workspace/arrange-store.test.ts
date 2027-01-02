/**
 * The store's side of pinning and ordering workspaces (`arrange.ts`): the
 * list follows at once, it is saved with the layout and read back, and a tab
 * moved by a person keeps the folder it works in.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { RepoWorktrees, Worktree } from "../../features/worktrees/api";
import { useShell } from "../store";
import { resetWorkspace, tabRoot, useWorkspace } from "./store";

const worktree = (path: string, branch: string, main: boolean, group: string): Worktree => ({
  repo: "r1",
  path,
  branch,
  head: "abc1234def",
  detached: false,
  bare: false,
  locked: false,
  prunable: false,
  main,
  dirty: false,
  workspace: group,
});

const LIST: RepoWorktrees = {
  repo: { id: "r1", path: "/code/app", name: "app" },
  worktrees: [
    worktree("/code/app", "main", true, "main:r1"),
    worktree("/code/app-a", "a", false, "ws_a"),
    worktree("/code/app-b", "b", false, "ws_b"),
    worktree("/code/app-c", "c", false, "ws_c"),
  ],
  error: null,
  workspaces: [
    { id: "main:r1", name: null, worktrees: ["/code/app"], created_ms: 1 },
    { id: "ws_a", name: null, worktrees: ["/code/app-a"], created_ms: 2 },
    { id: "ws_b", name: null, worktrees: ["/code/app-b"], created_ms: 3 },
    { id: "ws_c", name: null, worktrees: ["/code/app-c"], created_ms: 4 },
  ],
};

const store = () => useWorkspace.getState();
const ids = () => store().workspaces.map((workspace) => workspace.id);
const pinned = () =>
  store()
    .workspaces.filter((workspace) => workspace.pinned)
    .map((workspace) => workspace.id);
const saved = () =>
  Object.values(JSON.parse(localStorage.getItem("workspace.layout") ?? "{}").repos ?? {})[0] as
    | { order?: string[]; pins?: Record<string, boolean>; stages?: unknown }
    | undefined;

function open() {
  store().syncDaemon([LIST], []);
  store().openRepo("r1");
}

beforeEach(() => {
  localStorage.removeItem("workspace.layout");
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
});

describe("Pinned workspaces", () => {
  it("has main pinned, first, from the start", () => {
    open();
    expect(ids()).toEqual(["main:r1", "ws_a", "ws_b", "ws_c"]);
    expect(pinned()).toEqual(["main:r1"]);
  });

  it("pins a workspace under the pinned ones and unpins it again", () => {
    open();
    store().pinWorkspace("ws_c", true);
    expect(ids()).toEqual(["main:r1", "ws_c", "ws_a", "ws_b"]);
    expect(pinned()).toEqual(["main:r1", "ws_c"]);
    store().pinWorkspace("ws_c", false);
    expect(ids()).toEqual(["main:r1", "ws_c", "ws_a", "ws_b"]);
    expect(pinned()).toEqual(["main:r1"]);
  });

  it("lets main be unpinned and another workspace stand over it", () => {
    open();
    store().pinWorkspace("main:r1", false);
    store().pinWorkspace("ws_b", true);
    expect(ids()).toEqual(["ws_b", "main:r1", "ws_a", "ws_c"]);
    expect(pinned()).toEqual(["ws_b"]);
  });

  it("moves a workspace among the rest, never over the pinned ones", () => {
    open();
    store().placeWorkspace("ws_c", "ws_a");
    expect(ids()).toEqual(["main:r1", "ws_c", "ws_a", "ws_b"]);
    store().placeWorkspace("ws_b", "main:r1");
    expect(ids()).toEqual(["main:r1", "ws_b", "ws_c", "ws_a"]);
    store().placeWorkspace("ws_b", null);
    expect(ids()).toEqual(["main:r1", "ws_c", "ws_a", "ws_b"]);
  });

  it("keeps the selection and the stages where they are", () => {
    open();
    store().selectWorkspace("ws_a");
    const panes = store().panes;
    store().placeWorkspace("ws_a", null);
    store().pinWorkspace("ws_b", true);
    expect(store().workspaceId).toBe("ws_a");
    expect(store().panes).toBe(panes);
  });

  it("keeps the order when the daemon lists again, with a new workspace last", () => {
    open();
    store().placeWorkspace("ws_c", "ws_a");
    store().syncDaemon(
      [
        {
          ...LIST,
          worktrees: [...LIST.worktrees, worktree("/code/app-d", "d", false, "ws_d")],
          workspaces: [
            ...(LIST.workspaces ?? []),
            { id: "ws_d", name: null, worktrees: ["/code/app-d"], created_ms: 5 },
          ],
        },
      ],
      [],
    );
    expect(ids()).toEqual(["main:r1", "ws_c", "ws_a", "ws_b", "ws_d"]);
  });

  it("keeps drafts last, and neither pins nor moves one", () => {
    open();
    const draft = store().newDraft() as string;
    store().pinWorkspace(draft, true);
    store().placeWorkspace(draft, "ws_a");
    store().placeWorkspace("ws_a", null);
    expect(ids()).toEqual(["main:r1", "ws_b", "ws_c", "ws_a", draft]);
    expect(pinned()).toEqual(["main:r1"]);
  });

  it("is saved with the layout and read back", () => {
    open();
    store().pinWorkspace("ws_b", true);
    store().placeWorkspace("ws_c", "ws_a");
    expect(saved()?.order).toEqual(["main:r1", "ws_b", "ws_c", "ws_a"]);
    expect(saved()?.pins).toEqual({ ws_b: true });
    // Saving the stages afterwards keeps it.
    store().selectWorkspace("ws_a");
    expect(saved()?.stages).toBeDefined();
    expect(saved()?.pins).toEqual({ ws_b: true });

    useShell.setState({ activeWorktree: null });
    resetWorkspace();
    open();
    expect(ids()).toEqual(["main:r1", "ws_b", "ws_c", "ws_a"]);
    expect(pinned()).toEqual(["main:r1", "ws_b"]);
  });
});

describe("A tab moved into another workspace by a person", () => {
  it("goes on working in the folder it was in", () => {
    open();
    store().selectWorkspace("ws_a");
    store().openTab("term", { fresh: true });
    const tab = store()
      .panes.flatMap((pane) => pane.tabs)
      .find((other) => other.kind === "term");
    if (!tab) throw new Error("no terminal tab");
    expect(store().moveTabToWorkspace(tab.id, "ws_b", { keepRoot: true })).toBe(true);
    const moved = store().parked.ws_b?.panes.flatMap((pane) => pane.tabs) ?? [];
    expect(moved.map((other) => other.id)).toContain(tab.id);
    const there = moved.find((other) => other.id === tab.id);
    expect(there?.wt).toBe("/code/app-a");
    expect(tabRoot(store(), there ?? {})).toBe("/code/app-a");
    // The selection stays, and the workspace it left is not empty.
    expect(store().workspaceId).toBe("ws_a");
    expect(store().panes.flatMap((pane) => pane.tabs).length).toBeGreaterThan(0);
  });
});
