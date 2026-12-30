/**
 * Shortcut strings: modifiers then one key, joined by `+`.
 *
 *   Mod+K   Mod+Shift+N   Mod+,   Mod+1   Mod+Alt+ArrowRight   Mod+Enter
 *
 * Modifiers: `Mod` (Command on a Mac, Control elsewhere), `Shift`, `Alt`.
 * The key is a letter, a digit, a punctuation character, or a
 * `KeyboardEvent.key` name such as `Enter`, `Escape`, `ArrowLeft`, `Backspace`.
 */

export function isMac(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);
}

interface Parsed {
  mod: boolean;
  shift: boolean;
  alt: boolean;
  key: string;
}

function parse(shortcut: string): Parsed {
  const parts = shortcut.split("+");
  // "Mod++" would split into empty parts: the key is then "+" itself.
  const key = parts.pop() || "+";
  const modifiers = new Set(parts.map((part) => part.toLowerCase()));
  return {
    mod: modifiers.has("mod"),
    shift: modifiers.has("shift"),
    alt: modifiers.has("alt"),
    key: key.toLowerCase(),
  };
}

const PUNCTUATION: Record<string, string> = {
  "[": "BracketLeft",
  "]": "BracketRight",
  ",": "Comma",
  ".": "Period",
  "/": "Slash",
  "\\": "Backslash",
  ";": "Semicolon",
  "'": "Quote",
  "-": "Minus",
  "=": "Equal",
  "`": "Backquote",
};

/**
 * The physical key for a letter, digit or punctuation mark. Shift and Alt
 * change `event.key` (Shift+] reports "}"), but not `event.code`.
 */
function codeOf(key: string): string | null {
  if (/^[a-z]$/.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  return PUNCTUATION[key] ?? null;
}

export function matchesShortcut(event: KeyboardEvent, shortcut: string): boolean {
  const wanted = parse(shortcut);
  const mod = isMac() ? event.metaKey : event.ctrlKey;
  // The other platform's modifier must be up, or Ctrl+Cmd+K would also match.
  const other = isMac() ? event.ctrlKey : event.metaKey;
  if (mod !== wanted.mod || other) return false;
  if (event.shiftKey !== wanted.shift || event.altKey !== wanted.alt) return false;
  const code = codeOf(wanted.key);
  if (code && event.code) return event.code === code;
  return event.key.toLowerCase() === wanted.key;
}

const MAC_KEYS: Record<string, string> = {
  enter: "↩",
  escape: "⎋",
  backspace: "⌫",
  arrowleft: "←",
  arrowright: "→",
  arrowup: "↑",
  arrowdown: "↓",
  tab: "⇥",
};

/** How a shortcut is shown: `⌘⇧N` on a Mac, `Ctrl+Shift+N` elsewhere. */
export function formatShortcut(shortcut: string): string {
  const { mod, shift, alt, key } = parse(shortcut);
  const name = key.length === 1 ? key.toUpperCase() : key[0]?.toUpperCase() + key.slice(1);
  if (isMac()) {
    return `${alt ? "⌥" : ""}${shift ? "⇧" : ""}${mod ? "⌘" : ""}${MAC_KEYS[key] ?? name}`;
  }
  return [mod && "Ctrl", alt && "Alt", shift && "Shift", name].filter(Boolean).join("+");
}
