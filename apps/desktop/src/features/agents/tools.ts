/**
 * How tool calls are shown in a chat's transcript: what a call's row says, and
 * which calls fold into one summary row. Pure: no React, no DOM.
 *
 * Typical use, on the items `arrange` returns:
 *
 *     for (const block of blocks(items)) {
 *       if (block.type === "item") draw(block.item);
 *       else {
 *         const { folded, shown } = fold(block.units, block.active);
 *         // `folded` is one row saying summarize(folded).text; `shown` are rows.
 *       }
 *     }
 */
import type { ChatItem, PermissionItem, SubagentItem, ToolItem, ToolKind } from "./chat";

/** One shell word: quoted parts, escaped characters and plain ones. */
const WORD = String.raw`(?:"(?:\\.|[^"\\])*"|'[^']*'|\\.|[^\s;&|<>()'"\\])+`;
const LEADING_CD = new RegExp(String.raw`^\s*cd\s+${WORD}\s*(?:&&|;|\n)\s*`);

/**
 * A command without the `cd <dir> &&` it starts with: where it runs is noise
 * next to what it runs. For display only. A command that is nothing but a
 * `cd` is left as it is.
 */
export function stripCd(command: string): string {
  let rest = command;
  for (;;) {
    const next = rest.replace(LEADING_CD, "");
    if (next === rest || next.trim() === "") break;
    rest = next;
  }
  return rest === command ? command : rest.trim();
}

export interface ToolLabel {
  /** What the row says after its dot. */
  text: string;
  /** True when `text` is the agent's own words for the call: the row needs no verb. */
  described: boolean;
  /** The command to show on demand, when the row does not already say all of it. */
  command: string | null;
  /** The whole target as stored, for the row's tooltip. */
  title: string;
}

/** What a tool call's row says. */
export function toolLabel(item: ToolItem): ToolLabel {
  const title = item.target ?? item.tool;
  if (item.kind !== "command" || item.target === null) {
    return { text: title, described: false, command: null, title };
  }
  const command = stripCd(item.target);
  const description = item.description?.trim();
  if (description) return { text: description, described: true, command, title };
  const line = command.split("\n", 1)[0] ?? command;
  return { text: line, described: false, command: line === item.target ? null : command, title };
}

/** A call, or the answered request that goes with one. */
export type RunItem = ToolItem | SubagentItem | PermissionItem;

/** One entry of a run. A sub-agent's own calls are its `children`. */
export interface Unit {
  item: RunItem;
  children: Unit[];
}

export type Block =
  | { type: "item"; item: ChatItem }
  /**
   * Tool activity with nothing else in between. `active`: it is the end of
   * the transcript, so the agent may still be adding to it.
   */
  | { type: "run"; units: Unit[]; active: boolean };

/** Part of tool activity: a call, a sub-agent, or a request that was allowed. */
function inRun(item: ChatItem): item is RunItem {
  return (
    item.type === "tool" ||
    item.type === "subagent" ||
    (item.type === "permission" && item.status === "allowed")
  );
}

/**
 * Splits arranged items into what is drawn by itself and runs of tool
 * activity. Within a run a sub-agent's calls move under the sub-agent.
 * A request that is pending, denied or withdrawn ends a run: it stays in
 * plain sight.
 */
export function blocks(items: ChatItem[]): Block[] {
  const out: Block[] = [];
  let run: Unit[] | null = null;
  let agents = new Map<string, Unit>();

  for (const [index, item] of items.entries()) {
    // Drawn as nothing until its first words arrive.
    if (item.type === "assistant" && item.text === "") continue;
    if (!inRun(item)) {
      run = null;
      out.push({ type: "item", item });
      continue;
    }
    if (!run) {
      run = [];
      agents = new Map();
      out.push({ type: "run", units: run, active: false });
    }
    const unit: Unit = { item, children: [] };
    // An allowed request goes where the call it allowed goes.
    const call = item.type === "permission" ? items[index + 1] : item;
    const parent = call?.type === "tool" && call.subagent ? agents.get(call.subagent) : undefined;
    (parent ? parent.children : run).push(unit);
    if (item.type === "subagent") agents.set(item.id, unit);
  }

  const last = out[out.length - 1];
  if (last?.type === "run") last.active = true;
  return out;
}

