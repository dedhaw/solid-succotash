/** Mirror of `crates/protocol/src/agents.rs`. */

import type { ChatMode } from "./chat";

export type AuthStatus = "signed_in" | "signed_out" | "unknown";

export interface Provider {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  auth: AuthStatus;
  /** True when the daemon can start this provider's own sign-in flow. */
  can_login: boolean;
  /** True when the daemon can start this provider's own sign-out command. */
  can_logout: boolean;
  /** False for providers the user defined in `agents/providers.toml`. */
  builtin: boolean;
  /** True when it can run as a chat. Missing: an older daemon, which cannot. */
  chat?: boolean;
  /** True when a chat message to it can carry pictures. Missing: an older daemon, which cannot. */
  images?: boolean;
  /** False: its chats have no mode. Missing: an older daemon, where every chat has one. */
  modes?: boolean;
  /** The modes its chats can be in. Missing: an older daemon, where those with one have all. */
  chat_modes?: ChatMode[];
  /** The person's own settings for the CLI have it act without asking. */
  never_asks?: boolean;
}

/** What an agent in a terminal says it is doing. Nothing here is guessed from its screen. */
export interface AgentReport {
  state: "working" | "needs" | "done" | "idle" | "failed";
  /** It waits for the answer to a question rather than for a permission. */
  question: boolean;
  /** What it waits for, in its own words, when it gives any. */
  message: string | null;
  /** Since when, ms since the epoch (the daemon's clock). */
  at_ms: number;
}

export type SessionStatus = "running" | "finished" | "failed";

export interface Session {
  id: string;
  /** Provider id. */
  provider: string;
  /** Absolute path on the daemon's machine: where it was started. It never changes. */
  worktree: string;
  /**
   * The worktree the agent belongs to: `worktree` at the start, then the
   * worktree it made for itself. Back to `worktree` when that one is removed.
   * Missing on an older daemon: `worktree` then.
   */
  home?: string;
  terminal_id: string;
  title: string;
  status: SessionStatus;
  /** Null while running, and when the process was killed. */
  exit_code: number | null;
  started_at_ms: number;
  /** The effort level it was started with. Missing: the CLI's own default. */
  effort?: string;
  /** Paths of the worktrees this agent created. */
  spawned?: string[];
  /** The model it was started with; null or missing (an older daemon): the CLI's own default. */
  model?: string | null;
  /** The last thing the agent said about itself. Missing: nothing, or it has ended. */
  report?: AgentReport;
}

/**
 * How a terminal agent is doing: what it says itself while it runs, "working"
 * when it says nothing (its CLI does not report), and how it ended after that.
 */
export function sessionState(session: Pick<Session, "status" | "report">): AgentReport["state"] {
  if (session.status === "running") return session.report?.state ?? "working";
  return session.status === "failed" ? "failed" : "done";
}

/** One model a provider's CLI lists. */
export interface AgentModel {
  /** What goes after the CLI's model flag, as it is. */
  id: string;
  name: string;
  description: string | null;
  /** The effort levels it has, least first. Missing: none, or an older daemon. */
  effort_levels?: string[];
  /** The CLI says that it takes no pictures. Missing: it does, or nobody knows. */
  text_only?: boolean;
  /**
   * False: the model menu leaves it out, until it is added under Settings >
   * Accounts. Missing: it is in the menu (and an older daemon shows them all).
   */
  shown?: boolean;
}

/**
 * The models of a section that the model menu and `/model` list: those the
 * daemon marks as shown, and the one in use (`current`) whatever it says.
 */
export function menuModels(section: ProviderModels, current: string | null): AgentModel[] {
  return section.models.filter((model) => model.shown !== false || model.id === current);
}

/**
 * One entry of `GET /api/agents/models`: a provider that is installed and not
 * signed out, with the models its CLI lists. A section of the model menu.
 */
export interface ProviderModels {
  /** Provider id. */
  provider: string;
  name: string;
  /** Same as the provider's `chat`. */
  chat: boolean;
  /** Name of the model the CLI's default is, when known. */
  default_label: string | null;
  /** Empty when the CLI gave no list. */
  models: AgentModel[];
  /** The effort levels of the CLI's default model. Missing: none known. */
  default_effort_levels?: string[];
}

/** One entry of `GET /api/agents/spawned`: a worktree an agent created. */
export interface SpawnedWorktree {
  path: string;
  /** Provider id of the agent that created it. */
  provider: string;
  kind: "terminal" | "chat";
  at_ms: number;
}

export interface StartSession {
  provider: string;
  worktree: string;
  prompt?: string;
  title?: string;
  /** Omit for the CLI's own default. */
  model?: string;
  /** One of the model's `effort_levels`. Omit for the CLI's own default. */
  effort?: string;
}

/** Answer of both sign-in and sign-out: the terminal the provider's command runs in. */
export interface LoginStarted {
  terminal_id: string;
}
