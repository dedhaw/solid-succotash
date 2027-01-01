/**
 * Tool activity in a chat's transcript. A call is one quiet row: a dot, a
 * verb and what it is about. A row opens to what happened: a command's shell
 * line and what it printed, an edit's diff, a search's hits, a sub-agent's
 * task and report. Calls that are over fold into one summary row
 * ("Ran 3 commands, read 2 files") that opens to the rows. What folds is
 * decided in `./tools`.
 *
 *     {runRows({ units: block.units, active: block.active, isFresh, permission, onAgent })}
 *
 * With `onAgent` a sub-agent's row is a button that shows the sub-agent; the
 * arrow after it opens its detail in place.
 */
import { type CSSProperties, memo, type ReactNode, useMemo, useRef, useState } from "react";
import { useOffered } from "../offered";
import { CopyButton } from "./Copy";
import type { PermissionItem, SubagentItem, ToolItem, ToolKind, ToolStatus } from "./chat";
import { DiffView } from "./Diff";
import { openInEditor } from "./files";
import { locateFile } from "./html";
import { Markdown } from "./Markdown";
import { agentStats, fold, stripAnsi, stripCd, summarize, toolLabel, type Unit } from "./tools";
import { WorkflowRow } from "./Workflow";

const VERBS: Record<ToolKind, [running: string, done: string]> = {
  read: ["Reading", "Read"],
  edit: ["Editing", "Edited"],
  write: ["Writing", "Wrote"],
  command: ["Running", "Ran"],
  search: ["Searching", "Searched"],
  fetch: ["Fetching", "Fetched"],
  other: ["Using", "Used"],
};

/**
 * "Read lib/auth.ts", "Running npm test": the verb says what the call does and
 * how far it is. `tool`: Codex deletes a file with a call of the kind "edit",
 * and its plan is no tool that it used.
 */
export function toolVerb(
  kind: ToolKind,
  status: ToolStatus,
  background = false,
  tool = "",
): string {
  if (status === "denied") return "Denied";
  // Cut short by the user or a restart: no failure, so the dot stays plain.
  if (status === "stopped") return "Stopped";
  if (background && status === "running") return "Running in the background:";
  const [running, done] =
    kind === "edit" && tool === "Delete"
      ? ["Deleting", "Deleted"]
      : tool === "Plan"
        ? ["Updating", "Updated"]
        : (VERBS[kind] ?? VERBS.other);
  // A failed call keeps its verb; its dot says how it went.
  return status === "running" ? running : done;
}

function Ellipsis() {
  return (
    <span className="ag-ell" aria-hidden="true">
      <i>.</i>
      <i>.</i>
      <i>.</i>
    </span>
  );
}

/** The verb of a row. It rises in again when the call moves on ("Running" → "Ran"). */
function Verb({ text }: { text: string }) {
  const first = useRef(text);
  const swapped = first.current !== text;
  return (
    <span className={swapped ? "ag-verb ag-swap" : "ag-verb"} key={text}>
      <span className="ag-verb-t">{text}</span>
      <Ellipsis />
    </span>
  );
}

export function rowClass(base: string, fresh: boolean, more?: string | false): string {
  return ["ag-msg", base, fresh && "ag-new", more].filter(Boolean).join(" ");
}

interface RowProps {
  fresh: boolean;
  /** How many sub-agents it is drawn under: 1 for a sub-agent's own call. */
  depth: number;
  /** The folder the agent works in: where the file a row names is. */
  root?: string | null;
}

/** For agent.css, which moves a row to the right by it. */
const at = (depth: number) => ({ "--ag-depth": depth }) as CSSProperties;

/** The arrow of a row that opens: right when shut, down when open. */
export function Chevron() {
  return <span className="ag-chev" aria-hidden="true" />;
}

/** What a call printed or answered, as plain text, with Copy. `peek`: a few lines of it. */
export const Output = memo(function Output({
  text,
  depth,
  peek,
}: {
  text: string;
  depth: number;
  peek: boolean;
}) {
  const plain = useMemo(() => stripAnsi(text), [text]);
  return (
    <div className="ag-msg ag-cmd ag-out" style={at(depth)}>
      <pre className={peek ? "ag-cmd-text ag-out-text ag-peek" : "ag-cmd-text ag-out-text"}>
        {plain}
      </pre>
      <CopyButton text={plain} what="output" className="ag-cmd-copy" />
    </div>
  );
});

