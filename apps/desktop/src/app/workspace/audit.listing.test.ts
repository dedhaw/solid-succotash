/**
 * Audit: what the views that list a workspace's agents do with a draft, which
 * stands on the main worktree's path. A failing test is a finding.
 */
import { describe, expect, it } from "vitest";
import { chatForTab } from "../../features/agents/AgentView";
import { chatSession } from "../../features/attention/testing";
import { agentRows } from "../../features/environment/data";

const MAIN = "/code/app";
/** Started in the draft `draft:1`, by `make_worktree`: it runs on the main worktree. */
const ofDraft = chatSession({ id: "c-draft", worktree: MAIN, updated_at_ms: 9 });
/** Started in the main workspace itself. */
const ofMain = chatSession({ id: "c-main", worktree: MAIN, updated_at_ms: 5 });
const none = new Set<string>();

describe("audit: a draft and the main workspace share a path", () => {
  it("L1 the main workspace's agent tab does not take up the draft's chat", () => {
    // The tab that follows the selection, back on main after a visit to the draft.
    // Fails: it shows the draft's chat, bound (`ref`) or merely the newest.
    expect(chatForTab({ id: "t", ref: "c-draft" }, MAIN, [ofDraft, ofMain], none, false)).toBe(
      "c-main",
    );
    expect(chatForTab({ id: "t" }, MAIN, [ofDraft, ofMain], none, false)).toBe("c-main");
  });

  it("L2 the Environment tray's Agents tab lists the draft's chat for the draft only", () => {
    // The tray asks by the selected workspace's path: main and the draft give the same rows.
    const state = { chats: [ofDraft, ofMain], sessions: [], providers: {} };
    const rows = agentRows(state, MAIN).map((row) => row.id);
    // Fails: both chats, whichever of the two workspaces is selected.
    expect(rows).toEqual(["c-main"]);
  });
});
