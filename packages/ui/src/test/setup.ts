import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";

// Requests made through the default `fetch` below, i.e. ones no test stubbed.
let unstubbed: string[] = [];

afterEach(() => {
  cleanup();
  localStorage.clear();
  const reached = unstubbed;
  unstubbed = [];
  if (reached.length > 0) {
    throw new Error(
      `This test made requests without stubbing fetch: ${reached.join(", ")}. ` +
        'Stub it, e.g. vi.stubGlobal("fetch", vi.fn()).',
    );
  }
});

/**
 * Tests must never reach a real daemon. jsdom ships a working WebSocket, so
 * without this the shared event stream would connect to whatever is listening
 * on the default daemon port on the developer's machine.
 */
class InertWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readyState = 0;
  binaryType: BinaryType = "blob";
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  constructor(readonly url: string | URL) {
    super();
  }
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

/**
 * The same for HTTP: an unstubbed request is refused and fails the test that
 * made it, so it cannot quietly depend on what is running on the machine.
 */
function refuseFetch(input: RequestInfo | URL): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  unstubbed.push(url);
  return Promise.reject(new TypeError(`fetch is not stubbed in this test: ${url}`));
}

beforeEach(() => {
  vi.stubGlobal("WebSocket", InertWebSocket);
  vi.stubGlobal("fetch", refuseFetch);
});
