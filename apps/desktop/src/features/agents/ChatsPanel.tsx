/**
 * Settings, "Chats": how the daemon looks after chats nobody uses. The
 * settings are the daemon's, so they hold for every window and device that
 * talks to it.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader } from "../../app/ui/Loader";
import { onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { CHAT_TOPIC } from "./chat";
import { type ChatSettings, fetchChatSettings, updateChatSettings } from "./housekeeping";
import "./chats.css";

const MINUTE = 60;
const SLEEP_CHOICES: [seconds: number, label: string][] = [
  [10 * MINUTE, "10 minutes"],
  [30 * MINUTE, "30 minutes"],
  [60 * MINUTE, "1 hour"],
  [4 * 60 * MINUTE, "4 hours"],
  [24 * 60 * MINUTE, "1 day"],
  [0, "Never"],
];

/** The choices, with the one in use when it is none of them (set through the API). */
function withCurrent(
  choices: [number, string][],
  current: number,
  label: (value: number) => string,
): [number, string][] {
  return choices.some(([value]) => value === current)
    ? choices
    : [[current, label(current)], ...choices];
}

const message = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "Something went wrong.";

export function ChatsPanel() {
  /** Undefined while loading; null: the daemon has none. */
  const [settings, setSettings] = useState<ChatSettings | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    fetchChatSettings().then(
      (next) => {
        setSettings(next);
        setLoadError(null);
      },
      (cause: unknown) => setLoadError(message(cause)),
    );
  }, []);

  useEffect(() => {
    load();
    const unwatch = onDaemonChange(load);
    // Changed in another window, or on another device.
    const unsubscribe = subscribe((event) => {
      if (event.kind === "settings") setSettings(event.payload as ChatSettings);
    }, CHAT_TOPIC);
    // What changed while the stream was down was not told.
    const unlisten = subscribe((event) => {
      if (event.kind === "open") load();
    }, "connection");
    return () => {
      unwatch();
      unsubscribe();
      unlisten();
    };
  }, [load]);

  const change = async (patch: Partial<ChatSettings>) => {
    try {
      setSettings(await updateChatSettings(patch));
      setError(null);
    } catch (cause) {
      setError(message(cause));
    }
  };

  return (
    <div className="chats-panel">
      <h2>Chats</h2>
      {settings === undefined && loadError === null ? (
        <Loader size="inline" label="Loading…" />
      ) : null}
      {settings === null ? (
        <p className="chats-muted">This daemon is too old to have settings for chats.</p>
      ) : null}
      {loadError !== null && !settings ? (
        <>
          <p role="alert" className="chats-problem">
            Could not load the settings: {loadError}
          </p>
          <button type="button" className="agents-button" onClick={load}>
            Try again
          </button>
        </>
      ) : null}
      {settings ? (
        <section aria-labelledby="chats-idle">
          <h3 id="chats-idle">Idle agents</h3>
          <label className="chats-row">
            Shut down an agent that has been idle for
            <select
              value={settings.sleep_after_secs}
              onChange={(event) => void change({ sleep_after_secs: Number(event.target.value) })}
            >
              {withCurrent(
                SLEEP_CHOICES,
                settings.sleep_after_secs,
                (seconds) => `${seconds} seconds`,
              ).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <p className="chats-muted">
            This frees memory and loses nothing: the chat stays as it is, and its agent starts again
            with your next message. An agent that is working, waiting for you, or still running
            something in the background is never shut down.
          </p>
        </section>
      ) : null}
      {error !== null ? (
        <p role="alert" className="chats-problem">
          {error}
        </p>
      ) : null}
    </div>
  );
}
