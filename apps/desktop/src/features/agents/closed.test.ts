import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetWorkspace, useWorkspace } from "../../app/workspace/store";
import type { ChatSession } from "./chat";

const stopChat = vi.fn((_id: string) => Promise.resolve());
let chats: Partial<ChatSession>[] = [];
vi.mock("./chat", () => ({
  knownChats: () => chats,
  stopChat: (id: string) => stopChat(id),
}));

import { watchClosedAgentTabs } from "./closed";
import { keepListed, useLeftChats } from "./leftChats";

let stop: () => void;

function openChat(ref: string): { paneId: string; tabId: string } {
  const state = useWorkspace.getState();
  state.openTab("agent", { fresh: true, ref });
  const pane = useWorkspace.getState().panes[0];
  const tab = pane?.tabs.find((candidate) => candidate.ref === ref);
  if (!pane || !tab) throw new Error("expected the tab");
  return { paneId: pane.id, tabId: tab.id };
}

beforeEach(() => {
  resetWorkspace();
  stopChat.mockClear();
  chats = [];
  stop = watchClosedAgentTabs();
});
afterEach(() => stop());

describe("closing an agent tab", () => {
  it("takes a chat that was left for another harness off the list, once it was shown again", () => {
    chats = [{ id: "c1", running: false, status: "done", pending: [] }];
    keepListed("c1");
    keepListed("c2");
    const { paneId, tabId } = openChat("c1");
    expect(useLeftChats.getState().ids).toEqual(["c1", "c2"]);
    useWorkspace.getState().closeTab(paneId, tabId);
    expect(useLeftChats.getState().ids).toEqual(["c2"]);
  });

  it("stops the chat's idle agent", () => {
    chats = [{ id: "c1", running: true, status: "idle", pending: [] }];
    const { paneId, tabId } = openChat("c1");
    useWorkspace.getState().closeTab(paneId, tabId);
    expect(stopChat).toHaveBeenCalledWith("c1");
  });

  it("ends a chat whose agent is asleep", () => {
    chats = [{ id: "c1", running: false, asleep: true, status: "done", pending: [] }];
    const { paneId, tabId } = openChat("c1");
    useWorkspace.getState().closeTab(paneId, tabId);
    expect(stopChat).toHaveBeenCalledWith("c1");
  });

  it("leaves an agent in the middle of a turn, an ended one, and one another tab shows", () => {
    chats = [
      { id: "busy", running: true, status: "working", pending: [] },
      { id: "helped", running: true, status: "done", still_working: true, pending: [] },
      { id: "ended", running: false, status: "done", pending: [] },
      { id: "twice", running: true, status: "idle", pending: [] },
    ];
    const busy = openChat("busy");
    const helped = openChat("helped");
    const ended = openChat("ended");
    const first = openChat("twice");
    useWorkspace.getState().openTab("agent", { fresh: true, ref: "twice" });
    const { closeTab } = useWorkspace.getState();
    closeTab(busy.paneId, busy.tabId);
    closeTab(helped.paneId, helped.tabId);
    closeTab(ended.paneId, ended.tabId);
    closeTab(first.paneId, first.tabId);
    expect(stopChat).not.toHaveBeenCalled();
  });
});
