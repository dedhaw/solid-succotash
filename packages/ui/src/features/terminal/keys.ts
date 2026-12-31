/** The bytes of keys a phone's keyboard does not have. */

export type ExtraKey = "escape" | "tab" | "up" | "down" | "right" | "left";

const ARROWS: Partial<Record<ExtraKey, string>> = { up: "A", down: "B", right: "C", left: "D" };

/**
 * What `key` sends. `application`: the program asked for the other form of the
 * arrow keys (DECCKM), as full-screen programs do.
 */
export function keyBytes(key: ExtraKey, ctrl: boolean, application: boolean): string {
  if (key === "escape") return "\x1b";
  if (key === "tab") return "\t";
  const letter = ARROWS[key];
  if (ctrl) return `\x1b[1;5${letter}`;
  return `${application ? "\x1bO" : "\x1b["}${letter}`;
}

/** What one typed character is with Ctrl held; anything else as it was. */
export function withCtrl(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const [code] = bytes;
  if (bytes.length !== 1 || code === undefined) return bytes;
  if (code === 0x20) return Uint8Array.of(0);
  if (code === 0x3f) return Uint8Array.of(0x7f);
  // @ to _, and a to z.
  if ((code >= 0x40 && code <= 0x5f) || (code >= 0x61 && code <= 0x7a)) {
    return Uint8Array.of(code & 0x1f);
  }
  return bytes;
}
