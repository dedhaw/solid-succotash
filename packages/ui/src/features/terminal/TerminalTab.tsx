/**
 * A terminal tab: one daemon terminal, the one `tab.ref` names. A tab opened
 * without one starts a shell and keeps its id; a tab restored after a reload
 * attaches to its terminal again, which replays what it printed.
 */

import { useEffect } from "react";
import { TermIcon } from "../../app/icons/ws";
import { Loader } from "../../app/ui/Loader";
import { tabTitle } from "../../app/workspace/model";
import { useWorkspace } from "../../app/workspace/store";
import type { TabLabelProps, TabViewProps } from "../tabs";
import { TerminalEmbed } from "./TerminalEmbed";
import {
  autoName,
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
  // The name the user typed, else the one the tab keeps for itself.
  const title = useTerminals(
    (state) => tabTitle(tab) ?? state.list?.find((terminal) => terminal.id === tab.ref)?.title,
  );
  return (
    <>
      <span className="st-tab-icon">
        <TermIcon size={13} />
      </span>
      <span className="st-tab-title" title={title ?? "Terminal"}>
        {title ?? "Terminal"}
      </span>
    </>
  );
}

export function TerminalTab({ tab, visible, focused }: TabViewProps) {
  useTerminalList();
  const loaded = useTerminals((state) => state.list !== null);
  const info = useTerminals((state) => state.list?.find((terminal) => terminal.id === tab.ref));
  const failed = useTerminals((state) => state.failed[tab.id]);
  const { id, ref, title, sub } = tab;

  // A tab with no terminal starts a shell. Not in the same breath: whoever
  // opened the tab may be about to say which terminal it is for.
  useEffect(() => {
    if (ref !== undefined) return;
    const timer = setTimeout(() => void startTerminal(id), 0);
    return () => clearTimeout(timer);
  }, [id, ref]);

  // The tab names itself after what runs in it, and keeps that name in the
  // tab so the strip and the sidebar show it and it is saved. This view stays
  // mounted while its workspace is not selected, so a hidden terminal's name
  // is current too. A name the user typed (`tab.name`) is another field.
  const known = info?.id;
  const named = info ? autoName(info) : null;
  const wantTitle = named?.title;
  const wantSub = named?.sub;
  // A daemon that does not say what runs: a tab opened for a terminal
  // something else started takes that terminal's name, once.
  const oldTitle = info?.title;
  const oldSub = info ? folderName(info.cwd) : undefined;
  useEffect(() => {
    if (known === undefined) return;
    if (wantTitle !== undefined) {
      if (wantTitle !== title || wantSub !== sub) {
        useWorkspace.getState().updateTab(id, { title: wantTitle, sub: wantSub });
      }
      return;
    }
    if (title === undefined)
      useWorkspace.getState().updateTab(id, { title: oldTitle, sub: oldSub });
  }, [id, known, title, sub, wantTitle, wantSub, oldTitle, oldSub]);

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
        title={tabTitle(tab) ?? info?.title ?? "Terminal"}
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
