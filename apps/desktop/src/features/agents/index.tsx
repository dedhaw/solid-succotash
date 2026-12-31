import type { FeatureModule } from "../types";
import { AccountsPanel } from "./AccountsPanel";
import { AgentsPanel } from "./AgentsPanel";

const features: FeatureModule = [
  {
    id: "agents",
    title: "Agents",
    area: "sidebar",
    order: 20,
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
