/**
 * Where the daemons' tokens are kept.
 *
 * On an iPhone or iPad they are in the Keychain (`secrets_cmd` in
 * `apps/mobile/src-tauri/src/features/secrets.rs`), one token per daemon address, and the
 * records in localStorage hold the address only. Everywhere else a token
 * stays in the record it belongs to. ADR-013 says why.
 */
import { isTauri } from "./daemon";

/** The daemon the app points at: `lib/daemon.ts`. */
export const DAEMON_KEY = "workspace.daemon";
/** Saved machines: `features/network/machines.ts`. */
export const MACHINES_KEY = "workspace.network.machines";

type Tokens = Record<string, string>;

/** What the store holds, or null where this device has none. */
let kept: Map<string, string> | null = null;
/** The store has been read. Until then a save would lose what is in it. */
let read = false;
let opening: Promise<void> | null = null;
/** Saves run one after another, so the last one wins. */
let saving: Promise<boolean> = Promise.resolve(true);

async function command(action: "load" | "save", args: object = {}): Promise<unknown> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke("secrets_cmd", { action, args });
}

interface StoredRecord {
  url: string;
  token?: unknown;
}

const isRecord = (value: unknown): value is StoredRecord =>
  typeof value === "object" && value !== null && typeof (value as StoredRecord).url === "string";

/** Every daemon address localStorage knows, the current daemon last. */
function records(): StoredRecord[] {
  const found: StoredRecord[] = [];
  for (const key of [MACHINES_KEY, DAEMON_KEY]) {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
      found.push(...(Array.isArray(parsed) ? parsed : [parsed]).filter(isRecord));
    } catch {
      // Unreadable: whoever owns the record starts again from nothing.
    }
  }
  return found;
}

/** Takes the tokens out of the records, once the store has them. */
function strip(): void {
  for (const key of [MACHINES_KEY, DAEMON_KEY]) {
    const text = localStorage.getItem(key);
    if (!text?.includes('"token"')) continue;
    try {
      const parsed: unknown = JSON.parse(text);
      const clean = JSON.stringify(parsed, (name, value) => (name === "token" ? undefined : value));
      localStorage.setItem(key, clean);
    } catch {
      // As above.
    }
  }
}

/** Fills `kept` from the store. False when the store could not be read. */
async function load(): Promise<boolean> {
  try {
    const stored = (await command("load")) as Tokens | null;
    if (stored === null) return true;
    // What was chosen since a failed read is newer.
    kept = new Map([...Object.entries(stored), ...(kept ?? [])]);
    read = true;
    return true;
  } catch (error) {
    console.error("The saved tokens could not be read.", error);
    kept ??= new Map();
    return false;
  }
}

/** Writes `kept`. Resolves to false when it is not saved. */
function save(): Promise<boolean> {
  saving = saving.then(async () => {
    if (!read && !(await load())) return false;
    try {
      await command("save", { tokens: Object.fromEntries(kept ?? []) });
      return true;
    } catch (error) {
      console.error("The token could not be saved. This device will ask for it again.", error);
      return false;
    }
  });
  return saving;
}

/** Forgets tokens of daemons no record names any more. True if there were any. */
function prune(): boolean {
  const known = new Set(records().map(({ url }) => url));
  const stale = [...(kept?.keys() ?? [])].filter((url) => !known.has(url));
  for (const url of stale) kept?.delete(url);
  return stale.length > 0;
}

/**
 * Reads the store, once. Tokens that an earlier version left in localStorage
 * move into it, and are taken out of localStorage only after that worked.
 * Tokens in it that belong to no record go: the Keychain outlives the app.
 */
export function openTokens(): Promise<void> {
  opening ??= (async () => {
    if (!isTauri()) return;
    const loaded = await load();
    if (!kept) return;
    const left = records().filter(({ token }) => typeof token === "string" && token !== "");
    for (const { url, token } of left) kept.set(url, token as string);
    if (!loaded) return;
    const pruned = prune();
    if ((left.length > 0 || pruned) && !(await save())) return;
    strip();
  })();
  return opening;
}

/** False on a device that keeps tokens apart: a record must not hold one there. */
export const tokenInRecord = (): boolean => kept === null;

/** The token for `url`; `inRecord` is what its record says. */
export function tokenOf(url: string, inRecord: unknown): string | undefined {
  const token = kept ? kept.get(url) : inRecord;
  return typeof token === "string" && token !== "" ? token : undefined;
}

/**
 * Call after a record changed. With `url`, its token is now `token` (none:
 * it has none). Tokens no record needs any more are forgotten.
 */
export function recordsChanged(url?: string, token?: string): void {
  if (!kept) return;
  const before = url === undefined ? undefined : kept.get(url);
  if (url !== undefined) {
    if (token) kept.set(url, token);
    else kept.delete(url);
  }
  const pruned = prune();
  if (pruned || (url !== undefined && before !== kept.get(url))) void save();
}

/** Resolves once everything asked for so far is saved, or could not be. */
export const tokensSettled = (): Promise<unknown> => saving;
