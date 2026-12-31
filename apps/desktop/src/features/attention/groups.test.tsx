/** The bell's list names the workspace too, when a chat's worktree is one of several in it. */
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useShell } from "../../app/store";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import { AUTH_PATH, GROUPED, MAIN_PATH, SWARM_PATH } from "../../test/groups";
import { AttentionList, placeOf } from "./AttentionList";
import { attentionItems } from "./store";
import { waitingChat } from "./testing";

const workspace = () => useWorkspace.getState();

beforeEach(() => {
  useShell.setState({ activeWorktree: null, welcomeDismissed: false });
  resetWorkspace();
  workspace().syncDaemon([GROUPED], []);
  workspace().openRepo("r1");
});

describe("where a waiting chat is", () => {
  it("names the workspace and the worktree when the workspace holds several", () => {
    // ws_a is called by its first worktree's branch: that one alone says it all.
    expect(placeOf(AUTH_PATH)).toBe("app · auth-rework");
    expect(placeOf(SWARM_PATH)).toBe("app · auth-rework · feat/swarm-1");
    // Main is a workspace of one worktree.
    expect(placeOf(MAIN_PATH)).toBe("app · main");
    // A folder the daemon does not list: its name.
    expect(placeOf("/elsewhere/tool")).toBe("tool");
  });

  it("uses the workspace's own name once it has one", () => {
    workspace().syncDaemon(
      [
        {
          ...GROUPED,
          workspaces: GROUPED.workspaces?.map((each) =>
            each.id === "ws_a" ? { ...each, name: "Auth" } : each,
          ),
        },
      ],
      [],
    );
    expect(placeOf(AUTH_PATH)).toBe("app · Auth · auth-rework");
  });

  it("says so on the row", () => {
    const chats = [waitingChat({ worktree: AUTH_PATH, home: SWARM_PATH })];
    workspace().syncChats(chats);
    render(
      <AttentionList items={attentionItems(chats)} open onGo={() => {}} onAnswered={() => {}} />,
    );
    expect(screen.getByText(/app · auth-rework · feat\/swarm-1 · /)).toBeInTheDocument();
  });
});
