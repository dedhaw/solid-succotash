import { create } from "zustand";
import { DaemonError } from "../../lib/daemon";
import { readFile, writeFile } from "./api";

export type Eol = "\n" | "\r\n";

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
  /** The file's own line ending, restored when saving. */
  eol: Eol;
  /** The file's modification time when `saved` was current. */
  modifiedMs: number | null;
  /** Bumped when `content` is replaced from disk, so the editor remounts. */
  revision: number;
  saving: boolean;
  notice: Notice | null;
  /** The user asked to close this tab while it has unsaved changes. */
  confirmClose: boolean;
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
  /** Picks up a change made on disk, but only if there are no local edits. */
  revalidate: (id: string) => Promise<void>;
  dismissNotice: (id: string) => void;
}

export function tabId(root: string, path: string): string {
  return `${root}\n${path}`;
}

export function isDirty(tab: Tab): boolean {
  return tab.status === "ready" && tab.content !== tab.saved;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fromDisk(text: string): { content: string; eol: Eol } {
  const eol: Eol = text.includes("\r\n") ? "\r\n" : "\n";
  return { content: text.replace(/\r\n?/g, "\n"), eol };
}

function toDisk(content: string, eol: Eol): string {
  return eol === "\n" ? content : content.replace(/\n/g, eol);
}

export const useEditor = create<EditorState>((set, get) => {
  const find = (id: string) => get().tabs.find((tab) => tab.id === id);
  const patch = (id: string, change: Partial<Tab>) =>
    set((state) => ({
      tabs: state.tabs.map((tab) => (tab.id === id ? { ...tab, ...change } : tab)),
    }));

  /** Reads the file and makes it the tab's content. */
  const load = async (id: string) => {
    const tab = find(id);
    if (!tab) return;
    try {
      const file = await readFile(tab.root, tab.path);
      const current = find(id);
      if (!current) return;
      const { content, eol } = fromDisk(file.content);
      patch(id, {
        status: "ready",
        error: null,
        content,
        saved: content,
        eol,
        modifiedMs: file.modified_ms,
        revision: current.revision + 1,
        notice: null,
        confirmClose: false,
      });
    } catch (error) {
      const current = find(id);
      if (!current) return;
      if (current.status === "ready") {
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
        modifiedMs: null,
        revision: 0,
        saving: false,
        notice: null,
        confirmClose: false,
      };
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
      if (tab?.status !== "ready" || tab.saving) return false;
      const content = tab.content;
      const expected = overwrite ? undefined : (tab.modifiedMs ?? undefined);
      patch(id, { saving: true, notice: null });
      try {
        const stat = await writeFile(tab.root, tab.path, toDisk(content, tab.eol), expected);
        // `content`, not the latest text: typing may have continued meanwhile.
        patch(id, { saving: false, saved: content, modifiedMs: stat.modified_ms });
        return true;
      } catch (error) {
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
      if (!tab) return;
      if (tab.status !== "ready") patch(id, { status: "loading", error: null });
      await load(id);
    },

    revalidate: async (id) => {
      const tab = find(id);
      if (tab?.status !== "ready" || tab.saving || isDirty(tab)) return;
      try {
        const file = await readFile(tab.root, tab.path);
        const current = find(id);
        if (!current || current.saving || isDirty(current)) return;
        if (file.modified_ms === current.modifiedMs) return;
        const { content, eol } = fromDisk(file.content);
        patch(id, {
          content,
          saved: content,
          eol,
          modifiedMs: file.modified_ms,
          revision: current.revision + 1,
        });
      } catch {
        // A background check: the file may be gone or the daemon unreachable.
        // Saving will report it if it still matters.
      }
    },

    dismissNotice: (id) => patch(id, { notice: null }),
  };
});
