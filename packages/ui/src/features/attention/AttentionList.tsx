/**
 * The list behind the bell: one row per request waiting for a person, with
 * Allow and Deny. Where the row cannot show all that is asked it leads to the
 * chat instead of Allow. A row whose request was answered (here or anywhere else)
 * collapses away.
 */

import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { toast } from "../../app/overlays";
import { useShell } from "../../app/store";
import { findTab } from "../../app/workspace/model";
import { branchTitle } from "../../app/workspace/naming";
import {
  baseName,
  describeWorktree,
  draftOfChat,
  isWorkspace,
  tabWorkspace,
  useWorkspace,
  workspaceOfPath,
} from "../../app/workspace/store";
import { DaemonError } from "../../lib/daemon";
import { reveal } from "../../lib/unseen";
import { AgentLogo } from "../agents/AgentLogo";
import { answerPermission, markChatSeen, type PermissionDecision } from "../agents/chat";
import { showAgentTab } from "../agents/show";
import { type AttentionItem, ago, harnessName, useAttention, wants } from "./store";

/** How long an answered row takes to collapse (`--med`, plus a frame). */
export const LEAVE_MS = 340;

/**
 * Shows the chat that asked, in its workspace: the workspace of the tab that
 * already shows it, else the draft it was started in, else its home worktree
 * (in another repository too). Its tab comes to the front (`showAgentTab`).
 * False, with a toast, when that worktree is gone or is not a workspace:
 * nothing is opened for a folder the daemon does not list as one.
 */
export function goToAgent(
  item: Pick<AttentionItem, "sessionId" | "home" | "terminal" | "provider">,
): boolean {
  const store = useWorkspace.getState();
  const listed = (id: string | undefined) =>
    id === undefined ? undefined : store.workspaces.find((workspace) => workspace.id === id);

  const open = findTab(store, (tab) => tab.kind === "agent" && tab.ref === item.sessionId);
  const here =
    (open ? tabWorkspace(store, open.tab) : undefined) ??
    listed(draftOfChat(item.sessionId)) ??
    workspaceOfPath(item.home, store.workspaces);
  if (here) store.selectWorkspace(here.id);
  // Another repository: the shell opens it when the active worktree changes.
  // Only a worktree the daemon lists as a workspace: not one that is gone or kept out of the app.
  else if (isWorkspace(item.home)) useShell.getState().setActiveWorktree(item.home);
  else {
    toast("That workspace is gone.");
    return false;
  }
  const shown = useWorkspace.getState().workspaceId;
  if (shown !== null) {
    showAgentTab(shown, {
      id: item.sessionId,
      kind: item.terminal ? "terminal" : "chat",
      provider: item.provider,
    });
  }
  return true;
}

/**
 * Where a row says the chat is: its repository and the branch of its home
 * worktree ("app · fix/login"). When that worktree is one of several in a
 * workspace called something else, the workspace too ("app · Auth ·
 * swarm-1"), so two agents of one workspace, or a branch in another
 * workspace than its name suggests, can be told apart.
 */
export function placeOf(home: string): string {
  const where = describeWorktree(home);
  if (!where) return baseName(home);
  const group = workspaceOfPath(home);
  const named =
    group !== undefined &&
    group.worktrees.length > 1 &&
    // Called by that branch, as it is or read as a title: the branch alone says it.
    group.name !== where.branch &&
    group.name !== branchTitle(where.branch)
      ? `${group.name} · `
      : "";
  return `${where.repo.name} · ${named}${where.branch}`;
}

/**
 * The items to draw: the ones waiting, plus the ones that just went, which
 * stay in their place for `LEAVE_MS` so they can collapse.
 */
