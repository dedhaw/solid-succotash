import { Loader } from "../../app/ui/Loader";
import { isPreAlpha, type UpdateProgress, versionLabel } from "../../lib/updates";
import { useUpdates } from "./store";

function clock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/** "42%" when the size is known, else what has arrived so far. */
function progressText(progress: UpdateProgress | null): string {
  if (!progress) return "Installing…";
  if (progress.total && progress.total > 0) {
    const percent = Math.min(100, Math.round((progress.downloaded / progress.total) * 100));
    return `Downloading… ${percent}%`;
  }
  return `Downloading… ${megabytes(progress.downloaded)}`;
}

/** Settings > Updates: the running version, a check, and the install. */
export function UpdatesPanel() {
  const version = useUpdates((state) => state.version);
  const busy = useUpdates((state) => state.busy);
  const available = useUpdates((state) => state.available);
  const checkedAt = useUpdates((state) => state.checkedAt);
  const checkError = useUpdates((state) => state.checkError);
  const installError = useUpdates((state) => state.installError);
  const progress = useUpdates((state) => state.progress);
  const check = useUpdates((state) => state.check);
  const install = useUpdates((state) => state.install);

  if (version === null) {
    return (
      <div className="up-panel">
        <h1>Updates</h1>
        <p>Updates are installed from inside the Mac app.</p>
      </div>
    );
  }

  const known = progress?.total != null && progress.total > 0;

  return (
    <div className="up-panel">
      <h1>Updates</h1>

      <section className="up-section" aria-label="This version">
        <h2>This version</h2>
        <p className="up-version">
          <span>Workspace {version}</span>
          <span className="up-tag">{versionLabel(version)}</span>
          {isPreAlpha(version) ? <span className="up-pre-alpha">Pre-alpha</span> : null}
        </p>
      </section>

      <section className="up-section" aria-label="Check for updates">
        <p role="status">
          {busy === "checking" ? (
            <Loader size="inline" label="Checking for updates…" immediate />
          ) : available ? (
            `Version ${available.version} is available.`
          ) : checkedAt !== null ? (
            `Workspace is up to date as of ${clock(checkedAt)}.`
          ) : (
            "Not checked yet."
          )}
        </p>
        {checkError && busy !== "checking" ? (
          <p className="up-error" role="alert">
            Could not check for updates: {checkError}
          </p>
        ) : null}
        <div>
          <button type="button" className="up-button" disabled={busy !== null} onClick={check}>
            Check for updates
          </button>
        </div>
      </section>

      {available ? (
        <section className="up-section" aria-label={`Version ${available.version}`}>
          <h2>
            Version {available.version}
            {available.date ? <span className="up-date"> · {available.date}</span> : null}
          </h2>
          {available.notes?.trim() ? (
            // Text, as written. Never HTML.
            <pre className="up-notes">{available.notes.trim()}</pre>
          ) : (
            <p>No release notes.</p>
          )}
          <p className="up-warning">
            Installing restarts Workspace. Running agents and terminals are stopped, and come back
            after the restart. Nothing is downloaded until you press the button.
          </p>
          {installError && busy !== "installing" ? (
            <p className="up-error" role="alert">
              The update was not installed: {installError}
            </p>
          ) : null}
          <div className="up-install">
            <button
              type="button"
              className="up-button up-primary"
              disabled={busy !== null}
              onClick={install}
            >
              Install and restart
            </button>
            {busy === "installing" ? (
              <span className="up-progress" role="status">
                <progress
                  aria-label="Download"
                  max={known ? (progress?.total ?? undefined) : undefined}
                  value={known ? progress?.downloaded : undefined}
                />
                {progressText(progress)}
              </span>
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  );
}
