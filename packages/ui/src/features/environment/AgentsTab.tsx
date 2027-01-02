/**
 * Environment > Agents: the agents of the selected workspace, the one that
 * created it included; in a workspace of several worktrees each names the
 * branch it works in. Each chat with its status and its sub-agents beneath
 * it; one that waits for a person says so and can be answered here. Agents
 * run in a terminal are plain rows. "New agent" above them opens another
 * agent tab. The sidebar lists agents only on a narrow screen, which has no tray.
 */

import { ChevronRight } from "lucide-react";
import { useMemo, useState } from "react";
import { formatShortcut } from "../../app/commands";
import { PlusIcon, XIcon } from "../../app/icons/ws";
import { toast } from "../../app/overlays";
import { leaveTrayMenu } from "../../app/shell/leaveTrayMenu";
import { useSelectedWorkspace, useWorkspace } from "../../app/workspace/store";
import { DaemonError } from "../../lib/daemon";
import { reveal } from "../../lib/unseen";
import { AgentLogo } from "../agents/AgentLogo";
import { stopTerminal } from "../agents/api";
import { answerPermission, type PermissionDecision, stopChat } from "../agents/chat";
import { stopListing, useLeftChats } from "../agents/leftChats";
import { NEW_AGENT_SHORTCUT, newAgentTab, showAgentTab } from "../agents/show";
import { showSubagent, useSubagentView } from "../agents/subagent";
import { showsWhole } from "../agents/whole";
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

/**
 * The agents of the selected workspace. A new array each time the data
 * changes. `scope` names the workspace: a draft and the main worktree it
 * stands on share a path, not their agents.
 */
function useAgentRows(): { scope: string; rows: AgentRow[] } {
  const workspace = useSelectedWorkspace();
  const chats = useEnv((state) => state.chats);
  const sessions = useEnv((state) => state.sessions);
  const providers = useEnv((state) => state.providers);
  // What the open agent tabs of this workspace show, as one string so the selector stays stable.
  const shownRefs = useWorkspace((state) =>
    state.panes
      .flatMap((pane) => pane.tabs)
      .filter((tab) => tab.kind === "agent" && tab.ref !== undefined)
      .map((tab) => tab.ref)
      .join("\n"),
  );
  // The names typed for those tabs, by what they show; one string for the same reason.
  const typedNames = useWorkspace((state) =>
    JSON.stringify(
      state.panes
        .flatMap((pane) => pane.tabs)
        .filter((tab) => tab.kind === "agent" && tab.ref !== undefined && tab.name)
        .map((tab) => [tab.ref, tab.name]),
    ),
  );
  // Chats left for another harness stay listed, though they have ended.
  const left = useLeftChats((state) => state.ids);
  const rows = useMemo(() => {
    if (!workspace) return [];
    const typed = new Map<string, string>(JSON.parse(typedNames));
    const open = new Set([...shownRefs.split("\n"), ...left]);
    return agentRows({ chats, sessions, providers }, workspace, open).map((row) => {
      const name = typed.get(row.id);
      return name ? { ...row, title: name } : row;
    });
  }, [chats, sessions, providers, workspace, shownRefs, typedNames, left]);
  return { scope: workspace?.id ?? "", rows };
}

/** The number on the Agents tab: agents working or waiting. Hidden at zero. */
export function AgentsBadge() {
  const { scope, rows } = useAgentRows();
  const count = busyCount(rows);
  return (
    <Tick className="env-badge" scope={scope} hidden={count === 0}>
      {String(count)}
    </Tick>
  );
}

const rowKey = (row: AgentRow) => row.key;
const subKey = (sub: SubRow) => sub.id;

function Subs({
  row,
  open,
  selected,
  onShow,
}: {
  row: AgentRow;
  open: boolean;
  /** The agent's tab is in front. */
  selected: boolean;
  /** Shows the agent's tab. */
  onShow: () => void;
}) {
  const subs = useLingering(row.subs, subKey, row.key);
  /** The sub-agent the agent's tab shows. */
  const shown = useSubagentView((state) => state.open[row.id]);
  return (
    <Fold className="env-subs" open={open}>
      <ul className="env-sublist" aria-label={`Sub-agents of ${row.name}`}>
        {subs.map(({ item: sub, gone, fresh }) => (
          <li key={sub.id} className={`env-subwrap${gone ? " is-gone" : ""}`}>
            <Fold open={!gone} appear={fresh}>
              {/* A click shows what it is doing, in the agent's tab. */}
              <button
                type="button"
                className={`env-sub${selected && shown === sub.id ? " is-sel" : ""}`}
                data-status={sub.status}
                title={sub.description ?? undefined}
                aria-label={sub.status === "working" ? `${sub.name}, working` : sub.name}
                aria-current={selected && shown === sub.id ? "true" : undefined}
                disabled={gone}
                onClick={() => {
                  onShow();
                  showSubagent(row.id, sub.id);
                }}
              >
                <span className="env-subdot" aria-hidden="true" />
                <span className="env-subname">{sub.name}</span>
              </button>
            </Fold>
          </li>
        ))}
      </ul>
    </Fold>
  );
}

