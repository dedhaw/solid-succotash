import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoWorktrees, Worktree } from "../worktrees/api";

const api = vi.hoisted(() => vi.fn());
vi.mock("../../lib/daemon", async (original) => ({
  ...(await original<typeof import("../../lib/daemon")>()),
  api,
}));

import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { openChats, REPORT_EVERY_MS, watchOpenChats } from "./openChats";

const worktree = (repo: string, path: string, main: boolean): Worktree => ({
  repo,
  path,
  branch: main ? "main" : "feature",
  head: "abc1234def",
  detached: false,
  bare: false,
  locked: false,
  prunable: false,
  main,
  dirty: false,
});
const repo = (id: string): RepoWorktrees => ({
  repo: { id, path: `/code/${id}`, name: id },
  worktrees: [worktree(id, `/code/${id}`, true), worktree(id, `/code/${id}-b`, false)],
  error: null,
});

const store = () => useWorkspace.getState();
const show = (ref: string) => store().openTab("agent", { fresh: true, ref });
const reported = () => api.mock.calls.map(([, options]) => options.body.chats);
let stop = () => {};

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  resetWorkspace();
  api.mockReset();
  api.mockResolvedValue(undefined);
  store().syncDaemon([repo("r1"), repo("r2")], []);
  store().openRepo("r1");
});
afterEach(() => {
  stop();
  stop = () => {};
  vi.useRealTimers();
});

describe("the chats that are open", () => {
  it("are those of every workspace and every repository, on screen or not", () => {
    show("main");
    store().selectWorkspace("/code/r1-b");
    show("other workspace");
    expect(openChats()).toEqual(["main", "other workspace"]);
    store().openRepo("r2");
    show("other repository");
    expect(openChats()).toEqual(["main", "other repository", "other workspace"]);
  });

  it("are told at once, when they change and every five minutes", () => {
    show("one");
    stop = watchOpenChats();
    expect(reported()).toEqual([["one"]]);
    show("two");
    expect(reported().at(-1)).toEqual(["one", "two"]);
    const before = reported().length;
    vi.advanceTimersByTime(REPORT_EVERY_MS);
    expect(reported().slice(before)).toEqual([["one", "two"]]);
    stop();
    vi.advanceTimersByTime(3 * REPORT_EVERY_MS);
    expect(reported()).toHaveLength(before + 1);
  });
});
