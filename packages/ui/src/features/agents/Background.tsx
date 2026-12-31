import { useEffect } from "react";
import { useCommands } from "../../app/commands";
import { useWorkspace } from "../../app/workspace/store";
import { watchClosedAgentTabs } from "./closed";
import { watchOpenChats } from "./openChats";
import { NEW_AGENT_SHORTCUT, newAgentTab } from "./show";

/**
 * "New agent tab". It lives here, not in the agent tab or the sidebar, so the
 * keys work whatever is on screen: the sidebar hidden, a terminal in front.
 */
export function Background() {
  const hasRepo = useWorkspace((state) => state.repo !== null);
  useEffect(() => watchClosedAgentTabs(), []);
  useEffect(() => watchOpenChats(), []);
  useCommands([
    {
      id: "agents.newTab",
      title: "New agent tab",
      group: "Agents",
      shortcut: NEW_AGENT_SHORTCUT,
      keywords: ["chat", "conversation", "open", "claude", "codex"],
      // An agent works in a workspace: there is none on the welcome screen.
      enabled: hasRepo,
      run: () => newAgentTab(),
    },
  ]);
  return null;
}
