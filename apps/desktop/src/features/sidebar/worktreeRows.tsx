/**
 * A workspace that holds several worktrees lists them under its row: branch,
 * status dot and pull request badge, the current one lit (the one new tabs
 * open in). A press makes one current, selecting its workspace. Hover
 * actions: Move to… (another workspace, or one of its own) and Remove. Also
 * here: the row's "Add worktree" field and the field a workspace's name is
 * typed in (double-click, F2).
 */
import { ArrowRightLeft } from "lucide-react";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { BranchIcon, XIcon } from "../../app/icons/ws";
import { LoaderMark } from "../../app/ui/Loader";
import {
  samePath,
  selectWorktree,
  useWorkspace,
  type Workspace,
  type WorkspaceWorktree,
} from "../../app/workspace/store";
import { PullBadge } from "../worktrees/PullBadge";
import { describePull, usePull } from "../worktrees/pulls";
import { addWorktree, isGroup, moveToWorkspace, nameWorkspace, removeOneWorktree } from "./actions";
import { type Presence, Row, usePresence } from "./rows";

const STATUS_WORDS: Record<WorkspaceWorktree["status"], string> = {
  idle: "",
  working: ", working",
  needs: ", needs you",
  done: ", done",
};

/** The workspaces a worktree of `from` can move to: the other ones the daemon keeps, never main's. */
function useMoveTargets(from: Workspace): Workspace[] {
  const workspaces = useWorkspace((state) => state.workspaces);
  return useMemo(
    () =>
      workspaces.filter(
        (workspace) => isGroup(workspace) && !workspace.main && workspace.id !== from.id,
      ),
    [workspaces, from.id],
  );
}

/**
 * "Move to…": a menu of the other workspaces and "Own workspace". Drawn on
 * the page, not in the row: the Workspaces list clips what leaves it.
 */
