import { useCallback, useEffect, useState } from "react";
import { Loader, LoaderMark } from "../../app/ui/Loader";
import { onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { AgentLogo } from "../agents/AgentLogo";
import { harnessName, useAttention } from "../attention/store";
import {
  clearHistory,
  getHistory,
  getSettings,
  markAllRead,
  sendTest,
  updateSettings,
} from "./api";
import { CHANGED_EVENT } from "./Background";
import { getPermission, isMacDevBuild, type Permission, requestPermission } from "./native";
import type { History, Settings, SettingsPatch, TerminalRule } from "./types";

const PERMISSION_TEXT: Record<Permission, string> = {
  granted: "Allowed on this device.",
  default: "Not allowed yet on this device.",
  denied:
    "Blocked on this device. Allow Workspace in your system's notification settings to see them.",
  unsupported: "This device cannot show system notifications. You will still see them in the app.",
};

/**
 * Under `tauri dev` on macOS the plugin always reports "granted" and posts as
 * the terminal that launched the app, so the panel cannot vouch for delivery.
 */
const DEV_BUILD_TEXT =
  "In a development build, banners appear under Terminal's name and follow its notification settings.";

function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong.";
}

function when(ts: number): string {
  const minutes = Math.floor((Date.now() - ts) / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  return new Date(ts).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

const LEVEL_LABEL = { info: "Info", success: "Success", error: "Failed" };

export function Panel() {
  const names = useAttention((state) => state.names);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [history, setHistory] = useState<History | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [permission, setPermission] = useState<Permission | null>(null);
  const [testSent, setTestSent] = useState(false);

  const loadHistory = useCallback(async () => {
    setHistory(await getHistory());
  }, []);

  const load = useCallback(async () => {
    try {
      const [nextSettings] = await Promise.all([getSettings(), loadHistory()]);
      setSettings(nextSettings);
      setLoadError(null);
    } catch (error) {
      setLoadError(message(error));
    }
  }, [loadHistory]);

  useEffect(() => {
    load();
    getPermission().then(setPermission);
    const unwatch = onDaemonChange(() => {
      load();
    });
    // Keep in step with other windows and devices on the same daemon:
    // `history` is a change made elsewhere (marked read, cleared).
    const unsubscribe = subscribe((event) => {
      if (event.kind === "settings") setSettings(event.payload as Settings);
      else if (event.kind === "notification" || event.kind === "history") {
        loadHistory().catch(() => {});
      }
    }, "notify");
    // Events sent while the stream was down are gone: start again from the
    // daemon's state every time it (re)opens.
    const unlisten = subscribe((event) => {
      if (event.kind === "open") load();
    }, "connection");
    // A command changed the history or the permission behind this page's back.
    const refresh = () => {
      loadHistory().catch(() => {});
      getPermission().then(setPermission);
    };
    window.addEventListener(CHANGED_EVENT, refresh);
    return () => {
      unwatch();
      unsubscribe();
      unlisten();
      window.removeEventListener(CHANGED_EVENT, refresh);
    };
  }, [load, loadHistory]);

  /** Runs a button's request, showing its failure under the controls. */
  const act = async (work: () => Promise<void>) => {
    try {
      await work();
      setActionError(null);
    } catch (error) {
      setActionError(message(error));
    }
  };

  const change = (patch: SettingsPatch) =>
    act(async () => {
      setSettings(await updateSettings(patch));
    });

  if (loadError && !settings) {
    return (
      <div className="notify-panel">
        <h1>Notifications</h1>
        <p role="alert" className="notify-problem">
          Could not load notification settings: {loadError}
        </p>
        <button type="button" className="notify-button" onClick={load}>
          Try again
        </button>
      </div>
    );
  }

  if (!settings || !history) {
    return (
      <div className="notify-panel">
        <h1>Notifications</h1>
        <p className="notify-muted">
          <Loader size="inline" label="Loading…" />
        </p>
      </div>
    );
  }

  return (
    <div className="notify-panel">
      <h1>Notifications</h1>
      <p className="notify-muted">
        Workspace tells you when work finishes, on every device connected to this daemon.
      </p>

      <section aria-labelledby="notify-when">
        <h2 id="notify-when">Notify me when</h2>
        <label className="notify-row">
          <input
            type="checkbox"
            checked={settings.agents}
            onChange={(event) => change({ agents: event.target.checked })}
          />
          An agent finishes
        </label>
        <label className="notify-row">
          A terminal command exits
          <select
            value={settings.terminals}
            onChange={(event) => change({ terminals: event.target.value as TerminalRule })}
          >
            <option value="off">Never</option>
            <option value="failures">Only when it fails</option>
            <option value="all">Always</option>
          </select>
        </label>
        <label className="notify-row">
          <input
            type="checkbox"
            checked={settings.sound}
            onChange={(event) => change({ sound: event.target.checked })}
          />
          Play a sound
        </label>
      </section>

      <section aria-labelledby="notify-system">
        <h2 id="notify-system">System notifications</h2>
        <p className="notify-muted" role="status">
          {permission ? null : <LoaderMark />}
          {permission === "granted" && isMacDevBuild()
            ? DEV_BUILD_TEXT
            : permission
              ? PERMISSION_TEXT[permission]
              : "Checking…"}
        </p>
        <div className="notify-actions">
          {permission === "default" ? (
            <button
              type="button"
              className="notify-button"
              onClick={() => requestPermission().then(setPermission)}
            >
              Allow notifications
            </button>
          ) : null}
          <button
            type="button"
            className="notify-button"
            onClick={() =>
              act(async () => {
                setTestSent(false);
                await sendTest();
                setTestSent(true);
              })
            }
          >
            Send test notification
          </button>
          {testSent ? (
            <span className="notify-muted" role="status">
              Test sent.
            </span>
          ) : null}
        </div>
      </section>

      {actionError ? (
        <p role="alert" className="notify-problem">
          {actionError}
        </p>
      ) : null}

      <section aria-labelledby="notify-recent">
        <div className="notify-heading">
          <h2 id="notify-recent">
            Recent{history.unread > 0 ? ` (${history.unread} unread)` : ""}
          </h2>
          {history.unread > 0 ? (
            <button
              type="button"
              className="notify-button"
              onClick={() =>
                act(async () => {
                  await markAllRead();
                  await loadHistory();
                })
              }
            >
              Mark all read
            </button>
          ) : null}
          {history.notifications.length > 0 ? (
            <button
              type="button"
              className="notify-button"
              onClick={() =>
                act(async () => {
                  await clearHistory();
                  await loadHistory();
                })
              }
            >
              Clear
            </button>
          ) : null}
        </div>
        {history.notifications.length === 0 ? (
          <p className="notify-muted">Nothing yet. Finished agents will show up here.</p>
        ) : (
          <ul className="notify-history">
            {history.notifications.map((item) => (
              <li
                key={item.id}
                className={`notify-item notify-${item.level}${item.read ? "" : " notify-unread"}`}
              >
                <span className="notify-dot" aria-hidden="true" />
                {item.provider ? <AgentLogo name={harnessName(item.provider, names)} /> : null}
                <div className="notify-item-text">
                  <div className="notify-item-title">
                    <span className="sr-only">
                      {LEVEL_LABEL[item.level]}
                      {item.read ? "" : ", unread"}:{" "}
                    </span>
                    {item.title}
                  </div>
                  {item.body ? <div className="notify-item-body">{item.body}</div> : null}
                </div>
                <time dateTime={new Date(item.ts_ms).toISOString()}>{when(item.ts_ms)}</time>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
