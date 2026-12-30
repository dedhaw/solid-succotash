/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Daemon to use when not running inside the desktop app. */
  readonly VITE_DAEMON_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
