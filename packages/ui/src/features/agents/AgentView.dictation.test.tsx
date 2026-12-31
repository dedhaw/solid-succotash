/** Dictated words go into the message where the caret is, and are not sent. */
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

const spoken = vi.hoisted(() => ({ say: (_text: string) => {}, shown: true as unknown }));
vi.mock("../models/Dictation", () => ({
  Dictation: (props: { onText: (text: string) => void; shown?: boolean }) => {
    spoken.say = props.onText;
    spoken.shown = props.shown;
    return null;
  },
}));
vi.mock("../../lib/events", () => ({ subscribe: () => () => {} }));
const api = vi.hoisted(() => vi.fn());
vi.mock("../../lib/daemon", async (original) => ({
  ...(await original<typeof import("../../lib/daemon")>()),
  api,
}));
vi.mock("../statusline/StatusPills", () => ({ StatusPills: () => null }));

import { useShell } from "../../app/store";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { AgentView } from "./AgentView";
import { resetAgentData } from "./agentData";
import { resetDrafts } from "./drafts";

beforeEach(() => {
  api.mockReset().mockResolvedValue([]);
  resetAgentData();
  resetDrafts();
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  const worktree = {
    repo: "r1",
    path: "/code/app",
    branch: "main",
    head: "abc1234def",
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
    main: true,
    dirty: false,
  };
  useWorkspace
    .getState()
    .syncDaemon(
      [{ repo: { id: "r1", path: "/code/app", name: "app" }, worktrees: [worktree], error: null }],
      [],
    );
  useWorkspace.getState().openRepo("r1");
});

async function show() {
  const pane = useWorkspace.getState().panes[0];
  const tab = pane?.tabs[0];
  if (!pane || !tab) throw new Error("no agent tab");
  const view = render(
    <>
      <AgentView tab={tab} paneId={pane.id} visible focused />
      <input aria-label="Elsewhere" />
    </>,
  );
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
  await waitFor(() => expect(box).toBeEnabled());
  return { ...view, box };
}

it("leaves the keyboard with who types in another field by then", async () => {
  const { box } = await show();
  await userEvent.type(box, "Fix");
  const elsewhere = screen.getByRole("textbox", { name: "Elsewhere" });
  await userEvent.click(elsewhere);
  const caret = vi.spyOn(box, "setSelectionRange");
  act(() => spoken.say("the login"));
  await userEvent.keyboard("abc");
  expect(elsewhere).toHaveValue("abc");
  expect(box).toHaveValue("Fix the login");
  expect(caret).not.toHaveBeenCalled();
});

it("gives the text bar the keyboard when it is nowhere, or on a button of the bar", async () => {
  const { box } = await show();
  act(() => (document.activeElement as HTMLElement | null)?.blur());
  expect(document.body).toHaveFocus();
  act(() => spoken.say("fix"));
  expect(box).toHaveFocus();
  act(() => screen.getByRole("button", { name: "Add files" }).focus());
  expect(box).not.toHaveFocus();
  act(() => spoken.say("it"));
  expect(box).toHaveFocus();
  expect(box).toHaveValue("fix it");
});

it("puts what was said at the caret, and sends nothing", async () => {
  const pane = useWorkspace.getState().panes[0];
  const tab = pane?.tabs[0];
  if (!pane || !tab) throw new Error("no agent tab");
  const { rerender } = render(<AgentView tab={tab} paneId={pane.id} visible focused />);
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
  await waitFor(() => expect(box).toBeEnabled());
  await userEvent.type(box, "Fix it");
  box.setSelectionRange(3, 3);
  act(() => spoken.say("the login"));
  expect(box).toHaveValue("Fix the login it");
  await waitFor(() => expect(box.selectionStart).toBe(13));
  expect(api.mock.calls.filter(([, options]) => options?.method === "POST")).toEqual([]);

  expect(spoken.shown).toBe(true);
  rerender(<AgentView tab={tab} paneId={pane.id} visible={false} focused={false} />);
  expect(spoken.shown).toBe(false);
});
