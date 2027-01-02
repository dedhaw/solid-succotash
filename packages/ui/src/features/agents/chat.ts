/**
 * Chat sessions: an agent run as a structured conversation instead of as a
 * program in a terminal. Wire types mirror the chat part of
 * `crates/protocol/src/agents.rs`; the contract is "Chat sessions" in
 * `docs/features/agents.md`.
 *
 * Typical use, for one chat tab:
 *
 *     const session = await startChat({ provider: "claude", worktree, prompt });
 *     const stop = watchChat(session.id, (transcript) => render(transcript));
 *     // transcript.session.status: "idle" | "working" | "needs" | "done" | "failed"
 *     // transcript.items: user, assistant, tool, subagent, permission, result, error, notice
 *     await answerPermission(session.id, requestId, "allow");
 *     // and never be asked the same again in this chat:
 *     await answerPermission(session.id, requestId, "allow", undefined, suggestion.id);
 *
 * and for anything that lists agents across worktrees: `watchChats`.
 */
import { api } from "../../lib/daemon";
import { type DaemonEvent, subscribe } from "../../lib/events";
import type { Provider } from "./types";

/** Topic of every chat event on the daemon's event stream. */
export const CHAT_TOPIC = "agent_chat";

/**
 * - `idle`: nothing asked yet, or the last turn was interrupted or stopped
 * - `working`: the agent is working on a turn
 * - `needs`: it waits for a person; `ChatSession.pending` and `questions` say for what
 * - `done`: the last turn finished and its answer is in the transcript
 * - `failed`: the last turn ended in an error, or the agent's process died
 */
export type ChatStatus = "idle" | "working" | "needs" | "done" | "failed";

/**
 * What a tool call does. `target` is the path (`read`, `edit`, `write`), the
 * command (`command`), the pattern or query (`search`) or the URL (`fetch`).
 * For `other` it is null: show the tool's name.
 */
export type ToolKind = "read" | "edit" | "write" | "command" | "search" | "fetch" | "other";

/**
 * `denied`: a person or a rule refused it and it did not run. `stopped`: it
 * was cut short while it ran (the turn was interrupted, the chat stopped or
 * the app restarted); not a failure. An older daemon says `failed` for those.
 */
export type ToolStatus = "running" | "done" | "failed" | "denied" | "stopped";

/** `cancelled`: the agent withdrew the request before anyone answered. */
export type PermissionStatus = "pending" | "allowed" | "denied" | "cancelled";

export type PermissionDecision = "allow" | "deny";

interface ItemBase {
  /** Unique within the session and stable: an item is updated in place. */
  id: string;
  at_ms: number;
}

/** A picture of a message, as the transcript names it. The file can be gone. */
export interface ChatImage {
  /** Absolute path on the daemon's machine (`readImage` in `./files`). */
  path: string;
  name: string;
  media_type: string;
  /** In pixels. */
  width: number;
  height: number;
}

/** A picture to send: a file the daemon kept, or one in the chat's worktree. */
export type ChatImageRef = Pick<ChatImage, "path"> & { name?: string };

export interface UserItem extends ItemBase {
  type: "user";
  /** Empty when the message is pictures alone. */
  text: string;
  /** Missing when it has none. */
  images?: ChatImage[];
  /** The queue id it was sent with (`sendChatMessage`). Missing: none. */
  queue_id?: string;
}

export interface AssistantItem extends ItemBase {
  type: "assistant";
  text: string;
  /** True while more text is still arriving. */
  streaming: boolean;
  /**
   * Id of the `subagent` item that said this. Null or missing: the agent
   * itself. Shown with that sub-agent, not in the conversation (`./subagent`).
   */
  subagent?: string | null;
}

export interface ToolItem extends ItemBase {
  type: "tool";
  /** The provider's own name for the tool, e.g. `Bash`. */
  tool: string;
  kind: ToolKind;
  /** Paths inside the worktree are relative to it. */
  target: string | null;
  /**
   * What the call is for, in the agent's own words ("Run the unit tests").
   * Null when it gave none; missing in a transcript saved by an older daemon.
   */
  description?: string | null;
  status: ToolStatus;
  /** Lines added and removed, for a finished `edit` or `write`. */
  added: number | null;
  removed: number | null;
  /** Id of the `subagent` item that made this call. Null: the agent itself. */
  subagent: string | null;
  /**
   * One line more about the call than `target` says: the lines a read asked
   * for ("lines 10-59"), where a search looks ("in src, *.ts"), or, for a
   * tool with no target, the gist of its input (a skill's name, a query). At
   * most 200 characters. Missing when there is none.
   */
  summary?: string | null;
  /**
   * What the call printed or answered, once it has ended: a command's
   * output, a search's hits, why a call failed. At most about 8 KiB: of a
   * longer one the start and the end, with a line between them like
   * `[… 120 lines not shown …]`. Missing when there is nothing to show (a
   * read's text and an edit's "updated" are not kept), and on an item so old
   * that the daemon has dropped its detail to make room.
   */
  output?: string | null;
  /** What a finished `edit` or `write` changed. Missing when it is not known. */
  diff?: DiffHunk[] | null;
  /** True when `diff` is not the whole change. */
  diff_truncated?: boolean;
  /**
   * True for a command left running in the background: it stays `running`
   * after the turn, until the command ends. Missing: false.
   */
  background?: boolean;
}

/**
 * One changed stretch of a file, as in a unified diff. A diff is cut to at
 * most 20 hunks, 200 lines and 16 KiB, and 400 characters a line; a
 * `truncated` flag beside the hunks says when it was.
 */
export interface DiffHunk {
  /** Line it starts at before the change, from 1. 0: not known, or a new file. */
  old_start: number;
  /** Line it starts at after the change. 0: not known. */
  new_start: number;
  /** Each line with its sign first: " " unchanged, "-" removed, "+" added. */
  lines: string[];
}

