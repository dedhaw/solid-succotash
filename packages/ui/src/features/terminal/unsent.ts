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

/**
 * How often `output` says that the daemon started the terminal anew. The new
 * shell may be in another folder, so nothing typed for the old one goes to it.
 */
export function restarts(output: Uint8Array | string): number {
  const text = typeof output === "string" ? output : new TextDecoder().decode(output);
  return text.split("\x1b[2m[restored: ").length - 1;
}
