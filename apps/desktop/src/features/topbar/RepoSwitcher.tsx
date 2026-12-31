/**
 * The top bar's centre: "Workspace" with no repository; otherwise the open
 * repository's name with a menu to switch, and "/ branch" beside it while the
 * sidebar is closed. A simple working version: the top bar pull request owns
 * this file.
 */
import { Check, ChevronsUpDown } from "lucide-react";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { useDismiss } from "../../app/shell/useDismiss";
import { selectSidebarShown, useSelectedWorkspace, useWorkspace } from "../../app/workspace/store";
import { askForRepository, openRepoByPath, useRepoPrompt } from "../../app/workspace/sync";
import { canPickFolder } from "../../lib/native";
import "./topbar.css";

/** A path field that registers and opens a repository on the daemon's machine. */
function OpenByPath({ onOpened }: { onOpened: () => void }) {
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();

  useEffect(() => input.current?.focus(), []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const wanted = path.trim();
    if (!wanted || busy) return;
    setBusy(true);
    setError(null);
    try {
      await openRepoByPath(wanted);
      onOpened();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not open that repository.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="tb-open" onSubmit={submit}>
      <input
        ref={input}
        value={path}
        onChange={(event) => setPath(event.target.value)}
        placeholder="/path/to/repository"
        aria-label="Path of the repository to open"
        aria-describedby={error ? errorId : undefined}
        aria-invalid={error ? true : undefined}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
      />
      {error ? (
        <p className="tb-open-error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

export function RepoSwitcher() {
  const repo = useWorkspace((state) => state.repo);
  const repos = useWorkspace((state) => state.repos);
  const openRepo = useWorkspace((state) => state.openRepo);
  const closeRepo = useWorkspace((state) => state.closeRepo);
  const sidebarShown = useWorkspace(selectSidebarShown);
  const workspace = useSelectedWorkspace();
  const prompt = useRepoPrompt((state) => state.open);
  const setPrompt = useRepoPrompt((state) => state.setOpen);
  const [menu, setMenu] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);

  // Mod+O with a repository open: the menu, with its path field.
  const open = repo !== null && (menu || prompt);
  const close = () => {
    setMenu(false);
    setPrompt(false);
  };
  useDismiss(open, close, wrap);

  if (!repo) return <span className="tb-label">Workspace</span>;

  return (
    <div className="tb-switch-wrap" ref={wrap}>
      <button
        type="button"
        className="tb-switch"
        aria-label="Switch repository"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (open ? close() : setMenu(true))}
      >
        {repo.name}
        <ChevronsUpDown size={12} aria-hidden="true" />
      </button>
      {sidebarShown || !workspace ? null : (
        <span className="tb-branch">
          <span className="tb-branch-slash">/</span>
          <span className="tb-branch-name">{workspace.branch}</span>
        </span>
      )}
      {open ? (
        <div className="ws-menu tb-menu tb-repo-menu" role="menu" aria-label="Repositories">
          {repos.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              role="menuitemradio"
              aria-checked={candidate.id === repo.id}
              className="ws-menu-item tb-repo-item"
              onClick={() => {
                openRepo(candidate.id);
                close();
              }}
            >
              <span className="tb-repo-text">
                <span className="tb-repo-name">{candidate.name}</span>
                <span className="tb-repo-path">{candidate.path}</span>
              </span>
              <span className="tb-check">
                {candidate.id === repo.id ? <Check size={13} aria-hidden="true" /> : null}
              </span>
            </button>
          ))}
          {repos.length > 0 ? <div className="tb-divider" /> : null}
          {canPickFolder() ? (
            <button
              type="button"
              role="menuitem"
              className="ws-menu-item"
              onClick={() => {
                close();
                void askForRepository();
              }}
            >
              Open a repository…
            </button>
          ) : (
            <OpenByPath onOpened={close} />
          )}
          <div className="tb-divider" />
          <button
            type="button"
            role="menuitem"
            className="ws-menu-item"
            onClick={() => {
              close();
              closeRepo();
            }}
          >
            Close repository
          </button>
        </div>
      ) : null}
    </div>
  );
}
