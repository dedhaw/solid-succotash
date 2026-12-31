/**
 * The text of editor tabs that have no file yet ("Untitled"), by workspace
 * tab id. It lives here, not in the tab's view, so that the commands, the
 * close guard and `openFile` can ask about it, and so that it survives a
 * reload of the window (`localStorage["editor.untitled"]`), as the unsaved
 * text of a file does. This module has no editor code in it.
 */
import { create } from "zustand";

interface UntitledState {
  /** Tab id → text, with `\n` line endings. A tab with no text has no entry. */
  texts: Record<string, string>;
  /** The tab whose view is asking where to save, if one is. */
  asking: string | null;
}

const STORAGE_KEY = "editor.untitled";
/** Longer texts are not kept: localStorage is small and written synchronously. */
const DRAFT_LIMIT = 1_000_000;
/** A tab closed behind the feature's back leaves its text; only the newest are kept. */
const DRAFT_MAX = 20;
const DRAFT_DELAY_MS = 400;

function readStored(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (!parsed || typeof parsed !== "object") return {};
    const texts: Record<string, string> = {};
    for (const [id, text] of Object.entries(parsed)) {
      if (typeof text === "string" && text) texts[id] = text;
    }
    return texts;
  } catch {
    return {};
  }
}

function writeStored(texts: Record<string, string>): void {
  const kept = Object.entries(texts)
    .filter(([, text]) => text.length <= DRAFT_LIMIT)
    .slice(-DRAFT_MAX);
  try {
    if (kept.length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage is full or unavailable: the drafts are a convenience.
  }
}

export const useUntitled = create<UntitledState>(() => ({ texts: readStored(), asking: null }));

/** The text of an untitled tab; empty when it has none. */
export function untitledText(tabId: string): string {
  return useUntitled.getState().texts[tabId] ?? "";
}

export function editUntitled(tabId: string, text: string): void {
  useUntitled.setState((state) => {
    const { [tabId]: _old, ...rest } = state.texts;
    // Added last, so the newest edit is the last to be dropped from storage.
    return { texts: text ? { ...rest, [tabId]: text } : rest };
  });
}

/** Forgets a tab's text: it was saved to a file, or discarded. */
export function dropUntitled(tabId: string): void {
  useUntitled.setState((state) => {
    const { [tabId]: _old, ...texts } = state.texts;
    return { texts, asking: state.asking === tabId ? null : state.asking };
  });
}

/** Has the tab's view ask where to save ("Save as"). */
export function askSave(tabId: string): void {
  useUntitled.setState({ asking: tabId });
}

export function cancelSave(): void {
  useUntitled.setState({ asking: null });
}

/** The name the save field starts with: the detected language decides the extension. */
export function suggestedName(language: string | null): string {
  return `untitled.${language ?? "txt"}`;
}

{
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    writeStored(useUntitled.getState().texts);
  };
  useUntitled.subscribe((state, previous) => {
    if (state.texts === previous.texts) return;
    // Typing changes the text on every key: write once it pauses.
    if (timer === null) timer = setTimeout(flush, DRAFT_DELAY_MS);
  });
  if (typeof window !== "undefined") window.addEventListener("pagehide", flush);
}

/** Writes the texts to storage now. For tests. */
export function flushUntitled(): void {
  writeStored(useUntitled.getState().texts);
}