/** `onShow`: to the chat, whose card shows all that is asked where this cannot. */
function Ask({ row, onShow }: { row: AgentRow; onShow: () => void }) {
  const [busy, setBusy] = useState(false);
  const pending = row.pending;
  // Keep the last request's words while the block folds away.
  const [last, setLast] = useState(pending);
  if (pending && pending !== last) setLast(pending);
  const shown = pending ?? last;
  const what = shown ? reveal(shown.target ?? shown.tool) : "";
  const whole = shown !== null && showsWhole(shown);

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
          <span className="env-ask-what" data-partial={whole ? undefined : true}>
            {what}
          </span>
          {whole ? null : (
            <span className="env-ask-more">
              There is more to it. Read it all before you allow it.
            </span>
          )}
          <span className="env-ask-btns">
            {whole ? (
              <button
                type="button"
                className="env-ask-btn is-allow"
                disabled={busy}
                aria-label={`Allow ${row.name}: ${what}`}
                onClick={() => void answer("allow")}
              >
                Allow
              </button>
            ) : (
              <button
                type="button"
                className="env-ask-btn is-allow"
                aria-label={`Show ${row.name}'s request in its chat`}
                onClick={onShow}
              >
                Show in chat
              </button>
            )}
            <button
              type="button"
              className="env-ask-btn"
              disabled={busy}
              aria-label={`Deny ${row.name}: ${what}`}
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

/** Opens another agent tab for the selected workspace. */
function NewAgent() {
  const hasRepo = useWorkspace((state) => state.repo !== null);
  return (
    <button
      type="button"
      className="env-new"
      title={`New agent (${formatShortcut(NEW_AGENT_SHORTCUT[0] ?? "")})`}
      data-command="agents.newTab"
      disabled={!hasRepo}
      onClick={() => {
        newAgentTab();
        leaveTrayMenu();
      }}
    >
      <PlusIcon size={14} />
      New agent
    </button>
  );
}

/**
 * The row's X. It closes the agent's tabs in the workspace on screen, as
 * their own X does: closing an agent's last tab stops a chat that is idle
 * (features/agents/closed.ts), and a stage left empty gets a fresh agent tab.
 * An agent that no tab shows (one whose tab was closed while it worked) is
 * stopped instead, so the row has something to do: a chat's agent ends and
 * the chat stays in /resume; a terminal agent's program ends and its
 * terminal stays.
 */
export function closeAgent(row: Pick<AgentRow, "id" | "kind">): void {
  stopListing(row.id);
  const state = useWorkspace.getState();
  const tabs = state.panes.flatMap((pane) =>
    pane.tabs
      .filter((tab) => tab.kind === "agent" && tab.ref === row.id)
      .map((tab) => ({ pane: pane.id, tab: tab.id })),
  );
  if (tabs.length > 0) {
    for (const { pane, tab } of tabs) state.closeTab(pane, tab);
    return;
  }
  const stopped =
    row.kind === "chat"
      ? stopChat(row.id)
      : (() => {
          const session = useEnv.getState().sessions.find((each) => each.id === row.id);
          return session ? stopTerminal(session.terminal_id) : Promise.resolve();
        })();
  stopped.catch((failure) =>
    toast(failure instanceof Error ? failure.message : "Could not stop that agent."),
  );
}

export function AgentsTab() {
  return (
    <>
      <NewAgent />
      <AgentList />
    </>
  );
}

function AgentList() {
  const workspace = useSelectedWorkspace();
  const { scope, rows } = useAgentRows();
  const shown = useLingering(rows, rowKey, scope);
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
    <div className="env-agents" key={scope}>
      {shown.map(({ item: row, gone, fresh }) => {
        const hasSubs = row.subs.length > 0;
        const open = hasSubs && !closed[row.key];
        const word = shownWord(row.status);
        const selected = frontRef === row.id;
        const show = () => {
          if (!workspace) return;
          showAgentTab(workspace.id, row);
          leaveTrayMenu();
        };
        /** Two chats of one harness are told apart by their titles. */
        const titled = row.title ? `${row.title}, ${row.name}` : row.name;
        /** A terminal agent is not taken for a chat of the same harness. */
        const named = row.kind === "terminal" ? `${titled}, terminal` : titled;
        /** In a workspace of several worktrees, the branch it works in too. */
        const called = row.worktree ? `${named}, in ${row.worktree}` : named;
        return (
          <Fold key={row.key} className="env-awrap" open={!gone} appear={fresh}>
            <div
              className={`env-anode${open ? " is-open" : ""}${selected ? " is-sel" : ""}`}
              data-status={row.status}
              data-unseen={row.unseen || undefined}
            >
              <div className="env-arow">
                <button
                  type="button"
                  className="env-amain"
                  aria-label={
                    STATUS_WORD[row.status]
                      ? `${called}, ${STATUS_WORD[row.status].toLowerCase()}${row.unseen ? ", not looked at yet" : ""}`
                      : called
                  }
                  title={row.title ? `${row.title}, ${row.name}` : undefined}
                  aria-current={selected ? "true" : undefined}
                  onClick={show}
                >
                  <span className="env-sdot" aria-hidden="true" />
                  <AgentLogo name={row.name} />
                  {row.title ? (
                    <>
                      <span className="env-aname env-atitle">{row.title}</span>
                      <span className="env-aharness">{row.name}</span>
                    </>
                  ) : (
                    <span className="env-aname">{row.name}</span>
                  )}
                  {row.kind === "terminal" ? <span className="env-aharness">Terminal</span> : null}
                  {row.worktree ? (
                    <span className="env-awt" title={`Works in ${row.worktree}`}>
                      {row.worktree}
                    </span>
                  ) : null}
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
                <button
                  type="button"
                  className="env-aclose"
                  aria-label={`Close ${called}`}
                  title="Close"
                  onClick={() => closeAgent(row)}
                >
                  <XIcon size={12} />
                </button>
              </div>
              <Ask row={row} onShow={show} />
              <Subs row={row} open={open} selected={selected} onShow={show} />
            </div>
          </Fold>
        );
      })}
    </div>
  );
}
