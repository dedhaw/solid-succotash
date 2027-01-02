/**
 * What a chat used, in words: the end of a turn, the context window and the
 * account's limits. Pure functions, no React.
 */
import type { ChatActivity, ChatSession, ContextUsage, RateLimit, ResultItem } from "./chat";

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** 364, "18.4k", "1.2M". */
export function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(Math.round(tokens));
  const thousands = Math.round(tokens / 100) / 10;
  if (thousands < 1000) return `${thousands}k`;
  return `${Math.round(tokens / 100_000) / 10}M`;
}

/** "$3.20", "$0.04"; under a cent two digits that say something, "$0.0025". */
export function formatCost(dollars: number): string {
  if (dollars >= 0.01) return `$${dollars.toFixed(2)}`;
  if (dollars < 0.0001) return "<$0.0001";
  return `$${Number(dollars.toPrecision(2))}`;
}

const counted = (tokens: number) => `${formatTokens(tokens)} ${tokens === 1 ? "token" : "tokens"}`;

/** What follows "Done": "1m 12s · 364 tokens · $0.0025", of each what is known. Empty: nothing is. */
export function turnSummary(
  item: Pick<ResultItem, "duration_ms" | "output_tokens" | "cost_usd">,
): string {
  const parts: string[] = [];
  if (item.duration_ms !== null) parts.push(formatDuration(item.duration_ms));
  // A command such as /compact writes nothing and costs nothing: nothing to say.
  if (item.output_tokens) parts.push(counted(item.output_tokens));
  if (item.cost_usd) parts.push(formatCost(item.cost_usd));
  return parts.join(" · ");
}

/**
 * What to say on the waiting line. Compacting is said in place of the dots.
 * Else what the turn has written so far, "1.2k tokens": the dots say that it
 * works, so only the count is words. A daemon that does not count the turn
 * says how much it has thought, which is a guess: "~269 tokens". Null: nothing.
 */
export function activityText(
  activity: ChatActivity | undefined,
  turnTokens?: number,
): string | null {
  if (activity?.kind === "compacting") return "Compacting the conversation…";
  if (turnTokens) return counted(turnTokens);
  return activity?.tokens ? `~${counted(activity.tokens)}` : null;
}

/** When something was said, for a tooltip. Undefined: not known. */
export function whenText(at: number): string | undefined {
  if (!at) return undefined;
  return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * What the chat knows that Claude Code gives a status line command, under the
 * names it gives them (`cost`, `context_window`, `rate_limits`). Undefined:
 * nothing yet.
 */
export function statusExtra(
  session: Pick<ChatSession, "cost_usd" | "context" | "limits"> | null,
): Record<string, unknown> | undefined {
  if (!session) return undefined;
  const extra: Record<string, unknown> = {};
  if (session.cost_usd !== null) extra.cost = { total_cost_usd: session.cost_usd };
  const { context } = session;
  if (context) {
    extra.context_window = {
      total_input_tokens: context.used_tokens,
      context_window_size: context.max_tokens,
      used_percentage: context.percent,
      remaining_percentage: Math.max(0, 100 - context.percent),
    };
  }
  const windows = (session.limits ?? []).flatMap((limit) =>
    limit.utilization === null
      ? []
      : [
          [
            limit.window,
            {
              used_percentage: Math.round(limit.utilization * 1000) / 10,
              // In seconds, as Claude Code has it.
              ...(limit.resets_at_ms === null
                ? {}
                : { resets_at: Math.round(limit.resets_at_ms / 1000) }),
            },
          ] as const,
        ],
  );
  if (windows.length > 0) extra.rate_limits = Object.fromEntries(windows);
  return Object.keys(extra).length > 0 ? extra : undefined;
}

/** The context window is worth a word from here on, as full as this in percent. */
const CONTEXT_SHOWN_FROM = 60;

/** "Context 72% full". Null while there is plenty of room, or it is not known. */
export function contextText(context: ContextUsage | null | undefined): string | null {
  if (!context || context.percent < CONTEXT_SHOWN_FROM) return null;
  return `Context ${Math.round(context.percent)}% full`;
}

const WINDOWS: Record<string, string> = { five_hour: "5-hour", seven_day: "Weekly" };

/** "5-hour limit", "Weekly limit (opus)", "Some window limit". */
function windowName(window: string): string {
  for (const [id, name] of Object.entries(WINDOWS)) {
    if (window === id) return `${name} limit`;
    if (window.startsWith(`${id}_`)) {
      return `${name} limit (${window.slice(id.length + 1).replaceAll("_", " ")})`;
    }
  }
  const words = window.replaceAll("_", " ");
  return `${words.charAt(0).toUpperCase()}${words.slice(1)} limit`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** "3:40 PM", or "Fri 9:00 AM" when that is a day or more away. */
export function clockTime(at: number, now: number): string {
  return new Date(at).toLocaleString(undefined, {
    ...(at - now < DAY_MS ? {} : { weekday: "short" }),
    hour: "numeric",
    minute: "2-digit",
  });
}

/** "5-hour limit 92% used, resets 3:40 PM"; "Weekly limit reached, resets Fri 9:00 AM". */
export function limitText(limit: RateLimit, now: number): string {
  const { utilization, resets_at_ms: resets } = limit;
  // The provider's word: `allowed_warning` still lets the agent go on.
  const said = !limit.status.startsWith("allowed")
    ? "reached"
    : utilization === null
      ? "nearly reached"
      : `${Math.round(utilization * 100)}% used`;
  const when = resets === null ? "" : `, resets ${clockTime(resets, now)}`;
  return `${windowName(limit.window)} ${said}${when}`;
}

/**
 * The limits there is something to say about, those already reached first. One
 * whose window has started over since it was reported says nothing any more.
 */
export function limitsToShow(limits: RateLimit[] | undefined, now: number): RateLimit[] {
  const reached = (limit: RateLimit) => (limit.status.startsWith("allowed") ? 1 : 0);
  return (limits ?? [])
    .filter(
      (limit) =>
        limit.status !== "allowed" && (limit.resets_at_ms === null || limit.resets_at_ms > now),
    )
    .sort((a, b) => reached(a) - reached(b));
}
