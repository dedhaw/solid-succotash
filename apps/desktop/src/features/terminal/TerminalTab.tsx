/**
 * A terminal tab: one daemon terminal, the one `tab.ref` names. A tab opened
 * without one starts a shell and keeps its id; a tab restored after a reload
 * attaches to its terminal again, which replays what it printed.
 */

import { useEffect } from "react";
import { TermIcon } from "../../app/icons/ws";
import { Loader } from "../../app/ui/Loader";
import { useWorkspace } from "../../app/workspace/store";
import type { TabLabelProps, TabViewProps } from "../tabs";
import { TerminalEmbed } from "./TerminalEmbed";
import {
  folderName,
  refreshTerminals,
  startTerminal,
  useTerminalList,
  useTerminals,
} from "./terminals";
import type { TerminalInfo } from "./types";

/** What to say about a process that has ended. Only a command that failed is a warning. */
function endState(terminal: TerminalInfo): { label: string; failed: boolean } {
  if (terminal.shell || terminal.exit_code === null) return { label: "Ended", failed: false };
  return { label: `Exit ${terminal.exit_code}`, failed: terminal.exit_code !== 0 };
}

export function TerminalTabLabel({ tab }: TabLabelProps) {
  const title = useTerminals(
    (state) => tab.title ?? state.list?.find((terminal) => terminal.id === tab.ref)?.title,
  );
  return (
    <>
      <span className="st-tab-icon">
        <TermIcon size={13} />
      </span>
      <span className="st-tab-title">{title ?? "Terminal"}</span>
    </>
  );
}

export function TerminalTab({ tab, visible, focused }: TabViewProps) {
  useTerminalList();
  const loaded = useTerminals((state) => state.list !== null);
  const info = useTerminals((state) => state.list?.find((terminal) => terminal.id === tab.ref));
  const failed = useTerminals((state) => state.failed[tab.id]);
  const { id, ref, title } = tab;

  // A tab with no terminal starts a shell. Not in the same breath: whoever
  // opened the tab may be about to say which terminal it is for.
  useEffect(() => {
    if (ref !== undefined) return;
    const timer = setTimeout(() => void startTerminal(id), 0);
    return () => clearTimeout(timer);
  }, [id, ref]);

  // A tab opened for a terminal something else started takes its name, so
  // the tab strip and the sidebar can show it.
  const known = info?.id;
  const name = info?.title;
  const folder = info ? folderName(info.cwd) : undefined;
  useEffect(() => {
    if (known === undefined || title !== undefined) return;
    useWorkspace.getState().updateTab(id, { title: name, sub: folder });
  }, [id, known, title, name, folder]);

  if (ref === undefined) {
    return (
      <div className="tl-tab">
        <div className="tl-empty">
          {failed ? (
            <>
              <p role="alert">{failed}</p>
              <button type="button" className="ws-btn" onClick={() => void startTerminal(id)}>
                Try again
              </button>
            </>
          ) : (
            <Loader label="Starting…" />
          )}
        </div>
      </div>
    );
  }

  // The daemon has no such terminal: it was closed elsewhere, or the daemon
  // restarted since this tab was last on screen.
  if (loaded && !info) {
    return (
      <div className="tl-tab">
        <div className="tl-empty">
          {failed ? <p role="alert">{failed}</p> : <p role="status">Terminal ended</p>}
          <button type="button" className="ws-btn" onClick={() => void startTerminal(id)}>
            Restart
          </button>
        </div>
      </div>
    );
  }

  const ended = info && !info.running ? endState(info) : null;
  return (
    <div className="tl-tab">
      <TerminalEmbed
        key={ref}
        id={ref}
        title={title ?? info?.title ?? "Terminal"}
        active={focused}
        visible={visible}
        // Until the list says otherwise a tab's terminal is the user's shell.
        shell={info ? info.shell === true : true}
        onDisconnect={refreshTerminals}
      />
      {ended && info ? (
        <div className="tl-ended" data-failed={ended.failed} role="status">
          <span className="tl-ended-text">{ended.label}</span>
          <button type="button" className="ws-btn" onClick={() => void startTerminal(id, info.cwd)}>
            {info.shell === false ? "New shell" : "Restart"}
          </button>
          {failed ? <span role="alert">{failed}</span> : null}
        </div>
      ) : null}
    </div>
  );
}