function MoveMenu({ worktree, from }: { worktree: WorkspaceWorktree; from: Workspace }) {
  const targets = useMoveTargets(from);
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; right: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  }, []);

  // Placed before it opens: a hidden menu could not take the focus.
  const show = () => {
    const rect = button.current?.getBoundingClientRect();
    setPlace(
      rect ? { top: rect.bottom + 4, right: Math.max(8, window.innerWidth - rect.right) } : null,
    );
    setOpen(true);
  };

  useLayoutEffect(() => {
    if (open) menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menu.current?.contains(target) || button.current?.contains(target)) return;
      close(false);
    };
    window.addEventListener("pointerdown", away, true);
    return () => window.removeEventListener("pointerdown", away, true);
  }, [open, close]);

  const choose = (to: Workspace | null) => {
    close(true);
    void moveToWorkspace(worktree, to);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const items = [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    items[(at + step + items.length) % items.length]?.focus();
  };

  return (
    <>
      <button
        type="button"
        ref={button}
        className="ws-iconbtn sb-act"
        aria-label={`Move ${worktree.branch} to another workspace`}
        title="Move to…"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (open ? close(false) : show())}
      >
        <ArrowRightLeft size={12} strokeWidth={1.7} aria-hidden="true" />
      </button>
      {open
        ? createPortal(
            <div
              className="ws-menu sb-move-menu"
              role="menu"
              aria-label={`Move ${worktree.branch} to`}
              ref={menu}
              style={place ? { top: place.top, right: place.right } : undefined}
              onKeyDown={onKeyDown}
            >
              {targets.map((target) => (
                <button
                  key={target.id}
                  type="button"
                  className="ws-menu-item"
                  role="menuitem"
                  onClick={() => choose(target)}
                >
                  <BranchIcon size={13} />
                  <span className="sb-move-name">{target.name}</span>
                </button>
              ))}
              <button
                type="button"
                className="ws-menu-item"
                role="menuitem"
                onClick={() => choose(null)}
              >
                <ArrowRightLeft size={13} strokeWidth={1.6} aria-hidden="true" />
                Own workspace
              </button>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

interface Listed {
  id: string;
  worktree: WorkspaceWorktree;
}

/** One worktree of a workspace that holds several. */
function WorktreeRow({
  row,
  at,
  workspace,
  current,
}: {
  row: Presence<Listed>;
  at: number;
  workspace: Workspace;
  current: boolean;
}) {
  const { worktree } = row.item;
  const pull = usePull(worktree.path);
  const movable = isGroup(workspace) && !workspace.main && !worktree.main;
  const removable = !worktree.main;
  const acts = Number(movable) + Number(removable);
  return (
    <Row entering={row.entering} leaving={row.leaving} order={at} className="sb-wt">
      <div
        className={
          acts > 1 ? "sb-wt-main sb-acted sb-acts-2" : acts ? "sb-wt-main sb-acted" : "sb-wt-main"
        }
      >
        <button
          type="button"
          className={current ? "sb-row sb-row-wt sb-cur" : "sb-row sb-row-wt"}
          aria-current={current ? "true" : undefined}
          title={
            pull ? `${worktree.path}\nPull request ${describePull(pull).words}` : worktree.path
          }
          onClick={() => selectWorktree(worktree.path)}
        >
          <span className="sb-ico">
            <BranchIcon size={12} />
          </span>
          <span className="sb-text">
            <span className="sb-branch">{worktree.branch}</span>
          </span>
          <span className="sr-only">{STATUS_WORDS[worktree.status]}</span>
          {pull ? <PullBadge pull={pull} /> : null}
          <span className="sb-meta">
            <span
              className="sb-dot"
              data-status={worktree.status}
              data-unseen={worktree.unseen || undefined}
              aria-hidden="true"
            />
          </span>
        </button>
        {acts > 0 ? (
          <div className="sb-acts sb-acts-wt">
            {movable ? <MoveMenu worktree={worktree} from={workspace} /> : null}
            {removable ? (
              <button
                type="button"
                className="ws-iconbtn sb-act sb-act-close"
                aria-label={`Remove worktree ${worktree.branch}`}
                title="Remove worktree"
                onClick={() => void removeOneWorktree(worktree)}
              >
                <XIcon size={12} />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </Row>
  );
}

/** "Add worktree": a branch field under the workspace's row. */
function AddWorktreeRow({
  workspace,
  at,
  onDone,
}: {
  workspace: Workspace;
  at: number;
  /** `byKey`: finished with the keyboard, so the caller can hand the focus back. */
  onDone: (byKey: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const errorId = useId();
  // Not the state: a second Return, or leaving the field, can come before the
  // state has been drawn.
  const adding = useRef(false);

  useEffect(() => field.current?.focus(), []);

  const commit = async (byKey: boolean) => {
    if (adding.current) return;
    if (name.trim() === "") {
      onDone(byKey);
      return;
    }
    adding.current = true;
    setBusy(true);
    setError(null);
    try {
      await addWorktree(workspace, name);
      onDone(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      adding.current = false;
      setBusy(false);
    }
  };

  return (
    <Row entering leaving={false} order={at} className="sb-wt sb-wt-add">
      <div className="sb-row sb-row-wt sb-renaming">
        <span className="sb-ico">{busy ? <LoaderMark /> : <BranchIcon size={12} />}</span>
        <span className="sb-text">
          <input
            ref={field}
            className="sb-branch sb-name"
            value={name}
            placeholder="Branch name"
            aria-label={`New worktree in ${workspace.name}`}
            aria-describedby={error ? errorId : undefined}
            aria-invalid={error ? true : undefined}
            // Not `disabled`, which would take the focus away: a refused name
            // is there to be changed, or left with Escape.
            readOnly={busy}
            aria-busy={busy}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            onChange={(event) => {
              setName(event.target.value);
              setError(null);
            }}
            onBlur={() => {
              // Leaving for another app is not done typing; a refused name stays to be changed.
              if (document.hasFocus() && !busy && error === null) void commit(false);
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
              // The Return that picks a word while typing Japanese or Chinese.
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === "Enter") {
                event.preventDefault();
                void commit(true);
              } else if (event.key === "Escape") {
                event.preventDefault();
                // Under way: it can only be waited for.
                if (!adding.current) onDone(true);
              }
            }}
          />
          {error ? (
            <span className="sb-sub sb-name-error" id={errorId} role="alert">
              {error}
            </span>
          ) : busy ? (
            <span className="sb-sub">Creating the worktree…</span>
          ) : null}
        </span>
      </div>
    </Row>
  );
}

/**
 * The worktrees under a workspace's row, when it holds more than one, and the
 * "Add worktree" field while it is open. Always mounted, so a worktree that
 * goes collapses, and the first two grow in when a second one joins.
 */
export function WorktreeList({
  workspace,
  adding,
  onAddDone,
  from,
}: {
  workspace: Workspace;
  adding: boolean;
  onAddDone: (byKey: boolean) => void;
  /** Place in the tray's stagger. */
  from: number;
}) {
  const items = useMemo(
    () =>
      workspace.worktrees.length > 1
        ? workspace.worktrees.map((worktree): Listed => ({ id: worktree.path, worktree }))
        : [],
    [workspace.worktrees],
  );
  const rows = usePresence(items);
  if (rows.length === 0 && !adding) return null;
  return (
    <ul className="sb-list sb-wt-list" aria-label={`Worktrees of ${workspace.name}`}>
      {rows.map((row, index) => (
        <WorktreeRow
          key={row.item.id}
          row={row}
          at={from + index}
          workspace={workspace}
          current={!row.leaving && samePath(row.item.worktree.path, workspace.path)}
        />
      ))}
      {adding ? (
        <AddWorktreeRow workspace={workspace} at={from + rows.length} onDone={onAddDone} />
      ) : null}
    </ul>
  );
}

/**
 * The field a workspace's name is typed in. Enter, or leaving the field,
 * keeps it; Escape leaves it as it was; an empty name goes back to the
 * branch of its first worktree.
 */
export function WorkspaceNameField({
  workspace,
  onDone,
}: {
  workspace: Workspace;
  onDone: (byKey: boolean) => void;
}) {
  const initial = workspace.name;
  const [value, setValue] = useState(initial);
  const field = useRef<HTMLInputElement>(null);
  const done = useRef(false);

  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);

  const finish = (keep: boolean, byKey: boolean) => {
    if (done.current) return;
    done.current = true;
    if (keep && value.trim() !== initial.trim()) void nameWorkspace(workspace, value);
    onDone(byKey);
  };

  return (
    <input
      ref={field}
      className="sb-branch sb-name sb-ws-name"
      value={value}
      placeholder={workspace.worktrees[0]?.branch ?? workspace.branch}
      aria-label={`Name for workspace ${workspace.name}`}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      autoComplete="off"
      onChange={(event) => setValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onBlur={() => {
        // Leaving for another app is not done naming.
        if (document.hasFocus()) finish(true, false);
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Enter") {
          event.preventDefault();
          finish(true, true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          finish(false, true);
        }
      }}
    />
  );
}