/** Kinds of call whose target is a file. */
const FILE_KINDS = new Set<ToolKind>(["read", "edit", "write"]);

const ToolRow = memo(function ToolRow({
  item,
  fresh,
  depth,
  root = null,
  reveal,
}: RowProps & {
  item: ToolItem;
  /** Should the call have failed, its row opens by itself, once. */
  reveal: boolean;
}) {
  /** `peek`: opened by itself, so only a few lines of why the call failed. */
  const [open, setOpen] = useState<false | "peek" | "all">(false);
  const [revealed, setRevealed] = useState(false);
  const running = item.status === "running";
  // Left in the background it is no sign that the agent works.
  const behind = running && item.background === true;
  const counted = item.added !== null || item.removed !== null;
  const label = toolLabel(item);
  // The agent's own words need no verb, unless the call did not run.
  const verb = !label.described || item.status === "denied" || behind;
  // "Read lib/auth.ts": the file opens from its row. With no editor here (a
  // phone) the row opens to what happened, like any other.
  const editor = useOffered("editor");
  const file =
    editor && FILE_KINDS.has(item.kind) && item.target !== null
      ? locateFile(item.target, root)
      : null;

  const output = item.output?.trim() ? item.output : null;
  const diff = item.diff?.length ? item.diff : null;
  const opens = output !== null || diff !== null || label.command !== null;
  if (reveal && !revealed && item.status === "failed" && output !== null) {
    setRevealed(true);
    if (!open) setOpen("peek");
  }
  const toggle = () => setOpen((was) => (was ? false : "all"));
  const command =
    item.kind === "command" && item.target !== null
      ? (label.command ?? stripCd(item.target))
      : null;
  // "lines 10-59", "in src, *.ts". A tool without a target has it in its text.
  const more = item.target !== null ? item.summary?.trim() : null;
  // How a command left in the background ended.
  const closing = item.background && !running ? output : null;
  return (
    <>
      <div
        className={rowClass(
          "ag-tool",
          fresh,
          [running && (behind ? "ag-behind" : "ag-live"), depth > 0 && "ag-sub"]
            .filter(Boolean)
            .join(" "),
        )}
        style={at(depth)}
        data-status={item.status}
      >
        <span className="ag-dot" />
        {verb ? <Verb text={toolVerb(item.kind, item.status, item.background, item.tool)} /> : null}
        {file ? (
          <button
            type="button"
            className="ag-what ag-more ag-path"
            title={label.title}
            onClick={() => openInEditor(file.root, file.path)}
          >
            {label.text}
          </button>
        ) : opens ? (
          // The row says what the call is for; what happened opens under it.
          <button
            type="button"
            className="ag-more ag-opens"
            title={label.title}
            aria-expanded={open !== false}
            onClick={toggle}
          >
            <span className="ag-what">{label.text}</span>
            <Chevron />
          </button>
        ) : (
          <span className="ag-what" title={label.title}>
            {label.text}
          </span>
        )}
        {more ? <span className="ag-note">{more}</span> : null}
        {closing ? <span className="ag-note">{stripAnsi(closing).trim()}</span> : null}
        {verb ? null : <Ellipsis />}
        {counted ? (
          <span className="ag-counts">
            <span className="ag-add">+{item.added ?? 0}</span>{" "}
            <span className="ag-del">−{item.removed ?? 0}</span>
          </span>
        ) : null}
        {file && opens ? (
          // The path opens the file, so what happened has a button of its own.
          <button
            type="button"
            className="ag-toggle"
            aria-label={`${diff ? "Changes to" : "Output for"} ${label.text}`}
            aria-expanded={open !== false}
            onClick={toggle}
          >
            <Chevron />
          </button>
        ) : null}
      </div>
      {open === "all" && command !== null ? (
        <div className="ag-msg ag-cmd" style={at(depth)}>
          <pre className="ag-cmd-text">{command}</pre>
          <CopyButton text={command} what="command" className="ag-cmd-copy" />
        </div>
      ) : null}
      {open === "all" && diff ? (
        <div className="ag-msg ag-change" style={at(depth)}>
          <DiffView hunks={diff} truncated={item.diff_truncated} />
        </div>
      ) : null}
      {open && output !== null ? (
        <Output text={output} depth={depth} peek={open === "peek"} />
      ) : null}
    </>
  );
});