/**
 * What a permission request asks for, in full. Text is cut to fit
 * (`truncated`). A newer daemon may send a `type` not listed here.
 *
 * - `diff`: a change to a file. Its hunks' line numbers are 0: the agent
 *   names the text it replaces, not where it is.
 * - `content`: a file to be written whole (at most 8 KiB of it).
 * - `plan`: a plan the agent wants to carry out, in Markdown (24 KiB).
 * - `command`: a command `target` does not say all of, whole (16 KiB): it is
 *   too long for it, or has `notes`.
 * - `json`: anything else, the call's input as indented JSON (4 KiB).
 */
export type PermissionDetail = { notes?: PermissionNote[] } & (
  | { type: "diff"; path: string; hunks: DiffHunk[]; truncated?: boolean }
  | { type: "content"; path: string; text: string; truncated?: boolean }
  | { type: "plan"; text: string; truncated?: boolean }
  | { type: "command"; text: string; truncated?: boolean }
  | { type: "json"; text: string; truncated?: boolean }
);

/**
 * Something a request asks for that the rest of its `detail` does not show: a
 * sentence, or a field of the call as "`name`: value". Show it wherever the
 * request can be allowed.
 */
export interface PermissionNote {
  text: string;
  /** It makes the request allow more than it seems to. */
  warning?: boolean;
}

/**
 * A way to allow a request and not be asked again. It only ever covers this
 * chat: nothing in the user's settings files changes.
 */
export interface PermissionSuggestion {
  /** Pass to `answerPermission` as `suggestion`, with "allow". */
  id: string;
  /** For a button: "Always allow `npm test *` in this chat". */
  label: string;
}

export interface SubagentItem extends ItemBase {
  type: "subagent";
  /** The sub-agent's type as the provider names it, e.g. `Explore`. */
  name: string;
  description: string | null;
  /** The task as the agent wrote it. Missing in a transcript saved by an older daemon. */
  prompt?: string | null;
  status: ToolStatus;
  /** True when it runs in the background: the agent does not wait for it. Missing: false. */
  background?: boolean;
  /**
   * What it is doing now, in the provider's words ("Running List directory
   * contents"). The latest only, at most 200 characters; gone once it ended.
   */
  activity?: string;
  /** Tool calls made, tokens used and time run so far; final once it ended. */
  tool_uses?: number;
  tokens?: number;
  duration_ms?: number;
  /** Its final report to the agent, once it is done. At most 20,000 characters. */
  result?: string;
  /** Id of the `subagent` item that started this one. Missing: the agent itself did. */
  subagent?: string;
  /**
   * When the provider said that it began. Missing while it waits to, and on an
   * older daemon.
   */
  started_at_ms?: number;
}

export interface WorkflowPhase {
  index: number;
  title: string;
}

/**
 * One agent of a workflow. Texts are previews: one line, at most 240
 * characters. A number is missing until the provider has reported it.
 */
export interface WorkflowAgent {
  /** Unique in its workflow. */
  index: number;
  /** The provider's own id. With one, its transcript can be asked for. */
  id?: string;
  label: string | null;
  /** `index` of its phase. Missing: it belongs to none. */
  phase?: number;
  /** `waiting`: for a free place. `stopped`: cut short with the workflow. */
  status: "waiting" | "running" | "done" | "failed" | "stopped";
  model?: string;
  prompt?: string;
  /** While it runs: the tool it used last, and on what. */
  tool?: string;
  activity?: string;
  started_at_ms?: number;
  tool_uses?: number;
  tokens?: number;
  duration_ms?: number;
  /** How its answer begins, once it is done. */
  result?: string;
  error?: string;
}

/** A script of the agent's that runs many agents, in phases, in the background. */
export interface WorkflowItem extends ItemBase {
  type: "workflow";
  name: string;
  description: string | null;
  status: ToolStatus;
  started_at_ms?: number;
  /** Every phase the script names, also those not reached yet. */
  phases: WorkflowPhase[];
  /** Those started or asked for so far, at most 200: how many there will be is not known. */
  agents: WorkflowAgent[];
  /** How many are not in `agents`. */
  agents_omitted?: number;
  tool_uses?: number;
  tokens?: number;
  duration_ms?: number;
  error?: string;
}

export interface PermissionItem extends ItemBase {
  type: "permission";
  /** Pass to `answerPermission` while `status` is `pending`. */
  request_id: string;
  tool: string;
  kind: ToolKind;
  target: string | null;
  /** Ids of the `tool` items it is about, when the provider names them. See `isCallOf`. */
  calls?: string[];
  status: PermissionStatus;
  /** What the request is for, in the provider's own words. Missing when it gave none. */
  description?: string | null;
  /** What exactly is asked. Missing when `target` says all of it. */
  detail?: PermissionDetail | null;
  /** Ways to allow this and not be asked again in this chat. Missing when there are none. */
  suggestions?: PermissionSuggestion[];
}

/** The end of a turn. */
export interface ResultItem extends ItemBase {
  type: "result";
  ok: boolean;
  interrupted: boolean;
  error: string | null;
  duration_ms: number | null;
  /** What this turn alone cost, in US dollars. The session's `cost_usd` is the total. */
  cost_usd?: number;
  /** Tokens the agent wrote in this turn. */
  output_tokens?: number;
  /** Steps the agent took in this turn: about one per answer or round of tool calls. */
  num_turns?: number;
}

/** One choice of a question. */
export interface QuestionOption {
  label: string;
  description: string | null;
}

/** One question the agent asks the person. */
export interface ChatQuestion {
  /** The question in full. Also the key its answer is sent under. */
  question: string;
  /** A word or two for a tab or a chip. */
  header: string | null;
  /** The choices offered. A person may also answer in their own words. */
  options: QuestionOption[];
  /** True when more than one option may be chosen. */
  multi_select: boolean;
}

/** Cancelled: dismissed, or the turn or the agent ended before an answer. */
export type QuestionStatus = "pending" | "answered" | "cancelled";

