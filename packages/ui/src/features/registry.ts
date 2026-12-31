/**
 * Every feature the shell knows about. Feature pull requests do not edit this
 * file: each fills in its own `features/<feature>/index.tsx`.
 */
import { useMemo, useSyncExternalStore } from "react";
import agents from "./agents";
import browser from "./browser";
import diagrams from "./diagrams";
import editor from "./editor";
import mobile from "./mobile";
import models from "./models";
import network from "./network";
import notifications from "./notifications";
import relay from "./relay";
import search from "./search";
import shortcuts from "./shortcuts";
import terminal from "./terminal";
import type { FeatureArea, FeatureDef, FeatureModule } from "./types";
import updates from "./updates";
import windows from "./windows";
import worktrees from "./worktrees";

const modules: FeatureModule[] = [
  worktrees,
  agents,
  terminal,
  editor,
  search,
  browser,
  diagrams,
  network,
  notifications,
  windows,
  models,
  relay,
  mobile,
  shortcuts,
  updates,
];

export const features: FeatureDef[] = modules.flat().sort((a, b) => a.order - b.order);

export function featuresIn(area: FeatureArea): FeatureDef[] {
  return features.filter((feature) => feature.area === area);
}

export function findFeature(id: string | null | undefined): FeatureDef | undefined {
  return features.find((feature) => feature.id === id);
}

const conditional = (): FeatureDef[] => features.filter((feature) => feature.available);

function subscribeAvailable(changed: () => void): () => void {
  const stops = conditional().map((feature) => feature.available?.subscribe(changed));
  return () => {
    for (const stop of stops) stop?.();
  };
}

/** The ids of the features that are not available here, as one string. */
const unavailable = (): string =>
  conditional()
    .filter((feature) => !feature.available?.get())
    .map((feature) => feature.id)
    .join(" ");

/**
 * `featuresIn(area)` without the features that do not exist here (see
 * `FeatureDef.available`), kept up to date. What Settings lists.
 */
export function useFeaturesIn(area: FeatureArea): FeatureDef[] {
  const missing = useSyncExternalStore(subscribeAvailable, unavailable, unavailable);
  return useMemo(() => {
    const ids = new Set(missing.split(" "));
    return featuresIn(area).filter((feature) => !ids.has(feature.id));
  }, [area, missing]);
}
