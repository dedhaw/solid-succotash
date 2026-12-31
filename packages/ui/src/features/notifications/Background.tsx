import { CircleAlert, CircleCheck, Info, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Command, useCommands } from "../../app/commands";
import { onDaemonChange } from "../../lib/daemon";
import { type DaemonEvent, subscribe } from "../../lib/events";
import { clearHistory, getSettings, markAllRead, sendTest, updateSettings } from "./api";
import {
  announcesNatively,
  getPermission,
  type Permission,
  requestPermission,
  showNative,
} from "./native";
import type { Level, NotificationEvent, Settings } from "./types";

/** Events older than this are not announced: they happened before we were listening. */
export const STALE_AFTER_MS = 10_000;
export const TOAST_MS = 6_000;
/** Failures stay longer: they usually need a decision. */
export const ERROR_TOAST_MS = 12_000;
const MAX_TOASTS = 4;
const MAX_REMEMBERED_IDS = 1000;

/**
 * Fired on `window` after a command changed something the settings page shows
 * and the daemon does not announce: the history, the system permission.
 */
export const CHANGED_EVENT = "workspace:notifications-changed";

const LEVELS: Level[] = ["info", "success", "error"];

function parse(payload: unknown): NotificationEvent | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.id !== "string" || typeof p.title !== "string" || !p.title) return null;
  return {
    id: p.id,
    title: p.title,
    body: typeof p.body === "string" ? p.body : "",
    level: LEVELS.includes(p.level as Level) ? (p.level as Level) : "info",
    source: typeof p.source === "string" ? p.source : "",
  };
}

const ICONS = { info: Info, success: CircleCheck, error: CircleAlert };

function Toast({
  toast,
  onDismiss,
}: {
  toast: NotificationEvent;
  onDismiss: (id: string) => void;
}) {
  useEffect(() => {
    const ms = toast.level === "error" ? ERROR_TOAST_MS : TOAST_MS;
    const timer = setTimeout(() => onDismiss(toast.id), ms);
    return () => clearTimeout(timer);
  }, [toast.id, toast.level, onDismiss]);

  const Icon = ICONS[toast.level];
  return (
    <div
      className={`notify-toast notify-${toast.level}`}
      role={toast.level === "error" ? "alert" : "status"}
    >
      <Icon className="notify-icon" size={16} aria-hidden="true" />
      <div className="notify-toast-text">
        <div className="notify-toast-title">{toast.title}</div>
        {toast.body ? <div className="notify-toast-body">{toast.body}</div> : null}
      </div>
      <button type="button" className="icon-button" onClick={() => onDismiss(toast.id)}>
        <X size={14} aria-hidden="true" />
        <span className="sr-only">Dismiss</span>
      </button>
    </div>
  );
}

/**
 * Listens for `notify` events for the life of the main window and announces
 * each `notification` as a system notification and a toast. What the daemon
 * records quietly (an agent the user stopped) arrives as `history` instead
 * and is deliberately not announced here. Also holds the feature's commands,
 * because the settings page is only mounted while it is open.
 */
export function Background() {
  const [toasts, setToasts] = useState<NotificationEvent[]>([]);
  const sound = useRef(true);
  const seen = useRef(new Set<string>());
  const [permission, setPermission] = useState<Permission | null>(null);

  useEffect(() => {
    const check = () => {
      getPermission().then(setPermission);
    };
    check();
    // The settings page can grant it too.
    window.addEventListener(CHANGED_EVENT, check);
    return () => window.removeEventListener(CHANGED_EVENT, check);
  }, []);

  /**
   * A command's work. There is no page to show a failure on, so it becomes a
   * toast; the open settings page is told to read its data again.
   */
  const act = (failed: string, work: () => Promise<unknown>) => async () => {
    try {
      await work();
      window.dispatchEvent(new Event(CHANGED_EVENT));
    } catch (error) {
      const toast: NotificationEvent = {
        id: `command-${Date.now()}`,
        title: failed,
        body: error instanceof Error ? error.message : "",
        level: "error",
        source: "command",
      };
      setToasts((current) => [...current, toast].slice(-MAX_TOASTS));
    }
  };

  const commands: Command[] = [
    {
      id: "notifications.markAllRead",
      title: "Mark all notifications as read",
      group: "Notifications",
      keywords: ["unread"],
      run: act("Could not mark notifications as read", markAllRead),
    },
    {
      id: "notifications.clear",
      title: "Clear notification history",
      group: "Notifications",
      keywords: ["delete", "recent"],
      run: act("Could not clear notifications", clearHistory),
    },
    {
      id: "notifications.test",
      title: "Send test notification",
      group: "Notifications",
      keywords: ["try"],
      run: act("Could not send a test notification", sendTest),
    },
    {
      id: "notifications.toggleSound",
      title: "Turn notification sound on or off",
      group: "Notifications",
      keywords: ["mute", "silent", "toggle"],
      // The daemon holds the setting: read it now, not from when this mounted.
      run: act("Could not change the notification sound", async () =>
        updateSettings({ sound: !(await getSettings()).sound }),
      ),
    },
    {
      id: "notifications.toggleAgents",
      title: "Turn agent-finished notifications on or off",
      group: "Notifications",
      keywords: ["toggle", "agent finishes"],
      run: act("Could not change agent notifications", async () =>
        updateSettings({ agents: !(await getSettings()).agents }),
      ),
    },
    {
      id: "notifications.allow",
      title: "Allow system notifications",
      group: "Notifications",
      keywords: ["permission", "native", "enable"],
      // Only while the system has not been asked: afterwards it will not ask again.
      enabled: permission === "default",
      run: act("Could not ask for permission", requestPermission),
    },
  ];
  useCommands(commands);

  const dismiss = useCallback((id: string) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      getSettings()
        .then((settings) => {
          if (!cancelled && typeof settings?.sound === "boolean") sound.current = settings.sound;
        })
        // An older or unreachable daemon: keep the default.
        .catch(() => {});
    };
    load();
    const unwatch = onDaemonChange(load);

    const unsubscribe = subscribe((event: DaemonEvent) => {
      if (event.kind === "settings") {
        const next = event.payload as Partial<Settings> | null;
        if (typeof next?.sound === "boolean") sound.current = next.sound;
        return;
      }
      if (event.kind !== "notification") return;
      const notification = parse(event.payload);
      if (!notification || seen.current.has(notification.id)) return;
      if (seen.current.size >= MAX_REMEMBERED_IDS) seen.current.clear();
      seen.current.add(notification.id);
      // Something that finished a while ago (seen again after a reconnect, or
      // delivered late) is in the history but should not interrupt now.
      if (Date.now() - event.ts_ms > STALE_AFTER_MS) return;

      setToasts((current) => [...current, notification].slice(-MAX_TOASTS));
      // Every window shows the toast; one of them tells the system.
      if (announcesNatively()) void showNative(notification, sound.current);
    }, "notify");
    // A `settings` event may have been missed while the stream was down.
    // Reloading announces nothing: only live `notification` events do.
    const unlisten = subscribe((event: DaemonEvent) => {
      if (event.kind === "open") load();
    }, "connection");

    return () => {
      cancelled = true;
      unwatch();
      unsubscribe();
      unlisten();
    };
  }, []);

  return (
    <div className="notify-toasts">
      {toasts.map((toast) => (
        <Toast key={toast.id} toast={toast} onDismiss={dismiss} />
      ))}
    </div>
  );
}
