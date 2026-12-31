/**
 * Environment > Agents: the agents of the selected workspace. Each chat with
 * its status and its sub-agents beneath it; one that waits for a person says
 * so and can be answered here. Agents run in a terminal are plain rows.
 */
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { toast } from "../../app/overlays";
import { findTab, type Tab } from "../../app/workspace/model";
import { tabWorkspace, useSelectedWorkspace, useWorkspace } from "../../app/workspace/store";
import { DaemonError } from "../../lib/daemon";
import { answerPermission, type PermissionDecision } from "../agents/chat";
import { type AgentRow, type AgentStatus, agentRows, busyCount, type SubRow, useEnv } from "./data";
import { Fold, Tick, useLingering } from "./motion";

const STATUS_WORD: Record<AgentStatus, string> = {
  idle: "",
  working: "Working",
  needs: "Needs you",
  done: "Done",
  failed: "Failed",
};

/** What the agent row says beside the name: only what needs a person's eye. */
const shownWord = (status: AgentStatus) =>
  status === "needs" || status === "failed" ? STATUS_WORD[status] : "";

/** The agents of the selected workspace. A new array each time the data changes. */
function useAgentRows(): { worktree: string; rows: AgentRow[] } {
  const worktree = useSelectedWorkspace()?.path ?? "";
  const chats = useEnv((state) => state.chats);
  const sessions = useEnv((state) => state.sessions);
  const providers = useEnv((state) => state.providers);
  return { worktree, rows: worktree ? agentRows({ chats, sessions, providers }, worktree) : [] };
}

/** The number on the Agents tab: agents working or waiting. Hidden at zero. */
export function AgentsBadge() {
  const { worktree, rows } = useAgentRows();
  const count = busyCount(rows);
  return (
    <Tick className="env-badge" scope={worktree} hidden={count === 0}>
      {String(count)}
    </Tick>
  );
}

/**
 * Shows the agent's tab: the one that has that chat, else the workspace's
 * agent tab if it has no chat yet, else a new one; either is bound to the
 * chat (a new agent tab starts empty, so a chat no tab shows is reached
 * here). A terminal agent has no chat: the workspace's agent tab.
 */
function showAgent(workspaceId: string, row: AgentRow): void {
  const state = useWorkspace.getState();
  const ofWorkspace = (tab: Tab) =>
    tab.kind === "agent" && tabWorkspace(state, tab)?.id === workspaceId;
  const chat = row.kind === "chat";
  const hit =
    findTab(state, (tab) => tab.kind === "agent" && tab.ref === row.id) ??
    findTab(state, (tab) => ofWorkspace(tab) && (!chat || !tab.ref));
  if (!hit) {
    state.openTab("agent", { ws: workspaceId, fresh: true, ...(chat ? { ref: row.id } : {}) });
    return;
  }
  if (chat && hit.tab.ref !== row.id) state.updateTab(hit.tab.id, { ref: row.id });
  state.activateTab(hit.pane.id, hit.tab.id);
}

const rowKey = (row: AgentRow) => row.key;
const subKey = (sub: SubRow) => sub.id;

function Subs({ row, open }: { row: AgentRow; open: boolean }) {
  const subs = useLingering(row.subs, subKey, row.key);
  return (
    <Fold className="env-subs" open={open}>
      <ul className="env-sublist" aria-label={`Sub-agents of ${row.name}`}>
        {subs.map(({ item: sub, gone, fresh }) => (
          <li key={sub.id} className={`env-subwrap${gone ? " is-gone" : ""}`}>
            <Fold open={!gone} appear={fresh}>
              <div className="env-sub" data-status={sub.status}>
                <span className="env-subdot" aria-hidden="true" />
                <span className="env-subname">{sub.name}</span>
              </div>
            </Fold>
          </li>
        ))}
      </ul>
    </Fold>
  );
}

function Ask({ row }: { row: AgentRow }) {
  const [busy, setBusy] = useState(false);
  const pending = row.pending;
  // Keep the last request's words while the block folds away.
  const [last, setLast] = useState(pending);
  if (pending && pending !== last) setLast(pending);
  const shown = pending ?? last;

  const answer = async (decision: PermissionDecision) => {
    if (!pending || busy) return;
    setBusy(true);
    try {
      await answerPermission(row.id, pending.request_id, decision);
    } catch (error) {
      // Already answered elsewhere (not_found): the list says so by itself.
      if (!(error instanceof DaemonError && error.code === "not_found")) {
        toast(error instanceof Error ? error.message : "Could not answer the agent.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Fold className="env-ask" open={pending !== null}>
      {shown ? (
        <div className="env-ask-box">
          <span className="env-ask-what" title={shown.target ?? shown.tool}>
            {shown.target ?? shown.tool}
          </span>
          <span className="env-ask-btns">
            <button
              type="button"
              className="env-ask-btn is-allow"
              disabled={busy}
              aria-label={`Allow ${row.name}: ${shown.target ?? shown.tool}`}
              onClick={() => void answer("allow")}
            >
              Allow
            </button>
            <button
              type="button"
              className="env-ask-btn"
              disabled={busy}
              aria-label={`Deny ${row.name}: ${shown.target ?? shown.tool}`}
              onClick={() => void answer("deny")}
            >
              Deny
            </button>
          </span>
        </div>
      ) : null}
    </Fold>
  );
}

export function AgentsTab() {
  const workspace = useSelectedWorkspace();
  const { worktree, rows } = useAgentRows();
  const shown = useLingering(rows, rowKey, worktree);
  // Sub-agents show unless folded away by hand.
  const [closed, setClosed] = useState<Record<string, boolean>>({});
  // The agent tab in front, when its tab names a session.
  const frontRef = useWorkspace((state) => {
    const pane = state.panes.find((candidate) => candidate.id === state.focusedPane);
    const tab = pane?.tabs.find((candidate) => candidate.id === pane.active);
    return tab?.kind === "agent" ? (tab.ref ?? null) : null;
  });

  if (rows.length === 0 && shown.length === 0) return <div className="env-none">No agents</div>;
  return (
    <div className="env-agents" key={worktree}>
      {shown.map(({ item: row, gone, fresh }) => {
        const hasSubs = row.subs.length > 0;
        const open = hasSubs && !closed[row.key];
        const word = shownWord(row.status);
        const selected = frontRef === row.id;
        return (
          <Fold key={row.key} className="env-awrap" open={!gone} appear={fresh}>
            <div
              className={`env-anode${open ? " is-open" : ""}${selected ? " is-sel" : ""}`}
              data-status={row.status}
            >
              <div className="env-arow">
                <button
                  type="button"
                  className="env-amain"
                  aria-label={
                    STATUS_WORD[row.status]
                      ? `${row.name}, ${STATUS_WORD[row.status].toLowerCase()}`
                      : row.name
                  }
                  aria-current={selected ? "true" : undefined}
                  onClick={() => workspace && showAgent(workspace.id, row)}
                >
                  <span className="env-sdot" aria-hidden="true" />
                  <span className="env-aname">{row.name}</span>
                  {word ? <span className="env-aword">{word}</span> : null}
                </button>
                {hasSubs ? (
                  <button
                    type="button"
                    className="env-atoggle"
                    aria-label={`Sub-agents of ${row.name}`}
                    aria-expanded={open}
                    onClick={() => setClosed((all) => ({ ...all, [row.key]: !all[row.key] }))}
                  >
                    <ChevronRight size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </div>
              <Ask row={row} />
              <Subs row={row} open={open} />
            </div>
          </Fold>
        );
      })}
    </div>
  );
}
