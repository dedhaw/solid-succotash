/**
 * What the sidebar tray lists: Workspaces (one per git worktree, main first,
 * then the drafts: workspaces that have no worktree yet), then what is open
 * in the selected one: Terminals, Browsers, Editor and Drawings (its tabs of
 * those kinds, each with a close button and a name that can be typed). Its
 * agents are in the Environment tray (features/environment/AgentsTab.tsx);
 * only a narrow screen, which has no tray, lists them here, those no tab
 * shows included. A kind that is not offered there (features/offered.ts) has
 * its list only while a tab of it is open. The box around it
 * (pill <-> tray, Account, Settings) is app/shell/Sidebar.tsx.
 *
 * Motion follows design/prototype/js/sidebar.js: a highlight slides behind
 * the selected workspace, rows grow in and collapse out (rows.tsx), and the
 * hover actions slide in over the row's right edge.
 */
import { ChevronDown, ChevronUp, Ellipsis, Pencil, Pin, PinOff } from "lucide-react";
import {
  type ComponentType,
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type Command, formatShortcut, useCommands, withKeys } from "../../app/commands";
import { FolderIcon, PlusIcon, XIcon } from "../../app/icons/ws";
import { RenameField, startRename, useIsRenaming } from "../../app/shell/rename";
import { dropTabOnWorkspace, takesTab } from "../../app/shell/workspaceDrop";
import { useShell } from "../../app/store";
import { LoaderMark } from "../../app/ui/Loader";
import { focusedTab, type Tab, type TabKind, tabTitle } from "../../app/workspace/model";
import {
  everyTab,
  tabWorkspace,
  useSelectedWorkspace,
  useWorkspace,
  type Workspace,
} from "../../app/workspace/store";
import { onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { canReveal, fileManagerName } from "../../lib/native";
import { useTouchOnly } from "../../lib/touch";
import { AgentLogo } from "../agents/AgentLogo";
import { harnessFor, providerName, useAgentData } from "../agents/agentData";
import { fetchProviders } from "../agents/api";
import { NEW_AGENT_SHORTCUT, newAgentTab, showAgentTab } from "../agents/show";
import { AgentName } from "../agents/tab";
import { parseReviewRef } from "../editor/open";
import { type AgentRow, agentRows, useEnv } from "../environment/data";
import { useDrawerStore, useNarrow } from "../mobile/drawer";
import { useOffered } from "../offered";
import { tabKind } from "../tabKinds";
import { newTerminalTab } from "../terminal/terminals";
import { PullBadge } from "../worktrees/PullBadge";
import { describePull, pullLink, usePull } from "../worktrees/pulls";
import {
  closeWorkspace,
  isGroup,
  moveToWorkspace,
  nameDraft,
  revealWorkspace,
  stepWorkspace,
} from "./actions";
import { armRowDrag, takesBranch } from "./drag";
import { NewWorkspace } from "./NewWorkspace";
import { PullAction, pullItems, rowTitle, usePullCommands } from "./pull";
import { RowMenu, type RowMenuItem } from "./RowMenu";
import { type Presence, ROW_MS, Row, reducedMotion, sameRows, usePresence } from "./rows";
import "./sidebar.css";
import { WorkspaceNameField, WorktreeList } from "./worktreeRows";

const STATUS_WORDS: Record<Workspace["status"], string> = {
  idle: "idle",
  working: "working",
  needs: "needs you",
  done: "done",
};

/** What an agent at work is said to do when it waits for a pull request's checks, or merges one. */
const WAIT_WORDS: Record<NonNullable<Workspace["waits"]>, string> = {
  checks: "waiting on checks",
  merging: "merging",
  monitoring: "monitoring",
};

/** "2m", "1h 5m", "3d"; nothing under a minute. */
function elapsed(since: number, now: number): string {
  const minutes = Math.floor((now - since) / 60_000);
  if (minutes < 1) return "";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}d`;
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

/**
 * The line under a branch name: what its agents do, and for how long:
 * "working 2m", "done 5m". Whose agents they are is drawn before it
 * (`AgentMarks`), not said here.
 */
export function subtitle(workspace: Workspace, now: number): string {
  if (workspace.main && workspace.status === "idle") return "your checkout";
  // A draft nobody has asked an agent in: there is nothing of it but the row.
  if (workspace.draft && workspace.harness === null) return "no worktree yet";
  let words = STATUS_WORDS[workspace.status];
  if (workspace.status === "working" && workspace.waits) words = WAIT_WORDS[workspace.waits];
  if (workspace.status !== "idle" && typeof workspace.since === "number") {
    const time = elapsed(workspace.since, now);
    if (time) words = `${words} ${time}`;
  }
  return words;
}

/** How many marks a row draws: the rest are named in its label only. */
const MARKS_SHOWN = 3;

/** The provider ids of a workspace's agents, the one used last first. */
export function agentsIn(workspace: Workspace): string[] {
  if (workspace.harnesses?.length) return workspace.harnesses;
  return workspace.harness ? [workspace.harness] : [];
}

/**
 * The marks of a workspace's agents, one for each harness: a stack, with the
 * one used last on top. Their names are its label, since the line after it
 * no longer says them.
 */
function AgentMarks({ ids, names }: { ids: string[]; names: Record<string, string> }) {
  if (ids.length === 0) return null;
  const named = ids.map((id) => names[id] ?? id);
  const label = named.join(", ");
  return (
    <span className="sb-agents" role="img" aria-label={label} title={label}>
      {named.slice(0, MARKS_SHOWN).map((name, index) => (
        <span key={ids[index]} className="sb-agent-mark" style={{ zIndex: MARKS_SHOWN - index }}>
          <AgentLogo name={name} size={14} />
        </span>
      ))}
    </span>
  );
}

/** `subtitle`, with the marks of the workspace's agents before it. */
function Subtitle({
  workspace,
  names,
  now,
}: {
  workspace: Workspace;
  names: Record<string, string>;
  now: number;
}) {
  const line = subtitle(workspace, now);
  // "your checkout" and "no worktree yet" are not about an agent.
  const agents = line === STATUS_WORDS.idle || workspace.status !== "idle";
  return (
    <>
      {agents ? <AgentMarks ids={agentsIn(workspace)} names={names} /> : null}
      <span className="sb-sub">{line}</span>
    </>
  );
}

/** `--i` staggers the items as the tray opens. */
const order = (index: number) => ({ "--i": index }) as CSSProperties;

/** Provider names by id ("claude" -> "Claude Code"), asked for once a workspace has an agent. */
function useHarnessNames(needed: boolean): Record<string, string> {
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!needed) return;
    // Only the answer to the latest request counts; -1 once nobody listens.
    let latest = 0;
    const load = () => {
      const request = ++latest;
      fetchProviders()
        .then((providers) => {
          if (request !== latest) return;
          setNames(Object.fromEntries(providers.map((provider) => [provider.id, provider.name])));
        })
        .catch(() => {
          // No agents service (yet): the provider's id is shown as it is.
        });
    };
    load();
    const stops = [
      // Another daemon has its own providers: the names of the last one go.
      onDaemonChange(() => {
        setNames({});
        load();
      }),
      // The first request may have failed while the daemon was starting.
      subscribe((event) => {
        if (event.kind === "open" || event.kind === "lagged") load();
      }, "connection"),
    ];
    return () => {
      latest = -1;
      for (const stop of stops) stop();
    };
  }, [needed]);
  return names;
}

/** The time, refreshed twice a minute while something is counting. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

function useCanReveal(): boolean {
  return useSyncExternalStore(onDaemonChange, canReveal, () => false);
}

function WorkspaceRow({
  row,
  index,
  at,
  names,
  opener,
  now,
  reveal,
  rowRef,
}: {
  row: Presence<Workspace>;
  /** Place among the workspaces, for the Mod+n hint. */
  index: number;
  at: number;
  /** The names of the providers, by id. */
  names: Record<string, string>;
  /** Name of the agent that created this worktree, if one did. */
  opener: string | null;
  now: number;
  reveal: boolean;
  rowRef: (element: HTMLLIElement | null) => void;
}) {
  const workspace = row.item;
  const selected = useWorkspace((state) => state.workspaceId === workspace.id);
  const selectWorkspace = useWorkspace((state) => state.selectWorkspace);
  const pinWorkspace = useWorkspace((state) => state.pinWorkspace);
  const pinned = workspace.pinned ?? false;
  const closable = !workspace.main;
  // The daemon keeps it as a group: it can be named, and a worktree added to it.
  const grouped = isGroup(workspace);
  const addable = grouped && !workspace.main;
  const nested = workspace.worktrees.length > 1;
  const [renaming, setRenaming] = useState(false);
  const [adding, setAdding] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  // The pull request of its branch, once the daemon has said.
  const pull = usePull(workspace.path);
  // Only an address a browser tab can show gets the button that opens it.
  const openable = pull !== undefined && pullLink(pull) !== null;
  const rename = () => {
    if (grouped && !row.leaving) setRenaming(true);
  };
  const touch = useTouchOnly();
  // With no hover to bring buttons out, and no double-click, one button holds it all.
  const more: RowMenuItem[] = touch
    ? [
        ...(pull && openable
          ? pullItems(pull, workspace.path, `Open pull request ${describePull(pull).label}`)
          : []),
        ...(grouped
          ? [
              {
                key: "rename",
                icon: <Pencil size={13} strokeWidth={1.7} aria-hidden="true" />,
                label: "Rename",
                run: rename,
              },
            ]
          : []),
        {
          key: "pin",
          icon: pinned ? (
            <PinOff size={13} strokeWidth={1.7} aria-hidden="true" />
          ) : (
            <Pin size={13} strokeWidth={1.7} aria-hidden="true" />
          ),
          label: pinned ? "Unpin" : "Pin to the top",
          run: () => pinWorkspace(workspace.id, !pinned),
        },
        ...(addable
          ? [
              {
                key: "add",
                icon: <PlusIcon size={13} />,
                label: "Add a worktree",
                run: () => setAdding(true),
              },
            ]
          : []),
        ...(closable
          ? [
              {
                key: "close",
                icon: <XIcon size={13} />,
                label: "Close workspace",
                run: () => void closeWorkspace(workspace),
              },
            ]
          : []),
      ]
    : [];
  const actions = touch
    ? Number(more.length > 0)
    : 1 + Number(reveal) + Number(closable) + Number(openable) + Number(addable);
  const acted = actions > 0;

  // Back on the row once the name was typed, or the field left, with the keyboard.
  useEffect(() => {
    if (renaming || adding || !refocus.current) return;
    refocus.current = false;
    button.current?.focus();
  }, [renaming, adding]);

  return (
    <Row
      entering={row.entering}
      leaving={row.leaving}
      order={at}
      className={selected ? "sb-ws sb-ws-on" : "sb-ws"}
      rowRef={rowRef}
    >
      <div
        className={
          actions > 4
            ? "sb-ws-main sb-acted sb-acts-5"
            : actions > 3
              ? "sb-ws-main sb-acted sb-acts-4"
              : actions > 2
                ? "sb-ws-main sb-acted sb-acts-3"
                : acted
                  ? "sb-ws-main sb-acted"
                  : "sb-ws-main"
        }
      >
        {renaming ? (
          <div
            className={
              selected ? "sb-row sb-row-ws sb-renaming sb-sel" : "sb-row sb-row-ws sb-renaming"
            }
          >
            <span className="sb-text">
              <WorkspaceNameField
                workspace={workspace}
                onDone={(byKey) => {
                  refocus.current = byKey;
                  setRenaming(false);
                }}
              />
              <span className="sb-subline">
                <Subtitle workspace={workspace} names={names} now={now} />
              </span>
            </span>
          </div>
        ) : (
          <button
            type="button"
            ref={button}
            className={selected ? "sb-row sb-row-ws sb-sel" : "sb-row sb-row-ws"}
            aria-current={selected ? "true" : undefined}
            title={`${rowTitle(workspace, opener, pull)}${grouped && !touch ? "\nDouble-click to rename" : ""}`}
            data-command={index < 9 && !row.leaving ? `workspace.select.${index + 1}` : undefined}
            // The branch as git has it: the name is a title read from it, or one that was typed.
            data-branch={workspace.branch}
            onClick={() => {
              selectWorkspace(workspace.id);
              // Also when it was selected already: the phone's drawer has done its job.
              useDrawerStore.getState().setOpen(false);
            }}
            onDoubleClick={rename}
            // To another place among the pinned ones, or among the rest.
            onPointerDown={(event) => {
              if (row.leaving) return;
              armRowDrag(event.nativeEvent, event.currentTarget, {
                kind: "workspace",
                id: workspace.id,
              });
            }}
            onKeyDown={(event) => {
              if (event.key !== "F2" || !grouped) return;
              event.preventDefault();
              rename();
            }}
          >
            <span className="sb-text">
              <span className="sb-branch">{workspace.name}</span>
              {opener ? <span className="sr-only">, opened by {opener}</span> : null}
              <span className="sb-subline">
                <Subtitle workspace={workspace} names={names} now={now} />
                {/* With several worktrees each draws its own, under the row. */}
                {pull && !nested ? <PullBadge pull={pull} /> : null}
              </span>
            </span>
            <span className="sb-meta">
              {pinned ? (
                <>
                  <span className="sb-pin" aria-hidden="true">
                    <Pin size={11} strokeWidth={1.7} />
                  </span>
                  <span className="sr-only">, pinned</span>
                </>
              ) : null}
              <span
                className="sb-dot"
                data-status={workspace.status}
                data-unseen={workspace.unseen || undefined}
                aria-hidden="true"
              />
              {workspace.unseen ? (
                <span className="sr-only">finished, not looked at yet</span>
              ) : null}
              {index < 9 && !row.leaving ? (
                <span className="sb-hint">{formatShortcut(`Mod+${index + 1}`)}</span>
              ) : null}
            </span>
          </button>
        )}
        {touch && acted && !renaming ? (
          <div className="sb-acts">
            <RowMenu
              label={`More for ${workspace.name}`}
              title="More"
              menuLabel={workspace.name}
              icon={<Ellipsis size={16} aria-hidden="true" />}
              items={more}
            />
          </div>
        ) : null}
        {!touch && acted && !renaming ? (
          <div className="sb-acts">
            {pull && openable ? (
              <PullAction pull={pull} branch={workspace.branch} worktree={workspace.path} />
            ) : null}
            {reveal ? (
              <button
                type="button"
                className="ws-iconbtn sb-act"
                aria-label={`Reveal ${workspace.branch} in ${fileManagerName()}`}
                title={`Reveal in ${fileManagerName()}`}
                onClick={() => void revealWorkspace(workspace)}
              >
                <FolderIcon size={13} />
              </button>
            ) : null}
            <button
              type="button"
              className="ws-iconbtn sb-act"
              aria-label={pinned ? `Unpin ${workspace.name}` : `Pin ${workspace.name} to the top`}
              aria-pressed={pinned}
              title={pinned ? "Unpin" : "Pin to the top"}
              onClick={() => pinWorkspace(workspace.id, !pinned)}
            >
              {pinned ? (
                <PinOff size={13} strokeWidth={1.7} aria-hidden="true" />
              ) : (
                <Pin size={13} strokeWidth={1.7} aria-hidden="true" />
              )}
            </button>
            {addable ? (
              <button
                type="button"
                className="ws-iconbtn sb-act"
                aria-label={`Add a worktree to ${workspace.name}`}
                title="Add worktree"
                aria-expanded={adding}
                onClick={() => setAdding(true)}
              >
                <PlusIcon size={13} />
              </button>
            ) : null}
            {closable ? (
              <button
                type="button"
                className="ws-iconbtn sb-act sb-act-close"
                aria-label={`Close workspace ${workspace.name}`}
                title={
                  nested
                    ? `Close workspace (deletes its ${workspace.worktrees.length} worktrees)`
                    : "Close workspace"
                }
                onClick={() => void closeWorkspace(workspace)}
              >
                <XIcon size={13} />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      <WorktreeList
        workspace={workspace}
        adding={adding}
        from={at + 1}
        onAddDone={(byKey) => {
          refocus.current = byKey;
          setAdding(false);
        }}
      />
    </Row>
  );
}

/**
 * A workspace that has no worktree yet. Its name is a field: typing one and
 * pressing Enter (or leaving the field) creates the worktree for that branch,
 * and the row becomes that workspace. Left alone, the agent asked here names
 * it by creating the worktree itself. Close drops the draft; nothing is on disk.
 */
function DraftRow({
  row,
  index,
  at,
  names,
  now,
  rowRef,
}: {
  row: Presence<Workspace>;
  index: number;
  at: number;
  /** The names of the providers, by id. */
  names: Record<string, string>;
  now: number;
  rowRef: (element: HTMLLIElement | null) => void;
}) {
  const workspace = row.item;
  const selected = useWorkspace((state) => state.workspaceId === workspace.id);
  const selectWorkspace = useWorkspace((state) => state.selectWorkspace);
  const discardDraft = useWorkspace((state) => state.discardDraft);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();

  // Not the state: Enter disables the field, which takes its focus, which is
  // a second request to name it before the state has been drawn.
  const naming = useRef(false);
  const commit = async () => {
    if (naming.current || name.trim() === "") return;
    naming.current = true;
    setBusy(true);
    setError(null);
    try {
      await nameDraft(workspace, name);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      // Refused: the name can be changed. Named, this row is on its way out
      // and is not named again as it goes.
      naming.current = false;
    }
    setBusy(false);
  };

  return (
    <Row
      entering={row.entering}
      leaving={row.leaving}
      order={at}
      className="sb-ws sb-ws-draft"
      rowRef={rowRef}
    >
      <div className="sb-ws-main sb-acted">
        {/* A press anywhere on the row selects it; the keyboard gets there through the name field, which selects on focus. */}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: the row holds a field, so it cannot be a button */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: as above */}
        <div
          className={selected ? "sb-row sb-row-ws sb-draft sb-sel" : "sb-row sb-row-ws sb-draft"}
          aria-current={selected ? "true" : undefined}
          title="This workspace has no worktree yet. Name it to create one, or ask an agent here: it creates one and names it."
          onClick={(event) => {
            selectWorkspace(workspace.id);
            // In the field the name is typed: the phone's drawer stays for that.
            if (!(event.target instanceof HTMLInputElement))
              useDrawerStore.getState().setOpen(false);
          }}
        >
          {busy ? (
            <span className="sb-ico">
              <LoaderMark />
            </span>
          ) : null}
          <span className="sb-text">
            <input
              className="sb-branch sb-name"
              value={name}
              placeholder="Name this workspace"
              aria-label="Workspace name"
              aria-describedby={error ? errorId : undefined}
              aria-invalid={error ? true : undefined}
              disabled={busy || row.leaving}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              onChange={(event) => {
                setName(event.target.value);
                setError(null);
              }}
              onFocus={() => {
                const { open, setOpen } = useDrawerStore.getState();
                selectWorkspace(workspace.id);
                // Selecting closes the phone's drawer, and the field is in it.
                setOpen(open);
              }}
              onBlur={() => {
                // Leaving for another app is not done naming.
                if (document.hasFocus()) void commit();
              }}
              onKeyDown={(event) => {
                // The Return that picks a word while typing Japanese or Chinese.
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  void commit();
                } else if (event.key === "Escape" && (name !== "" || error !== null)) {
                  event.stopPropagation();
                  setName("");
                  setError(null);
                }
              }}
            />
            {error ? (
              <span className="sb-sub sb-name-error" id={errorId} role="alert">
                {error}
              </span>
            ) : busy ? (
              <span className="sb-sub">Creating the worktree…</span>
            ) : (
              <span className="sb-subline">
                <Subtitle workspace={workspace} names={names} now={now} />
              </span>
            )}
          </span>
          <span className="sb-meta">
            <span
              className="sb-dot"
              data-status={workspace.status}
              data-unseen={workspace.unseen || undefined}
              aria-hidden="true"
            />
            {index >= 0 && index < 9 ? (
              <span className="sb-hint">{formatShortcut(`Mod+${index + 1}`)}</span>
            ) : null}
          </span>
        </div>
        <div className="sb-acts">
          <button
            type="button"
            className="ws-iconbtn sb-act sb-act-close"
            aria-label="Discard the new workspace"
            title="Discard this workspace (its open tabs move to the main workspace)"
            disabled={busy}
            // The press must not take the focus from the name field first: leaving it names the draft.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => discardDraft(workspace.id)}
          >
            <XIcon size={13} />
          </button>
        </div>
      </div>
    </Row>
  );
}

/**
 * Whether a scrolling list has rows out of sight above and below what it
 * shows. Two pixels of slack: sizes are rounded, and a list at its end must
 * not say there is more.
 */
export function scrollHints(list: {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}): { above: boolean; below: boolean } {
  return {
    above: list.scrollTop > 2,
    below: list.scrollHeight - list.clientHeight - list.scrollTop > 2,
  };
}

/**
 * Where a list's rows end, from its top: the height it needs to show them all.
 *
 * Not its `scrollHeight`. That also counts what is only drawn further down: a
 * row on its way in is drawn 8px lower for a moment (`sb-item` in the shell's
 * sidebar.css), and the highlight slides. Measured then, a list whose rows
 * all fit said that it had more, and nothing measured again when the row had
 * arrived: the fade stayed over the last row's second line.
 */
export function rowsEnd(list: HTMLElement): number {
  const last = list.lastElementChild;
  if (!(last instanceof HTMLElement) || last.classList.contains("sb-hl")) return 0;
  const gap = Number.parseFloat(getComputedStyle(last).marginBottom);
  return last.offsetTop + last.offsetHeight + (Number.isFinite(gap) ? gap : 0);
}

/** The Workspaces list, with the highlight that slides to the selected row. */
function WorkspaceList({ rows }: { rows: Presence<Workspace>[] }) {
  const workspaceId = useWorkspace((state) => state.workspaceId);
  const reveal = useCanReveal();
  const names = useHarnessNames(
    rows.some((row) => row.item.harness !== null || (row.item.opener ?? null) !== null),
  );
  const now = useNow(
    rows.some((row) => row.item.status !== "idle" && typeof row.item.since === "number"),
  );

  const highlight = useRef<HTMLLIElement>(null);
  const elements = useRef(new Map<string, HTMLLIElement>());
  const selected = useRef(workspaceId);
  selected.current = workspaceId;

  const place = useCallback(() => {
    const bar = highlight.current;
    if (!bar) return;
    const row = selected.current === null ? undefined : elements.current.get(selected.current);
    bar.classList.toggle("sb-on", row !== undefined);
    if (!row) {
      // Not left where the last selected row was: past the rows that remain
      // it would give the list something to scroll to.
      bar.style.transform = "";
      bar.style.height = "";
      return;
    }
    bar.style.transform = `translateY(${row.offsetTop}px)`;
    bar.style.height = `${row.offsetHeight}px`;
  }, []);

  /** Puts the highlight where it belongs without sliding there. */
  const snap = useCallback(() => {
    const bar = highlight.current;
    if (!bar) return;
    bar.style.transition = "none";
    place();
    void bar.offsetHeight;
    bar.style.transition = "";
  }, [place]);

  // While rows collapse or grow the selected row moves: keep the highlight
  // glued to it frame by frame.
  const following = useRef({ until: 0, frame: 0 });
  const follow = useCallback(() => {
    const state = following.current;
    state.until = performance.now() + ROW_MS + 60;
    if (state.frame !== 0) return;
    if (highlight.current) highlight.current.style.transition = "none";
    const tick = () => {
      place();
      if (performance.now() < state.until) {
        state.frame = requestAnimationFrame(tick);
        return;
      }
      state.frame = 0;
      const bar = highlight.current;
      if (bar) {
        void bar.offsetHeight;
        bar.style.transition = "";
      }
    };
    state.frame = requestAnimationFrame(tick);
  }, [place]);

  // The list scrolls inside the section, which is as tall as the tray lets
  // it be (sidebar.css). Two things CSS cannot know: whether rows are out of
  // sight (the fades and chevrons), and how tall all the rows are together
  // (the section gives way to the lists below it only down to that, or to
  // its share of the tray).
  const scroller = useRef<HTMLUListElement>(null);
  const measure = useCallback(() => {
    const list = scroller.current;
    const wrap = list?.parentElement;
    if (!list || !wrap) return;
    const rows = rowsEnd(list);
    const { above, below } = scrollHints({
      scrollTop: list.scrollTop,
      clientHeight: list.clientHeight,
      scrollHeight: rows,
    });
    wrap.toggleAttribute("data-more-above", above);
    wrap.toggleAttribute("data-more-below", below);
    const section = wrap.parentElement;
    if (!section) return;
    // Where the list starts, not the section's height less the list's: that
    // height follows from this number, so it would only ever grow.
    const head = wrap.offsetTop - section.offsetTop;
    section.style.setProperty("--sb-ws-need", `${head + rows + 1}px`);
  }, []);

  const before = useRef<Presence<Workspace>[] | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the selection and every row change move the highlight
  useLayoutEffect(() => {
    measure();
    const previous = before.current;
    before.current = rows;
    if (previous === null) snap();
    else if (!sameRows(previous, rows) && !reducedMotion()) follow();
    else if (following.current.frame === 0) place();
  }, [rows, workspaceId, names, now, follow, place, snap, measure]);

  // A row grows or shrinks by itself too: its worktrees nested under it come
  // and go, and its "Add worktree" field opens. The highlight follows.
  const observer = useRef<ResizeObserver | null>(null);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    // A frame later: measuring can resize the list, which is observed too, and
    // the browser reports that as an error ("ResizeObserver loop").
    let frame = 0;
    const remeasure = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    const watching = new ResizeObserver(() => {
      remeasure();
      if (!reducedMotion()) follow();
      else if (following.current.frame === 0) place();
    });
    observer.current = watching;
    for (const element of elements.current.values()) watching.observe(element);
    // The list's own box changes with the tray and with the lists below it.
    const boxed = new ResizeObserver(remeasure);
    if (scroller.current) boxed.observe(scroller.current);
    return () => {
      watching.disconnect();
      boxed.disconnect();
      cancelAnimationFrame(frame);
      observer.current = null;
    };
  }, [follow, place, measure]);

  useEffect(() => {
    const state = following.current;
    // Row heights depend on the web font: measure again once it is in.
    let current = true;
    void document.fonts?.ready?.then(() => {
      if (current) snap();
    });
    const resized = () => {
      if (state.frame === 0) snap();
    };
    window.addEventListener("resize", resized);
    return () => {
      current = false;
      window.removeEventListener("resize", resized);
      if (state.frame !== 0) cancelAnimationFrame(state.frame);
      state.frame = 0;
      if (highlight.current) highlight.current.style.transition = "";
    };
  }, [snap]);

  let live = 0;
  return (
    <div className="sb-ws-scroll">
      <ul className="sb-list sb-ws-list" ref={scroller} onScroll={measure}>
        <li className="sb-hl" ref={highlight} aria-hidden="true" />
        {rows.map((row, position) => {
          const workspace = row.item;
          const index = row.leaving ? -1 : live++;
          const rowRef = (element: HTMLLIElement | null) => {
            const before = elements.current.get(workspace.id);
            if (before && before !== element) observer.current?.unobserve(before);
            if (element) {
              // What a drag looks for (app/shell/workspaceDrop.ts).
              element.dataset.ws = workspace.id;
              elements.current.set(workspace.id, element);
              observer.current?.observe(element);
            } else elements.current.delete(workspace.id);
          };
          if (workspace.draft) {
            return (
              <DraftRow
                key={workspace.id}
                row={row}
                index={index}
                at={1 + position}
                names={names}
                now={now}
                rowRef={rowRef}
              />
            );
          }
          return (
            <WorkspaceRow
              key={workspace.id}
              row={row}
              index={index}
              at={1 + position}
              names={names}
              opener={workspace.opener ? (names[workspace.opener] ?? workspace.opener) : null}
              now={now}
              reveal={reveal}
              rowRef={rowRef}
            />
          );
        })}
      </ul>
      {/* Shown while rows are out of sight that way (data-more-above, -below). */}
      <span className="sb-more sb-more-above" aria-hidden="true">
        <ChevronUp size={12} />
      </span>
      <span className="sb-more sb-more-below" aria-hidden="true">
        <ChevronDown size={12} />
      </span>
    </div>
  );
}

interface ToolTab {
  id: string;
  tab: Tab;
  paneId: string;
}

/** What a row says for a drawing that has no name of its own: its file's. */
function fallbackTitle(tab: Tab): string | undefined {
  if (tab.kind !== "draw" || !tab.ref) return undefined;
  return (
    tab.ref
      .split("/")
      .pop()
      ?.replace(/\.excalidraw$/, "") || undefined
  );
}

/** The harness an agent tab talks to, by name: what its row says until a name is typed. */
function useHarnessName(tab: Tab): string | undefined {
  const fallback = useWorkspace((state) =>
    tab.kind === "agent" ? tabWorkspace(state, tab)?.harness : undefined,
  );
  const provider = useAgentData((state) =>
    tab.ref ? state.chats?.find((candidate) => candidate.id === tab.ref)?.provider : undefined,
  );
  const providers = useAgentData((state) => state.providers);
  const models = useAgentData((state) => state.models);
  const picked = useAgentData((state) => state.picked);
  if (tab.kind !== "agent") return undefined;
  return providerName(
    providers,
    provider ?? harnessFor(tab.id, { providers, models, picked }, fallback),
  );
}

/** Where the keyboard goes when a row's tab was closed with it: the next row, the one before, the list's "+". */
function afterClose(from: HTMLElement): HTMLElement | null {
  const item = from.closest("li");
  const row = (sibling: Element | null | undefined, step: "next" | "previous") => {
    let at = sibling;
    while (at) {
      const button = at.matches(".sb-leaving")
        ? null
        : at.querySelector<HTMLElement>("button.sb-row");
      if (button) return button;
      at = step === "next" ? at.nextElementSibling : at.previousElementSibling;
    }
    return null;
  };
  return (
    row(item?.nextElementSibling, "next") ??
    row(item?.previousElementSibling, "previous") ??
    from.closest("section")?.querySelector<HTMLElement>(".sb-head button") ??
    null
  );
}

/**
 * One open tab: a button that shows it, and a close button laid over the
 * row's right edge on hover. Double-click (or F2) turns the name into a field.
 */
function ToolRow({
  row,
  at,
  active,
  RowLabel,
}: {
  row: Presence<ToolTab>;
  at: number;
  active: boolean;
  RowLabel?: ComponentType<{ tab: Tab }>;
}) {
  const { tab, paneId } = row.item;
  const activateTab = useWorkspace((state) => state.activateTab);
  const closeTab = useWorkspace((state) => state.closeTab);
  const renaming = useIsRenaming(tab.id, "sidebar") && !row.leaving;
  const button = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const harness = useHarnessName(tab);
  const { Icon, Label, label } = tabKind(tab.kind);
  const touch = useTouchOnly();
  /** The name the tab gives itself. */
  const automatic = tab.title ?? fallbackTitle(tab) ?? harness ?? label;
  const title = tabTitle(tab) ?? fallbackTitle(tab);
  const called = title ?? automatic;

  // Back on the row once the name was typed with the keyboard.
  useEffect(() => {
    if (renaming || !refocus.current) return;
    refocus.current = false;
    button.current?.focus();
  }, [renaming]);

  return (
    <Row
      entering={row.entering}
      leaving={row.leaving}
      instant={row.instant}
      order={at}
      className="sb-tool"
    >
      {renaming ? (
        <div className={active ? "sb-row sb-active sb-renaming" : "sb-row sb-renaming"}>
          <span className="sb-ico">
            <Icon size={14} />
          </span>
          <RenameField
            tab={tab}
            className="sb-name sb-tab-name"
            placeholder={automatic}
            onDone={(byKey) => {
              refocus.current = byKey;
            }}
          />
        </div>
      ) : (
        <button
          type="button"
          ref={button}
          className={active ? "sb-row sb-active" : "sb-row"}
          aria-current={active ? "true" : undefined}
          title={touch ? called : `${called}\nDouble-click to rename`}
          onClick={() => {
            // Without a repository the welcome screen is over the tabs.
            useShell.getState().dismissWelcome();
            activateTab(paneId, tab.id);
            // The phone's drawer closes by itself only when another kind of tab comes forward.
            useDrawerStore.getState().setOpen(false);
          }}
          onDoubleClick={() => startRename(tab.id, "sidebar")}
          // Onto a workspace's row: the tab moves into that workspace. An agent's tab goes where its agent goes.
          onPointerDown={(event) => {
            if (row.leaving || tab.kind === "agent") return;
            armRowDrag(event.nativeEvent, event.currentTarget, { kind: "tab", tabId: tab.id });
          }}
          onKeyDown={(event) => {
            if (event.key !== "F2") return;
            event.preventDefault();
            startRename(tab.id, "sidebar");
          }}
        >
          {/* A label made for a row (the agent's: its status dot, and the typed name) comes first. */}
          {RowLabel ? (
            <span className="sb-tab">
              <RowLabel tab={tab} />
            </span>
          ) : title ? (
            <>
              <span className="sb-ico">
                <Icon size={14} />
              </span>
              <span className="sb-title">{title}</span>
              {tab.sub ? (
                <>
                  <span className="sr-only">, </span>
                  <span className="sb-sub">{tab.sub}</span>
                </>
              ) : null}
            </>
          ) : Label ? (
            <span className="sb-tab">
              <Label tab={tab} active={active} />
            </span>
          ) : (
            <>
              <span className="sb-ico">
                <Icon size={14} />
              </span>
              <span className="sb-title">{label}</span>
            </>
          )}
          {tab.dirty ? (
            <>
              <span className="sb-unsaved" aria-hidden="true" />
              <span className="sr-only">, unsaved changes</span>
            </>
          ) : null}
        </button>
      )}
      {renaming ? null : (
        <div className="sb-acts sb-acts-tab">
          <button
            type="button"
            className="ws-iconbtn sb-act sb-act-close"
            aria-label={`Close ${called}${tab.dirty ? " (unsaved changes)" : ""}`}
            title="Close"
            onClick={(event) => {
              // Closed with the keyboard, the keyboard needs somewhere to be.
              const next = event.detail === 0 ? afterClose(event.currentTarget) : null;
              closeTab(paneId, tab.id);
              const gone = !everyTab(useWorkspace.getState()).some((other) => other.id === tab.id);
              if (gone) next?.focus();
            }}
          >
            <XIcon size={13} />
          </button>
        </div>
      )}
    </Row>
  );
}

/** The open tabs of one kind in the selected workspace, and a button to open another. */
function ToolList({
  kind,
  title,
  add,
  shortcut,
  command,
  onAdd,
  RowLabel,
  rows,
  from,
  more,
}: {
  kind: TabKind;
  title: string;
  add: string;
  /** Keys that do what the "+" does, shown in its tooltip. */
  shortcut?: string;
  /** The command the "+" does, when it has one with keys: marked while Mod is held. */
  command?: string;
  /** What the "+" does. Default: opens a new tab of the kind. */
  onAdd?: () => void;
  /**
   * What a row shows for a tab without a name, in place of the kind's
   * `Label`. A row is a button: a `Label` that holds a button needs this.
   */
  RowLabel?: ComponentType<{ tab: Tab }>;
  rows: Presence<ToolTab>[];
  from: number;
  /** Rows after the tabs'. */
  more?: ReactNode;
}) {
  const offered = useOffered(kind);
  // The tab in front in the focused pane: its row is lit.
  const front = useWorkspace((state) => (state.repo ? focusedTab(state)?.id : undefined));
  const openTab = useWorkspace((state) => state.openTab);

  if (!offered && rows.length === 0) return null;
  return (
    <section className="sb-tools" aria-label={title}>
      <div
        className={
          more || rows.some((row) => !row.leaving)
            ? "sb-item sb-head"
            : "sb-item sb-head sb-head-empty"
        }
        style={order(from)}
      >
        <h2 className="sb-label">{title}</h2>
        {offered ? (
          <button
            type="button"
            className="ws-iconbtn"
            aria-label={add}
            title={shortcut ? withKeys(add, shortcut) : add}
            data-command={command}
            onClick={() => {
              if (onAdd) onAdd();
              else openTab(kind, { fresh: true });
              // The new tab is in front, under the phone's drawer.
              useDrawerStore.getState().setOpen(false);
            }}
          >
            <PlusIcon size={14} />
          </button>
        ) : null}
      </div>
      <ul className="sb-list">
        {rows.map((row, index) => (
          <ToolRow
            key={row.item.id}
            row={row}
            at={from + 1 + index}
            active={!row.leaving && front === row.item.tab.id}
            RowLabel={RowLabel}
          />
        ))}
        {more}
      </ul>
    </section>
  );
}

function useToolTabs(kind: TabKind): Presence<ToolTab>[] {
  const panes = useWorkspace((state) => state.panes);
  // Another workspace's tabs are another list: swapped, not collapsed and grown.
  const scope = useWorkspace((state) => state.workspaceId);
  const open = useMemo(
    () =>
      panes.flatMap((pane) =>
        pane.tabs
          .filter((tab) => tab.kind === kind)
          .map((tab): ToolTab => ({ id: tab.id, tab, paneId: pane.id })),
      ),
    [panes, kind],
  );
  return usePresence(open, scope);
}

/**
 * The agents of the selected workspace that no tab here shows: started on the
 * computer, or left at work when their tab was closed. The Environment tray
 * lists them; a phone has none.
 */
function useTablessAgents(): { workspaceId: string; agents: AgentRow[] } | null {
  const workspace = useSelectedWorkspace();
  const chats = useEnv((state) => state.chats);
  const sessions = useEnv((state) => state.sessions);
  const providers = useEnv((state) => state.providers);
  const parked = useWorkspace((state) => state.parked);
  const panes = useWorkspace((state) => state.panes);
  return useMemo(() => {
    if (!workspace) return null;
    const shown = new Set(
      [panes, ...Object.values(parked).map((stage) => stage.panes)]
        .flat()
        .flatMap((pane) => pane.tabs)
        .filter((tab) => tab.kind === "agent")
        .map((tab) => tab.ref),
    );
    const agents = agentRows({ chats, sessions, providers }, workspace);
    return { workspaceId: workspace.id, agents: agents.filter((agent) => !shown.has(agent.id)) };
  }, [workspace, chats, sessions, providers, parked, panes]);
}

const AGENT_WORDS: Record<AgentRow["status"], string> = {
  idle: "",
  working: ", working",
  needs: ", needs you",
  done: ", done",
  failed: ", failed",
};

/** An agent with no tab. A press opens one. */
function TablessAgent({
  agent,
  workspaceId,
  at,
}: {
  agent: AgentRow;
  workspaceId: string;
  at: number;
}) {
  return (
    <Row entering={false} leaving={false} order={at} className="sb-tool sb-tabless">
      <button
        type="button"
        className="sb-row"
        onClick={() => {
          showAgentTab(workspaceId, agent);
          useDrawerStore.getState().setOpen(false);
        }}
      >
        <span className="sb-tab">
          <span className="st-tab-icon">
            <span
              className="st-dot"
              data-status={agent.status === "failed" ? "done" : agent.status}
              data-unseen={agent.unseen || undefined}
            />
          </span>
          <AgentLogo name={agent.name} />
          <span className="st-tab-title">{agent.name}</span>
          {agent.title ? <span className="ag-tab-chat">{agent.title}</span> : null}
          <span className="sr-only">
            {agent.kind === "terminal" ? ", in a terminal" : ""}
            {AGENT_WORDS[agent.status]}
          </span>
        </span>
      </button>
    </Row>
  );
}

/**
 * What the drags do, for the keyboard: pin the selected workspace, move it
 * up or down the list, move the tab in front into another workspace, and
 * move the selected workspace's current branch, when it holds several, to
 * another workspace or into one of its own.
 */
function useArrangeCommands(): Command[] {
  const workspaces = useWorkspace((state) => state.workspaces);
  const selected = useSelectedWorkspace();
  const front = useWorkspace((state) => (state.repo ? focusedTab(state) : undefined));
  return useMemo(() => {
    const { pinWorkspace, placeWorkspace } = useWorkspace.getState();
    const movable = selected !== undefined && !selected.draft;
    const pinned = selected?.pinned ?? false;
    const step = (by: 1 | -1) =>
      selected ? stepWorkspace(workspaces, selected.id, by) : undefined;
    const up = step(-1);
    const down = step(1);
    const keywords = ["sidebar", "order", "reorder", "arrange", "pin"];
    // The branch new tabs open in, of a workspace that would still hold one without it.
    const branch =
      selected && isGroup(selected) && !selected.main && selected.worktrees.length > 1
        ? selected.worktrees.find((worktree) => worktree.path === selected.path && !worktree.main)
        : undefined;
    return [
      {
        id: "workspace.pin",
        title: pinned ? "Unpin this workspace" : "Pin this workspace to the top",
        group: "Workspace",
        keywords,
        enabled: movable,
        run: () => {
          if (selected) pinWorkspace(selected.id, !pinned);
        },
      },
      {
        id: "workspace.moveUp",
        title: "Move this workspace up",
        group: "Workspace",
        keywords,
        enabled: movable && up !== undefined,
        run: () => {
          if (selected && up !== undefined) placeWorkspace(selected.id, up);
        },
      },
      {
        id: "workspace.moveDown",
        title: "Move this workspace down",
        group: "Workspace",
        keywords,
        enabled: movable && down !== undefined,
        run: () => {
          if (selected && down !== undefined) placeWorkspace(selected.id, down);
        },
      },
      ...(selected && branch
        ? [
            ...workspaces
              .filter((workspace) => takesBranch(workspace, selected.id))
              .map(
                (workspace): Command => ({
                  id: `workspace.moveBranch.${workspace.id}`,
                  title: `Move ${branch.branch} to workspace: ${workspace.name}`,
                  group: "Workspace",
                  keywords: ["worktree", "branch", "drag"],
                  run: () => void moveToWorkspace(branch, workspace),
                }),
              ),
            {
              id: "workspace.moveBranch.own",
              title: `Move ${branch.branch} to a workspace of its own`,
              group: "Workspace",
              keywords: ["worktree", "branch", "split", "drag"],
              run: () => void moveToWorkspace(branch, null),
            },
          ]
        : []),
      ...(front && front.kind !== "agent"
        ? workspaces
            .filter((workspace) => takesTab(front.id, workspace.id))
            .map(
              (workspace): Command => ({
                id: `workspace.takeTab.${workspace.id}`,
                title: `Move this tab to workspace: ${workspace.name}`,
                group: "Workspace",
                keywords: ["tab", "send", "drag"],
                run: () => void dropTabOnWorkspace(front.id, workspace.id),
              }),
            )
        : []),
    ];
  }, [workspaces, selected, front]);
}

/** One repository's lists. Keyed by repository, so switching does not animate every row. */
function Lists() {
  const listed = useWorkspace((state) => state.workspaces);
  const hasRepo = useWorkspace((state) => state.repo !== null);
  // Closing the repository empties the list at once; the rows stay drawn so
  // they can fade while the tray shrinks back to the pill.
  const kept = useRef(listed);
  if (hasRepo) kept.current = listed;
  const workspaces = usePresence(kept.current);
  // A narrow screen has no Environment tray: the drawer is where the agents are.
  const narrow = useNarrow();
  const tabless = useTablessAgents();
  const others = narrow && tabless ? tabless.agents : [];
  const agents = useToolTabs("agent");
  const terminals = useToolTabs("term");
  const browsers = useToolTabs("browser");
  const editors = useToolTabs("editor");
  const editing = useOffered("editor");
  // A phone opens no files, only the review of what changed.
  const onlyChanges = !editing && editors.every((row) => parseReviewRef(row.item.tab.ref) !== null);
  const drawings = useToolTabs("draw");
  const afterWorkspaces = 1 + workspaces.length;
  const afterAgents = afterWorkspaces + (narrow ? 1 + agents.length + others.length : 0);
  const afterTerminals = afterAgents + 1 + terminals.length;
  const afterBrowsers = afterTerminals + 1 + browsers.length;
  const afterEditors = afterBrowsers + 1 + editors.length;
  // A draft needs the repository's main worktree to stand on: not before the daemon has listed it.
  const canAdd = useWorkspace((state) => state.repo !== null && !state.repo.provisional);
  const newDraft = useWorkspace((state) => state.newDraft);
  const pullCommands = usePullCommands();
  const arrangeCommands = useArrangeCommands();
  const commands: Command[] = [
    {
      id: "workspace.draft",
      title: "New workspace without a name",
      group: "Workspace",
      keywords: ["temporary", "draft", "unnamed", "worktree", "agent", "add", "create"],
      enabled: canAdd,
      run: () => void newDraft(),
    },
    ...pullCommands,
    ...arrangeCommands,
  ];
  useCommands(commands);
  return (
    <>
      <section className="sb-ws-sec" aria-label="Workspaces">
        <div className="sb-item sb-head sb-head-first" style={order(0)}>
          <h2 className="sb-label">Workspaces</h2>
          <button
            type="button"
            className="ws-iconbtn"
            aria-label="New workspace"
            title="New workspace: no name and no worktree until you name it or an agent creates one"
            disabled={!canAdd}
            onClick={() => {
              const { open, setOpen } = useDrawerStore.getState();
              newDraft();
              // Its name is typed here: the phone's drawer stays, though another workspace is selected.
              setOpen(open);
            }}
          >
            <PlusIcon size={14} />
          </button>
        </div>
        <WorkspaceList rows={workspaces} />
      </section>
      {narrow ? (
        <ToolList
          kind="agent"
          title="Agents"
          add="New agent"
          shortcut={NEW_AGENT_SHORTCUT[0]}
          command="agents.newTab"
          onAdd={newAgentTab}
          RowLabel={AgentName}
          rows={agents}
          from={afterWorkspaces}
          more={
            tabless && others.length > 0
              ? others.map((agent, index) => (
                  <TablessAgent
                    key={agent.key}
                    agent={agent}
                    workspaceId={tabless.workspaceId}
                    at={afterWorkspaces + 1 + agents.length + index}
                  />
                ))
              : undefined
          }
        />
      ) : null}
      <ToolList
        kind="term"
        title="Terminals"
        add="New terminal"
        command="terminal.new"
        onAdd={newTerminalTab}
        rows={terminals}
        from={afterAgents}
      />
      <ToolList
        kind="browser"
        title="Browsers"
        add="New browser tab"
        rows={browsers}
        from={afterTerminals}
      />
      <ToolList
        kind="editor"
        title={onlyChanges ? "Changes" : "Editor"}
        add="New editor tab"
        rows={editors}
        from={afterBrowsers}
      />
      <ToolList
        kind="draw"
        title="Drawings"
        add="New drawing"
        rows={drawings}
        from={afterEditors}
      />
    </>
  );
}

export function SidebarContents() {
  const repoId = useWorkspace((state) => state.repo?.id ?? null);
  // Without a repository the last one's lists stay (hidden, inert) until another opens.
  const shown = useRef("");
  if (repoId !== null) shown.current = repoId;
  return (
    <nav className="sb-lists" aria-label="Workspace">
      <Lists key={shown.current} />
      <NewWorkspace />
    </nav>
  );
}
