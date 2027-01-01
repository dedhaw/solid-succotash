/**
 * What is typed while a phone has no connection to the terminal. It was thrown
 * away without a word. Now it waits, for a minute, and goes out once the
 * connection is back.
 */
const LONGEST_MS = 60_000;
const MOST_BYTES = 4096;

export class Unsent {
  private chunks: Uint8Array<ArrayBuffer>[] = [];
  private since = 0;

  add(bytes: Uint8Array<ArrayBuffer>): void {
    // Xterm tells a program that asked when it gains and loses the focus. Nobody typed that.
    const text = String.fromCharCode(...bytes.subarray(0, 4));
    if (text === "\x1b[I" || text === "\x1b[O") return;
    if (this.chunks.length === 0) this.since = Date.now();
    this.chunks.push(bytes);
  }

  get waiting(): boolean {
    return this.chunks.length > 0;
  }

  /** All of it, or null when it is too old or too much to be typed unseen. Empty after. */
  take(): Uint8Array<ArrayBuffer>[] | null {
    const { chunks, since } = this;
    this.chunks = [];
    const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    return Date.now() - since > LONGEST_MS || size > MOST_BYTES ? null : chunks;
  }
}
