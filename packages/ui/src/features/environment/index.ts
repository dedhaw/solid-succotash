/**
 * The Environment tray's tabs. The tray itself (container, tab row, sliding
 * in and out, the motion between tabs) is app/shell/EnvTray.tsx, which also
 * mounts `useEnvFeed`. See docs/ui-shell.md.
 */
import type { ComponentType } from "react";
import type { TrayTab } from "../../app/workspace/store";
import { AgentsBadge, AgentsTab } from "./AgentsTab";
import { ChangesTab } from "./ChangesTab";
import { FilesTab } from "./FilesTab";
import "./env.css";

export { useEnvFeed } from "./data";

export interface TrayTabProps {
  /** This tab is the one showing and the tray is on screen. */
  active: boolean;
}

export interface TrayTabDef {
  id: TrayTab;
  label: string;
  /** The tab's body. Stays mounted while another tab shows (`active` false). */
  Body: ComponentType<TrayTabProps>;
  /** Drawn after the label: a count. */
  Badge?: ComponentType;
}

export const trayTabs: TrayTabDef[] = [
  { id: "files", label: "Files", Body: FilesTab },
  { id: "agents", label: "Agents", Body: AgentsTab, Badge: AgentsBadge },
  { id: "changes", label: "Changes", Body: ChangesTab },
];
