import { Eye, EyeOff, Play, Plus, RefreshCw, Settings2, Trash2, X } from "lucide-react";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { type Command, useCommands } from "../../app/commands";
import { toast } from "../../app/overlays";
import { useShell } from "../../app/store";
import { branchTitle } from "../../app/workspace/naming";
import {
  leaveRepo,
  leaveWorktree,
  samePath,
  selectWorktree,
  worksIn,
} from "../../app/workspace/store";
import { offerWorktrees } from "../../app/workspace/sync";
import { DaemonError, getDaemon, onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { fetchChats } from "../agents/chat";
import { commandsWarning, countChats, deleteChats } from "../agents/housekeeping";
import { revealSidebar } from "../mobile/drawer";
import {
  type Activity,
  activity,
  addRepo,
  agentsIn,
  createWorktree,
  hideWorktree,
  inUse,
  isHidden,
  listWorktrees,
  moveWorktree,
  NO_ACTIVITY,
  type Repo,
  type RepoWorktrees,
  removeRepo,
  removeWorktree,
  showWorktree,
  terminalsIn,
  type WorkspaceGroup,
  type Worktree,
} from "./api";
import "./worktrees.css";
import { Loader, LoaderMark } from "../../app/ui/Loader";
import { PullBadge } from "./PullBadge";
import { describePull, openPull, pullLink, refreshPulls, usePull } from "./pulls";
import { SetupForm } from "./Setup";
import { startSetup } from "./setups";

/**
 * What a command asks one part of the panel to do, for the state that lives
 * there. `target` is a repository id or a worktree path.
 */
interface Ask {
  kind: "new" | "forget" | "remove" | "add";
  target?: string;
}

function messageOf(error: unknown): string {
  if (!(error instanceof Error) || !error.message) return "Something went wrong.";
  // The daemon labels every 400 this way; the label tells the user nothing.
  return error.message.replace(/^invalid request: /, "");
}

/** What to call a worktree in the list: its branch, else what HEAD is. */
export function worktreeLabel(worktree: Worktree): string {
  if (worktree.branch) return worktree.branch;
  if (worktree.bare) return "bare repository";
  if (worktree.head) return worktree.head.slice(0, 7);
  return worktree.path.split("/").filter(Boolean).pop() ?? worktree.path;
}

/**
 * What a workspace is called, as the sidebar calls it: its name, else its
 * first worktree's branch read as a title; main's is its branch as it is.
 */
export function groupName(group: WorkspaceGroup, worktrees: Worktree[]): string {
  if (group.name) return group.name;
  const first = worktrees.find((worktree) => samePath(worktree.path, group.worktrees[0] ?? ""));
  if (!first) return "workspace";
  return first.main ? worktreeLabel(first) : branchTitle(worktreeLabel(first));
}

/** "Own workspace", sent as `workspace: null`. */
const OWN = "\u0000own";

/**
 * Which workspace a worktree is in, and a menu that moves it to another one
 * or to one of its own. Only where the daemon keeps workspaces as groups; the
 * main worktree cannot move, and nothing moves into main's.
 */
function WorkspaceOf({
  worktree,
  groups,
  worktrees,
  onChanged,
}: {
  worktree: Worktree;
  groups: WorkspaceGroup[];
  worktrees: Worktree[];
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const label = worktreeLabel(worktree);
  const own = groups.find((group) => group.id === worktree.workspace);
  if (!own) return null;
  const name = groupName(own, worktrees);
  const movable = !worktree.main && !own.id.startsWith("main:");
  const targets = groups.filter((group) => group.id !== own.id && !group.id.startsWith("main:"));
  const alone = own.worktrees.length <= 1;

  const move = async (to: string) => {
    if (to === "") return;
    setBusy(true);
    try {
      await moveWorktree({
        repo: worktree.repo,
        path: worktree.path,
        workspace: to === OWN ? null : to,
      });
      onChanged();
    } catch (failure) {
      toast(`Could not move ${label}: ${messageOf(failure)}`);
    }
    setBusy(false);
  };

  return (
    <>
      <span className="wt-ws" title={`In the workspace ${name}`}>
        <span className="sr-only">In the workspace </span>
        {name}
      </span>
      {movable && (targets.length > 0 || !alone) ? (
        <select
          className="wt-move"
          aria-label={`Move ${label} to a workspace`}
          title="Move to another workspace"
          value=""
          disabled={busy}
          onChange={(event) => void move(event.target.value)}
        >
          <option value="">Move to…</option>
          {targets.map((group) => (
            <option key={group.id} value={group.id}>
              {groupName(group, worktrees)}
            </option>
          ))}
          {alone ? null : <option value={OWN}>Own workspace</option>}
        </select>
      ) : null}
    </>
  );
}

const SETUP_FLAG = {
  waiting: "setup waits for you",
  running: "setting up",
  done: "set up",
  failed: "setup failed",
};

function flagsOf(worktree: Worktree): string[] {
  const flags: string[] = [];
  if (worktree.detached) flags.push("detached");
  if (worktree.locked) flags.push("locked");
  if (worktree.prunable) flags.push("missing");
  // Made outside the app: listed here, not among the workspaces, until shown.
  if (isHidden(worktree)) flags.push("not in workspaces");
  if (worktree.setup) flags.push(SETUP_FLAG[worktree.setup.state]);
  return flags;
}

type Listed = "yes" | "no" | "unknown";

/**
 * Whether `path` is a worktree that `now` lists as a place to work. `before`
 * is the list shown until now: it says which repository the path belonged to,
 * so that a repository that cannot be read at the moment only makes the answer
 * unknown for its own worktrees.
 */
function listed(path: string, now: RepoWorktrees[], before: RepoWorktrees[] | null): Listed {
  const holds = (entry: RepoWorktrees) =>
    entry.worktrees.some((worktree) => !worktree.prunable && samePath(worktree.path, path));
  if (now.some(holds)) return "yes";
  const owner = before?.find(holds)?.repo.id;
  const unread = now.filter((entry) => entry.error !== null);
  if (owner === undefined) return unread.length > 0 ? "unknown" : "no";
  return unread.some((entry) => entry.repo.id === owner) ? "unknown" : "no";
}

function NewWorktreeForm({
  repo,
  onCreated,
  onCancel,
}: {
  repo: Repo;
  onCreated: (worktree: Worktree) => void;
  onCancel: () => void;
}) {
  const [branch, setBranch] = useState("");
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const branchId = useId();
  const pathId = useId();
  const branchInput = useRef<HTMLInputElement>(null);

  // The form appears because the user asked for it, so typing can start at once.
  useEffect(() => branchInput.current?.focus(), []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!branch.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await createWorktree({
        repo: repo.id,
        branch: branch.trim(),
        path: path.trim() || undefined,
      });
      onCreated(created);
    } catch (failure) {
      setError(messageOf(failure));
      setBusy(false);
    }
  };

  return (
    <form className="wt-form" onSubmit={submit} aria-label={`New worktree in ${repo.name}`}>
      <label htmlFor={branchId}>Branch</label>
      <input
        id={branchId}
        value={branch}
        onChange={(event) => setBranch(event.target.value)}
        placeholder="feature/name"
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        ref={branchInput}
      />
      <label htmlFor={pathId}>Path (optional)</label>
      <input
        id={pathId}
        value={path}
        onChange={(event) => setPath(event.target.value)}
        placeholder={`Next to ${repo.name}`}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
      />
      <p className="wt-hint">
        An existing branch, local or on the remote, is checked out; a new name creates a branch.
      </p>
      {error ? (
        <p className="wt-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="wt-actions">
        <button type="submit" className="wt-button wt-primary" disabled={!branch.trim() || busy}>
          {busy ? <LoaderMark /> : null}
          {busy ? "Creating…" : "Create"}
        </button>
        <button type="button" className="wt-button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** Inline confirmation: sidebars are too narrow for a dialog to be pleasant. */
function Confirm({
  question,
  warning,
  confirmLabel,
  children,
  onConfirm,
  onCancel,
  error,
  busy,
}: {
  question: string;
  /** Something the user should know before agreeing. */
  warning?: string | null;
  confirmLabel: string;
  /** A choice that goes with it. */
  children?: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
  error: string | null;
  busy: boolean;
}) {
  return (
    <fieldset className="wt-confirm">
      <legend>{question}</legend>
      {warning ? <p className="wt-warning">{warning}</p> : null}
      {children}
      {error ? (
        <p className="wt-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="wt-actions">
        <button type="button" className="wt-button wt-danger" onClick={onConfirm} disabled={busy}>
          {busy ? <LoaderMark /> : null}
          {confirmLabel}
        </button>
        <button type="button" className="wt-button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </fieldset>
  );
}

function WorktreeRow({
  worktree,
  groups,
  worktrees,
  active,
  agents,
  terminals,
  ask,
  onChanged,
}: {
  worktree: Worktree;
  /** The repository's workspaces; absent on an older daemon. */
  groups: WorkspaceGroup[] | undefined;
  worktrees: Worktree[];
  active: boolean;
  agents: number;
  /** Running terminals in it that are not an agent's own. */
  terminals: number;
  ask: Ask | null;
  onChanged: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set once git has refused a plain removal (uncommitted changes, a lock).
  const [refused, setRefused] = useState(false);
  const label = worktreeLabel(worktree);
  const flags = flagsOf(worktree);
  const hidden = isHidden(worktree);
  // Nothing to open in a bare repository or a directory that is gone, and a
  // worktree that is not a workspace has to be shown among them first.
  const selectable = !worktree.bare && !worktree.prunable && !hidden;
  const pull = usePull(worktree.path);
  // The daemon says which worktrees are workspaces (an older one does not:
  // all are, and there is nothing to choose). The main worktree always is.
  const choosable = typeof worktree.shown === "boolean" && !worktree.main && !worktree.bare;
  const [moving, setMoving] = useState(false);

  const setShown = async (shown: boolean) => {
    setMoving(true);
    try {
      await (shown ? showWorktree(worktree.path) : hideWorktree(worktree.path));
      // No longer a workspace: if it was on screen, the one used before it shows.
      if (!shown) leaveWorktree(worktree.path);
      onChanged();
    } catch (failure) {
      toast(
        `Could not ${shown ? "show" : "hide"} ${label}: ${
          failure instanceof Error ? failure.message : String(failure)
        }`,
      );
    }
    setMoving(false);
  };

  useEffect(() => {
    if (ask?.kind === "remove" && ask.target === worktree.path) setConfirming(true);
  }, [ask, worktree.path]);

  // Its chats are kept unless the person ticks the box, each time anew. The
  // ones counted are the ones deleted.
  const [chats, setChats] = useState<string[]>([]);
  const [withChats, setWithChats] = useState(false);
  /** What deleting them would end, as a sentence. */
  const [commands, setCommands] = useState("");
  useEffect(() => {
    if (!confirming) return;
    let shown = true;
    fetchChats().then(
      async (all) => {
        const own = all.filter((chat) => worksIn(chat, worktree.path)).map((chat) => chat.id);
        const running = own.length > 0 ? await commandsWarning(own) : "";
        if (!shown) return;
        setCommands(running);
        setChats(own);
      },
      // Not known: nothing to offer, and none is deleted.
      () => {},
    );
    return () => {
      shown = false;
      setChats([]);
      setWithChats(false);
      setCommands("");
    };
  }, [confirming, worktree.path]);

  const remove = async () => {
    setBusy(true);
    const unwanted = withChats ? chats : [];
    try {
      // A refusal is shown to the user; confirming again after reading it
      // forces the removal.
      await removeWorktree(worktree.repo, worktree.path, refused);
      // If it was on screen, the workspace used before it shows.
      leaveWorktree(worktree.path);
      onChanged();
      const left = await deleteChats(unwanted);
      if (left > 0) toast(`Could not delete ${countChats(left)} of ${label}.`);
    } catch (failure) {
      setError(messageOf(failure));
      // Only git saying no is worth forcing; a dropped connection is not.
      if (failure instanceof DaemonError && failure.code === "invalid") setRefused(true);
      setBusy(false);
    }
  };

  const cancel = () => {
    setConfirming(false);
    setError(null);
    setRefused(false);
  };

  return (
    <li className="wt-item">
      <div className={`wt-row${active ? " wt-active" : ""}${hidden ? " wt-hidden" : ""}`}>
        <button
          type="button"
          className="wt-select"
          title={
            hidden ? `${worktree.path}\nNot in workspaces: show it there to open it` : worktree.path
          }
          aria-current={active ? "true" : undefined}
          disabled={!selectable}
          // Through the workspace store: it also leaves a draft that stands on this path.
          onClick={() => selectWorktree(worktree.path)}
        >
          {label}
        </button>
        {flags.length > 0 ? <span className="wt-flags">{flags.join(", ")}</span> : null}
        {groups && !hidden ? (
          <WorkspaceOf
            worktree={worktree}
            groups={groups}
            worktrees={worktrees}
            onChanged={onChanged}
          />
        ) : null}
        {pull && pullLink(pull) !== null ? (
          <button
            type="button"
            className="wt-pull"
            // Says what the press does, as the label does.
            title={`Open pull request ${describePull(pull).words}`}
            aria-label={`Open pull request ${describePull(pull).words}`}
            onClick={() => {
              openPull(pull);
              // The page opens in a browser tab, which this dialog would cover.
              useShell.getState().closeSettings();
            }}
          >
            <PullBadge pull={pull} />
          </button>
        ) : pull ? (
          // An address no browser tab can show: the badge, and nothing to press.
          <span className="wt-pull-off" title={`Pull request ${describePull(pull).words}`}>
            <PullBadge pull={pull} />
            <span className="sr-only">Pull request {describePull(pull).words}</span>
          </span>
        ) : null}
        {worktree.dirty ? (
          <span className="wt-dirty" title="Uncommitted changes">
            <span className="sr-only">Uncommitted changes</span>
          </span>
        ) : null}
        {agents > 0 ? (
          <span className="wt-agents" title={`${agents} running`}>
            <span aria-hidden="true">{agents}</span>
            <span className="sr-only">
              {agents === 1 ? "1 agent running" : `${agents} agents running`}
            </span>
          </span>
        ) : null}
        {worktree.setup ? (
          <button
            type="button"
            className="icon-button wt-icon"
            title="Run setup again"
            disabled={worktree.setup.state === "running"}
            onClick={() => void startSetup(worktree.path)}
          >
            <Play size={13} aria-hidden="true" />
            <span className="sr-only">Run the setup of {label} again</span>
          </button>
        ) : null}
        {choosable ? (
          <button
            type="button"
            className="icon-button wt-icon"
            title={hidden ? "Show in workspaces" : "Hide from workspaces"}
            onClick={() => void setShown(hidden)}
            disabled={moving}
          >
            {hidden ? (
              <Eye size={13} aria-hidden="true" />
            ) : (
              <EyeOff size={13} aria-hidden="true" />
            )}
            <span className="sr-only">
              {hidden ? `Show ${label} in workspaces` : `Hide ${label} from workspaces`}
            </span>
          </button>
        ) : null}
        {worktree.main ? null : (
          <button
            type="button"
            className="icon-button wt-icon"
            onClick={() => setConfirming(true)}
            disabled={confirming}
          >
            <Trash2 size={13} aria-hidden="true" />
            <span className="sr-only">Remove worktree {label}</span>
          </button>
        )}
      </div>
      {confirming ? (
        <Confirm
          question={
            refused
              ? `Remove ${label} anyway? Uncommitted work in it will be lost.`
              : `Remove worktree ${label}? Its directory is deleted; the branch is kept.`
          }
          warning={inUse(agents, terminals)}
          confirmLabel={busy ? "Removing…" : refused ? "Force remove" : "Remove"}
          onConfirm={remove}
          onCancel={cancel}
          error={error}
          busy={busy}
        >
          {chats.length > 0 ? (
            <label className="wt-choice">
              <input
                type="checkbox"
                checked={withChats}
                disabled={busy}
                onChange={(event) => setWithChats(event.target.checked)}
              />
              Also delete its {countChats(chats.length)}, for good
            </label>
          ) : null}
          {withChats && commands ? <p className="wt-warning">{commands}</p> : null}
        </Confirm>
      ) : null}
    </li>
  );
}

function RepoSection({
  entry,
  activeWorktree,
  running,
  ask,
  onChanged,
}: {
  entry: RepoWorktrees;
  activeWorktree: string | null;
  running: Activity;
  ask: Ask | null;
  onChanged: () => void;
}) {
  const { repo, worktrees } = entry;
  const [creating, setCreating] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const section = useRef<HTMLLIElement>(null);

  useEffect(() => {
    if (ask?.target !== repo.id) return;
    if (ask.kind === "forget") setConfirming(true);
    if (ask.kind === "new") {
      setCreating(true);
      // A form that was already open does not mount again, so focus it here.
      section.current?.querySelector<HTMLInputElement>(".wt-form input")?.focus();
    }
  }, [ask, repo.id]);

  const forget = async () => {
    setBusy(true);
    try {
      await removeRepo(repo.id);
      // If it was on screen, another open repository shows, else the welcome screen.
      leaveRepo(
        repo.path,
        worktrees.map((worktree) => worktree.path),
      );
      onChanged();
    } catch (failure) {
      setError(messageOf(failure));
      setBusy(false);
    }
  };

  return (
    <li className="wt-repo" ref={section}>
      <div className="wt-repo-head">
        <span className="wt-repo-name" title={repo.path}>
          {repo.name}
        </span>
        <button
          type="button"
          className="icon-button wt-icon"
          onClick={() => setCreating(true)}
          disabled={creating || entry.error !== null}
        >
          <Plus size={14} aria-hidden="true" />
          <span className="sr-only">New worktree in {repo.name}</span>
        </button>
        <button
          type="button"
          className="icon-button wt-icon"
          title="New worktree setup"
          aria-expanded={settingUp}
          onClick={() => setSettingUp(!settingUp)}
          disabled={entry.error !== null}
        >
          <Settings2 size={13} aria-hidden="true" />
          <span className="sr-only">New worktree setup for {repo.name}</span>
        </button>
        <button
          type="button"
          className="icon-button wt-icon"
          onClick={() => setConfirming(true)}
          disabled={confirming}
        >
          <X size={14} aria-hidden="true" />
          <span className="sr-only">Remove repository {repo.name}</span>
        </button>
      </div>

      {confirming ? (
        <Confirm
          question={`Remove ${repo.name} from this list? Nothing on disk is deleted.`}
          confirmLabel={busy ? "Removing…" : "Remove"}
          onConfirm={forget}
          onCancel={() => {
            setConfirming(false);
            setError(null);
          }}
          error={error}
          busy={busy}
        />
      ) : null}

      {settingUp ? <SetupForm repo={repo} onClose={() => setSettingUp(false)} /> : null}

      {creating ? (
        <NewWorktreeForm
          repo={repo}
          onCancel={() => setCreating(false)}
          onCreated={(created) => {
            setCreating(false);
            useShell.getState().setActiveWorktree(created.path);
            onChanged();
          }}
        />
      ) : null}

      {entry.error ? (
        <p className="wt-error" role="alert">
          Could not read this repository: {entry.error}
        </p>
      ) : (
        <ul className="wt-list" aria-label={`Worktrees of ${repo.name}`}>
          {worktrees.map((worktree) => (
            <WorktreeRow
              key={worktree.path}
              worktree={worktree}
              groups={entry.workspaces}
              worktrees={worktrees}
              active={activeWorktree !== null && samePath(worktree.path, activeWorktree)}
              agents={agentsIn(running.agents, worktree.path)}
              terminals={terminalsIn(running.terminals, worktree.path)}
              ask={ask}
              onChanged={onChanged}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function AddRepoForm({
  ask,
  onAdded,
  onRefresh,
}: {
  ask: Ask | null;
  onAdded: () => void;
  onRefresh: () => void;
}) {
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (ask?.kind === "add") input.current?.focus();
  }, [ask]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!path.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await addRepo(path.trim());
      setPath("");
      onAdded();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="wt-add" onSubmit={submit}>
      <label htmlFor={inputId} className="sr-only">
        Repository path
      </label>
      <div className="wt-add-row">
        <input
          id={inputId}
          value={path}
          onChange={(event) => setPath(event.target.value)}
          placeholder="/path/to/repository or ~/…"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          ref={input}
        />
        <button type="submit" className="wt-button" disabled={!path.trim() || busy}>
          {busy ? <LoaderMark /> : null}
          {busy ? "Adding…" : "Add"}
        </button>
        <button
          type="button"
          className="icon-button wt-icon wt-refresh"
          title="Refresh"
          onClick={onRefresh}
        >
          <RefreshCw size={13} aria-hidden="true" />
          <span className="sr-only">Refresh worktrees</span>
        </button>
      </div>
      {error ? (
        <p className="wt-error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

export function WorktreesPanel() {
  const activeWorktree = useShell((state) => state.activeWorktree);
  const daemonStatus = useShell((state) => state.daemonStatus);
  const [repos, setRepos] = useState<RepoWorktrees[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState<Activity>(NO_ACTIVITY);
  const [ask, setAsk] = useState<Ask | null>(null);
  // Only the newest request may update the list, however the replies are ordered.
  const latest = useRef(0);
  const latestActivity = useRef(0);
  // A list request is in flight / something changed while it was.
  const loading = useRef(false);
  const again = useRef(false);
  // The list on screen, and the daemon it came from.
  const shown = useRef<RepoWorktrees[] | null>(null);
  const shownFrom = useRef<string | null>(null);
  // The active worktree as last rendered. The shell store hears of a daemon
  // change before this panel does, and the panel has not rendered in between.
  const activeBefore = useRef(activeWorktree);
  activeBefore.current = activeWorktree;

  const load = useCallback(async () => {
    const request = ++latest.current;
    loading.current = true;
    do {
      again.current = false;
      const from = getDaemon().url;
      try {
        const next = await listWorktrees();
        if (request !== latest.current) return;
        const list = Array.isArray(next) ? next : [];
        // A worktree can disappear without this panel doing it (another
        // window, `git worktree remove` in a terminal): nothing may go on
        // pointing at it, so the workspace used before it shows. Only a list
        // from the daemon the app has settled on counts, so a selection
        // restored at startup survives until then.
        const active = useShell.getState().activeWorktree;
        if (
          active !== null &&
          useShell.getState().daemonStatus === "online" &&
          listed(active, list, shown.current) === "no"
        ) {
          leaveWorktree(active);
        }
        shown.current = list;
        shownFrom.current = from;
        setRepos(list);
        setError(null);
        // The sidebar lists the same worktrees from the workspace store: what
        // was just read (the Refresh button included) must reach it too. As
        // above, only a list from the daemon the app has settled on counts.
        if (useShell.getState().daemonStatus === "online") {
          offerWorktrees(list);
        }
      } catch (failure) {
        if (request !== latest.current) return;
        setError(messageOf(failure));
      }
    } while (again.current);
    loading.current = false;
  }, []);

  /**
   * Reloads because something outside this panel may have changed the
   * worktrees. Unlike `load`, never starts a second request beside one in
   * flight: with `settle` it asks that one to go round again, since its reply
   * may predate the change.
   */
  const refresh = useCallback(
    (settle: boolean) => {
      if (!loading.current) load();
      else if (settle) again.current = true;
    },
    [load],
  );

  const loadActivity = useCallback(async () => {
    const request = ++latestActivity.current;
    const next = await activity();
    if (request === latestActivity.current) setRunning(next);
  }, []);

  useEffect(() => {
    // Reload when the daemon comes (back) online, not on every failed ping.
    if (daemonStatus === "offline") return;
    load();
    loadActivity();
  }, [daemonStatus, load, loadActivity]);

  useEffect(() => {
    // Git is the source of truth. The daemon announces a worktree that was
    // added or removed, also with git in a terminal (`worktrees` events), but
    // not what happens inside one: commits and edits (the dirty dot) reach
    // this list only by asking again. These are the moments something has
    // probably changed.
    const returned = () => {
      if (document.visibilityState === "hidden") return;
      if (useShell.getState().daemonStatus === "offline") return;
      // Focus and visibility arrive together; one request answers both.
      refresh(false);
      loadActivity();
    };
    window.addEventListener("focus", returned);
    document.addEventListener("visibilitychange", returned);

    const stops = [
      subscribe(() => load(), "worktrees"),
      subscribe((event) => {
        loadActivity();
        if (event.kind === "finished") refresh(true);
      }, "agents"),
      subscribe((event) => {
        loadActivity();
        if (event.kind === "exited") refresh(true);
      }, "terminal"),
      // A chat started, ended, was removed or got its worktree. Not its
      // `item` and `delta` events: those are the transcript streaming.
      subscribe((event) => {
        if (event.kind === "session" || event.kind === "removed") loadActivity();
      }, "agent_chat"),
      // Events sent while the stream was down are lost for good.
      subscribe((event) => {
        if (event.kind !== "open" && event.kind !== "lagged") return;
        refresh(true);
        loadActivity();
      }, "connection"),
      onDaemonChange((target) => {
        // Another machine has other repositories, and the active worktree is
        // a path on the machine whose list was showing.
        // The shell store may already have put the worktree remembered for
        // this daemon in its place: that one stays, and so does its memory.
        if (
          shownFrom.current !== null &&
          shownFrom.current !== target.url &&
          useShell.getState().activeWorktree === activeBefore.current
        ) {
          useShell.getState().setActiveWorktree(null);
        }
        shown.current = null;
        shownFrom.current = null;
        setRepos(null);
        setRunning(NO_ACTIVITY);
        load();
        loadActivity();
      }),
    ];
    return () => {
      // Replies still in flight belong to a panel that is gone.
      latest.current++;
      latestActivity.current++;
      window.removeEventListener("focus", returned);
      document.removeEventListener("visibilitychange", returned);
      for (const stop of stops) stop();
    };
  }, [load, loadActivity, refresh]);

  // The rows and forms act on an ask in their own effects, which run before
  // this one. Dropping it here keeps a row that mounts later from acting on it.
  useEffect(() => {
    if (ask) setAsk(null);
  }, [ask]);

  /** Asks from a command: the sidebar may be hidden, and the ask needs it. */
  const request = (next: Ask) => {
    revealSidebar();
    setAsk(next);
  };

  // The shell may hold the path with a trailing slash the daemon's list lacks.
  const isActive = (path: string) => activeWorktree !== null && samePath(path, activeWorktree);
  const entries = repos ?? [];
  const readable = entries.filter((entry) => entry.error === null);
  const activeEntry = entries.find((entry) =>
    entry.worktrees.some((worktree) => isActive(worktree.path)),
  );
  const current = activeEntry?.worktrees.find((worktree) => isActive(worktree.path));
  // A new worktree goes where the user is working, else in the first repository.
  const newIn = activeEntry ?? readable[0];

  const commands: Command[] = [
    {
      id: "worktrees.new",
      title: "New worktree",
      group: "Worktrees",
      keywords: ["branch", "create", "checkout"],
      enabled: newIn !== undefined,
      run: () => newIn && request({ kind: "new", target: newIn.repo.id }),
    },
    // With one repository, "New worktree" already says it all.
    ...(readable.length > 1 ? readable : []).map(
      ({ repo }): Command => ({
        id: `worktrees.new.${repo.id}`,
        title: `New worktree in ${repo.name}`,
        group: "Worktrees",
        keywords: ["branch", "create", "checkout"],
        run: () => request({ kind: "new", target: repo.id }),
      }),
    ),
    {
      id: "worktrees.addRepo",
      title: "Add repository",
      group: "Worktrees",
      shortcut: "Mod+O",
      over: ["settings"],
      keywords: ["open", "repo", "folder", "project"],
      run: () => request({ kind: "add" }),
    },
    {
      id: "worktrees.refresh",
      title: "Refresh worktrees",
      group: "Worktrees",
      keywords: ["reload"],
      run: () => {
        load();
        loadActivity();
        refreshPulls(true);
      },
    },
    ...entries.flatMap(({ repo, worktrees }) =>
      worktrees
        // Same rule as the row's button, and no command to go where you are.
        .filter((worktree) => !worktree.bare && !worktree.prunable)
        .map(
          (worktree): Command => ({
            id: `worktrees.switch.${worktree.path}`,
            title: `Switch to worktree: ${repo.name} / ${worktreeLabel(worktree)}`,
            group: "Worktrees",
            keywords: ["open", "go to", worktree.path],
            enabled: !isActive(worktree.path),
            run: () => selectWorktree(worktree.path),
          }),
        ),
    ),
    {
      id: "worktrees.remove",
      title: "Remove current worktree",
      group: "Worktrees",
      keywords: ["delete"],
      // The main worktree cannot be removed. This opens the row's own
      // confirmation; nothing is deleted until the user confirms there.
      enabled: current !== undefined && !current.main,
      run: () => current && request({ kind: "remove", target: current.path }),
    },
    ...entries.map(
      ({ repo }): Command => ({
        id: `worktrees.removeRepo.${repo.id}`,
        title: `Remove repository: ${repo.name}`,
        group: "Worktrees",
        keywords: ["forget", "close"],
        run: () => request({ kind: "forget", target: repo.id }),
      }),
    ),
  ];
  useCommands(commands);

  return (
    <div className="wt">
      {error ? (
        <div className="wt-error" role="alert">
          <p>Could not load worktrees: {error}</p>
          <button type="button" className="wt-button wt-retry" onClick={load}>
            Retry
          </button>
        </div>
      ) : null}

      {repos === null ? (
        error ? null : (
          <p className="wt-muted">
            <Loader size="inline" label="Loading…" />
          </p>
        )
      ) : repos.length === 0 ? (
        <p className="wt-muted">
          No repositories yet. Add one by its path on the daemon's machine.
        </p>
      ) : (
        <ul className="wt-repos">
          {repos.map((entry) => (
            <RepoSection
              key={entry.repo.id}
              entry={entry}
              activeWorktree={activeWorktree}
              running={running}
              ask={ask}
              onChanged={load}
            />
          ))}
        </ul>
      )}

      <AddRepoForm
        ask={ask}
        onAdded={load}
        onRefresh={() => {
          load();
          loadActivity();
          refreshPulls(true);
        }}
      />
    </div>
  );
}
