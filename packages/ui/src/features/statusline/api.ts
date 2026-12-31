/**
 * Client for `/api/statusline`: the user's own Claude Code status line for a
 * worktree, as text and as parsed pieces to draw as pills. The types mirror
 * `crates/protocol/src/statusline.rs`; `docs/features/statusline.md` has the
 * contract, the splitting rule and when to refetch.
 */
import { api } from "../../lib/daemon";

/** A model as Claude Code describes it to a status line. */
export interface Model {
  /** Such as `claude-opus-5-5`. */
  id?: string;
  /** Such as `Opus`. */
  display_name?: string;
}

/** What the client knows about the session. All of it is optional. */
export interface StatusLineContext {
  session_id?: string;
  model?: Model;
  /** Width to tell the command it has (`COLUMNS`). Defaults to 120. */
  columns?: number;
  /**
   * More of Claude Code's status line input (`cost`, `context_window`,
   * `rate_limits`, ...), merged into the JSON the command reads. It cannot
   * change which directory or command runs.
   */
  extra?: Record<string, unknown>;
}

export interface StatusLineRequest extends StatusLineContext {
  /** Absolute path of a worktree of a registered repository. */
  worktree: string;
}

/** Which settings file named the command that ran. */
export type Source = "managed" | "local" | "project" | "user";

/** Why there is nothing, or less than expected, to show. */
export type Reason = "not_configured" | "disabled" | "untrusted" | "timed_out" | "failed" | "empty";

/** A run of text in one style. Fields that are off are absent. */
export interface Span {
  text: string;
  /** A terminal colour name (`red`, `bright-black`, ...) or `#rrggbb`. */
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  /** Foreground and background are swapped. */
  inverse?: boolean;
  /** An `http(s)` hyperlink from the script's output. Do not open it unasked. */
  link?: string;
}

/** A piece of a line between separators. */
export interface Segment {
  text: string;
  spans: Span[];
}

export interface Line {
  /** The line without escape sequences, trimmed. */
  text: string;
  /** The whole line as styled runs, separators included. */
  spans: Span[];
  /** The line cut at separators; one segment when it has none. */
  segments: Segment[];
}

export interface StatusLine {
  /** Null when the command ran, succeeded and printed something. */
  reason: Reason | null;
  /** `reason` in words, for a tooltip. */
  message: string | null;
  /** Null when nothing ran. */
  source: Source | null;
  /** The output with escape sequences removed. */
  text: string;
  /** The output untouched, escape sequences included. */
  raw: string;
  /** One entry per non-blank line. */
  lines: Line[];
  /** The command printed more than the daemon keeps. */
  truncated: boolean;
  /** How often, in seconds, the user's settings ask for a re-run; null when unset. */
  refresh_interval: number | null;
}

/**
 * Runs the status line command the user's Claude Code settings name, in
 * `worktree`, and returns what it printed. Resolves (with `reason` set) when
 * there is no status line, the repository is not trusted, or the command is
 * slow or fails; rejects with a `DaemonError` only when `worktree` is not a
 * worktree of a registered repository or the daemon cannot be reached.
 */
export function fetchStatusLine(
  worktree: string,
  context: StatusLineContext = {},
  signal?: AbortSignal,
): Promise<StatusLine> {
  const body: StatusLineRequest = { ...context, worktree };
  return api<StatusLine>("/api/statusline", { method: "POST", body, signal });
}

/** One pill of the status line. */
export interface Pill {
  text: string;
  spans: Span[];
}

/**
 * The pills to draw. By default one per line of output, which is how the
 * design shows them ("● ox", "Fable 5.2 │ ━━━━────── 42% │ $3.20",
 * "Usage ━━──────── 18%"). With `split`, lines are also cut at their
 * separators, giving "Fable 5.2", "━━━━────── 42%" and "$3.20".
 */
export function pills(status: Pick<StatusLine, "lines">, split = false): Pill[] {
  return status.lines.flatMap((line) =>
    split ? line.segments : [{ text: line.text, spans: line.spans }],
  );
}

/**
 * The sixteen terminal colours, for a theme that does not define them. Chosen
 * to read on both a dark and a light pill.
 */
export const ANSI_DEFAULTS: Record<string, string> = {
  black: "#3b4048",
  red: "#e5534b",
  green: "#3fa35a",
  yellow: "#c69026",
  blue: "#4c8fe0",
  magenta: "#b46bd6",
  cyan: "#2fa6a6",
  white: "#aab1bb",
  "bright-black": "#6b7380",
  "bright-red": "#ff6e66",
  "bright-green": "#56c271",
  "bright-yellow": "#e0ab3c",
  "bright-blue": "#6ea8f5",
  "bright-magenta": "#cc8be8",
  "bright-cyan": "#4cc4c4",
  "bright-white": "#d5dae1",
};

/**
 * A span colour as CSS. Exact colours (`#rrggbb`) pass through. The sixteen
 * terminal colours become `var(--ansi-<name>, <default>)`, so a theme can say
 * what "green" is by defining `--ansi-green`. Anything else is undefined:
 * the value comes from a script's output and is never used as CSS unchecked.
 */
export function cssColor(color: string | undefined): string | undefined {
  if (!color) return undefined;
  if (/^#[0-9a-f]{6}$/i.test(color)) return color;
  const fallback = Object.hasOwn(ANSI_DEFAULTS, color) ? ANSI_DEFAULTS[color] : undefined;
  return fallback ? `var(--ansi-${color}, ${fallback})` : undefined;
}

/** How long to wait before asking again, in milliseconds, or null to only refetch on events. */
export function refreshDelay(status: Pick<StatusLine, "refresh_interval">): number | null {
  const seconds = status.refresh_interval;
  return typeof seconds === "number" && seconds >= 1 ? seconds * 1000 : null;
}
