/**
 * Every kind of tab a pane can hold. Feature pull requests do not edit this
 * file: each owns its `features/<feature>/tab.tsx`.
 */
import type { TabKind } from "../app/workspace/model";
import agent from "./agents/tab";
import browser from "./browser/tab";
import draw from "./diagrams/tab";
import editor from "./editor/tab";
import type { TabKindDef } from "./tabs";
import term from "./terminal/tab";

/** In the order the new-tab menu lists them. */
export const tabKinds: TabKindDef[] = [term, browser, draw, agent, editor];

export function tabKind(kind: TabKind): TabKindDef {
  const found = tabKinds.find((candidate) => candidate.kind === kind);
  if (!found) throw new Error(`No tab kind "${kind}" is registered`);
  return found;
}
