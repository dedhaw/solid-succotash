import { vi } from "vitest";

export const DAEMON = "http://100.64.0.2:7433";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/**
 * A fake daemon for `fetch`: answers `/health` like `workspaced` and requires
 * `token` for anything under `/api`. Requests to any other host fail the way
 * an unreachable machine does.
 */
export function fakeDaemon({ base = DAEMON, token = "secret" } = {}) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(`${base}/`)) throw new TypeError("Failed to fetch");
    if (url === `${base}/health`) return json({ name: "workspaced", version: "0.1.0" });
    const sent = new Headers(init?.headers).get("Authorization");
    if (sent !== `Bearer ${token}`) {
      return json({ code: "unauthorized", message: "missing or wrong token" }, 401);
    }
    return json({ code: "not_found", message: "no such route" }, 404);
  });
}

/** Makes `window.matchMedia` report a phone-sized (or desktop-sized) screen. */
export function stubViewport(narrow: boolean) {
  type Listener = (event: { type: string; matches: boolean; media: string }) => void;
  const listeners = new Set<Listener>();
  const query = {
    matches: narrow,
    media: "",
    addEventListener: (_: string, listener: Listener) => listeners.add(listener),
    removeEventListener: (_: string, listener: Listener) => listeners.delete(listener),
  };
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => query),
  );
  return {
    /** Simulates rotating or resizing across the breakpoint. */
    set(next: boolean) {
      query.matches = next;
      // With the event a browser sends: other listeners (CodeMirror's) read it.
      for (const listener of listeners) listener({ type: "change", matches: next, media: "" });
    },
  };
}

/**
 * Pretends to be inside the Tauri app. The test file must also
 * `vi.mock("@tauri-apps/api/core")`; `daemon_info` is then answered by that
 * mock's `invoke`. Returns a function that undoes it.
 */
export function insideTauri(): () => void {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  return () => {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  };
}