const SubagentRow = memo(function SubagentRow({
  item,
  fresh,
  depth,
  root = null,
  onAgent,
}: RowProps & { item: SubagentItem; onAgent?: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const running = item.status === "running";
  const live = running && !item.background;
  const prompt = item.prompt?.trim();
  const activity = running ? item.activity?.trim() : undefined;
  const stats = running ? null : agentStats(item);
  const report = item.result?.trim();
  const opens = Boolean(prompt || activity || stats || report);
  const said = (
    <>
      <span className="ag-verb">
        <span className="ag-verb-t">{item.name}</span>
        {live ? <Ellipsis /> : null}
      </span>
      {item.description ? <span className="ag-what">{item.description}</span> : null}
      {item.background ? <span className="ag-note">in the background</span> : null}
    </>
  );
  const row = (
    <div
      className={rowClass(
        "ag-tool ag-agent",
        fresh,
        [running && (live ? "ag-live" : "ag-behind"), depth > 0 && "ag-sub"]
          .filter(Boolean)
          .join(" "),
      )}
      style={at(depth)}
      data-status={item.status}
      title={item.description ?? undefined}
    >
      <span className="ag-dot" />
      {onAgent ? (
        // The row opens the sub-agent: what it was asked, what it says and does.
        <button
          type="button"
          className="ag-agent-open"
          aria-label={
            item.description ? `Show ${item.name}: ${item.description}` : `Show ${item.name}`
          }
          onClick={() => onAgent(item.id)}
        >
          {said}
          <span className="ag-go" aria-hidden="true" />
        </button>
      ) : (
        said
      )}
      {opens ? (
        <button
          type="button"
          className="ag-toggle"
          aria-label={
            item.description
              ? `Details of ${item.name}: ${item.description}`
              : `Details of ${item.name}`
          }
          aria-expanded={open}
          onClick={() => setOpen((was) => !was)}
        >
          <Chevron />
        </button>
      ) : null}
    </div>
  );
  return (
    <>
      {row}
      {open && opens ? (
        // One box, so the Environment tray moves it as a whole.
        <div className="ag-msg ag-detail" style={at(depth)} data-tray-whole="">
          {prompt ? <div className="ag-detail-task">{prompt}</div> : null}
          {activity ? <div className="ag-detail-line">{activity}</div> : null}
          {stats ? <div className="ag-detail-line">{stats}</div> : null}
          {report ? (
            <div className="ag-detail-report">
              <Markdown text={report} root={root} />
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
});

export interface RunProps {
  /** Tool activity with nothing else in between, from `blocks` in `./tools`. */
  units: Unit[];
  /** The agent may still add to it: its last call stays a row. */
  active: boolean;
  /** Whether an item's row rises in. Rows inside a fold never do. */
  isFresh: (id: string) => boolean;
  /** Draws an answered request. */
  permission: (item: PermissionItem, fresh: boolean) => ReactNode;
  /** Shows a sub-agent. Given, a sub-agent's row is a button. */
  onAgent?: (id: string) => void;
  /**
   * How many sub-agents these are drawn under. Left out, for a transcript's
   * own rows, a call whose sub-agent is not in the run is set in by one.
   */
  depth?: number | undefined;
  /** The folder the agent works in: a row that names a file opens it from there. */
  root?: string | null;
  /** The inside of an open fold: every unit is a row, and calls that failed say why. */
  unfolded?: boolean;
}

/**
 * The rows of a run of tool activity: one summary row for what is over, then
 * the rows that are not. A flat list of keyed rows, to be drawn among the
 * transcript's other rows: a row then stays the same element when the run
 * around it changes (an approval card that was just answered, say).
 */
export function runRows({
  units,
  active,
  isFresh,
  permission,
  onAgent,
  depth,
  root = null,
  unfolded = false,
}: RunProps): ReactNode[] {
  const { folded, shown } = unfolded ? { folded: [], shown: units } : fold(units, active);
  const first = folded[0];
  const rows: ReactNode[] = [];
  if (first) {
    rows.push(
      <Fold
        key={`fold-${first.item.id}`}
        units={folded}
        permission={permission}
        onAgent={onAgent}
        depth={depth}
        root={root}
      />,
    );
  }
  // The newest call of the transcript. Not a sub-agent's: its agent deals with it.
  const newest = active && depth === undefined ? shown[shown.length - 1]?.item : undefined;
  for (const { item, children } of shown) {
    if (item.type === "permission") {
      rows.push(permission(item, isFresh(item.id)));
      continue;
    }
    if (item.type === "workflow") {
      rows.push(
        <WorkflowRow key={item.id} item={item} fresh={isFresh(item.id)} onAgent={onAgent} />,
      );
      continue;
    }
    const level = depth ?? (item.subagent ? 1 : 0);
    if (item.type === "tool") {
      rows.push(
        <ToolRow
          key={item.id}
          item={item}
          fresh={isFresh(item.id)}
          depth={level}
          root={root}
          reveal={unfolded || item === newest}
        />,
      );
    } else {
      rows.push(
        <SubagentRow
          key={item.id}
          item={item}
          fresh={isFresh(item.id)}
          depth={level}
          root={root}
          onAgent={onAgent}
        />,
      );
      // Its own calls, under it.
      const active = item.status === "running";
      rows.push(
        ...runRows({
          units: children,
          active,
          isFresh,
          permission,
          onAgent,
          depth: level + 1,
          root,
        }),
      );
    }
  }
  return rows;
}

const never = () => false;

/** The same items in the same places: the units are built anew for every transcript. */
function sameUnits(a: Unit[], b: Unit[]): boolean {
  return (
    a.length === b.length &&
    a.every((unit, index) => {
      const other = b[index];
      return (
        other !== undefined && unit.item === other.item && sameUnits(unit.children, other.children)
      );
    })
  );
}

type FoldProps = Pick<RunProps, "units" | "permission" | "onAgent" | "depth" | "root">;

/** The summary row of calls that are over. It opens to their rows. */
const Fold = memo(function Fold({ units, permission, onAgent, depth, root }: FoldProps) {
  const [open, setOpen] = useState(false);
  const summary = summarize(units);
  const bad = [
    summary.failed > 0 && `${summary.failed} failed`,
    summary.denied > 0 && `${summary.denied} denied`,
  ].filter(Boolean);
  return (
    <div className={depth ? "ag-msg ag-group ag-sub" : "ag-msg ag-group"} style={at(depth ?? 0)}>
      <button
        type="button"
        className={open ? "ag-tool ag-fold ag-open" : "ag-tool ag-fold"}
        data-status={bad.length > 0 ? "failed" : "done"}
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
      >
        <span className="ag-dot" />
        <span className="ag-fold-t">{summary.text}</span>
        {bad.length > 0 ? <span className="ag-fold-bad">{bad.join(", ")}</span> : null}
        {summary.added !== null || summary.removed !== null ? (
          <span className="ag-counts">
            <span className="ag-add">+{summary.added ?? 0}</span>{" "}
            <span className="ag-del">−{summary.removed ?? 0}</span>
          </span>
        ) : null}
        <Chevron />
      </button>
      {open ? (
        <div className="ag-group-rows">
          {runRows({
            units,
            active: false,
            isFresh: never,
            permission,
            onAgent,
            // Inside a sub-agent's fold the fold is what is set in.
            depth: depth === undefined ? undefined : 0,
            root,
            unfolded: true,
          })}
        </div>
      ) : null}
    </div>
  );
}, sameFold);

function sameFold(before: FoldProps, after: FoldProps): boolean {
  return (
    before.permission === after.permission &&
    before.onAgent === after.onAgent &&
    before.depth === after.depth &&
    before.root === after.root &&
    sameUnits(before.units, after.units)
  );
}
