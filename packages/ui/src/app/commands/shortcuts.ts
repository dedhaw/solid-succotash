/**
 * Shortcut strings: modifiers then one key, joined by `+`.
 *
 *   Mod+K   Mod+Shift+N   Mod+,   Mod+1   Mod+Alt+ArrowRight   Mod+Enter
 *
 * Modifiers: `Mod` (Command on a Mac, Control elsewhere), `Shift`, `Alt`, and
 * `Ctrl`: the Control key itself, on every platform (`Ctrl+Tab`, `Ctrl+N`).
 * Outside a Mac `Ctrl` and `Mod` are the same key. Control keys belong to the
 * shell while a terminal has the focus (see `leftToTerminal`).
 * The key is a letter, a digit, a punctuation character, or a
 * `KeyboardEvent.key` name such as `Enter`, `Escape`, `ArrowLeft`, `Backspace`.
 */
import { isTouchOnly } from "../../lib/touch";

export function isMac(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);
}

/**
 * True for a key that belongs to an input method: the Return that picks a word
 * while typing Japanese or Chinese, the Escape that drops one. A field that
 * acts on such a key must leave these alone. Safari, and so the Mac app, ends
 * the composition before it reports the key: that one says it is not
 * composing, with key code 229.
 */
export function isComposing(
  event: Pick<KeyboardEvent, "isComposing" | "keyCode"> | { nativeEvent: KeyboardEvent },
): boolean {
  const key = "nativeEvent" in event ? event.nativeEvent : event;
  return key.isComposing || key.keyCode === 229;
}

interface Parsed {
  mod: boolean;
  ctrl: boolean;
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
    ctrl: modifiers.has("ctrl"),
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
  if (isMac()) {
    // Exactly the keys named: Ctrl+Cmd+K is neither Mod+K nor Ctrl+K.
    if (event.metaKey !== wanted.mod || event.ctrlKey !== wanted.ctrl) return false;
  } else if (event.ctrlKey !== (wanted.mod || wanted.ctrl) || event.metaKey) return false;
  if (event.shiftKey !== wanted.shift || event.altKey !== wanted.alt) return false;
  const code = codeOf(wanted.key);
  if (code && event.code) return event.code === code;
  return event.key.toLowerCase() === wanted.key;
}

/** A command's shortcuts as a list: it may have none, one or several. */
export function shortcutsOf(command: { shortcut?: string | string[] }): string[] {
  if (!command.shortcut) return [];
  return Array.isArray(command.shortcut) ? command.shortcut : [command.shortcut];
}

/**
 * True for a shortcut that a focused terminal keeps for itself. Control+N,
 * Control+R and the like are the shell's and the agent CLIs' own keys, so
 * that is a shortcut written with `Ctrl` and no `Mod`, and outside a Mac,
 * where `Mod` is Control too, any without Shift or Alt. With one of those held
 * the app has the key, as in other terminals. Control+, says nothing to a
 * shell, so Settings keeps it.
 */
export function leftToTerminal(shortcut: string, target: EventTarget | null): boolean {
  const { mod, ctrl, shift, alt, key } = parse(shortcut);
  const control = mod ? !isMac() && !shift && !alt && key !== "," : ctrl;
  if (!control) return false;
  return target instanceof Element && target.closest(".xterm") !== null;
}

/**
 * True for a shortcut that the focused text keeps for itself: one listed in
 * the `data-own-keys` (space between) of an element around it. In rendered
 * markdown Mod+B is bold, not the sidebar.
 */
export function leftToText(shortcut: string, target: EventTarget | null): boolean {
  const owner = target instanceof Element ? target.closest("[data-own-keys]") : null;
  return owner?.getAttribute("data-own-keys")?.split(" ").includes(shortcut) ?? false;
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

/** How a shortcut is shown: `⇧⌘N` on a Mac, `Ctrl+Shift+N` elsewhere. */
export function formatShortcut(shortcut: string): string {
  const { mod, ctrl, shift, alt, key } = parse(shortcut);
  const name = key.length === 1 ? key.toUpperCase() : key[0]?.toUpperCase() + key.slice(1);
  if (isMac()) {
    const marks = `${ctrl ? "⌃" : ""}${alt ? "⌥" : ""}${shift ? "⇧" : ""}${mod ? "⌘" : ""}`;
    return `${marks}${MAC_KEYS[key] ?? name}`;
  }
  return [(mod || ctrl) && "Ctrl", alt && "Alt", shift && "Shift", name].filter(Boolean).join("+");
}

/** A button's tooltip with its keys, "Toggle sidebar (⌘B)"; without them where there is no keyboard. */
export function withKeys(label: string, shortcut: string): string {
  return isTouchOnly() ? label : `${label} (${formatShortcut(shortcut)})`;
}
