/**
 * What the Environment tray shows, kept current: the changes of the selected
 * worktree, and the daemon's agents (chat sessions, terminal sessions and the
 * providers' names). One feed, mounted by the tray, fills a small store that
 * the three tabs and the Agents badge read.
 *
 * Changes have no event (docs/features/changes.md), so they are asked for
 * again when something has probably changed, and on a slow timer while the
 * tray is on screen.
 */
import { useEffect } from "react";
import { create } from "zustand";
import { useSelectedWorkspace, worksIn } from "../../app/workspace/store";
import { subscribe } from "../../lib/events";
import { fetchProviders, fetchSessions } from "../agents/api";
import { CHAT_TOPIC, type ChatSession, type PendingPermission, watchChats } from "../agents/chat";
import type { Session } from "../agents/types";
import { type Changes, listChanges } from "./changes";

/** While an agent works in the worktree its files change with no event. */
export const BUSY_POLL_MS = 4000;
/** Otherwise only an editor or a terminal can change them: ask now and then. */
export const QUIET_POLL_MS = 20000;
/** Events arrive in bursts (a turn ending, a worktree changing): ask once. */
const SETTLE_MS = 400;

interface EnvState {
  /** By worktree path. Missing: not loaded yet. */
  changes: Record<string, Changes>;
  chats: ChatSession[];
  /** Agents run in a terminal. */
  sessions: Session[];
  /** Provider id → its name ("claude" → "Claude Code"). */
  providers: Record<string, string>;
}

const EMPTY: EnvState = { changes: {}, chats: [], sessions: [], providers: {} };

export const useEnv = create<EnvState>(() => EMPTY);

/** For tests. */
export function resetEnv(): void {
  useEnv.setState(EMPTY, true);
}

/** A path without the slashes at its end; the root stays the root. */
const trimSlash = (path: string) => (path.length > 1 ? path.replace(/[\\/]+$/, "") : path);
const samePath = (a: string, b: string) => trimSlash(a) === trimSlash(b);

/**
 * True when an event's payload names the worktree: where an agent runs
 * (`worktree`), a chat's home (`home`), or a worktree an agent just made
 * (`path`).
 */
function names(payload: unknown, worktree: string): boolean {
  const said = payload as { worktree?: unknown; home?: unknown; path?: unknown } | null;
  return [said?.worktree, said?.home, said?.path].some(
    (path) => typeof path === "string" && samePath(path, worktree),
  );
}

let latestChanges = 0;

/** Asks the daemon what is uncommitted in `worktree` again. Never rejects. */
export async function refreshChanges(worktree: string): Promise<void> {
  latestChanges += 1;
  const mine = latestChanges;
  try {
    const next = await listChanges(worktree);
    // Anything without a file list (an older daemon, a proxy's page) says nothing.
    if (mine !== latestChanges || !next || !Array.isArray(next.files)) return;
    const known = useEnv.getState().changes[worktree];
    // The same answer keeps the same object, so nothing redraws.
    if (known && JSON.stringify(known) === JSON.stringify(next)) return;
    useEnv.setState((state) => ({ changes: { ...state.changes, [worktree]: next } }));
  } catch {
    // Not a registered worktree, or the daemon is away: keep what is shown.
  }
}

let latestAgents = 0;

/** Asks for the terminal agents again. Only the newest request's answer counts. */
async function refreshAgents(): Promise<void> {
  latestAgents += 1;
  const mine = latestAgents;
  try {
    const sessions = await fetchSessions();
    // An answer from before an agent started may arrive after the one that has it.
    if (mine === latestAgents) useEnv.setState({ sessions });
  } catch {
    // No agents service.
  }
}

async function refreshProviders(): Promise<void> {
  try {
    const providers = await fetchProviders();
    useEnv.setState({
      providers: Object.fromEntries(providers.map((provider) => [provider.id, provider.name])),
    });
  } catch {
    // Rows fall back to the provider's id.
  }
}

export type AgentStatus = "idle" | "working" | "needs" | "done" | "failed";

export interface SubRow {
  /** The `subagent` item of its chat's transcript. */
  id: string;
  name: string;
  /** The short task description the agent gave it. */
  description: string | null;
  status: "working" | "done";
}

