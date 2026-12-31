/**
 * The welcome screen, shown while no repository is open: "Open a repository"
 * and nothing else. Asking (a click, or Mod+O) shows the system's folder
 * dialog where there is one (`askForRepository`); elsewhere it turns the
 * prompt into a path field, with the repositories the daemon already knows
 * under it.
 *
 * The welcome pull request owns this folder.
 */
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { formatShortcut, isComposing } from "../../app/commands";
import { useWorkspace } from "../../app/workspace/store";
import { askForRepository, openRepoByPath, useRepoPrompt } from "../../app/workspace/sync";
import "./welcome.css";
import { LoaderMark } from "../../app/ui/Loader";
import { focusForTyping } from "../../lib/touch";

/** "⌘O" as separate keys; "Ctrl+O" elsewhere. */
function keys(): string[] {
  const text = formatShortcut("Mod+O");
  return text.includes("+") ? text.split("+") : [...text];
}

export function Welcome() {
  const repos = useWorkspace((state) => state.repos);
  const openRepo = useWorkspace((state) => state.openRepo);
  const asking = useRepoPrompt((state) => state.open);
  const setAsking = useRepoPrompt((state) => state.setOpen);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();

  useEffect(() => {
    if (asking) focusForTyping(input.current);
  }, [asking]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const wanted = path.trim();
    if (!wanted || busy) return;
    setBusy(true);
    setError(null);
    try {
      await openRepoByPath(wanted);
      setPath("");
      setAsking(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not open that repository.");
    } finally {
      setBusy(false);
    }
  };

  if (!asking) {
    return (
      <section className="wl-welcome" aria-label="Welcome">
        <button type="button" className="wl-open" onClick={() => void askForRepository()}>
          <span>Open a repository</span>
          <span className="wl-keys" aria-hidden="true">
            {keys().map((key) => (
              <kbd key={key} className="wl-key">
                {key}
              </kbd>
            ))}
          </span>
        </button>
      </section>
    );
  }

  return (
    <section className="wl-welcome" aria-label="Welcome">
      <form
        className="wl-form"
        onSubmit={submit}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !isComposing(event)) setAsking(false);
        }}
      >
        <input
          ref={input}
          className="wl-path"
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
        <button
          type="submit"
          className="ws-btn ws-btn-primary ws-btn-lg"
          disabled={!path.trim() || busy}
        >
          {busy ? <LoaderMark /> : null}
          {busy ? "Opening" : "Open"}
        </button>
      </form>
      {error ? (
        <p className="wl-error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
      {repos.length > 0 ? (
        <ul className="wl-repos" aria-label="Repositories">
          {repos.map((repo) => (
            <li key={repo.id}>
              <button
                type="button"
                className="wl-repo"
                onClick={() => {
                  openRepo(repo.id);
                  setAsking(false);
                }}
              >
                <span className="wl-repo-name">{repo.name}</span>
                <span className="wl-repo-path">{repo.path}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
