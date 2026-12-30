/** TypeScript mirror of `crates/protocol/src/models.rs`. */

export type Task = "speech_to_text";

export interface CommandBackend {
  name: string;
  kind: "command";
  /** A full path, or a name on the daemon's PATH. */
  program: string;
  /** May contain `{input}` (path of the audio file) and `{language}`. */
  args: string[];
  timeout_secs?: number;
}

export interface HttpBackend {
  name: string;
  kind: "http";
  /** An OpenAI-compatible base URL, e.g. `http://127.0.0.1:8000/v1`. */
  base_url: string;
  model: string;
  /** NAME of an environment variable of the daemon holding the key. */
  api_key_env?: string;
  timeout_secs?: number;
}

export type Backend = CommandBackend | HttpBackend;

export interface TaskConfig {
  /** Name of the backend in use. Absent means the task is off. */
  selected?: string;
  backends: Backend[];
}

export interface ModelsConfig {
  speech_to_text: TaskConfig;
}

export interface Transcript {
  text: string;
  backend: string;
  duration_ms: number;
}

export interface TestResult {
  ok: boolean;
  backend: string;
  duration_ms: number;
  output?: string;
  error?: string;
}
