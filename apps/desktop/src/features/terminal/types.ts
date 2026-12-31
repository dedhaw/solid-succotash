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

export type ServerMessage = ExitMessage | ResetMessage;

/** `detail` of the `workspace:focus-terminal` window event. */
export interface FocusTerminalDetail {
  id: string;
}