/**
 * The agent asks the person to choose. Answer with `answerQuestion` while
 * `pending`: the agent's turn waits for it.
 */
export interface QuestionItem extends ItemBase {
  type: "question";
  /** Pass to `answerQuestion` while `status` is `pending`. */
  request_id: string;
  questions: ChatQuestion[];
  /** What was answered, by question text. Empty until `answered`. */
  answers: Record<string, string[]>;
  status: QuestionStatus;
}

/** The agent's process failed or died. */
export interface ErrorItem extends ItemBase {
  type: "error";
  message: string;
}

/**
 * Something the harness or one of its hooks says to the person: a hook's
 * message, a prompt a hook blocked, a compacted conversation. Plain text.
 */
export interface NoticeItem extends ItemBase {
  type: "notice";
  text: string;
  /** `warning`: something was stopped or went wrong. */
  level: "info" | "warning";
}

/**
 * A shell command the person ran from the chat (`!git status`): theirs, not a
 * call of the agent, which is told of it with the next user message. While it
 * runs the item comes again with more `output`.
 */
export interface ShellItem extends ItemBase {
  type: "shell";
  /** Without the `!`. */
  command: string;
  /** Absolute path of the folder it ran in. */
  cwd: string;
  /** True when that is the main worktree because the workspace had none of its own yet. */
  main_worktree?: boolean;
  /** `failed`: its exit code is not 0. `stopped`: by the person, or by the app closing. */
  status: ToolStatus;
  /** Missing while it runs and when it was stopped. */
  exit_code?: number;
  /** Output and error output, in the order they came. Cut like a tool call's `output`. */
  output?: string;
  duration_ms?: number;
}

export type ChatItem =
  | UserItem
  | AssistantItem
  | ToolItem
  | SubagentItem
  | WorkflowItem
  | PermissionItem
  | ResultItem
  | ErrorItem
  | NoticeItem
  | QuestionItem
  | ShellItem;

/** An unanswered question, as listed in `ChatSession.questions`. */
export interface PendingQuestion {
  request_id: string;
  /** The `question` item this is shown as. */
  item_id: string;
  questions: ChatQuestion[];
  at_ms: number;
}

/** What the agent is doing right now, beyond working. */
export interface ChatActivity {
  kind: "thinking" | "compacting";
  /** For `thinking`: about how many tokens of thought so far. Null until known. */
  tokens: number | null;
}

/** How full the agent's context window is, as the provider counts it. */
export interface ContextUsage {
  used_tokens: number;
  max_tokens: number;
  /** 0 to 100. */
  percent: number;
}

/** A usage limit that refused a chat's last turn. */
export interface LimitStop {
  /** When it starts over, as the provider said; null when it did not say. */
  resets_at_ms: number | null;
  /** When the daemon sends the agent a message to go on; null: it does not. */
  continues_at_ms: number | null;
}

/** One of the account's usage limits, as the provider last reported it. */
export interface RateLimit {
  /** The provider's name for the window, e.g. `five_hour`, `seven_day`. */
  window: string;
  /** How much of it is used, 0 to 1. */
  utilization: number | null;
  /** When it starts over, in milliseconds since the Unix epoch. */
  resets_at_ms: number | null;
  /** The provider's word, e.g. `allowed`, `allowed_warning`, `rejected`. */
  status: string;
}

export interface PendingPermission {
  request_id: string;
  /** The `permission` item this request is shown as. */
  item_id: string;
  tool: string;
  kind: ToolKind;
  target: string | null;
  at_ms: number;
  /** As on the `permission` item. */
  description?: string | null;
  detail?: PermissionDetail | null;
  suggestions?: PermissionSuggestion[];
}

export interface SubagentSummary {
  /** The `subagent` or `workflow` item of the transcript. */
  item_id: string;
  name: string;
  description: string | null;
  status: ToolStatus;
}

/**
 * How much the agent does without asking first. `auto`: it acts by itself and
 * the provider's own safety check stops what looks risky. `ask`: edits and
 * commands are asked about. `accept_edits`: file edits are made, also with
 * commands such as `mv` and `mkdir`, and the rest is asked about. `plan`: it
 * reads and plans, and changes nothing.
 */
export type ChatMode = "auto" | "ask" | "accept_edits" | "plan";

/** Every mode, in the order the mode switch goes through them. */
export const CHAT_MODES: readonly ChatMode[] = ["auto", "ask", "accept_edits", "plan"];

/** A chat starts in this mode. */
export const DEFAULT_CHAT_MODE: ChatMode = "auto";

const MODE_LABELS: Record<ChatMode, { name: string; does: string }> = {
  auto: { name: "Auto", does: "Works by itself; only risky actions are stopped" },
  ask: { name: "Ask", does: "Asks before edits and commands" },
  accept_edits: {
    name: "Accept edits",
    does: "Edits and moves files by itself; asks before most commands",
  },
  plan: { name: "Plan", does: "Reads and plans; changes nothing" },
};

export function chatModeName(mode: ChatMode): string {
  return MODE_LABELS[mode].name;
}

/** One line on what the agent does in a mode. */
export function chatModeDoes(mode: ChatMode): string {
  return MODE_LABELS[mode].does;
}

/** The modes chats of a provider can be in. */
export function chatModes(provider?: { chat_modes?: ChatMode[] }): readonly ChatMode[] {
  return provider?.chat_modes?.length ? provider.chat_modes : CHAT_MODES;
}

/** `mode`, or for a provider that does not have it the first it has. */
export function modeAmong(mode: ChatMode, modes: readonly ChatMode[]): ChatMode {
  return modes.includes(mode) ? mode : (modes[0] ?? DEFAULT_CHAT_MODE);
}

/** The mode after `mode` in the switch's order, around to the first. */
export function nextChatMode(mode: ChatMode, modes: readonly ChatMode[] = CHAT_MODES): ChatMode {
  return modes[(modes.indexOf(mode) + 1) % modes.length] ?? DEFAULT_CHAT_MODE;
}

