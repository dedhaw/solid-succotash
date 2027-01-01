/**
 * Wire types for the terminal feature. Mirror of
 * `crates/protocol/src/terminal.rs`; the API is described in
 * `docs/features/terminal.md`.
 */

/** One entry of `GET /api/terminal`. */
export interface TerminalInfo {
  id: string;
  title: string;
  /** Absolute directory the process started in, on the daemon's machine. */
  cwd: string;
  running: boolean;
  /** Null while running, and null when the process was killed. */
  exit_code: number | null;
  /**
   * True for the user's own shell (created without a program), false for a
   * command something started. Missing from daemons older than the field.
   */
  shell?: boolean;
  /**
   * What runs in the foreground right now, as a few words ("npm run dev"):
   * the program's name, then the plain words after it, three at most. Not the
   * command line: the daemon stops at the first option, assignment, URL or
   * address, so it is safe to show and to save (docs/features/terminal.md).
   * Missing while the terminal's own process is in front (a shell at its
   * prompt, or the command the terminal was started for), once the process
   * has ended, and where the daemon cannot tell (Windows, older daemons).
   */
  command?: string;
  /**
   * Absolute directory the foreground process is in now: it follows `cd`,
   * unlike `cwd`. After the process has ended, where it last was. Missing
   * where the daemon cannot tell.
   */
  live_cwd?: string;
}

/**
 * Payload of the `terminal` / `activity` event: `command` or `live_cwd` of a
 * running terminal changed. Null: not known, or nothing but its own process.
 */
export interface TerminalActivity {
  id: string;
  command: string | null;
  live_cwd: string | null;
}

/** Body of `POST /api/terminal`. Everything is optional. */
export interface CreateTerminal {
  cwd?: string;
  /** Defaults to the user's shell, as a login shell. */
  program?: string;
  args?: string[];
  env?: Record<string, string>;
  cols?: number;
  rows?: number;
  title?: string;
}

/** Text frame a client sends on the terminal WebSocket. */
export interface ResizeMessage {
  type: "resize";
  cols: number;
  rows: number;
}

/** Text frame the daemon sends on the terminal WebSocket when the process ends. */
export interface ExitMessage {
  type: "exit";
  exit_code: number | null;
}

/**
 * Text frame the daemon sends when this client fell too far behind to be sent
 * everything: the next binary frame is the whole scrollback, to be shown in
 * place of what is on screen.
 */
export interface ResetMessage {
  type: "reset";
}

/**
 * The first text frame on the terminal WebSocket. `process` is another one after
 * the daemon or the terminal was restarted. An older daemon does not send it.
 */
export interface AttachedMessage {
  type: "attached";
  process: string;
}

export type ServerMessage = AttachedMessage | ExitMessage | ResetMessage;

/** `detail` of the `workspace:focus-terminal` window event. */
export interface FocusTerminalDetail {
  id: string;
}
