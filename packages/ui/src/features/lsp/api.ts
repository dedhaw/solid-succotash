/**
 * Client for the daemon's `/api/lsp` routes. The types mirror
 * `crates/protocol/src/lsp.rs`.
 */
import { api, wsUrl } from "../../lib/daemon";

/** One language server the daemon knows how to start. */
export interface ServerInfo {
  /** What it is asked for by: `rust`, `typescript`. */
  id: string;
  /** The program the machine has for it (`rust-analyzer`), or null for none. */
  program: string | null;
  /** A command that installs one. */
  install: string;
}

/** What could run for a worktree, and whether it may. */
export interface Servers {
  /** Id of the repository the worktree belongs to. */
  repo: string;
  /** True once the user said language servers may run in this repository. */
  approved: boolean;
  servers: ServerInfo[];
}

/** Rejects with `not_found` when `root` is not a worktree of a registered repository. */
export function getServers(root: string): Promise<Servers> {
  return api<Servers>("/api/lsp/servers", { query: { root } });
}

/** Records the user's answer for the repository `root` is a worktree of. */
export function setApproved(root: string, approved: boolean): Promise<Servers> {
  return api<Servers>("/api/lsp/approve", { method: "POST", body: { root, approved } });
}

/** URL of the WebSocket that starts a server and carries its messages, one per frame. */
export function serverSocketUrl(root: string, server: string): string {
  return wsUrl("/api/lsp/ws", { root, server });
}
