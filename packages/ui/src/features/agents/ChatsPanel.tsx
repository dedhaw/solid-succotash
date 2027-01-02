/**
 * Settings, "Chats": how the daemon looks after chats nobody uses. The
 * settings are the daemon's, so they hold for every window and device that
 * talks to it.
 */
import { useCallback, useEffect, useState } from "react";
import { confirm } from "../../app/overlays";
import { Loader } from "../../app/ui/Loader";
import { onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { CHAT_TOPIC } from "./chat";
import { GoneChats } from "./GoneChats";
import {
  type ChatSettings,
  countChats,
  fetchChatCleanup,
  fetchChatSettings,
  updateChatSettings,
} from "./housekeeping";
import { reportOpenChats } from "./openChats";
import { RunInChoice } from "./RunInChoice";
import { UsualChoice } from "./UsualChoice";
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

const DELETE_CHOICES: [days: number, label: string][] = [
  [0, "Never"],
  [30, "30 days"],
  [90, "90 days"],
  [365, "1 year"],
];
const daysLabel = (days: number) => (days === 1 ? "1 day" : `${days} days`);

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

  /** Deleting is for good: says how many would go now, and asks. */
  const changeDeleting = async (days: number) => {
    try {
      if (days > 0) {
        // What this window has open counts as used from here on.
        await reportOpenChats();
        const { unused } = await fetchChatCleanup(days);
        const label = DELETE_CHOICES.find(([value]) => value === days)?.[1] ?? daysLabel(days);
        const now =
          unused.length === 0
            ? "No chat is that old now."
            : `${countChats(unused.length)} would be deleted now, within about a quarter of an hour.`;
        const agreed = await confirm({
          title: `Delete chats not used for ${label}?`,
          body: `${now} From then on it is done once a day. A chat that is open in a tab, or whose agent runs, is kept. A deleted chat cannot be brought back.`,
          confirmLabel:
            unused.length === 0 ? "Turn on" : `Turn on and delete ${countChats(unused.length)}`,
          danger: true,
        });
        if (!agreed) return;
      }
      await change({ delete_unused_days: days });
    } catch (cause) {
      setError(message(cause));
    }
  };

  return (
    <div className="chats-panel">
      <h2>Chats</h2>
      <UsualChoice />
      <RunInChoice />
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
      {settings?.keep_awake !== undefined ? (
        <section aria-labelledby="chats-awake">
          <h3 id="chats-awake">Sleep</h3>
          <label className="chats-row">
            Keep the Mac awake while agents work
            <input
              type="checkbox"
              checked={settings.keep_awake}
              onChange={(event) => void change({ keep_awake: event.target.checked })}
            />
          </label>
          <p className="chats-muted">
            This is the Mac the agents run on. It does not go to sleep by itself while an agent is
            in a turn, also when that agent waits for your answer. The display can still turn off,
            and closing the lid still puts a Mac to sleep. Agents that run in a terminal do not
            count.
          </p>
          {settings.keep_awake ? (
            <p role="status">
              {settings.awake_now
                ? "An agent is working: the Mac is being kept awake now."
                : "No agent is working: the Mac may sleep."}
            </p>
          ) : null}
        </section>
      ) : null}
      {settings?.delete_unused_days !== undefined ? (
        <section aria-labelledby="chats-old">
          <h3 id="chats-old">Old chats</h3>
          <label className="chats-row">
            Delete chats not used for
            <select
              value={settings.delete_unused_days}
              onChange={(event) => void changeDeleting(Number(event.target.value))}
            >
              {withCurrent(DELETE_CHOICES, settings.delete_unused_days, daysLabel).map(
                ([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ),
              )}
            </select>
          </label>
          <p className="chats-muted">
            {settings.delete_unused_days === 0
              ? "No chat is ever deleted by itself."
              : "Chats nobody has used for that long are deleted for good, once a day while the app is open. A chat that is open in a tab, or whose agent runs, is kept."}
          </p>
        </section>
      ) : null}
      {settings?.delete_unused_days !== undefined ? <GoneChats /> : null}
      {error !== null ? (
        <p role="alert" className="chats-problem">
          {error}
        </p>
      ) : null}
    </div>
  );
}
