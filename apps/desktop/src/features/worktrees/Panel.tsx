import { Plus, Trash2, X } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from "react";
import { type Command, useCommands } from "../../app/commands";
import { useShell } from "../../app/store";
import { DaemonError, onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { revealSidebar } from "../mobile/drawer";
import {
  addRepo,
  agentsIn,
  createWorktree,
  listWorktrees,
  type Repo,
  type RepoWorktrees,
  removeRepo,
  removeWorktree,
  runningAgents,
  type Worktree,
} from "./api";
import "./worktrees.css";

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

function flagsOf(worktree: Worktree): string[] {
  const flags: string[] = [];
  if (worktree.detached) flags.push("detached");
  if (worktree.locked) flags.push("locked");
  if (worktree.prunable) flags.push("missing");
  return flags;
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
        spellCheck={false}
      />
      <p className="wt-hint">An existing branch is checked out; a new name creates a branch.</p>
      {error ? (
        <p className="wt-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="wt-actions">
        <button type="submit" className="wt-button wt-primary" disabled={!branch.trim() || busy}>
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
  confirmLabel,
  onConfirm,
  onCancel,
  error,
  busy,
}: {
  question: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  error: string | null;
  busy: boolean;
}) {
  return (
    <fieldset className="wt-confirm">
      <legend>{question}</legend>
      {error ? (
        <p className="wt-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="wt-actions">
        <button type="button" className="wt-button wt-danger" onClick={onConfirm} disabled={busy}>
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
  active,
  agents,
  ask,
  onChanged,
}: {
  worktree: Worktree;
  active: boolean;
  agents: number;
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
  // Nothing to open in a bare repository or a directory that is gone.
  const selectable = !worktree.bare && !worktree.prunable;

  useEffect(() => {
    if (ask?.kind === "remove" && ask.target === worktree.path) setConfirming(true);
  }, [ask, worktree.path]);

  const remove = async () => {
    setBusy(true);
    try {
      // A refusal is shown to the user; confirming again after reading it
      // forces the removal.
      await removeWorktree(worktree.repo, worktree.path, refused);
      if (useShell.getState().activeWorktree === worktree.path) {
        useShell.getState().setActiveWorktree(null);
      }
      onChanged();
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
      <div className={active ? "wt-row wt-active" : "wt-row"}>
        <button
          type="button"
          className="wt-select"
          title={worktree.path}
          aria-current={active ? "true" : undefined}
          disabled={!selectable}
          onClick={() => useShell.getState().setActiveWorktree(worktree.path)}
        >
          {label}
        </button>
        {flags.length > 0 ? <span className="wt-flags">{flags.join(", ")}</span> : null}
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
          confirmLabel={busy ? "Removing…" : refused ? "Force remove" : "Remove"}
          onConfirm={remove}
          onCancel={cancel}
          error={error}
          busy={busy}
        />
      ) : null}
    </li>
  );
}

function RepoSection({
  entry,
  activeWorktree,
  agents,
  ask,
  onChanged,
}: {
  entry: RepoWorktrees;
  activeWorktree: string | null;
  agents: Record<string, number>;
  ask: Ask | null;
  onChanged: () => void;
}) {
  const { repo, worktrees } = entry;
  const [creating, setCreating] = useState(false);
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
      const current = useShell.getState().activeWorktree;
      if (current && worktrees.some((worktree) => worktree.path === current)) {
        useShell.getState().setActiveWorktree(null);
      }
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
              active={worktree.path === activeWorktree}
              agents={agentsIn(agents, worktree.path)}
              ask={ask}
              onChanged={onChanged}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function AddRepoForm({ ask, onAdded }: { ask: Ask | null; onAdded: () => void }) {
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
          placeholder="/path/to/repository"
          autoComplete="off"
          spellCheck={false}
          ref={input}
        />
        <button type="submit" className="wt-button" disabled={!path.trim() || busy}>
          {busy ? "Adding…" : "Add"}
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
  const [agents, setAgents] = useState<Record<string, number>>({});
  const [ask, setAsk] = useState<Ask | null>(null);
  // Only the newest request may update the list, however the replies are ordered.
  const latest = useRef(0);
  const latestAgents = useRef(0);

  const load = useCallback(async () => {
    const request = ++latest.current;
    try {
      const next = await listWorktrees();
      if (request !== latest.current) return;
      setRepos(Array.isArray(next) ? next : []);
      setError(null);
    } catch (failure) {
      if (request !== latest.current) return;
      setError(messageOf(failure));
    }
  }, []);

  const loadAgents = useCallback(async () => {
    const request = ++latestAgents.current;
    const next = await runningAgents();
    if (request === latestAgents.current) setAgents(next);
  }, []);

  useEffect(() => {
    // Reload when the daemon comes (back) online, not on every failed ping.
    if (daemonStatus === "offline") return;
    load();
    loadAgents();
  }, [daemonStatus, load, loadAgents]);

  useEffect(() => {
    const stops = [
      subscribe(() => load(), "worktrees"),
      subscribe(() => loadAgents(), "agents"),
      onDaemonChange(() => {
        // Another machine has other repositories.
        setRepos(null);
        setAgents({});
        load();
        loadAgents();
      }),
    ];
    return () => {
      // Replies still in flight belong to a panel that is gone.
      latest.current++;
      latestAgents.current++;
      for (const stop of stops) stop();
    };
  }, [load, loadAgents]);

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

  const entries = repos ?? [];
  const readable = entries.filter((entry) => entry.error === null);
  const activeEntry = entries.find((entry) =>
    entry.worktrees.some((worktree) => worktree.path === activeWorktree),
  );
  const current = activeEntry?.worktrees.find((worktree) => worktree.path === activeWorktree);
  // A new worktree goes where the user is working, else in the first repository.
  const newIn = activeEntry ?? readable[0];

  const commands: Command[] = [
    {
      id: "worktrees.new",
      title: "New worktree",
      group: "Worktrees",
      shortcut: "Mod+N",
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
        loadAgents();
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
            enabled: worktree.path !== activeWorktree,
            run: () => useShell.getState().setActiveWorktree(worktree.path),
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
          <p className="wt-muted">Loading…</p>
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
              agents={agents}
              ask={ask}
              onChanged={load}
            />
          ))}
        </ul>
      )}

      <AddRepoForm ask={ask} onAdded={load} />
    </div>
  );
}
