/**
 * Every feature the shell knows about. Feature pull requests do not edit this
 * file: each fills in its own `features/<feature>/index.tsx`.
 */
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
];

export const features: FeatureDef[] = modules.flat().sort((a, b) => a.order - b.order);

export function featuresIn(area: FeatureArea): FeatureDef[] {
  return features.filter((feature) => feature.area === area);
}

export function findFeature(id: string | null | undefined): FeatureDef | undefined {
  return features.find((feature) => feature.id === id);
}