export interface ChatSession {
  id: string;
  /** Provider id. */
  provider: string;
  /** Absolute path on the daemon's machine. */
  worktree: string;
  title: string;
  status: ChatStatus;
  /** True while the agent's process is alive and can take a message. */
  running: boolean;
  /** Null until the provider has said which model it uses. */
  model: string | null;
  /** The model that was asked for; null: the CLI's own default. Missing on an older daemon. */
  requested_model?: string | null;
  /** Cost so far in US dollars as the provider reports it; null if unknown. */
  cost_usd: number | null;
  /** Null for a provider without modes; missing on an older daemon. */
  mode?: ChatMode | null;
  /** Unanswered permission requests, oldest first. */
  pending: PendingPermission[];
  /** Every sub-agent started in this session, oldest first. */
  subagents: SubagentSummary[];
  started_at_ms: number;
  updated_at_ms: number;
  /** Number of this session's last event (`session`, `item` or `delta`). */
  seq: number;
  /** Paths of the worktrees this agent created. */
  spawned?: string[];
  /**
   * The worktree the chat belongs to: `worktree` at the start, then the
   * worktree its agent made for itself or was handed. Back to where it was
   * when that one is removed. Missing on an older daemon: `worktree` then.
   */
  home?: string;
  /** Started with `make_worktree` and has no worktree of its own yet. Missing on an older daemon. */
  awaiting_worktree?: boolean;
  /**
   * True for an ended chat (`running` false) that `sendChatMessage` starts
   * again: the agent runs anew on the same conversation and the transcript
   * goes on. False while it runs. Missing on an older daemon: read as false.
   */
  resumable?: boolean;
  /**
   * Questions the agent asked the person that are not answered yet, oldest
   * first. Like `pending`, one makes the status `needs`. Missing: none.
   */
  questions?: PendingQuestion[];
  /**
   * What the agent is doing right now, when it says more than "working".
   * Missing otherwise, and whenever no turn runs. A change of the token count
   * alone arrives about once a second.
   */
  activity?: ChatActivity;
  /**
   * Tokens the agent has written in the turn that is running, so far: the
   * provider's count of the answers that are complete, and a running count
   * of the one being written. Absent with no turn, and where it does not say.
   */
  turn_tokens?: number;
  /** How full the context window was when the last turn ended. Missing until then. */
  context?: ContextUsage;
  /** The account's usage limits, one entry a window. Missing until the agent reports them. */
  limits?: RateLimit[];
  /** A usage limit refused the last turn. Missing: none did, or a message was sent since. */
  limit_stop?: LimitStop;
  /**
   * How often one has stopped the chat since a person last wrote to it, also
   * when it went on by itself since. Missing: 0. Otherwise nothing that waits
   * in a queue is sent before the person says so.
   */
  limit_stops?: number;
  /**
   * The agent holds a message sent with a queue id while it works, and reads
   * it at its next step (`sendChatMessage`). Missing: it does not.
   */
  holds?: boolean;
  /** The chat goes on by itself when such a limit has reset. Missing: it does not. */
  continue_at_reset?: boolean;
  /**
   * The mode the agent says it is in, in the provider's word, when it is one
   * this app does not offer (`bypassPermissions`). `mode` is then out of date:
   * show this instead. Missing while the agent is in a mode the app knows.
   */
  other_mode?: string;
  /**
   * The person's own settings for the provider have the agent run commands and
   * change files without asking. The chat cannot change that.
   */
  never_asks?: boolean;
  /** The effort level that was asked for. Missing: the CLI's own default. */
  effort?: string;
  /** The effort level the agent says it works at. Missing until it has said so. */
  effort_in_use?: string;
  /** The provider can copy a conversation: `forkChat` works. Missing on an older daemon. */
  can_fork?: boolean;
  /**
   * The first `user` item the chat can be rewound to; every later one can be
   * too. Missing when there is none: nothing was said yet, or only things an
   * older daemon did not keep enough of.
   */
  rewindable_from?: string;
  /** The chat this one is a copy of. */
  forked_from?: ChatForkedFrom;
  /** It finished or failed and nobody has looked at it since (`markChatSeen`). Missing otherwise. */
  unseen?: boolean;
  /** The MCP servers of the running agent. Missing: it has none, or has ended. */
  mcp_servers?: McpServer[];
  /**
   * The daemon shut the idle agent down, or did not start it again when it
   * started itself: `running` is false and `resumable` true, but the chat did
   * not end. It is shown as the idle chat it is (`chatAlive`, housekeeping.ts)
   * and the next message starts its agent. Missing otherwise.
   */
  asleep?: boolean;
  /**
   * True while no turn runs but a sub-agent goes on, which `interruptChat`
   * ends. `status` is then still what the turn made it, and the chat takes a
   * message. Missing otherwise.
   */
  still_working?: boolean;
  /**
   * The agent has a command running that waits for a pull request's checks,
   * or merges one, or it monitors one (`/monitor-pr`); also after the turn, for a command in the background.
   * Missing otherwise, and on an older daemon.
   */
  pull_step?: PullStep;
}

/** What a chat's agent is doing about a pull request right now. */
export interface PullStep {
  /** `monitoring`: it was asked to with `/monitor-pr`. A newer daemon may send others. */
  kind: "checks" | "merging" | "monitoring";
  /** The pull request's number, when it is known. */
  number?: number;
  /** How its checks stand, while it is monitored and once the daemon has read them. */
  checks?: PullStepChecks;
}

/** The checks of a monitored pull request, counted. */
export interface PullStepChecks {
  total: number;
  /** Not finished yet. */
  pending: number;
  failed: number;
}

/** Where a chat was copied from. The source may be gone since. */
export interface ChatForkedFrom {
  id: string;
  /** The source's title when the copy was made. */
  title: string;
  /** The copy ends before one of the source's messages. */
  rewound: boolean;
}

export interface ChatTranscript {
  session: ChatSession;
  items: ChatItem[];
}

