/** Mirror of `crates/protocol/src/notify.rs`. */

export type Level = "info" | "success" | "error";

export interface Notification {
  id: string;
  title: string;
  /** May be empty. */
  body: string;
  level: Level;
  /** What raised it: `agents`, `terminal`, `external` or `test`. */
  source: string;
  /** Id of the agent (provider) it is about. Absent for anything else, and from an older daemon. */
  provider?: string;
  /** Milliseconds since the Unix epoch. */
  ts_ms: number;
  read: boolean;
}

/** Payload of the `notify` / `notification` event. */
export type NotificationEvent = Pick<Notification, "id" | "title" | "body" | "level" | "source">;

/**
 * Payload of the `notify` / `history` event: the history changed without a new
 * announcement (marked read, cleared, or an entry recorded quietly).
 */
export interface HistoryEvent {
  unread: number;
}

/** Body of `GET /api/notify`: newest first. */
export interface History {
  notifications: Notification[];
  unread: number;
}

/** Body of `POST /api/notify`. */
export interface NewNotification {
  title: string;
  body?: string;
  level?: Level;
}

export type TerminalRule = "off" | "failures" | "all";

/** Also the payload of the `notify` / `settings` event. */
export interface Settings {
  agents: boolean;
  terminals: TerminalRule;
  sound: boolean;
}

/** Body of `PATCH /api/notify/settings`. */
export type SettingsPatch = Partial<Settings>;
