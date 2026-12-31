import type { FeatureModule } from "../types";
import { AccountsPanel } from "./AccountsPanel";
import { AgentsPanel } from "./AgentsPanel";

const features: FeatureModule = [
  {
    id: "agents",
    title: "Agents",
    area: "main",
    order: 5,
    Panel: AgentsPanel,
  },
  {
    // Settings: the agents that run in terminals (start, show, stop, remove)
    // and the providers. The agent tab is the chat; this list has no place in it.
    id: "agent-sessions",
    title: "Terminal agents",
    area: "settings",
    order: 14,
    Panel: AgentsPanel,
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
];

export default features;
