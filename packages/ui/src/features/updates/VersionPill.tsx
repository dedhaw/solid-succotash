import { useShell } from "../../app/store";
import { versionLabel, versionName } from "../../lib/updates";
import { useUpdates } from "./store";
import "./updates.css";

/**
 * The app's version, in the open sidebar's footer between Account and
 * Settings. Lit when a newer version is out. Opens Settings > Updates.
 * Nothing where the app cannot say its version (a browser tab, the phone).
 */
export function VersionPill({ shown }: { shown: boolean }) {
  const version = useUpdates((state) => state.version);
  const available = useUpdates((state) => state.available);
  const openSettings = useShell((state) => state.openSettings);
  if (version === null) return null;
  const name = versionName(version);
  const title = available ? `Update available: ${available.version}` : name;

  return (
    <button
      type="button"
      className="up-pill"
      data-update={available ? "available" : undefined}
      aria-label={available ? `${title}. ${name}` : name}
      title={title}
      inert={!shown}
      aria-hidden={!shown}
      onClick={() => openSettings("updates")}
    >
      {available ? <span className="up-dot" aria-hidden="true" /> : null}
      {versionLabel(version)}
    </button>
  );
}
