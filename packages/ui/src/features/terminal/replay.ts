/**
 * What a program once asked the terminal (what are you, where is the cursor,
 * which background do you have) is in the output the daemon replays, and xterm
 * answers it each time. The program is long gone, so the answer was typed at
 * the prompt: "1;2c" after every return to the app. Which terminals this
 * window or phone has shown before is kept here; their replays get no answer.
 */
const KEY = "terminal.shown";
/** As many as a daemon holds. */
const MOST = 256;

function load(): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(kept) ? kept.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export function wasShown(id: string): boolean {
  return load().includes(id);
}

export function setShown(id: string): void {
  const kept = load();
  if (kept.includes(id)) return;
  try {
    localStorage.setItem(KEY, JSON.stringify([...kept, id].slice(-MOST)));
  } catch {
    // No storage: an old question may be answered again after a reload.
  }
}

/** Whether `data`, from xterm, is an answer to a program and not something typed. */
export function isAnswer(data: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: it is a terminal's
  return /^\x1b(?:\[[?>=]?[\d;]*\$?[cnRtuy]|[P\]_][\s\S]*)$/.test(data);
}
