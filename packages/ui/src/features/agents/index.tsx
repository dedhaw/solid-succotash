import type { FeatureModule } from "../types";
import { AccountsPanel } from "./AccountsPanel";
import { AgentsPanel } from "./AgentsPanel";
import { Background } from "./Background";
import { ChatsPanel } from "./ChatsPanel";

/** The Settings page: the list under the same heading and width as its neighbours. */
function TerminalAgentsPage() {
  return (
    <div className="agents-page">
      <h2>Terminal agents</h2>
      <AgentsPanel />
    </div>
  );
}

const features: FeatureModule = [
  {
    id: "agents",
    title: "Agents",
    area: "main",
    order: 5,
    Panel: AgentsPanel,
    Background,
  },
  {
    // Settings: sign in to, and out of, each agent CLI's own account.
    id: "accounts",
    title: "Agent accounts",
    area: "settings",
    // Right after Machines (10): which machine, then which accounts on it.
    order: 15,
    Panel: AccountsPanel,
  },
  {
    // Settings: the agents that run in terminals (start, show, stop, remove)
    // and the providers. The agent tab is the chat; this list has no place in it.
    id: "agent-sessions",
    title: "Terminal agents",
    area: "settings",
    order: 16,
    Panel: TerminalAgentsPage,
  },
  {
    // Settings: how the daemon looks after chats nobody uses.
    id: "chats",
    title: "Chats",
    area: "settings",
    order: 17,
    keywords: ["idle", "sleep", "memory", "awake", "caffeinate", "default", "model", "new chat"],
    Panel: ChatsPanel,
  },
];

export default features;