const isCall = (unit: Unit) => unit.item.type !== "permission";
const isRunning = (unit: Unit) => unit.item.type !== "permission" && unit.item.status === "running";

/**
 * Which units of a run fold into one summary row (`folded`) and which are
 * drawn as rows after it (`shown`).
 *
 * Everything before the first call that is still running folds. While the
 * run is `active` and nothing is running, its last call stays a row: the next
 * call takes its place, so the transcript keeps its height as the agent
 * works. Fewer than two calls never fold.
 */
export function fold(units: Unit[], active: boolean): { folded: Unit[]; shown: Unit[] } {
  let cut = units.findIndex(isRunning);
  if (cut < 0) {
    cut = units.length;
    if (active) {
      // The last call, and the request that allowed it.
      while (cut > 0 && !isCall(units[cut - 1] as Unit)) cut -= 1;
      cut = Math.max(0, cut - 1);
      while (cut > 0 && !isCall(units[cut - 1] as Unit)) cut -= 1;
    }
  }
  const folded = units.slice(0, cut);
  if (folded.filter(isCall).length < 2) return { folded: [], shown: units };
  return { folded, shown: units.slice(cut) };
}

type Counted = ToolKind | "agent";

const PHRASES: Record<Counted, [verb: string, one: string, many: string]> = {
  command: ["ran", "command", "commands"],
  read: ["read", "file", "files"],
  edit: ["edited", "file", "files"],
  write: ["wrote", "file", "files"],
  search: ["searched", "time", "times"],
  fetch: ["fetched", "page", "pages"],
  other: ["used", "tool", "tools"],
  agent: ["ran", "agent", "agents"],
};

export interface RunSummary {
  /** "Ran 3 commands, read 2 files, edited 1 file", in the order they first came. */
  text: string;
  /** Calls that failed, and calls that were refused, a sub-agent's own included. */
  failed: number;
  denied: number;
  /** Lines added and removed by the edits and writes. Null when none was counted. */
  added: number | null;
  removed: number | null;
}

/** Adds what went wrong and what changed, in these calls and in their sub-agents' calls. */
function tally(units: Unit[], summary: RunSummary): void {
  for (const { item, children } of units) {
    if (item.type === "permission") continue;
    if (item.status === "failed") summary.failed += 1;
    if (item.status === "denied") summary.denied += 1;
    if (item.type === "tool" && (item.added !== null || item.removed !== null)) {
      summary.added = (summary.added ?? 0) + (item.added ?? 0);
      summary.removed = (summary.removed ?? 0) + (item.removed ?? 0);
    }
    tally(children, summary);
  }
}

/**
 * What a folded row says. A sub-agent counts once in `text`, whatever it
 * called: its own row has its calls. Its failures and line counts are
 * counted, so that nothing that went wrong is out of sight.
 */
export function summarize(units: Unit[]): RunSummary {
  const counts = new Map<Counted, number>();
  for (const { item } of units) {
    if (item.type === "permission") continue;
    const kind: Counted = item.type === "subagent" ? "agent" : item.kind;
    // A kind a newer daemon added counts as a tool.
    const what = kind in PHRASES ? kind : "other";
    counts.set(what, (counts.get(what) ?? 0) + 1);
  }
  const text = [...counts]
    .map(([what, count]) => {
      const [verb, one, many] = PHRASES[what];
      return `${verb} ${count} ${count === 1 ? one : many}`;
    })
    .join(", ");
  const summary: RunSummary = {
    text: text.charAt(0).toUpperCase() + text.slice(1),
    failed: 0,
    denied: 0,
    added: null,
    removed: null,
  };
  tally(units, summary);
  return summary;
}
