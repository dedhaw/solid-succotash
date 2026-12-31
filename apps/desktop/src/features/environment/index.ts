/**
 * The Environment tray's tabs. The tray itself (container, tab row, sliding
 * in and out) is app/shell/EnvTray.tsx; each body here is a placeholder its
 * pull request replaces. See docs/ui-shell.md.
 */
import type { ComponentType } from "react";
import type { TrayTab } from "../../app/workspace/store";
import { AgentsTab } from "./AgentsTab";
import { ChangesTab } from "./ChangesTab";
import { FilesTab } from "./FilesTab";
import "./env.css";

export interface TrayTabDef {
  id: TrayTab;
  label: string;
  /** The tab's body. Mounted only while its tab is selected. */
  Body: ComponentType;
  /** Drawn after the label: a count. */
  Badge?: ComponentType;
}

export const trayTabs: TrayTabDef[] = [
  { id: "files", label: "Files", Body: FilesTab },
  { id: "agents", label: "Agents", Body: AgentsTab },
  { id: "changes", label: "Changes", Body: ChangesTab },
];