export interface StartChat {
  provider: string;
  worktree: string;
  /** First message. Omit to start the agent idle. */
  prompt?: string;
  title?: string;
  /** Defaults to `auto`. */
  mode?: ChatMode;
  /**
   * True for a chat started in a workspace that has no worktree yet (a
   * draft): `worktree` is the repository's main worktree, and the daemon asks
   * the agent, with its first message, to create a worktree for the work and
   * do it there. That request is not in the transcript.
   */
  make_worktree?: boolean;
  /** A model id of the provider. Omit for the CLI's own default. */
  model?: string;
  /** Pictures of the first message; with none of its words, they are the message. */
  images?: ChatImageRef[];
  /** One of the model's `effort_levels`. Omit for the CLI's own default. */
  effort?: string;
}

/** Payload of the `item` event: an item was added or replaced. */
export interface ChatItemEvent {
  session_id: string;
  seq: number;
  item: ChatItem;
}

/** Payload of the `delta` event: append `text` to an assistant item. */
export interface ChatDeltaEvent {
  session_id: string;
  seq: number;
  item_id: string;
  text: string;
}

/**
 * True when the provider can run as a chat (`startChat`). Otherwise start it
 * in a terminal with `startSession` from `./api`.
 */
export function providerSupportsChat(provider: Provider): boolean {
  return provider.chat === true;
}

const BASE = "/api/agents/chats";
const chatPath = (id: string) => `${BASE}/${encodeURIComponent(id)}`;

/** Every chat session on the daemon, oldest first. */
export async function fetchChats(): Promise<ChatSession[]> {
  const sessions = await api<unknown>(BASE);
  // An older daemon or a proxy's error page counts as no chats.
  return Array.isArray(sessions) ? (sessions as ChatSession[]) : [];
}

/** Starts a provider as a chat in a worktree. Rejects if it cannot chat. */
export function startChat(request: StartChat): Promise<ChatSession> {
  return api<ChatSession>(BASE, { method: "POST", body: request });
}

/**
 * A worktree was created for this chat's work by someone other than its
 * agent (the user named a draft workspace). The chat belongs in that
 * worktree's workspace from now on (`spawned` gains the path) and its agent
 * is told, with its next message, to work there. Returns the session.
 */
export function adoptWorktree(id: string, path: string): Promise<ChatSession> {
  return api<ChatSession>(`${chatPath(id)}/worktrees`, { method: "POST", body: { path } });
}

/** A session and its transcript so far. */
export function fetchChat(id: string): Promise<ChatTranscript> {
  return api<ChatTranscript>(chatPath(id));
}

/** A slash command the provider's CLI takes as a message: `/name arguments`. */
export interface ChatCommand {
  /** Without the slash, e.g. `compact`. */
  name: string;
  /** One line on what it does; empty when the CLI gives none. */
  description: string;
  /** What to type after the name, e.g. `<model>`. Null when it takes nothing. */
  argument_hint: string | null;
  /** Other names it answers to, without the slash. */
  aliases: string[];
}

/**
 * The slash commands a chat of `provider` takes in `worktree`, as its CLI
 * last listed them. Empty until a chat of that provider has run since the
 * daemon started, on a daemon older than slash commands, and for a provider
 * that lists none.
 */
export async function fetchChatCommands(
  provider: string,
  worktree: string,
): Promise<ChatCommand[]> {
  const query = new URLSearchParams({ provider, worktree });
  const commands = await api<unknown>(`/api/agents/commands?${query}`);
  return Array.isArray(commands) ? (commands as ChatCommand[]) : [];
}

/**
 * Sends a user message, which starts a turn. In an ended chat that is
 * `resumable` the daemon first starts the agent again on the same
 * conversation: a `session` event (`running` true, `working`) comes before
 * the message's own item. Rejects (`invalid`) while a turn is running, and in
 * an ended chat that is not `resumable` ("this chat has ended..."), and for a
 * picture the agent cannot be sent; `not_found` for one that is gone.
 * `text` may be empty when there are `images`.
 *
 * `queueId`: a UUID of the caller's for a message that waits in its queue.
 * The same id never makes two messages: sent again, the answer is what became
 * of the first. In a chat that `holds`, a message with one is taken while a
 * turn runs too: the agent holds it and reads it at its next step. The answer
 * is then null, and the message's item (with `queue_id`) comes when the agent
 * reads it. Until then `withdrawChatMessage` takes it back.
 */
export function sendChatMessage(
  id: string,
  text: string,
  images: readonly ChatImageRef[] = [],
  queueId?: string,
): Promise<UserItem | null> {
  return api<UserItem | null>(`${chatPath(id)}/messages`, {
    method: "POST",
    body: {
      text,
      ...(images.length > 0 ? { images } : {}),
      ...(queueId ? { queue_id: queueId } : {}),
    },
  });
}

/**
 * Takes back a message the agent holds for its next step. Rejects when it
 * does not hold it: with `invalid` once the agent has read it, else
 * `not_found`.
 */
export function withdrawChatMessage(id: string, queueId: string): Promise<void> {
  return api<void>(`${chatPath(id)}/queue/${encodeURIComponent(queueId)}`, { method: "DELETE" });
}

/**
 * Runs a shell command (without its `!`) for the person in the chat's
 * worktree, also while the agent works or has ended. Answers with its item,
 * `running`; the rest comes as `item` events. Rejects (`invalid`) while
 * another one runs in this chat, and with `not_found` on an older daemon.
 */
export function runShell(id: string, command: string): Promise<ShellItem> {
  return api<ShellItem>(`${chatPath(id)}/shell`, { method: "POST", body: { command } });
}

/** What one agent of a workflow said and did, as far as the provider's files tell. */
export interface WorkflowTranscript {
  /** With ids of their own, and `at_ms` 0: not known. */
  items: ChatItem[];
  /** What came before `items` was left out. */
  truncated?: boolean;
  /** Why there is nothing. */
  missing?: "not_recorded" | "no_file" | "not_understood";
}

