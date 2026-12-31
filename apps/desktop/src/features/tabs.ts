/**
 * What a feature provides to appear as a tab in a pane. Each kind's
 * definition is its feature's own `features/<feature>/tab.tsx`; the list of
 * them is `features/tabKinds.ts`. See docs/ui-shell.md.
 */
import type { ComponentType } from "react";
import type { Tab, TabKind } from "../app/workspace/model";

export interface TabViewProps {
  tab: Tab;
  /** The pane the tab is in right now. Tabs can move between panes without remounting. */
  paneId: string;
  /** The tab is its pane's visible one and the stage is on screen. Hidden views stay mounted. */
  visible: boolean;
  /** Visible, and in the pane keyboard commands act on. */
  focused: boolean;
}

export interface TabLabelProps {
  tab: Tab;
  /** The tab is its pane's visible one. */
  active: boolean;
}

export interface TabKindDef {
  kind: TabKind;
  /** Id of the feature behind it in `features/registry.ts`. Must match `KIND_FEATURE`. */
  feature: string;
  /** Name in the new-tab menu, and the tab's title unless `Label` is given. */
  label: string;
  Icon: ComponentType<{ size?: number }>;
  /** The tab's body. Mounted once per tab for as long as the tab is open. */
  View: ComponentType<TabViewProps>;
  /** Replaces the icon and title inside the tab's button: a live title, a status dot. */
  Label?: ComponentType<TabLabelProps>;
  /** Extra controls in the tab, between its title and its close button (the agent's harness menu). */
  Extra?: ComponentType<TabLabelProps>;
}
