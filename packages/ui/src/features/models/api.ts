/** Calls to `/api/models`. Other features may use `transcribe`. */
import { api, DaemonError, getDaemon } from "../../lib/daemon";
import type { ModelsConfig, Task, TestResult, Transcript } from "./types";
import { toWav } from "./wav";

export function getConfig(signal?: AbortSignal): Promise<ModelsConfig> {
  return api<ModelsConfig>("/api/models/config", { signal });
}

export function saveConfig(config: ModelsConfig): Promise<ModelsConfig> {
  return api<ModelsConfig>("/api/models/config", { method: "PUT", body: config });
}

/** Runs the daemon's built-in sample through a backend (default: the selected one). */
export function testBackend(task: Task, backend?: string): Promise<TestResult> {
  return api<TestResult>("/api/models/test", { method: "POST", body: { task, backend } });
}

export interface TranscribeOptions {
  /** A hint such as `en`. Without it the model detects the language. */
  language?: string;
  signal?: AbortSignal;
  /** Send the audio as recorded instead of converting it to 16 kHz WAV first. */
  raw?: boolean;
}

/** Like `transcribe`, but also says which backend answered and how long it took. */
export async function transcribeDetailed(
  audio: Blob,
  options: TranscribeOptions = {},
): Promise<Transcript> {
  const body = options.raw ? audio : await toWav(audio);
  // `api()` only sends JSON; audio goes as the raw request body.
  const { url, token } = getDaemon();
  const headers: Record<string, string> = {
    "Content-Type": body.type || "application/octet-stream",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const query = options.language ? `?language=${encodeURIComponent(options.language)}` : "";

  const response = await fetch(`${url}/api/models/transcribe${query}`, {
    method: "POST",
    headers,
    body,
    signal: options.signal,
  });
  const text = await response.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (!response.ok) {
    const error = data as { code?: string; message?: string } | undefined;
    throw new DaemonError(
      response.status,
      error?.code ?? "internal",
      error?.message ?? (text || response.statusText),
    );
  }
  return data as Transcript;
}

/**
 * Turns recorded speech into text with the user's selected local model.
 * Throws `DaemonError`; `code` is `not_configured` when no backend is
 * selected, `timeout`, `too_large`, or `backend_failed` with the model's own
 * error in `message`.
 */
export async function transcribe(audio: Blob, options: TranscribeOptions = {}): Promise<string> {
  return (await transcribeDetailed(audio, options)).text;
}