/** Asks for it. Nothing is published when it grows: ask again. */
export function fetchWorkflowAgent(
  id: string,
  itemId: string,
  index: number,
): Promise<WorkflowTranscript> {
  const item = encodeURIComponent(itemId);
  return api<WorkflowTranscript>(`${chatPath(id)}/workflows/${item}/agents/${index}`);
}

/** Ends a shell command and all it started. No-op when it is over. */
export function stopShell(id: string, itemId: string): Promise<void> {
  return api<void>(`${chatPath(id)}/shell/${encodeURIComponent(itemId)}/stop`, { method: "POST" });
}

/** Stops the current turn; the session stays usable. No-op when idle. */
export function interruptChat(id: string): Promise<void> {
  return api<void>(`${chatPath(id)}/interrupt`, { method: "POST" });
}

/**
 * Changes how much the agent does without asking, from its next action on.
 * Works in the middle of a turn. In an ended chat that is `resumable` nothing
 * is started: the mode is kept for when a message starts it again. Rejects
 * (`invalid`) in an ended chat that is not `resumable`.
 */
export function setChatMode(id: string, mode: ChatMode): Promise<ChatSession> {
  return api<ChatSession>(`${chatPath(id)}/mode`, { method: "POST", body: { mode } });
}

/**
 * Changes the model of a chat; null goes back to the CLI's own default. Works
 * in the middle of a turn, which goes on. In an
 * ended chat that is `resumable` nothing is started: the model is kept for
 * when a message starts it again. Rejects (`invalid`) in an ended chat that
 * is not `resumable`.
 */
export function setChatModel(id: string, model: string | null): Promise<ChatSession> {
  return api<ChatSession>(`${chatPath(id)}/model`, { method: "POST", body: { model } });
}

/**
 * Changes how hard the agent of a chat thinks, from its next step on; null
 * goes back to the CLI's own default. Works in the middle of a turn, and in
 * an ended chat as `setChatModel` does. Rejects (`invalid`) for a level the
 * chat's model does not have.
 */
export function setChatEffort(id: string, effort: string | null): Promise<ChatSession> {
  return api<ChatSession>(`${chatPath(id)}/effort`, { method: "POST", body: { effort } });
}

/** An MCP server of a chat: how it is, and nothing of how it is set up. */
export interface McpServer {
  name: string;
  /**
   * `connected`, `connecting`, `failed`, `needs_sign_in` or `off`; any other
   * word is the provider's own.
   */
  status: string;
  /** Where it is set up, in the provider's word (`project`, `user`). */
  scope?: string;
  /** Missing unless it is connected. */
  tools?: number;
  /** Why it failed. */
  error?: string;
}

/**
 * Has the running agent look at its MCP servers again, after connecting to
 * `reconnect` again if one is named. What it finds comes as a `session` event.
 */
export function refreshMcp(id: string, reconnect?: string): Promise<ChatSession> {
  const body = reconnect === undefined ? {} : { reconnect };
  return api<ChatSession>(`${chatPath(id)}/mcp`, { method: "POST", body });
}

/**
 * Whether the chat goes on by itself when a usage limit that stopped it has
 * reset. Holds for one that has stopped it now, too.
 */
export function continueAtReset(id: string, on: boolean): Promise<ChatSession> {
  return api<ChatSession>(`${chatPath(id)}/continue-at-reset`, { method: "POST", body: { on } });
}

/** Gives the chat another title: one line, at most 120 characters, not empty. */
export function renameChat(id: string, title: string): Promise<ChatSession> {
  return api<ChatSession>(`${chatPath(id)}/title`, { method: "POST", body: { title } });
}

/**
 * Makes a new chat that is a copy of this one: the whole of it, or with
 * `beforeItem` (a `user` item) what came before that message. This one stays
 * as it is, and so do the files of the worktree. The copy's agent starts with
 * its first message.
 */
export function forkChat(id: string, beforeItem?: string): Promise<ChatSession> {
  return api<ChatSession>(`${chatPath(id)}/fork`, {
    method: "POST",
    body: beforeItem === undefined ? {} : { before_item: beforeItem },
  });
}

/** Ends the agent's process. The session and its transcript stay listed. */
export function stopChat(id: string): Promise<void> {
  return api<void>(`${chatPath(id)}/stop`, { method: "POST" });
}

/** A person has looked at how the chat finished: it is not `unseen` any more, in any window. */
export function markChatSeen(id: string): Promise<void> {
  return api<void>(`${chatPath(id)}/seen`, { method: "POST" });
}

/** Stops the session if needed and removes it from the daemon. */
export function removeChat(id: string): Promise<void> {
  return api<void>(chatPath(id), { method: "DELETE" });
}

/**
 * Answers a pending permission request. Rejects with `not_found` if it was
 * already answered (in another window, say) or withdrawn.
 *
 * `message`: with "deny", told to the agent as the reason. `suggestion`: with
 * "allow", the `id` of one of the request's `suggestions`, to also not be
 * asked the same again in this chat; rejects with `invalid` if the request
 * has no such suggestion.
 */
export function answerPermission(
  id: string,
  requestId: string,
  decision: PermissionDecision,
  message?: string,
  suggestion?: string,
): Promise<void> {
  return api<void>(`${chatPath(id)}/permissions/${encodeURIComponent(requestId)}`, {
    method: "POST",
    body: {
      decision,
      ...(message ? { message } : {}),
      ...(suggestion ? { suggestion } : {}),
    },
  });
}

/**
 * All that a pending request asks for, for one whose `detail` is `truncated`.
 * Rejects with `not_found` when it no longer waits, and with `invalid` when
 * there is too much to show.
 */
export function wholeRequest(id: string, requestId: string): Promise<PermissionDetail> {
  return api<PermissionDetail>(`${chatPath(id)}/permissions/${encodeURIComponent(requestId)}`);
}

