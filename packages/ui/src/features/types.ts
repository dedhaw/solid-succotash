import type { ComponentType } from "react";

/**
 * Where a feature's panel appears.
 * - `main`: in a pane, as a tab. The feature also has a `tab.tsx` (see
 *   `features/tabs.ts`); `Panel` is what its pop-out window shows.
 * - `settings`: a section of the settings dialog.
 * - `background`: nowhere. The feature is its `Background` alone (commands, a
 *   palette mode); its `Panel` draws nothing.
 */
export type FeatureArea = "main" | "settings" | "background";

export interface FeatureDef {
  /** Unique, URL-safe. Also used as `?view=<id>` for pop-out windows. */
  id: string;
  title: string;
  area: FeatureArea;
  /** Lower comes first within its area. */
  order: number;
  /**
   * Settings sections only: extra words the palette matches for the shell's
   * "Open <title> settings" command.
   */
  keywords?: string[];
  /**
   * Settings sections only: whether the section exists here at all (the
   * Updates page is the Mac app's alone). `get` is cheap and synchronous;
   * `subscribe` calls back when its answer may have changed. Without it the
   * section is always there. Read it with `useFeaturesIn`.
   */
  available?: { get: () => boolean; subscribe: (changed: () => void) => () => void };
  Panel: ComponentType;
  /**
   * Mounted once for the life of each full workspace window, outside any
   * panel. Use it for work that must keep running while the panel is hidden
   * (listening to events, showing toasts, registering commands). Not mounted
   * in pop-out windows. There can be several workspace windows, so anything
   * that must happen once per machine, not once per window, has to arrange
   * that itself.
   */
  Background?: ComponentType;
}

/** What each `features/<feature>/index.tsx` default-exports. */
export type FeatureModule = FeatureDef | FeatureDef[];