function useLingering(items: AttentionItem[]): { item: AttentionItem; leaving: boolean }[] {
  const previous = useRef(items);
  const gone = useRef(new Map<string, { item: AttentionItem; index: number }>());
  const [, redraw] = useReducer((count: number) => count + 1, 0);

  if (previous.current !== items) {
    const keys = new Set(items.map((item) => item.key));
    previous.current.forEach((item, index) => {
      if (!keys.has(item.key) && !gone.current.has(item.key)) {
        gone.current.set(item.key, { item, index });
      }
    });
    for (const key of keys) gone.current.delete(key);
    previous.current = items;
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: restarts whenever the list changes
  useEffect(() => {
    if (gone.current.size === 0) return;
    const timer = setTimeout(() => {
      gone.current.clear();
      redraw();
    }, LEAVE_MS);
    return () => clearTimeout(timer);
  }, [items]);

  const rows = items.map((item) => ({ item, leaving: false }));
  const leaving = [...gone.current.values()].sort((a, b) => a.index - b.index);
  for (const { item, index } of leaving) {
    rows.splice(Math.min(index, rows.length), 0, { item, leaving: true });
  }
  return rows;
}

function Row({
  item,
  leaving,
  now,
  onGo,
  onAnswered,
}: {
  item: AttentionItem;
  leaving: boolean;
  now: number;
  onGo: () => void;
  onAnswered: () => void;
}) {
  const names = useAttention((state) => state.names);
  const element = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);

  useLayoutEffect(() => {
    const row = element.current;
    if (!leaving || !row) return;
    // Commit the height it has, so the collapse to 0 is a transition.
    row.style.height = `${row.offsetHeight}px`;
    void row.offsetHeight;
    row.dataset.leaving = "true";
    row.style.height = "0px";
  }, [leaving]);

  const answer = async (decision: PermissionDecision) => {
    if (item.requestId === null || busy) return;
    setBusy(true);
    onAnswered();
    try {
      await answerPermission(item.sessionId, item.requestId, decision);
      // The row goes when the daemon says the request is answered.
    } catch (failure) {
      // Already answered somewhere else: the row is on its way out anyway.
      if (failure instanceof DaemonError && failure.code === "not_found") return;
      setBusy(false);
      toast(failure instanceof Error ? failure.message : "Could not answer the agent.");
    }
  };

  // The workspace the chat belongs in, which is not always where it started.
  const place = placeOf(item.home);
  const harness = harnessName(item.provider, names);

  return (
    <div
      ref={element}
      className="at-item"
      inert={leaving}
      aria-hidden={leaving || undefined}
      data-session={item.sessionId}
    >
      <button type="button" className="at-body" title="Go to workspace" onClick={onGo}>
        <span className="at-dot" data-finished={item.finished} aria-hidden="true" />
        <AgentLogo name={harness} />
        <span className="at-text">
          <span className="at-title">{item.title || `${harness} needs you`}</span>
          <span className="at-what">
            {harness} {wants(item)}
            {/* What follows are the agent's own words. */}
            {item.terminal && item.target && !item.question ? ":" : null}
            {item.target ? (
              <>
                {" "}
                <span className="at-target ws-mono" data-partial={item.partial}>
                  {reveal(item.target)}
                </span>
              </>
            ) : null}
          </span>
          <span className="at-where">
            {place} · {ago(item.at, now)}
          </span>
        </span>
      </button>
      {item.requestId !== null ? (
        <div className="at-actions">
          {item.partial ? (
            <>
              <span className="at-more">There is more to it. Read it all before you allow it.</span>
              <button type="button" className="ws-btn ws-btn-primary" onClick={onGo}>
                Go to workspace
              </button>
            </>
          ) : (
            <button
              type="button"
              className="ws-btn ws-btn-primary"
              disabled={busy}
              onClick={() => void answer("allow")}
            >
              Allow
            </button>
          )}
          <button
            type="button"
            className="ws-btn"
            disabled={busy}
            onClick={() => void answer("deny")}
          >
            Deny
          </button>
        </div>
      ) : null}
    </div>
  );
}

interface ListProps {
  items: AttentionItem[];
  /** The list is showing: only then does "3m ago" need to keep time. */
  open: boolean;
  /** A row was clicked: the workspace is on screen now. */
  onGo: () => void;
  /** Allow or Deny was pressed (the button is about to go away). */
  onAnswered: () => void;
}

/** The rows alone, for a list with its own heading (the phone's welcome screen). */
export function AttentionRows({ items, open, onGo, onAnswered }: ListProps) {
  const rows = useLingering(items);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [open]);

  return (
    <div className="at-list">
      {rows.map(({ item, leaving }) => (
        <Row
          key={item.key}
          item={item}
          leaving={leaving}
          now={now}
          onGo={() => {
            goToAgent(item);
            onGo();
          }}
          onAnswered={onAnswered}
        />
      ))}
    </div>
  );
}

export function AttentionList({
  finished = [],
  ...props
}: ListProps & {
  /** Chats that finished and nobody has looked at (`finishedItems`). */
  finished?: AttentionItem[];
}) {
  const count = props.items.length;
  return (
    <>
      {count > 0 ? (
        <div className="at-head">
          <span className="at-heading">Needs your attention</span>
          <span className="at-count">{count === 1 ? "1 task" : `${count} tasks`}</span>
        </div>
      ) : null}
      <AttentionRows {...props} />
      {finished.length > 0 ? (
        <div className="at-head">
          <span className="at-heading">Finished, not looked at yet</span>
          <button
            type="button"
            className="ws-btn"
            onClick={() => {
              props.onAnswered();
              for (const item of finished) {
                markChatSeen(item.sessionId).catch(() => toast("Could not mark that agent."));
              }
            }}
          >
            Clear
          </button>
        </div>
      ) : null}
      <AttentionRows {...props} items={finished} />
      {count > 0 || finished.length > 0 ? (
        <div className="at-foot">
          Agents that are working, or done and looked at, don't show up here.
        </div>
      ) : (
        <div className="at-empty">Nothing needs you</div>
      )}
    </>
  );
}