/**
 * Answers a pending question of the agent. `answers`: for every question of
 * the request, by its text, the label chosen (or the person's own words), or
 * a list of them where `multi_select` allows several. Rejects with `invalid`
 * if a question has no answer or too many, with `not_found` once answered.
 */
export function answerQuestion(
  id: string,
  requestId: string,
  answers: Record<string, string | string[]>,
): Promise<void> {
  return api<void>(`${chatPath(id)}/questions/${encodeURIComponent(requestId)}`, {
    method: "POST",
    body: { answers },
  });
}

/** Leaves a pending question unanswered: the agent is told so and goes on without it. */
export function dismissQuestion(id: string, requestId: string): Promise<void> {
  return api<void>(`${chatPath(id)}/questions/${encodeURIComponent(requestId)}`, {
    method: "POST",
    body: { dismiss: true },
  });
}

/** The session an event belongs to and its number, or null if it has neither. */
function eventPosition(event: DaemonEvent): { id: string; seq: number } | null {
  if (event.topic !== CHAT_TOPIC) return null;
  const payload = event.payload as { id?: unknown; session_id?: unknown; seq?: unknown } | null;
  const id = event.kind === "session" ? payload?.id : payload?.session_id;
  return typeof id === "string" && typeof payload?.seq === "number"
    ? { id, seq: payload.seq }
    : null;
}

/**
 * Applies one daemon event to a transcript and returns the result; the same
 * object when the event changes nothing (another session, another topic, or
 * an event the transcript already includes). Pure: nothing is mutated.
 */
export function applyChatEvent(transcript: ChatTranscript, event: DaemonEvent): ChatTranscript {
  const position = eventPosition(event);
  const { session, items } = transcript;
  if (!position || position.id !== session.id || position.seq <= session.seq) return transcript;
  const at = { ...session, seq: position.seq };
  switch (event.kind) {
    case "session":
      return { session: event.payload as ChatSession, items };
    case "item": {
      const { item } = event.payload as ChatItemEvent;
      const index = items.findIndex((existing) => existing.id === item.id);
      // A new message from the user starts a turn. The daemon says so with
      // the `session` event that follows; until it comes the chat must not
      // look idle, or a queued message would be sent into the turn.
      const started = index < 0 && item.type === "user";
      return {
        session: started ? { ...at, status: "working" } : at,
        items: index < 0 ? [...items, item] : items.map((old, i) => (i === index ? item : old)),
      };
    }
    case "delta": {
      const delta = event.payload as ChatDeltaEvent;
      return {
        session: at,
        items: items.map((item) =>
          item.id === delta.item_id && item.type === "assistant"
            ? { ...item, text: item.text + delta.text }
            : item,
        ),
      };
    }
    default:
      // A kind only a newer daemon has. It was not missed: without counting
      // it, the next event would look like a gap.
      return { session: at, items };
  }
}

/**
 * Applies one daemon event to a list of sessions (as from `fetchChats`) and
 * returns the result; the same array when nothing changes. Pure.
 */
export function applyChatListEvent(sessions: ChatSession[], event: DaemonEvent): ChatSession[] {
  if (event.topic !== CHAT_TOPIC) return sessions;
  if (event.kind === "removed") {
    const { id } = event.payload as { id: string };
    return sessions.some((session) => session.id === id)
      ? sessions.filter((session) => session.id !== id)
      : sessions;
  }
  if (event.kind !== "session") return sessions;
  const next = event.payload as ChatSession;
  const known = sessions.find((session) => session.id === next.id);
  if (!known) return [...sessions, next];
  if (next.seq <= known.seq) return sessions;
  return sessions.map((session) => (session === known ? next : session));
}

/** How long to wait before fetching a transcript again after a failed fetch. */
const RETRY_FIRST_MS = 500;
const RETRY_MAX_MS = 15_000;
/** The most events kept while a fetch is under way. Past it the oldest go. */
const MAX_WAITING = 2000;

/**
 * Keeps one chat's transcript current: calls `onChange` with the transcript
 * now and after every change, and with `null` once the session is removed.
 * Refetches when the event stream reconnects or an event was missed.
 * `onError` gets a failed fetch (a `DaemonError` with code `not_found` if the
 * session does not exist). A fetch that fails for another reason is tried
 * again, after 0.5s, 1s, 2s and so on up to every 15s, until it works or
 * something newer takes its place. Returns a function that stops watching.
 */
export function watchChat(
  id: string,
  onChange: (transcript: ChatTranscript | null) => void,
  onError?: (error: unknown) => void,
): () => void {
  let current: ChatTranscript | null = null;
  // Events that arrive while a fetch is under way, applied on top of it.
  let waiting: DaemonEvent[] = [];
  let load = 0;
  let closed = false;
  // The session was removed: its events mean nothing until a new fetch.
  let gone = false;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const fetchNow = (mine: number, delay: number) => {
    fetchChat(id).then(
      (snapshot) => {
        if (closed || mine !== load) return;
        const queued = waiting;
        waiting = [];
        let next: ChatTranscript = snapshot;
        for (const event of queued) {
          const seq = eventPosition(event)?.seq ?? 0;
          // Events were lost while it loaded (or dropped here): start over.
          if (seq > next.session.seq + 1) return refetch();
          next = applyChatEvent(next, event);
        }
        current = next;
        onChange(next);
      },
      (error: unknown) => {
        if (closed || mine !== load) return;
        onError?.(error);
        // The daemon does not have it: asking again will not change that.
        if ((error as { code?: unknown } | null)?.code === "not_found") return;
        retry = setTimeout(() => {
          retry = null;
          if (!closed && mine === load) fetchNow(mine, Math.min(delay * 2, RETRY_MAX_MS));
        }, delay);
      },
    );
  };

  const cancelRetry = () => {
    if (retry !== null) clearTimeout(retry);
    retry = null;
  };

  const refetch = () => {
    load += 1;
    current = null;
    waiting = [];
    gone = false;
    cancelRetry();
    fetchNow(load, RETRY_FIRST_MS);
  };

  const unsubscribe = subscribe((event) => {
    if (closed) return;
    if (event.topic === "connection" && (event.kind === "open" || event.kind === "lagged"))
      return refetch();
    if (event.topic !== CHAT_TOPIC) return;
    if (event.kind === "removed") {
      if ((event.payload as { id?: string }).id !== id) return;
      load += 1;
      current = null;
      waiting = [];
      gone = true;
      cancelRetry();
      onChange(null);
      return;
    }
    const position = eventPosition(event);
    if (!position || position.id !== id || gone) return;
    if (!current) {
      waiting.push(event);
      // The oldest are dropped; the gap they leave is seen when the fetch lands.
      if (waiting.length > MAX_WAITING) waiting.splice(0, waiting.length - MAX_WAITING);
      return;
    }
    // A gap means events were lost on the way (a slow connection can drop
    // some): the transcript is whole again after a refetch.
    if (position.seq > current.session.seq + 1) return refetch();
    const next = applyChatEvent(current, event);
    if (next !== current) {
      current = next;
      onChange(next);
    }
  });
  refetch();

  return () => {
    closed = true;
    cancelRetry();
    unsubscribe();
  };
}

