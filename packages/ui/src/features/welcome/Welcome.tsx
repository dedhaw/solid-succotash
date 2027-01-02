/**
 * The welcome screen, shown while no repository is open: "Open
 * a repository" in the middle, the app's mark under it (Logo.tsx) and nothing
 * else. Asking (a click, or Mod+O) shows the system's folder
 * dialog where there is one (`askForRepository`); elsewhere it turns the
 * prompt into a path field, with the repositories the daemon already knows
 * under it. On a narrow screen what is running comes first (Running.tsx), and
 * the prompt says what a path is asked for. A phone has no prompt.
 *
 * The welcome pull request owns this folder.
 */
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { formatShortcut, isComposing } from "../../app/commands";
import { useWorkspace } from "../../app/workspace/store";
import { askForRepository, openRepoByPath, useRepoPrompt } from "../../app/workspace/sync";
import { useNarrow } from "../mobile/drawer";
import { Logo } from "./Logo";
import { Repositories, Running } from "./Running";
import "./welcome.css";
import { useShell } from "../../app/store";
import { LoaderMark } from "../../app/ui/Loader";
import { focusForTyping, useHandheld, useTouchOnly } from "../../lib/touch";

/** "⌘O" as separate keys; "Ctrl+O" elsewhere. */
function keys(): string[] {
  const text = formatShortcut("Mod+O");
  return text.includes("+") ? text.split("+") : [...text];
}

export function Welcome() {
  const repos = useWorkspace((state) => state.repos);
  const openRepo = useWorkspace((state) => state.openRepo);
  const hasRepo = useWorkspace((state) => state.repo !== null);
  const dismissed = useShell((state) => state.welcomeDismissed);
  const narrow = useNarrow();
  const touch = useTouchOnly();
  const handheld = useHandheld();
  const asking = useRepoPrompt((state) => state.open);
  const setAsking = useRepoPrompt((state) => state.setOpen);
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const hintId = useId();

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

  if (!asking || handheld) {
    const opener = (
      <section className="wl-welcome" aria-label="Welcome">
        <button
          type="button"
          className="wl-open"
          data-command="repo.open"
          onClick={() => void askForRepository()}
        >
          <span>Open a repository</span>
          {touch ? null : (
            <span className="wl-keys" aria-hidden="true">
              {keys().map((key) => (
                <kbd key={key} className="wl-key">
                  {key}
                </kbd>
              ))}
            </span>
          )}
        </button>
        <div className="wl-under">
          {narrow ? (
            <p className="wl-hint">
              Repositories opened in Workspace on your computer are listed here. Or open one by its
              folder's path.
            </p>
          ) : null}
          <Logo />
        </div>
      </section>
    );
    if (!narrow && !handheld) return opener;
    return (
      <Running shown={!hasRepo && !dismissed} onOpen={() => void askForRepository()}>
        {opener}
      </Running>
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
          aria-describedby={error ? errorId : narrow ? hintId : undefined}
          aria-invalid={error ? true : undefined}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          enterKeyHint="go"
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
      <div className="wl-under">
        {error ? (
          <p className="wl-error" id={errorId} role="alert">
            {error}
          </p>
        ) : null}
        {narrow && !error ? (
          <p className="wl-hint" id={hintId}>
            The folder's path on the computer Workspace is connected to.
          </p>
        ) : null}
        {/* No Escape on a phone. */}
        {narrow ? (
          <button
            type="button"
            className="wl-more wl-cancel"
            onClick={() => {
              setError(null);
              setAsking(false);
            }}
          >
            Cancel
          </button>
        ) : null}
        {repos.length > 0 ? (
          <Repositories
            repos={repos}
            onPick={(id) => {
              openRepo(id);
              setAsking(false);
            }}
          />
        ) : null}
        <Logo />
      </div>
    </section>
  );
}
