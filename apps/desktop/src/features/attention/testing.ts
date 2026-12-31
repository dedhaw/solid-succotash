/** Test data for agents that wait for a person. Tests only. */
import type { ChatSession, PendingPermission } from "../agents/chat";
import type { AgentReport, Session } from "../agents/types";

export function pendingRequest(overrides: Partial<PendingPermission> = {}): PendingPermission {
  return {
    request_id: "r1",
    item_id: "i9",
    tool: "Bash",
    kind: "command",
    target: "npm install",
    at_ms: 1_000,
    ...overrides,
  };
}

export function chatSession(overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    id: "c1",
    provider: "codex",
    worktree: "/code/app-login",
    title: "Fix the login redirect",
    status: "working",
    running: true,
    model: null,
    cost_usd: null,
    pending: [],
    subagents: [],
    started_at_ms: 1,
    updated_at_ms: 1,
    seq: 1,
    ...overrides,
  };
}

/** A chat with one unanswered request. */
export function waitingChat(overrides: Partial<ChatSession> = {}): ChatSession {
  return chatSession({ status: "needs", pending: [pendingRequest()], ...overrides });
}

/** An agent in a terminal that last said this; one that said nothing without `report`. */
export function terminalAgent(
  report?: Partial<AgentReport>,
  overrides: Partial<Session> = {},
): Session {
  return {
    id: "s1",
    provider: "codex",
    worktree: "/code/app-login",
    terminal_id: "t1",
    title: "Fix the login redirect",
    status: "running",
    exit_code: null,
    started_at_ms: 1,
    ...(report
      ? { report: { state: "working", question: false, message: null, at_ms: 1, ...report } }
      : {}),
    ...overrides,
  };
}