export interface AgentRow {
  /** Unique in the list. */
  key: string;
  /** The chat or agent session's id. */
  id: string;
  /** "chat": a conversation. "terminal": the agent's own program in a terminal. */
  kind: "chat" | "terminal";
  /** Provider id. */
  provider: string;
  name: string;
  status: AgentStatus;
  subs: SubRow[];
  /** The oldest permission request nobody answered yet. */
  pending: PendingPermission | null;
}

/**
 * The agents of one worktree: its chats, oldest first, then its terminal
 * sessions. An agent is listed in the worktree it started in and in every
 * worktree it created.
 */
export function agentRows(
  state: Pick<EnvState, "chats" | "sessions" | "providers">,
  worktree: string,
): AgentRow[] {
  const name = (provider: string) => state.providers[provider] ?? provider;
  const chats = state.chats
    .filter((chat) => worksIn(chat, worktree))
    .map<AgentRow>((chat) => ({
      key: `chat:${chat.id}`,
      id: chat.id,
      kind: "chat",
      provider: chat.provider,
      name: name(chat.provider),
      status: chat.status,
      subs: (chat.subagents ?? []).map((sub) => ({
        id: sub.item_id,
        name: sub.name,
        description: sub.description ?? null,
        status: sub.status === "running" ? "working" : "done",
      })),
      pending: chat.pending?.[0] ?? null,
    }));
  const terminals = state.sessions
    .filter((session) => worksIn(session, worktree))
    .map<AgentRow>((session) => ({
      key: `term:${session.id}`,
      id: session.id,
      kind: "terminal",
      provider: session.provider,
      name: name(session.provider),
      status:
        session.status === "running" ? "working" : session.status === "failed" ? "failed" : "done",
      subs: [],
      pending: null,
    }));
  return [...chats, ...terminals];
}

/** Agents that are working or waiting for a person: the number on the Agents tab. */
export function busyCount(rows: AgentRow[]): number {
  return rows.filter((row) => row.status === "working" || row.status === "needs").length;
}

/** True while something in the worktree is probably writing files. */
function isBusy(worktree: string): boolean {
  return busyCount(agentRows(useEnv.getState(), worktree)) > 0;
}

/**
 * Keeps the store current. `shown`: the tray is on screen, which is when the
 * changes of the selected worktree are worth asking for.
 */
export function useEnvFeed(shown: boolean): void {
  const worktree = useSelectedWorkspace()?.path ?? null;

  // Agents: cheap (one event stream), and the badge needs them at any time.
  useEffect(() => {
    void refreshProviders();
    void refreshAgents();
    const stopChats = watchChats((chats) => useEnv.setState({ chats }));
    const stopEvents = subscribe((event) => {
      if (event.topic === "agents" || (event.topic === "connection" && event.kind === "open")) {
        void refreshAgents();
      }
    });
    return () => {
      stopChats();
      stopEvents();
    };
  }, []);

  useEffect(() => {
    if (!worktree || !shown) return;
    let settle: ReturnType<typeof setTimeout> | null = null;
    let poll: ReturnType<typeof setTimeout> | null = null;
    const visible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

    const schedule = () => {
      if (poll) clearTimeout(poll);
      poll = setTimeout(
        () => {
          if (visible()) void refreshChanges(worktree);
          schedule();
        },
        isBusy(worktree) ? BUSY_POLL_MS : QUIET_POLL_MS,
      );
    };
    const soon = () => {
      if (settle) clearTimeout(settle);
      settle = setTimeout(() => {
        settle = null;
        void refreshChanges(worktree);
        schedule();
      }, SETTLE_MS);
    };

    void refreshChanges(worktree);
    schedule();

    const stopEvents = subscribe((event) => {
      const here = names(event.payload, worktree);
      if (
        (event.topic === "connection" && event.kind === "open") ||
        (event.topic === "worktrees" && event.kind === "changed") ||
        (event.topic === "terminal" && event.kind === "exited") ||
        // An agent started or finished here: also when to poll faster or slower.
        (event.topic === "agents" && here) ||
        // A chat's status, requests or sub-agents changed: a turn began or ended.
        (event.topic === CHAT_TOPIC && event.kind === "session" && here)
      ) {
        soon();
      }
    });
    const onReturn = () => {
      if (visible()) soon();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);

    return () => {
      if (settle) clearTimeout(settle);
      if (poll) clearTimeout(poll);
      stopEvents();
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [worktree, shown]);
}
