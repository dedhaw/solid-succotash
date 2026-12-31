/**
 * One daemon terminal, for any feature to put on screen (the agent view shows
 * the process of a provider that has no chat this way). The same props as
 * `TerminalView`; xterm.js is only loaded once one of these is drawn.
 *
 * It fills its parent, which gives it a size. Set `--tl-bg` on the parent if
 * the terminal sits on something other than a pane's surface.
 */
import { lazy, Suspense } from "react";
import type { TerminalViewProps } from "./TerminalView";
import "./terminal.css";

const TerminalView = lazy(() =>
  import("./TerminalView").then((module) => ({ default: module.TerminalView })),
);

export function TerminalEmbed(props: TerminalViewProps) {
  return (
    <Suspense fallback={null}>
      <TerminalView {...props} />
    </Suspense>
  );
}

export type { TerminalViewProps } from "./TerminalView";
