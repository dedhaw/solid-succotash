/**
 * What needs a person: every unanswered permission request and every
 * unanswered question of every chat session the daemon reports, and every
 * terminal agent that says it waits, across all repositories.
 *
 * There is one source: the daemon's chat sessions (`watchChats`) and its
 * terminal agents (`GET /api/agents/sessions`), kept here by
 * `useAttentionSync`. The bell, its list and the system notification are all
 * worked out from `chats`; nothing here remembers a request by itself, so an
 * answer given anywhere (the chat, the Agents tab, another window) removes it
 * everywhere as soon as the daemon says so.
 */
import { create } from "zustand";
import { homeOf } from "../../app/workspace/store";
import type { ChatSession, ToolKind } from "../agents/chat";
import type { Session } from "../agents/types";
import { showsWhole } from "../agents/whole";

/** One thing waiting for a person. */
export interface AttentionItem {
  /** Stable for the life of the request. */
  key: string;
  sessionId: string;
  /** Null when the agent waits without a permission request: nothing to allow or deny. */
  requestId: string | null;
  /** An agent in a terminal: `sessionId` is its session's, and it is answered in its terminal. */
  terminal?: true;
  /** The agent asks the person to choose: answered in the chat. `target` is the question. */
  question?: true;
  /** Nothing is asked: the agent finished, or failed, and nobody has looked yet. */
  finished?: "done" | "failed";
  /** The chat's title: the task. */
  title: string;
  /** Provider id. */
  provider: string;
  /** Absolute path of the worktree the agent was started in, on the daemon's machine. */
  worktree: string;
  /**
   * The one worktree the chat belongs in (`homeOf`, app/workspace/store.ts):
   * the one made for its work if there is one, else where it started.
   */
  home: string;
  kind: ToolKind | null;
  /** The tool's name. */
  tool?: string;
  /** The command, path, pattern or URL; the tool's name when it has none. */
  target: string | null;
  /** `target` is not all that is asked: only the chat shows it, and only there can it be allowed. */
  partial?: true;
  /** When the agent asked (ms since the epoch, the daemon's clock). */
  at: number;
}

interface AttentionState {
  /** Every chat session on the daemon, oldest first. */
  chats: ChatSession[];
  /** Every agent in a terminal, oldest first. */
  sessions: Session[];
  /** Display names of providers by id, for the ones the daemon told us about. */
  names: Record<string, string>;
  /** The daemon has answered at least once: `chats` is what it said. */
  loaded: boolean;
}

export const useAttention = create<AttentionState>(() => ({
  chats: [],
  sessions: [],
  names: {},
  loaded: false,
}));

/** What is waiting, oldest first. Pure. */
export function attentionItems(
  chats: ChatSession[],
  sessions: readonly Session[] = [],
): AttentionItem[] {
  const items: AttentionItem[] = [];
  for (const chat of chats) {
    const base = {
      sessionId: chat.id,
      title: chat.title,
      provider: chat.provider,
      worktree: chat.worktree,
      home: homeOf(chat),
    };
    for (const request of chat.pending) {
      items.push({
        ...base,
        key: `${chat.id}:${request.request_id}`,
        requestId: request.request_id,
        kind: request.kind,
        tool: request.tool,
        target: request.target ?? request.tool,
        ...(showsWhole(request) ? {} : { partial: true as const }),
        at: request.at_ms,
      });
    }
    // Missing from a daemon older than questions.
    const questions = chat.questions ?? [];
    for (const asked of questions) {
      items.push({
        ...base,
        key: `${chat.id}:${asked.request_id}`,
        requestId: null,
        question: true,
        kind: null,
        target: asked.questions[0]?.question ?? null,
        at: asked.at_ms,
      });
    }
    if (chat.pending.length === 0 && questions.length === 0 && chat.status === "needs") {
      items.push({
        ...base,
        key: `${chat.id}:needs`,
        requestId: null,
        kind: null,
        target: null,
        at: chat.updated_at_ms,
      });
    }
  }
  for (const session of sessions) {
    const { report } = session;
    if (session.status !== "running" || report?.state !== "needs") continue;
    items.push({
      key: `${session.id}:needs:${report.at_ms}`,
      sessionId: session.id,
      terminal: true,
      requestId: null,
      ...(report.question ? { question: true as const } : {}),
      title: session.title,
      provider: session.provider,
      worktree: session.worktree,
      home: homeOf(session),
      kind: null,
      target: report.message,
      at: report.at_ms,
    });
  }
  return items.sort((a, b) => a.at - b.at);
}

/** The chats that finished and nobody has looked at since, the one that finished first on top. Pure. */
export function finishedItems(chats: ChatSession[]): AttentionItem[] {
  return chats
    .filter((chat) => chat.unseen && (chat.status === "done" || chat.status === "failed"))
    .map((chat) => ({
      key: `${chat.id}:finished:${chat.updated_at_ms}`,
      sessionId: chat.id,
      requestId: null,
      finished: chat.status === "failed" ? ("failed" as const) : ("done" as const),
      title: chat.title,
      provider: chat.provider,
      worktree: chat.worktree,
      home: homeOf(chat),
      kind: null,
      target: null,
      at: chat.updated_at_ms,
    }))
    .sort((a, b) => a.at - b.at);
}

/** The built-in providers, so a name shows before (or without) asking the daemon. */
const BUILTIN: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  opencode: "opencode",
  agy: "Antigravity",
};

/** A provider's display name; its id when nobody told us one. */
export function harnessName(provider: string, names: Record<string, string> = {}): string {
  return names[provider] ?? BUILTIN[provider] ?? provider;
}

/** True when the provider's name is known without asking the daemon. */
export function knowsHarness(provider: string, names: Record<string, string>): boolean {
  return provider in names || provider in BUILTIN;
}

const VERBS: Record<ToolKind, string> = {
  command: "run",
  edit: "edit",
  write: "write",
  read: "read",
  search: "search for",
  fetch: "fetch",
  other: "use",
};

/** Requests of Codex that their kind would play down. */
const VERBS_OF_TOOL: Record<string, string> = { Delete: "delete", Network: "let a command reach" };

/** "wants approval to run" or "asks", to go before the target; "needs you" when there is neither. */
export function wants(
  item: Pick<AttentionItem, "kind" | "requestId" | "question" | "finished" | "tool">,
): string {
  if (item.finished) return item.finished === "failed" ? "failed" : "finished";
  if (item.question) return "asks";
  if (item.requestId === null) return "needs you";
  const verb = VERBS_OF_TOOL[item.tool ?? ""] ?? VERBS[item.kind ?? "other"] ?? "use";
  return `wants approval to ${verb}`;
}

/** "now", "3m ago", "2h ago", "4d ago". */
export function ago(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Tests only. */
export function resetAttention(): void {
  useAttention.setState({ chats: [], sessions: [], names: {}, loaded: false });
}
