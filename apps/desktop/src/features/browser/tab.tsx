/**
 * The "browser" tab kind. For now the view is the whole Browser panel as it was
 * in the old shell: one shared panel, so open one tab of this kind at a time.
 * Its owner replaces this file. See docs/ui-shell.md.
 */
import { Globe } from "lucide-react";
import type { TabKindDef } from "../tabs";
import { Browser } from "./Browser";

const tab: TabKindDef = {
  kind: "browser",
  feature: "browser",
  label: "Browser",
  Icon: Globe,
  View: () => <Browser />,
};

export default tab;
