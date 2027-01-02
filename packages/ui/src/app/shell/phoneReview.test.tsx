/** A phone has no Environment tray and no editor, and still gets to what changed. */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reviewRef } from "../../features/editor/open";
import type { Changes } from "../../features/environment/changes";
import { resetEnv, useEnv } from "../../features/environment/data";
import { NARROW_QUERY } from "../../features/mobile/drawer";
import { useShell } from "../store";
import { focusedPane, focusedTab } from "../workspace/model";
import { resetWorkspace, useWorkspace } from "../workspace/store";
import { TabStrip } from "./TabStrip";
import { TopBar } from "./TopBar";

const PATH = "/code/app";
const file = (path: string) => ({
  path,
  status: "modified" as const,
  added: 1,
  removed: 0,
  binary: false,
});

function Window() {
  const pane = useWorkspace((state) => focusedPane(state));
  return (
    <>
      <TopBar />
      {pane ? <TabStrip pane={pane} solo={false} /> : null}
    </>
  );
}

function open(narrow: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: narrow && query === NARROW_QUERY,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  useWorkspace.getState().syncDaemon(
    [
      {
        repo: { id: "r1", path: PATH, name: "app" },
        worktrees: [
          {
            ...{ repo: "r1", path: PATH, branch: "main", head: "abc1234def", main: true },
            ...{ detached: false, bare: false, locked: false, prunable: false, dirty: true },
          },
        ],
        error: null,
      },
    ],
    [],
  );
  useWorkspace.getState().openRepo("r1");
  render(<Window />);
}

const front = () => focusedTab(useWorkspace.getState());

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("[]", { status: 200 })));
  useShell.setState({ activeWorktree: null, settings: null });
  resetWorkspace();
  resetEnv();
});
afterEach(() => vi.unstubAllGlobals());

it("says how many files changed, and opens the review", async () => {
  open(true);
  expect(screen.getByRole("button", { name: "Review changes" })).toBeInTheDocument();
  act(() =>
    useEnv.setState({
      changes: { [PATH]: { files: [file("a.ts"), file("b.ts")] } as unknown as Changes },
    }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Review changes, 2 files" }));
  expect(front()).toMatchObject({ kind: "editor", ref: reviewRef(PATH) });
});

it("has the review in the new-tab menu, and no editor", async () => {
  open(true);
  await userEvent.click(screen.getByRole("button", { name: "New tab" }));
  expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
    "Agent",
    "Terminal",
    "Changes",
  ]);
  await userEvent.click(screen.getByRole("menuitem", { name: "Changes" }));
  expect(front()?.ref).toBe(reviewRef(PATH));
});

it("leaves a wide window its Environment button", async () => {
  open(false);
  expect(screen.queryByRole("button", { name: /Review changes/ })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "New tab" }));
  expect(screen.queryByRole("menuitem", { name: "Changes" })).toBeNull();
});
