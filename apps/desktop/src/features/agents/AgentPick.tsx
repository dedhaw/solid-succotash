/** Which agent gets a text (`textBar.ts`): the tabs that have a text bar, or a new one. */
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Tab } from "../../app/workspace/model";
import { tabWorkspace, useWorkspace, workspaceOfPath } from "../../app/workspace/store";
import { harnessFor, providerName, useAgentData, useAgentFeed } from "./agentData";
import { chatTitle } from "./history";
import { agentTabsOf, chatHarness, type PutText } from "./textBar";
import "./agentPick.css";

const NEW_TAB = "new";

/** An agent tab's name as the tab strip has it, with its chat's title. */
function agentName(tab: Tab): string {
  const data = useAgentData.getState();
  const chat = data.chats?.find((each) => each.id === tab.ref);
  const harness = tabWorkspace(useWorkspace.getState(), tab)?.harness;
  const name = providerName(data.providers, chat?.provider ?? harnessFor(tab.id, data, harness));
  const title = chatTitle(chat, name);
  return title ? `${tab.name ?? name}: ${title}` : (tab.name ?? name);
}

export type PutFailed = Exclude<PutText, "done">;

export const PUT_FAILED: Record<PutFailed, string> = {
  "no text bar": "That agent has no text bar.",
  busy: "A queued message is being changed in that agent's text bar. Save or cancel that first.",
  command:
    "A command is being typed in that agent's text bar, and this would become part of it. Send or clear that first.",
};

export interface Pick {
  tabs: Tab[];
  canOpen: boolean;
  /** The value of the select. */
  target: string;
  /** For `putInTextBar`. Null: a new tab. */
  tabId: string | null;
  /** Nothing can be picked, and `why` says so. */
  none: boolean;
  why: string;
  choose: (target: string) => void;
}

/** The agents of a worktree that can take a text, and the one picked: at first the one in front. */
export function useAgentPick(worktree: string): Pick {
  // Which tabs have a text bar, and their names, come from these lists.
  useAgentFeed();
  const data = useAgentData();
  const known = data.providers !== null && data.chats !== null && data.sessions !== null;
  const tabs = useWorkspace(useShallow((state) => agentTabsOf(state, data, worktree)));
  const held = useWorkspace((state) => workspaceOfPath(worktree, state.workspaces) !== undefined);
  const canOpen = held && chatHarness(data) !== null;
  const [chosen, choose] = useState<string | null>(null);
  const target =
    chosen !== null && ((chosen === NEW_TAB && canOpen) || tabs.some((tab) => tab.id === chosen))
      ? chosen
      : (tabs[0]?.id ?? NEW_TAB);
  return {
    tabs,
    canOpen,
    target,
    tabId: target === NEW_TAB ? null : target,
    none: tabs.length === 0 && !canOpen,
    why: !known
      ? "Looking for agents…"
      : held
        ? "No agent here has a text bar to put them in."
        : "Open this worktree as a workspace to send them.",
    choose,
  };
}

export function AgentPick({
  pick,
  label,
  onPick,
}: {
  pick: Pick;
  label: string;
  onPick?: () => void;
}) {
  if (pick.none) return <span className="ag-pick-none">{pick.why}</span>;
  return (
    <select
      className="ag-pick"
      aria-label={label}
      value={pick.target}
      onChange={(event) => {
        pick.choose(event.target.value);
        onPick?.();
      }}
    >
      {pick.tabs.map((tab) => (
        <option key={tab.id} value={tab.id}>
          {agentName(tab)}
        </option>
      ))}
      {pick.canOpen ? <option value={NEW_TAB}>New agent tab</option> : null}
    </select>
  );
}
