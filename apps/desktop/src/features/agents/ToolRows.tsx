/**
 * Tool activity in a chat's transcript. A call is one quiet row: a dot, a
 * verb and what it is about. A command says what it is for, and shows its
 * shell line on demand. Calls that are over fold into one summary row
 * ("Ran 3 commands, read 2 files") that opens to the rows. What folds is
 * decided in `./tools`.
 *
 *     {runRows({ units: block.units, active: block.active, isFresh, permission, onAgent })}
 *
 * With `onAgent` a sub-agent's row is a button that shows the sub-agent.
 */
import { memo, type ReactNode, useRef, useState } from "react";
import { CopyButton } from "./Copy";
import type { PermissionItem, SubagentItem, ToolItem, ToolKind, ToolStatus } from "./chat";
import { openInEditor } from "./files";
import { locateFile } from "./html";
import { fold, summarize, toolLabel, type Unit } from "./tools";

const VERBS: Record<ToolKind, [running: string, done: string]> = {
  read: ["Reading", "Read"],
  edit: ["Editing", "Edited"],
  write: ["Writing", "Wrote"],
  command: ["Running", "Ran"],
  search: ["Searching", "Searched"],
  fetch: ["Fetching", "Fetched"],
  other: ["Using", "Used"],
};

/** "Read lib/auth.ts", "Running npm test": the verb says what the call does and how far it is. */
export function toolVerb(kind: ToolKind, status: ToolStatus): string {
  if (status === "denied") return "Denied";
  // Cut short by the user or a restart: no failure, so the dot stays plain.
  if (status === "stopped") return "Stopped";
  const [running, done] = VERBS[kind] ?? VERBS.other;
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
  /** Drawn under a sub-agent's row, or inside its fold. */
  sub?: boolean;
  /** The folder the agent works in: where the file a row names is. */
  root?: string | null;
}

/** Kinds of call whose target is a file. */
const FILE_KINDS = new Set<ToolKind>(["read", "edit", "write"]);

const ToolRow = memo(function ToolRow({
  item,
  fresh,
  sub = false,
  root = null,
}: RowProps & { item: ToolItem }) {
  const [open, setOpen] = useState(false);
  const live = item.status === "running";
  const counted = item.added !== null || item.removed !== null;
  const label = toolLabel(item);
  // The agent's own words need no verb, unless the call did not run.
  const verb = !label.described || item.status === "denied";
  // "Read lib/auth.ts": the file opens from its row.
  const file =
    FILE_KINDS.has(item.kind) && item.target !== null ? locateFile(item.target, root) : null;
  return (
    <>
      <div
        className={rowClass(
          "ag-tool",
          fresh,
          [live && "ag-live", (sub || item.subagent) && "ag-sub"].filter(Boolean).join(" "),
        )}
        data-status={item.status}
      >
        <span className="ag-dot" />
        {verb ? <Verb text={toolVerb(item.kind, item.status)} /> : null}
        {file ? (
          <button
            type="button"
            className="ag-what ag-more ag-path"
            title={label.title}
            onClick={() => openInEditor(file.root, file.path)}
          >
            {label.text}
          </button>
        ) : label.command === null ? (
          <span className="ag-what" title={label.title}>
            {label.text}
          </span>
        ) : (
          // The row says what the command is for; the command opens under it.
          <button
            type="button"
            className="ag-what ag-more"
            title={label.title}
            aria-expanded={open}
            onClick={() => setOpen((was) => !was)}
          >
            {label.text}
          </button>
        )}
        {verb ? null : <Ellipsis />}
        {counted ? (
          <span className="ag-counts">
            <span className="ag-add">+{item.added ?? 0}</span>{" "}
            <span className="ag-del">−{item.removed ?? 0}</span>
          </span>
        ) : null}
      </div>
      {open && label.command !== null ? (
        <div className={sub || item.subagent ? "ag-msg ag-cmd ag-sub" : "ag-msg ag-cmd"}>
          <pre className="ag-cmd-text">{label.command}</pre>
          <CopyButton text={label.command} what="command" className="ag-cmd-copy" />
        </div>
      ) : null}
    </>
  );
});

const SubagentRow = memo(function SubagentRow({
  item,
  fresh,
  sub = false,
  onAgent,
}: RowProps & { item: SubagentItem; onAgent?: (id: string) => void }) {
  const live = item.status === "running";
  const said = (
    <>
      <span className="ag-verb">
        <span className="ag-verb-t">{item.name}</span>
        {live ? <Ellipsis /> : null}
      </span>
      {item.description ? <span className="ag-what">{item.description}</span> : null}
    </>
  );
  return (
    <div
      className={rowClass(
        "ag-tool ag-agent",
        fresh,
        [live && "ag-live", sub && "ag-sub"].filter(Boolean).join(" "),
      )}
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
    </div>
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
  /** These are a sub-agent's own calls. */
  sub?: boolean;
  /** The folder the agent works in: a row that names a file opens it from there. */
  root?: string | null;
  /** False: every unit is a row. For the inside of an open fold. */
  cut?: boolean;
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
  sub = false,
  root = null,
  cut = true,
}: RunProps): ReactNode[] {
  const { folded, shown } = cut ? fold(units, active) : { folded: [], shown: units };
  const first = folded[0];
  const rows: ReactNode[] = [];
  if (first) {
    rows.push(
      <Fold
        key={`fold-${first.item.id}`}
        units={folded}
        permission={permission}
        onAgent={onAgent}
        sub={sub}
        root={root}
      />,
    );
  }
  for (const { item, children } of shown) {
    if (item.type === "permission") rows.push(permission(item, isFresh(item.id)));
    else if (item.type === "tool") {
      rows.push(
        <ToolRow key={item.id} item={item} fresh={isFresh(item.id)} sub={sub} root={root} />,
      );
    } else {
      rows.push(
        <SubagentRow
          key={item.id}
          item={item}
          fresh={isFresh(item.id)}
          sub={sub}
          onAgent={onAgent}
        />,
      );
      // Its own calls, under it.
      const active = item.status === "running";
      rows.push(
        ...runRows({ units: children, active, isFresh, permission, onAgent, sub: true, root }),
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

type FoldProps = Pick<RunProps, "units" | "permission" | "onAgent" | "sub" | "root">;

/** The summary row of calls that are over. It opens to their rows. */
const Fold = memo(function Fold({ units, permission, onAgent, sub, root }: FoldProps) {
  const [open, setOpen] = useState(false);
  const summary = summarize(units);
  const bad = [
    summary.failed > 0 && `${summary.failed} failed`,
    summary.denied > 0 && `${summary.denied} denied`,
  ].filter(Boolean);
  return (
    <div className={sub ? "ag-msg ag-group ag-sub" : "ag-msg ag-group"}>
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
        <span className="ag-chev" aria-hidden="true" />
      </button>
      {open ? (
        <div className="ag-group-rows">
          {runRows({ units, active: false, isFresh: never, permission, onAgent, cut: false, root })}
        </div>
      ) : null}
    </div>
  );
}, sameFold);

function sameFold(before: FoldProps, after: FoldProps): boolean {
  return (
    before.permission === after.permission &&
    before.onAgent === after.onAgent &&
    before.sub === after.sub &&
    before.root === after.root &&
    sameUnits(before.units, after.units)
  );
}
