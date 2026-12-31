import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Loader, LoaderMark } from "../../app/ui/Loader";
import { DaemonError } from "../../lib/daemon";
import { changeRepoSetup, fetchRepoSetup, type Repo, type RepoSetup } from "./api";

function messageOf(failure: unknown): string {
  if (failure instanceof DaemonError && failure.status === 404) {
    return "This daemon cannot set up worktrees yet. Update it first.";
  }
  if (!(failure instanceof Error) || !failure.message) return "Something went wrong.";
  return failure.message.replace(/^invalid request: /, "");
}

/** What new worktrees of a repository get: opened from its row in the list. */
export function SetupForm({ repo, onClose }: { repo: Repo; onClose: () => void }) {
  const [setup, setSetup] = useState<RepoSetup | null>(null);
  const [copy, setCopy] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copyId = useId();
  const hintId = useId();
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let shown = true;
    fetchRepoSetup(repo.id).then(
      (found) => {
        if (!shown) return;
        setSetup(found);
        setCopy(found.copy);
      },
      (failure) => {
        if (shown) setError(messageOf(failure));
      },
    );
    return () => {
      shown = false;
    };
  }, [repo.id]);

  const loaded = setup !== null;
  useEffect(() => {
    if (loaded) field.current?.focus();
  }, [loaded]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setSetup(await changeRepoSetup(repo.id, { copy }));
    } catch (failure) {
      setError(messageOf(failure));
    }
    setBusy(false);
  };

  const more = setup ? setup.matches_total - setup.matches.length : 0;
  const changed = setup !== null && copy !== setup.copy;

  return (
    <form className="wt-form" onSubmit={save} aria-label={`New worktree setup for ${repo.name}`}>
      {setup ? (
        <>
          <label htmlFor={copyId}>Ignored files to copy into new worktrees</label>
          <textarea
            id={copyId}
            ref={field}
            className="wt-text"
            rows={3}
            value={copy}
            onChange={(event) => setCopy(event.target.value)}
            placeholder={".env*\nnode_modules/"}
            aria-describedby={hintId}
            autoComplete="off"
            spellCheck={false}
          />
          <p className="wt-hint" id={hintId}>
            One pattern per line, as in .gitignore. Only files git ignores are copied, and nothing
            in the new worktree is replaced. To share patterns with everyone who uses this
            repository, put them in a <code>.worktreeinclude</code> file.
          </p>
          {setup.include !== null ? (
            <>
              <p className="wt-label">Also copied, from .worktreeinclude</p>
              <pre className="wt-text wt-pre">{setup.include.trim() || "(empty)"}</pre>
            </>
          ) : null}
          {setup.problems.map((problem) => (
            <p key={problem} className="wt-warning">
              {problem}
            </p>
          ))}
          <p className="wt-label">
            {changed
              ? "Save to see what these patterns match."
              : setup.matches_total === 0
                ? "Nothing in the main worktree matches, so nothing is copied."
                : "Copied from the main worktree as it is now:"}
          </p>
          {!changed && setup.matches.length > 0 ? (
            <ul className="wt-matches">
              {setup.matches.map((match) => (
                <li key={match.path}>
                  {match.path}
                  {match.dir ? "/" : ""}
                </li>
              ))}
              {more > 0 ? <li>and {more} more</li> : null}
            </ul>
          ) : null}
        </>
      ) : error ? null : (
        <Loader size="inline" label="Loading…" />
      )}
      {error ? (
        <p className="wt-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="wt-actions">
        {setup ? (
          <button type="submit" className="wt-button wt-primary" disabled={busy || !changed}>
            {busy ? <LoaderMark /> : null}
            {busy ? "Saving…" : "Save"}
          </button>
        ) : null}
        <button type="button" className="wt-button" onClick={onClose}>
          Close
        </button>
      </div>
    </form>
  );
}
