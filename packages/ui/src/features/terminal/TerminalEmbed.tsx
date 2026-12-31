/**
 * One daemon terminal, for any feature to put on screen (the agent view shows
 * the process of a provider that has no chat this way). The same props as
 * `TerminalView`; xterm.js is only loaded once one of these is drawn.
 *
 * It fills its parent, which gives it a size. Set `--tl-bg` on the parent if
 * the terminal sits on something other than a pane's surface.
 */
import { Lazy, lazySource } from "../../app/ui/lazyView";
import type { TerminalViewProps } from "./TerminalView";
import "./terminal.css";

const terminal = lazySource<TerminalViewProps>("The terminal", () =>
  import("./TerminalView").then((module) => module.TerminalView),
);

export function TerminalEmbed(props: TerminalViewProps) {
  return <Lazy source={terminal} props={props} />;
}

export type { TerminalViewProps } from "./TerminalView";
