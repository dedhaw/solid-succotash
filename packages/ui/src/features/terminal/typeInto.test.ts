import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { typeInto } from "./api";

/** The daemon's end of a terminal's socket, played by the test. */
class FakeSocket {
  static last: FakeSocket;
  static OPEN = 1;
  readyState = 1;
  binaryType = "";
  sent: string[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.last = this;
  }

  send(bytes: Uint8Array): void {
    this.sent.push(new TextDecoder().decode(bytes));
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }

  attached(): void {
    this.onmessage?.({ data: '{"type":"attached","process":"p1"}' });
  }

  prints(): void {
    this.onmessage?.({ data: new ArrayBuffer(4) });
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("typing into a terminal from outside its view", () => {
  it("waits for the shell's prompt, so the text is not printed twice", async () => {
    const typed = typeInto("t1", "python3 a.py\r");
    const socket = FakeSocket.last;
    expect(socket.url).toContain("/api/terminal/t1/ws");
    socket.attached();
    vi.advanceTimersByTime(1000);
    expect(socket.sent).toEqual([]);
    // The prompt comes in two pieces.
    socket.prints();
    vi.advanceTimersByTime(100);
    socket.prints();
    vi.advanceTimersByTime(100);
    expect(socket.sent).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(socket.sent).toEqual(["python3 a.py\r"]);
    await expect(typed).resolves.toBeUndefined();
    expect(socket.readyState).toBe(3);
  });

  it("types anyway into a terminal that shows nothing", async () => {
    const typed = typeInto("t1", "\x03");
    FakeSocket.last.attached();
    vi.advanceTimersByTime(2500);
    expect(FakeSocket.last.sent).toEqual(["\x03"]);
    await typed;
  });

  it("fails when the terminal is not there or never answers", async () => {
    const gone = typeInto("t1", "x");
    FakeSocket.last.close();
    await expect(gone).rejects.toThrow("The terminal did not answer.");

    const silent = typeInto("t2", "x");
    vi.advanceTimersByTime(5000);
    await expect(silent).rejects.toThrow("The terminal did not answer.");
    expect(FakeSocket.last.sent).toEqual([]);
  });
});