interface ChatsWatcher {
  onChange: (sessions: ChatSession[]) => void;
  onError?: (error: unknown) => void;
}

// One list for the whole window, however many features watch it: one request
// and one pass over the events, and every watcher sees the same list.
const watchers = new Set<ChatsWatcher>();
let watched: ChatSession[] | null = null;
let stopWatching: (() => void) | null = null;
let reloadWatched: ((force: boolean) => void) | null = null;
let forgetWatched: ((id: string) => void) | null = null;

/** How long after a failed request for the list the next one goes: doubled each time, to a limit. */
const LIST_RETRY_MS = 1000;
const LIST_RETRY_MAX_MS = 30_000;

function startWatching(): () => void {
  let waiting: DaemonEvent[] = [];
  let load = 0;
  let loading = false;
  let closed = false;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const tell = (sessions: ChatSession[]) => {
    watched = sessions;
    for (const watcher of [...watchers]) watcher.onChange(sessions);
  };
  forgetWatched = (id) => {
    if (watched?.some((session) => session.id === id)) {
      watched = watched.filter((session) => session.id !== id);
    }
  };

  /**
   * Asks for the list. The list there was stays, and events go on being
   * applied to it, until the answer comes: a request that fails (a daemon
   * still starting) must not leave the window deaf. `drop` forgets it first:
   * it was another daemon's.
   */
  const refetch = (drop = false) => {
    load += 1;
    const mine = load;
    if (drop) watched = null;
    if (retry !== null) clearTimeout(retry);
    retry = null;
    waiting = [];
    loading = true;
    fetchChats().then(
      (sessions) => {
        if (closed || mine !== load) return;
        loading = false;
        failures = 0;
        const next = waiting.reduce(applyChatListEvent, sessions);
        waiting = [];
        tell(next);
      },
      (error: unknown) => {
        if (closed || mine !== load) return;
        loading = false;
        waiting = [];
        for (const watcher of [...watchers]) watcher.onError?.(error);
        // A daemon without chats (404) will not have them later either.
        if ((error as { status?: unknown } | null)?.status === 404) return;
        const wait = Math.min(LIST_RETRY_MS * 2 ** failures, LIST_RETRY_MAX_MS);
        failures += 1;
        retry = setTimeout(() => {
          retry = null;
          if (!closed && mine === load) refetch();
        }, wait);
      },
    );
  };
  // A watcher that joins after a failed request asks again.
  reloadWatched = (force) => {
    if (force) refetch(true);
    else if (!loading && !watched) refetch();
  };

  const unsubscribe = subscribe((event) => {
    if (closed) return;
    if (event.topic === "connection" && (event.kind === "open" || event.kind === "lagged"))
      return refetch();
    if (event.topic !== CHAT_TOPIC) return;
    // The answer under way is from before this event: it is applied to that too.
    if (loading) waiting.push(event);
    if (!watched) return;
    const next = applyChatListEvent(watched, event);
    if (next !== watched) tell(next);
  });
  refetch();

  return () => {
    closed = true;
    watched = null;
    reloadWatched = null;
    forgetWatched = null;
    if (retry !== null) clearTimeout(retry);
    unsubscribe();
  };
}

/**
 * Drops the list and asks for it again: the window now talks to another
 * daemon, and nothing that joins meanwhile is handed the old one's chats.
 */
export function reloadChats(): void {
  reloadWatched?.(true);
}

/**
 * The window's list of chats as far as it is known, or null: for code that
 * runs once and has no watcher of its own. Fed while anything watches (the
 * bell does for as long as a workspace window is open).
 */
export function knownChats(): ChatSession[] | null {
  return watched;
}

/**
 * A chat's own route said the daemon no longer has it: it leaves the list
 * too, so the next event does not hand it back to whoever dropped it. The
 * watchers are not told: the caller already knows.
 */
export function forgetChat(id: string): void {
  forgetWatched?.(id);
}

/**
 * Keeps the list of chat sessions current (status, pending permission
 * requests, sub-agents) without their transcripts: calls `onChange` with the
 * list as soon as it is known and after every change. Returns a function that
 * stops watching. All watchers share one request and one list.
 */
export function watchChats(
  onChange: (sessions: ChatSession[]) => void,
  onError?: (error: unknown) => void,
): () => void {
  const watcher: ChatsWatcher = { onChange, onError };
  watchers.add(watcher);
  if (!stopWatching) stopWatching = startWatching();
  else if (watched) {
    // Already known: not during the call, as a first request never is.
    queueMicrotask(() => {
      if (watchers.has(watcher) && watched) onChange(watched);
    });
  } else reloadWatched?.(false);

  return () => {
    if (!watchers.delete(watcher) || watchers.size > 0) return;
    stopWatching?.();
    stopWatching = null;
  };
}
