import { create } from "zustand";
import { DaemonError, getDaemon } from "../../lib/daemon";
import { listDir, readFile, writeFile } from "./api";

export type Eol = "\n" | "\r\n" | "\r";

/**
 * Why a tab can no longer be saved: its worktree (or folder) was removed, or
 * the app now talks to another daemon and the path belongs to the old one.
 */
export type Gone = "worktree" | "daemon";

export interface Notice {
  /** `conflict`: the file changed on disk, so the save was refused. */
  kind: "conflict" | "error";
  message: string;
}

export interface Tab {
  id: string;
  root: string;
  /** Relative to `root`. */
  path: string;
  name: string;
  status: "loading" | "ready" | "error";
  /** Why the file could not be opened (binary, too large, missing...). */
  error: string | null;
  /** Text in the editor, with `\n` line endings. */
  content: string;
  /** Text as last read from or written to disk, with `\n` line endings. */
  saved: string;
  /** The file's line ending (the most common one), used for new lines. */
  eol: Eol;
  /**
   * Only for a file that mixes line endings: the ending after each line of
   * `saved`, so a save leaves the lines that were not touched as they were.
   */
  eols: Eol[] | null;
  /** The file's modification time when `saved` was current. */
  modifiedMs: number | null;
  /** Bumped when `content` is replaced from disk, so the editor takes the new text. */
  revision: number;
  /** Bumped when a change made on disk was picked up on its own (no local edits were lost). */
  refreshed: number;
  saving: boolean;
  notice: Notice | null;
  /** The user asked to close this tab while it has unsaved changes. */
  confirmClose: boolean;
  /** Set when the file can no longer be saved; only tabs with edits are kept. */
  gone: Gone | null;
}

interface EditorState {
  tabs: Tab[];
  activeId: string | null;
  open: (root: string, path: string) => Promise<void>;
  activate: (id: string) => void;
  /** Closes a tab. A tab with unsaved changes asks first unless `force`. */
  close: (id: string, force?: boolean) => void;
  cancelClose: (id: string) => void;
  edit: (id: string, content: string) => void;
  /** Saves. `overwrite` skips the changed-on-disk check. Resolves to success. */
  save: (id: string, overwrite?: boolean) => Promise<boolean>;
  /** Replaces the editor's text with what is on disk, dropping local edits. */
  reload: (id: string) => Promise<void>;
  /**
   * Picks up a change made on disk. With local edits it changes nothing and
   * raises the conflict notice instead.
   */
  revalidate: (id: string) => Promise<void>;
  dismissNotice: (id: string) => void;
  /** Asks the daemon whether each open tab's root still exists. */
  checkRoots: () => Promise<void>;
  /** The app switched daemon: no open tab can be saved any more. */
  daemonChanged: () => void;
}

/** Per document: the change on disk that its unsaved edits were last warned about. */
const warned = new Map<string, number>();

export function tabId(root: string, path: string): string {
  return `${root}\n${path}`;
}

