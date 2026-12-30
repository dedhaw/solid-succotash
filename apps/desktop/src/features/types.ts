import type { ComponentType } from "react";

/** Where a feature's panel appears in the shell. */
export type FeatureArea = "sidebar" | "main" | "settings";

export interface FeatureDef {
  /** Unique, URL-safe. Also used as `?view=<id>` for pop-out windows. */
  id: string;
  title: string;
  area: FeatureArea;
  /** Lower comes first within its area. */
  order: number;
  Panel: ComponentType;
  /**
   * Mounted once for the life of the main window, outside any panel. Use it for
   * work that must keep running while the panel is hidden (listening to
   * events, showing toasts). Not mounted in pop-out windows.
   */
  Background?: ComponentType;
}

/** What each `features/<feature>/index.tsx` default-exports. */
export type FeatureModule = FeatureDef | FeatureDef[];
