/**
 * Typing with an on-screen keyboard. xterm reads key presses, and a phone's
 * keyboard also puts in text that no key was pressed for: a suggested word, a
 * dictated sentence (which it then corrects), a word taken away by holding
 * delete. Whatever such an edit does to xterm's hidden field is sent here as
 * the keys that do the same.
 */
import type { Terminal } from "@xterm/xterm";

/**
 * What the hidden field holds when nothing was typed. iOS asks the field
 * whether there is anything left to delete before a held delete key repeats,
 * and xterm keeps the field empty. Not a letter, so the keyboard takes what
 * follows for the start of a text, and not a plain space, which could be
 * collapsed.
 */
export const PAD = "\u00a0";

const DELETE = "\x7f";
/** Ctrl+W and Ctrl+U: how much there was to delete only the program knows. */
const DELETE_WORD = "\x17";
const DELETE_LINE = "\x15";

/** The keys that turn `before` into `after`, both as they are in the hidden field. */
export function editKeys(before: string, after: string, inputType: string): string {
  const old = [...before];
  const now = [...after];
  let same = 0;
  while (same < old.length && same < now.length && old[same] === now[same]) same += 1;
  // Into the pad: the field does not hold what is being deleted.
  if (same < PAD.length && before.startsWith(PAD)) {
    if (/^deleteWord/.test(inputType)) return DELETE_WORD;
    if (/^delete.*Line/.test(inputType)) return DELETE_LINE;
  }
  return DELETE.repeat(old.length - same) + now.slice(same).join("").replace(/\r?\n/g, "\r");
}

/** Listens on `element`, which holds `term`. Returns how to stop. */
export function followTouchKeyboard(term: Terminal, element: HTMLElement): () => void {
  const field = term.textarea;
  if (!field) return () => {};
  // No grey guess at the rest of the line. xterm turns off the other helpers:
  // capitals, corrections and, with the spelling, curly quotes and long dashes.
  field.setAttribute("writingsuggestions", "false");

  let before = PAD;
  /** An input method (Japanese, say) is at work, and xterm with it: it reads the field itself. */
  let composing = false;
  /** xterm has sent this key at its key press, and still lets it into the field: a space, a capital. */
  let pressed = false;
  const pad = () => {
    if (!composing && field.value !== PAD) field.value = PAD;
  };
  const padIfEmpty = () => {
    if (field.value === "") pad();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (composing) return;
    pressed = false;
    // "Look at the field afterwards": the input event below does.
    if (event.keyCode === 229) event.stopPropagation();
    // A key goes to the program and not into the field, which no longer
    // matches the line then.
    else pad();
  };
  const onKeyPress = () => {
    pressed = true;
  };
  const onKeyUp = () => {
    pressed = false;
    padIfEmpty();
  };
  const onBeforeInput = () => {
    if (!composing) before = field.value;
  };
  const onInput = (event: Event) => {
    const { inputType = "", isComposing } = event as InputEvent;
    if (composing || isComposing || inputType.includes("Composition")) return;
    event.stopPropagation();
    // xterm has sent this already, and what was pasted too.
    if (pressed || inputType === "insertFromPaste" || inputType === "insertFromDrop") {
      pad();
      return;
    }
    const keys = editKeys(before, field.value, inputType);
    if (!field.value.startsWith(PAD)) pad();
    if (keys) term.input(keys);
  };
  const onCompositionStart = () => {
    composing = true;
  };
  const onCompositionEnd = () => {
    // xterm reads the field in a timer it sets after this one.
    setTimeout(() =>
      setTimeout(() => {
        composing = false;
        pad();
      }),
    );
  };
  const onPaste = () => void setTimeout(padIfEmpty);

  // On the way down, so before xterm's own listeners.
  const stop = new AbortController();
  const options = { capture: true, signal: stop.signal };
  element.addEventListener("keydown", onKeyDown, options);
  element.addEventListener("keypress", onKeyPress, options);
  element.addEventListener("keyup", onKeyUp, options);
  element.addEventListener("focusin", padIfEmpty, options);
  element.addEventListener("beforeinput", onBeforeInput, options);
  element.addEventListener("input", onInput, options);
  element.addEventListener("compositionstart", onCompositionStart, options);
  element.addEventListener("compositionend", onCompositionEnd, options);
  element.addEventListener("paste", onPaste, options);
  return () => stop.abort();
}