export function isDirty(tab: Tab): boolean {
  return tab.status === "ready" && tab.content !== tab.saved;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True if the daemon refused because the root folder itself is missing. */
function rootIsGone(error: unknown, root: string): boolean {
  return (
    error instanceof DaemonError &&
    error.code === "not_found" &&
    error.message === `${root} does not exist`
  );
}

/** The last segment of a root, which is how a worktree is named in the UI. */
export function rootName(root: string): string {
  return root.replace(/\/+$/, "").split("/").pop() || root;
}

export function sameRoot(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

interface DiskText {
  content: string;
  eol: Eol;
  eols: Eol[] | null;
}

function fromDisk(text: string): DiskText {
  const eols = (text.match(/\r\n|\r|\n/g) ?? []) as Eol[];
  const count = (wanted: Eol) => eols.reduce((sum, eol) => sum + (eol === wanted ? 1 : 0), 0);
  let eol: Eol = "\n";
  for (const candidate of ["\r\n", "\r"] as const) {
    if (count(candidate) > count(eol)) eol = candidate;
  }
  return {
    content: text.replace(/\r\n?/g, "\n"),
    eol,
    eols: eols.every((item) => item === eol) ? null : eols,
  };
}

/** Above this many cell comparisons the changed region is not diffed. */
const DIFF_LIMIT = 4_000_000;

/**
 * For each line of `next`, the line of `previous` it is (or -1 for a new or
 * changed line). Lines before and after the edited region match directly; the
 * region itself is matched by longest common subsequence.
 */
function matchLines(previous: string[], next: string[]): Int32Array {
  const match = new Int32Array(next.length).fill(-1);
  let start = 0;
  while (start < previous.length && start < next.length && previous[start] === next[start]) {
    match[start] = start;
    start += 1;
  }
  let oldEnd = previous.length;
  let newEnd = next.length;
  while (oldEnd > start && newEnd > start && previous[oldEnd - 1] === next[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
    match[newEnd] = oldEnd;
  }
  const rows = oldEnd - start;
  const columns = newEnd - start;
  if (rows === 0 || columns === 0 || rows * columns > DIFF_LIMIT) return match;

  // lengths[i * width + j]: common lines of previous[start + i..] and next[start + j..].
  const width = columns + 1;
  const lengths = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      lengths[i * width + j] =
        previous[start + i] === next[start + j]
          ? (lengths[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(lengths[(i + 1) * width + j] ?? 0, lengths[i * width + j + 1] ?? 0);
    }
  }
  let i = 0;
  let j = 0;
  while (i < rows && j < columns) {
    if (previous[start + i] === next[start + j]) {
      match[start + j] = start + i;
      i += 1;
      j += 1;
    } else if ((lengths[(i + 1) * width + j] ?? 0) >= (lengths[i * width + j + 1] ?? 0)) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return match;
}

/**
 * The text to write, and the line endings to remember for it. A file with one
 * kind of ending gets that ending everywhere. A file that mixes them keeps the
 * ending of every line that was not touched; new and changed lines get the
 * file's usual one.
 */
function toDisk(content: string, tab: Pick<Tab, "saved" | "eol" | "eols">): DiskText {
  if (!tab.eols) {
    const text = tab.eol === "\n" ? content : content.replace(/\n/g, tab.eol);
    return { content: text, eol: tab.eol, eols: null };
  }
  const lines = content.split("\n");
  const match = matchLines(tab.saved.split("\n"), lines);
  // The last piece is what follows the final line break; it has no ending.
  const eols = lines.slice(0, -1).map((_, index) => tab.eols?.[match[index] ?? -1] ?? tab.eol);
  return {
    content: lines.map((line, index) => line + (eols[index] ?? "")).join(""),
    eol: tab.eol,
    eols,
  };
}

// ---------- drafts: unsaved text survives a reload of the window ----------

const DRAFTS_KEY = "editor.drafts";
/** Longer texts are not kept: localStorage is small and written synchronously. */
const DRAFT_LIMIT = 1_000_000;
const DRAFT_DELAY_MS = 400;

interface Draft {
  content: string;
  /** The file's modification time when the edits were made. */
  modifiedMs: number | null;
}

/** Storage key by tab id. A path only means something on the daemon it was opened on. */
const draftKeys = new Map<string, string>();

function draftKey(id: string): string {
  let daemon = "";
  try {
    daemon = getDaemon().url;
  } catch {
    // No daemon yet: the key is just the path.
  }
  return `${daemon}\n${id}`;
}

function readDrafts(): Record<string, Draft> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, Draft>) : {};
  } catch {
    return {};
  }
}

function readDraft(id: string): Draft | null {
  const draft = readDrafts()[draftKeys.get(id) ?? draftKey(id)];
  return draft && typeof draft.content === "string" ? draft : null;
}

/** Brings the stored drafts in line with the open tabs. */
function writeDrafts(tabs: Tab[], closed: Tab[]): void {
  const drafts = readDrafts();
  const before = JSON.stringify(drafts);
  for (const tab of closed) {
    // A file that never opened keeps its draft: closing its tab discards nothing.
    if (tab.status === "ready") delete drafts[draftKeys.get(tab.id) ?? ""];
    draftKeys.delete(tab.id);
  }
  for (const tab of tabs) {
    const key = draftKeys.get(tab.id);
    if (!key || tab.status !== "ready") continue;
    if (isDirty(tab) && tab.content.length <= DRAFT_LIMIT) {
      drafts[key] = { content: tab.content, modifiedMs: tab.modifiedMs };
    } else {
      delete drafts[key];
    }
  }
  const after = JSON.stringify(drafts);
  if (after === before) return;
  try {
    if (after === "{}") localStorage.removeItem(DRAFTS_KEY);
    else localStorage.setItem(DRAFTS_KEY, after);
  } catch {
    // Storage is full or unavailable: the drafts are a convenience.
  }
}

export const useEditor = create<EditorState>((set, get) => {
  const find = (id: string) => get().tabs.find((tab) => tab.id === id);
  const patch = (id: string, change: Partial<Tab>) =>
    set((state) => ({
      tabs: state.tabs.map((tab) => (tab.id === id ? { ...tab, ...change } : tab)),
    }));

  /**
   * The matching tabs can no longer be saved. Those without unsaved changes
   * are closed; the others stay, marked, so the text can still be rescued.
   */
  const orphan = (matches: (tab: Tab) => boolean, gone: Gone) =>
    set((state) => {
      const kept = (tab: Tab) => !matches(tab) || isDirty(tab);
      const tabs = state.tabs
        .filter(kept)
        .map((tab) => (matches(tab) && !tab.gone ? { ...tab, gone, notice: null } : tab));
      if (tabs.some((tab) => tab.id === state.activeId)) return { tabs };
      // The tab in front was closed: show the next one that is left.
      const index = state.tabs.findIndex((tab) => tab.id === state.activeId);
      const next = state.tabs.slice(index + 1).find(kept);
      return { tabs, activeId: next?.id ?? tabs.at(-1)?.id ?? null };
    });

  /** Reads the file and makes it the tab's content. */
  const load = async (id: string) => {
    const tab = find(id);
    if (!tab) return;
    try {
      const file = await readFile(tab.root, tab.path);
      const current = find(id);
      if (!current) return;
      const { content, eol, eols } = fromDisk(file.content);
      // Unsaved text from before a reload of the window comes back as an edit.
      const draft = current.status === "loading" ? readDraft(id) : null;
      const restored = draft !== null && draft.content !== content;
      // The draft was made against another version of the file: saving it
      // would undo whatever changed since, so the save has to ask first.
      const stale = restored && draft.modifiedMs !== file.modified_ms;
      patch(id, {
        status: "ready",
        error: null,
        content: restored ? draft.content : content,
        saved: content,
        eol,
        eols,
        modifiedMs: stale ? draft.modifiedMs : file.modified_ms,
        revision: current.revision + 1,
        notice: stale
          ? {
              kind: "conflict",
              message: `${current.name} changed on disk while it had unsaved edits`,
            }
          : null,
        confirmClose: false,
      });
    } catch (error) {
      const current = find(id);
      if (!current) return;
      if (current.status === "ready" && rootIsGone(error, current.root)) {
        orphan((tab) => tab.root === current.root, "worktree");
      } else if (current.status === "ready") {
        // Keep what the user has; a failed reload must not lose their text.
        patch(id, { notice: { kind: "error", message: message(error) } });
      } else {
        patch(id, { status: "error", error: message(error) });
      }
    }
  };

  return {
    tabs: [],
    activeId: null,

    open: async (root, path) => {
      const id = tabId(root, path);
      if (find(id)) {
        set({ activeId: id });
        return;
      }
      const tab: Tab = {
        id,
        root,
        path,
        name: path.split("/").pop() || path,
        status: "loading",
        error: null,
        content: "",
        saved: "",
        eol: "\n",
        eols: null,
        modifiedMs: null,
        revision: 0,
        refreshed: 0,
        saving: false,
        notice: null,
        confirmClose: false,
        gone: null,
      };
      draftKeys.set(id, draftKey(id));
      set((state) => ({ tabs: [...state.tabs, tab], activeId: id }));
      await load(id);
    },

    activate: (id) => set({ activeId: id }),

    close: (id, force = false) => {
      const tab = find(id);
      if (!tab) return;
      if (!force && isDirty(tab)) {
        set({ activeId: id });
        patch(id, { confirmClose: true });
        return;
      }
      set((state) => {
        const index = state.tabs.findIndex((item) => item.id === id);
        const tabs = state.tabs.filter((item) => item.id !== id);
        const neighbour = tabs[Math.min(index, tabs.length - 1)];
        return {
          tabs,
          activeId: state.activeId === id ? (neighbour?.id ?? null) : state.activeId,
        };
      });
    },

    cancelClose: (id) => patch(id, { confirmClose: false }),

    edit: (id, content) => patch(id, { content }),

    save: async (id, overwrite = false) => {
      const tab = find(id);
      if (tab?.status !== "ready" || tab.saving || tab.gone) return false;
      const content = tab.content;
      const disk = toDisk(content, tab);
      const expected = overwrite ? undefined : (tab.modifiedMs ?? undefined);
      patch(id, { saving: true, notice: null });
      try {
        const stat = await writeFile(tab.root, tab.path, disk.content, expected);
        // `content`, not the latest text: typing may have continued meanwhile.
        patch(id, {
          saving: false,
          saved: content,
          eols: disk.eols,
          modifiedMs: stat.modified_ms,
        });
        // The daemon changed while this was on its way and nothing is unsaved.
        const current = find(id);
        if (current?.gone && !isDirty(current)) get().close(id, true);
        return true;
      } catch (error) {
        if (rootIsGone(error, tab.root)) {
          patch(id, { saving: false });
          orphan((item) => item.root === tab.root, "worktree");
          return false;
        }
        const conflict = error instanceof DaemonError && error.code === "conflict";
        patch(id, {
          saving: false,
          notice: { kind: conflict ? "conflict" : "error", message: message(error) },
        });
        return false;
      }
    },

    reload: async (id) => {
      const tab = find(id);
      if (!tab || tab.gone) return;
      if (tab.status !== "ready") patch(id, { status: "loading", error: null });
      await load(id);
    },

    revalidate: async (id) => {
      const tab = find(id);
      if (tab?.status !== "ready" || tab.saving || tab.gone) return;
      try {
        const file = await readFile(tab.root, tab.path);
        const current = find(id);
        if (!current || current.saving) return;
        if (file.modified_ms === current.modifiedMs) return;
        if (isDirty(current)) {
          // Local edits are kept: say so now, not only when a save is refused.
          // Once per change on disk, so that dismissing it is respected.
          if (warned.get(id) === file.modified_ms) return;
          warned.set(id, file.modified_ms);
          patch(id, {
            notice: {
              kind: "conflict",
              message: `${current.name} changed on disk while it had unsaved edits`,
            },
          });
          return;
        }
        const { content, eol, eols } = fromDisk(file.content);
        patch(id, {
          content,
          saved: content,
          eol,
          eols,
          modifiedMs: file.modified_ms,
          revision: current.revision + 1,
          refreshed: current.refreshed + 1,
        });
      } catch (error) {
        // A background check: the file may be gone or the daemon unreachable.
        // Saving will report it if it still matters. A missing worktree does.
        if (rootIsGone(error, tab.root)) orphan((item) => item.root === tab.root, "worktree");
      }
    },

    dismissNotice: (id) => patch(id, { notice: null }),

    checkRoots: async () => {
      const roots = new Set(
        get()
          .tabs.filter((tab) => !tab.gone)
          .map((tab) => tab.root),
      );
      await Promise.all(
        [...roots].map(async (root) => {
          try {
            await listDir(root, "");
          } catch (error) {
            if (rootIsGone(error, root)) orphan((tab) => tab.root === root, "worktree");
          }
        }),
      );
    },

    daemonChanged: () => orphan(() => true, "daemon"),
  };
});

{
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed: Tab[] = [];
  const flush = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const gone = closed;
    closed = [];
    writeDrafts(useEditor.getState().tabs, gone);
  };
  useEditor.subscribe((state, previous) => {
    if (state.tabs === previous.tabs) return;
    const open = new Set(state.tabs.map((tab) => tab.id));
    closed.push(...previous.tabs.filter((tab) => !open.has(tab.id)));
    // Typing changes the tabs on every key: write once it pauses.
    if (timer === null) timer = setTimeout(flush, DRAFT_DELAY_MS);
  });
  if (typeof window !== "undefined") window.addEventListener("pagehide", flush);
}

/** Writes pending drafts now. For tests. */
export function flushDrafts(): void {
  writeDrafts(useEditor.getState().tabs, []);
}
