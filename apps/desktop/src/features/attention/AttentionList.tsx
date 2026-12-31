/**
 * The list behind the bell: one row per request waiting for a person, with
 * Allow and Deny. A row whose request was answered (here or anywhere else)
 * collapses away.
 */
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { toast } from "../../app/overlays";
import { useShell } from "../../app/store";
import { describeWorktree, useWorkspace } from "../../app/workspace/store";
import { DaemonError } from "../../lib/daemon";
import { answerPermission, type PermissionDecision } from "../agents/chat";
import { type AttentionItem, ago, harnessName, useAttention, wants } from "./store";

/** How long an answered row takes to collapse (`--med`, plus a frame). */
export const LEAVE_MS = 340;

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
}

function baseName(path: string): string {
  return trimSlash(path).split(/[\\/]/).pop() || path;
}

/** Shows the workspace an agent runs in, with its agent tab in front. */
export function goToAgent(worktree: string): void {
  const store = useWorkspace.getState();
  const here = store.workspaces.find(
    (workspace) => trimSlash(workspace.id) === trimSlash(worktree),
  );
  if (here) store.selectWorkspace(here.id);
  // Another repository: the shell opens it when the active worktree changes.
  else useShell.getState().setActiveWorktree(worktree);

  const state = useWorkspace.getState();
  const selected = state.workspaceId;
  // An agent tab without a workspace of its own shows the selected one.
  for (const pane of state.panes) {
    const tab = pane.tabs.find(
      (candidate) => candidate.kind === "agent" && (candidate.ws ?? selected) === selected,
    );
    if (tab) {
      state.activateTab(pane.id, tab.id);
      return;
    }
  }
  state.openTab("agent");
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

  const where = describeWorktree(item.worktree);
  const place = where ? `${where.repo.name} · ${where.branch}` : baseName(item.worktree);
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
        <span className="at-dot" aria-hidden="true" />
        <span className="at-text">
          <span className="at-title">{item.title || `${harness} needs you`}</span>
          <span className="at-what">
            {harness} {wants(item)}
            {item.target ? (
              <>
                {" "}
                <span className="at-target ws-mono">{item.target}</span>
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
          <button
            type="button"
            className="ws-btn ws-btn-primary"
            disabled={busy}
            onClick={() => void answer("allow")}
          >
            Allow
          </button>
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

export function AttentionList({
  items,
  open,
  onGo,
  onAnswered,
}: {
  items: AttentionItem[];
  /** The popover is showing: only then does "3m ago" need to keep time. */
  open: boolean;
  /** A row was clicked: the workspace is on screen now. */
  onGo: () => void;
  /** Allow or Deny was pressed (the button is about to go away). */
  onAnswered: () => void;
}) {
  const rows = useLingering(items);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [open]);

  const count = items.length;
  return (
    <>
      {count > 0 ? (
        <div className="at-head">
          <span className="at-heading">Needs your attention</span>
          <span className="at-count">{count === 1 ? "1 task" : `${count} tasks`}</span>
        </div>
      ) : null}
      <div className="at-list">
        {rows.map(({ item, leaving }) => (
          <Row
            key={item.key}
            item={item}
            leaving={leaving}
            now={now}
            onGo={() => {
              goToAgent(item.worktree);
              onGo();
            }}
            onAnswered={onAnswered}
          />
        ))}
      </div>
      {count > 0 ? (
        <div className="at-foot">Agents that are working or done don't show up here.</div>
      ) : (
        <div className="at-empty">Nothing needs you</div>
      )}
    </>
  );
}
