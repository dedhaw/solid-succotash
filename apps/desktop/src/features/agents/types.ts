/** Mirror of `crates/protocol/src/agents.rs`. */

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
}

export type SessionStatus = "running" | "finished" | "failed";

export interface Session {
  id: string;
  /** Provider id. */
  provider: string;
  /** Absolute path on the daemon's machine. */
  worktree: string;
  terminal_id: string;
  title: string;
  status: SessionStatus;
  /** Null while running, and when the process was killed. */
  exit_code: number | null;
  started_at_ms: number;
  /** Paths of the worktrees this agent created. */
  spawned?: string[];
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
}

/** Answer of both sign-in and sign-out: the terminal the provider's command runs in. */
export interface LoginStarted {
  terminal_id: string;
}
