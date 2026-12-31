import { Pencil, Plus, Shapes, Trash2 } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { isComposing } from "../../app/commands";
import { toast } from "../../app/overlays";
import { Loader } from "../../app/ui/Loader";
import {
  createDiagram,
  type DiagramEntry,
  deleteDiagram,
  errorMessage,
  isConflict,
  listDiagrams,
  readDiagram,
  renameDiagram,
  writeDiagram,
} from "./api";
import { Canvas, useTheme } from "./canvas";
import {
  byteLength,
  emptyDiagram,
  MAX_DIAGRAM_BYTES,
  parseDiagram,
  tooLargeMessage,
} from "./format";
import {
  Banner,
  Header,
  type SaveState,
  SaveStatus,
  useCanvasControl,
  useNarrow,
  ZoomStrip,
} from "./frame";
import { DIAGRAMS_DIR, displayName, EXTENSION, MAX_NAME_LENGTH, toFileName } from "./names";

/** How long after the last edit a diagram is saved. */
export const SAVE_DELAY_MS = 800;
/** How often the open diagram is compared with the file on disk while the tab shows. */
export const DISK_CHECK_MS = 3000;
/** How long the header says the diagram was updated from disk. */
const UPDATED_MS = 2200;
/** A removed row stays this long while it collapses. */
const ROW_LEAVE_MS = 340;

/**
 * One open file. Mutable and outside React state on purpose: a save that
 * finishes after the user moved on still updates the right file's bookkeeping.
 */
interface Doc {
  root: string;
  /** File name; changes when the diagram is renamed. */
  name: string;
  /** Modification time of the version on disk that the canvas is based on. */
  modifiedMs: number;
  /** Returns the unsaved drawing, or null when everything is saved. */
  read: (() => string) | null;
  /** How many times `read` was taken, so a write that failed knows whether its text is still the newest. */
  taken: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Writes run one at a time, so each sees the modification time the last one produced. */
  chain: Promise<void>;
  /** The file changed on disk under unsaved edits; the user has to choose. */
  conflict: boolean;
}

interface Open {
  doc: Doc;
  /** File text the canvas starts from. */
  text: string;
  /** Changes when the canvas must start again from `text` (reload from disk). */
  rev: number;
  /** The canvas shows what was just read from disk over what was on screen. */
  fromDisk: boolean;
}

interface Save {
  state: SaveState;
  message?: string;
}

type List =
  | { status: "loading"; entries: DiagramEntry[] }
  | { status: "ready"; entries: DiagramEntry[] }
  | { status: "error"; entries: DiagramEntry[]; message: string };

type RowMode = { file: string; mode: "rename" | "confirm" };

/** A row of the list. `key` survives a rename; a `leaving` row is collapsing away. */
interface Row {
  key: string;
  name: string;
  size: number;
  leaving: boolean;
}

let revisions = 0;
let rowKeys = 0;

/** The list's rows after a new listing: gone files stay, marked, where they were. */
function mergeRows(previous: Row[], entries: DiagramEntry[], renamed: Map<string, string>): Row[] {
  const keys = new Map<string, string>();
  for (const row of previous) {
    if (!row.leaving) keys.set(renamed.get(row.name) ?? row.name, row.key);
  }
  const next: Row[] = entries.map(({ name, size }) => {
    rowKeys += keys.has(name) ? 0 : 1;
    return { key: keys.get(name) ?? `row${rowKeys}`, name, size, leaving: false };
  });
  const kept = new Set(next.map((row) => row.key));
  previous.forEach((row, index) => {
    if (kept.has(row.key)) return;
    next.splice(Math.min(index, next.length), 0, { ...row, leaving: true });
  });
  return next;
}

function sameRows(a: Row[], b: Row[]): boolean {
  return (
    a.length === b.length &&
    a.every((row, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        row.key === other.key &&
        row.name === other.name &&
        row.size === other.size &&
        row.leaving === other.leaving
      );
    })
  );
}

function RenameInput({
  file,
  onCommit,
  onDone,
}: {
  file: string;
  /** Resolves to whether the name was taken; a refused name keeps the field open. */
  onCommit: (value: string) => Promise<boolean>;
  /** The field is finished with. `refocus`: the keyboard was used, so focus returns to the row. */
  onDone: (refocus: boolean) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const busy = useRef(false);

  useEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, []);

  const finish = (refocus: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(refocus);
  };

  const commit = async (): Promise<boolean> => {
    const element = input.current;
    if (done.current || busy.current || !element) return true;
    busy.current = true;
    const ok = await onCommit(element.value);
    busy.current = false;
    if (ok) return true;
    // The prototype's refusal: the field shakes and stays.
    element.classList.remove("dg-bad");
    void element.offsetWidth;
    element.classList.add("dg-bad");
    return false;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isComposing(event)) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void commit().then((ok) => {
        if (ok) finish(true);
      });
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      finish(true);
    }
  };

  return (
    <input
      ref={input}
      className="dg-rename"
      type="text"
      aria-label={`New name for ${displayName(file)}`}
      defaultValue={displayName(file)}
      spellCheck={false}
      maxLength={MAX_NAME_LENGTH + EXTENSION.length}
      onKeyDown={onKeyDown}
      // Leaving the field keeps a good name and drops a refused one.
      onBlur={() => void commit().then(() => finish(false))}
      onPointerDown={(event) => event.stopPropagation()}
    />
  );
}

function ListRow({
  row,
  current,
  fresh,
  mode,
  onOpen,
  onMode,
  onRename,
  onDelete,
}: {
  row: Row;
  current: boolean;
  fresh: boolean;
  mode: RowMode["mode"] | null;
  onOpen: () => void;
  onMode: (mode: RowMode["mode"] | null) => void;
  onRename: (value: string) => Promise<boolean>;
  onDelete: () => void;
}) {
  const main = useRef<HTMLButtonElement>(null);
  const item = useRef<HTMLLIElement>(null);
  const name = displayName(row.name);

  useEffect(() => {
    if (fresh) item.current?.scrollIntoView?.({ block: "nearest" });
  }, [fresh]);

  const classes = ["dg-row"];
  if (current || mode === "rename") classes.push("dg-on");
  if (fresh) classes.push("dg-new");
  if (row.leaving) classes.push("dg-gone");

  return (
    <li ref={item} className={classes.join(" ")} data-mode={mode ?? undefined} inert={row.leaving}>
      <button
        type="button"
        className="dg-row-main"
        ref={main}
        title={`${DIAGRAMS_DIR}/${row.name}`}
        aria-current={current ? "true" : undefined}
        onClick={onOpen}
        onDoubleClick={() => onMode("rename")}
      >
        <Shapes size={13} strokeWidth={1.6} aria-hidden="true" />
        <span className="dg-row-name">{name}</span>
      </button>
      <span className="dg-row-acts">
        <button
          type="button"
          className="ws-iconbtn"
          aria-label={`Rename ${name}`}
          title="Rename"
          onClick={() => onMode("rename")}
        >
          <Pencil size={12} strokeWidth={1.6} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="ws-iconbtn"
          aria-label={`Delete ${name}`}
          title="Delete"
          onClick={() => onMode("confirm")}
        >
          <Trash2 size={12} strokeWidth={1.6} aria-hidden="true" />
        </button>
      </span>
      {mode === "rename" ? (
        <RenameInput
          file={row.name}
          onCommit={onRename}
          onDone={(refocus) => {
            onMode(null);
            if (refocus) main.current?.focus({ preventScroll: true });
          }}
        />
      ) : null}
      {mode === "confirm" ? (
        // biome-ignore lint/a11y/useSemanticElements: a fieldset would bring its own box into a 30px row.
        <div className="dg-confirm" role="group" aria-label={`Delete ${name}?`}>
          <span>Delete?</span>
          <button type="button" className="dg-ans dg-yes" onClick={onDelete}>
            Yes
          </button>
          <button
            type="button"
            className="dg-ans"
            // biome-ignore lint/a11y/noAutofocus: the question was just asked; "No" is the safe answer to land on.
            autoFocus
            onClick={() => {
              onMode(null);
              // The row's button is hidden while the question shows; it is back after this render.
              queueMicrotask(() => main.current?.focus({ preventScroll: true }));
            }}
          >
            No
          </button>
        </div>
      ) : null}
    </li>
  );
}

export interface WorktreeDiagramsProps {
  root: string;
  visible: boolean;
  /** The diagram to show (a file name), from the tab's `ref`. Another one may be picked here. */
  file?: string | null;
  /** Called with the file that is shown now, or null when none is. */
  onFile?: (file: string | null) => void;
}

/** The diagrams of one worktree: the file list and the open diagram. */
export function WorktreeDiagrams({
  root,
  visible,
  file: wanted = null,
  onFile,
}: WorktreeDiagramsProps) {
  const theme = useTheme();
  const [list, setList] = useState<List>({ status: "loading", entries: [] });
  const [rows, setRows] = useState<Row[]>([]);
  const [open, setOpen] = useState<Open | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ file: string; message: string } | null>(null);
  const [save, setSave] = useState<Save>({ state: "saved" });
  const [mode, setMode] = useState<RowMode | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const canvas = useCanvasControl();

  const rootElement = useRef<HTMLDivElement>(null);
  const narrow = useNarrow(rootElement);

  const current = useRef<Doc | null>(null);
  const loads = useRef(0);
  const checking = useRef(false);
  /** A delete is under way: nothing else is opened in its place until it has chosen. */
  const removing = useRef(false);
  /** Old name to new, for the listing that follows a rename, so the row keeps its place. */
  const renamed = useRef(new Map<string, string>());
  const onFileRef = useRef(onFile);
  onFileRef.current = onFile;

  const doc = open?.doc ?? null;
  const shownFile = doc?.name ?? loading ?? problem?.file ?? null;
  const shownRef = useRef(shownFile);
  shownRef.current = shownFile;
  const entriesRef = useRef(list.entries);
  entriesRef.current = list.entries;

  const report = useCallback((target: Doc, next: Save) => {
    if (current.current === target) setSave(next);
  }, []);

  /**
   * Writes a document's unsaved drawing, if any. Resolves to true when the
   * file on disk is up to date. `force` overwrites whatever is on disk.
   */
  const persist = useCallback(
    (target: Doc, force = false): Promise<boolean> => {
      if (target.timer !== null) clearTimeout(target.timer);
      target.timer = null;
      const read = target.read;
      if (!read) return target.chain.then(() => target.read === null);
      if (target.conflict && !force) return Promise.resolve(false);

      // Taken now, not when the write starts: the canvas may be gone by then.
      let text: string;
      try {
        text = read();
      } catch (error) {
        report(target, { state: "error", message: errorMessage(error) });
        return Promise.resolve(false);
      }
      const size = byteLength(text);
      if (size > MAX_DIAGRAM_BYTES) {
        report(target, { state: "error", message: tooLargeMessage(size) });
        return Promise.resolve(false);
      }
      target.read = null;
      target.taken += 1;
      const turn = target.taken;

      const write = async (): Promise<boolean> => {
        const keep = () => {
          // Not over a newer edit, whether it is still waiting or its own write is queued.
          if (target.taken === turn) target.read ??= () => text;
        };
        if (target.conflict && !force) {
          keep();
          return false;
        }
        report(target, { state: "saving" });
        try {
          const stat = await writeDiagram(
            target.root,
            target.name,
            text,
            force ? undefined : target.modifiedMs,
          );
          target.modifiedMs = stat.modified_ms;
          target.conflict = false;
          report(target, { state: target.read ? "unsaved" : "saved" });
          return true;
        } catch (error) {
          keep();
          if (isConflict(error)) {
            target.conflict = true;
            report(target, { state: "conflict" });
          } else {
            report(target, { state: "error", message: errorMessage(error) });
          }
          return false;
        }
      };
      const result = target.chain.then(write);
      target.chain = result.then(() => undefined);
      return result;
    },
    [report],
  );

  const onEdit = useCallback(
    (target: Doc, read: () => string) => {
      target.read = read;
      // While in conflict nothing is written until the user chooses.
      if (target.conflict) return;
      report(target, { state: "unsaved" });
      if (target.timer !== null) clearTimeout(target.timer);
      target.timer = setTimeout(() => {
        target.timer = null;
        void persist(target);
      }, SAVE_DELAY_MS);
    },
    [persist, report],
  );

  /** Lists the folder again. Resolves to the files, or null when it could not be listed. */
  const refresh = useCallback(async (): Promise<DiagramEntry[] | null> => {
    try {
      const entries = await listDiagrams(root);
      const names = renamed.current;
      renamed.current = new Map();
      setRows((previous) => {
        const next = mergeRows(previous, entries, names);
        return sameRows(previous, next) ? previous : next;
      });
      setList({ status: "ready", entries });
      return entries;
    } catch (error) {
      setList((prev) => ({ status: "error", entries: prev.entries, message: errorMessage(error) }));
      return null;
    }
  }, [root]);

  // A row that is collapsing away is dropped once it has.
  useEffect(() => {
    if (!rows.some((row) => row.leaving)) return;
    const timer = setTimeout(
      () => setRows((value) => value.filter((row) => !row.leaving)),
      ROW_LEAVE_MS,
    );
    return () => clearTimeout(timer);
  }, [rows]);

  const show = useCallback((target: Doc, text: string, fromDisk: boolean) => {
    current.current = target;
    revisions += 1;
    setOpen({ doc: target, text, rev: revisions, fromDisk });
    setSave({ state: fromDisk ? "updated" : "saved" });
  }, []);

  // "Updated from disk" goes back to "Saved" after a moment.
  useEffect(() => {
    if (save.state !== "updated") return;
    const timer = setTimeout(
      () => setSave((value) => (value.state === "updated" ? { state: "saved" } : value)),
      UPDATED_MS,
    );
    return () => clearTimeout(timer);
  }, [save]);

  const close = useCallback(() => {
    loads.current += 1;
    current.current = null;
    setOpen(null);
    setLoading(null);
    setProblem(null);
    setSave({ state: "saved" });
  }, []);

  /** Reads a file from disk and shows it, dropping whatever was open. */
  const load = useCallback(
    async (file: string, size?: number, fromDisk = false) => {
      close();
      const token = loads.current;
      onFileRef.current?.(file);
      if (size !== undefined && size > MAX_DIAGRAM_BYTES) {
        setProblem({ file, message: tooLargeMessage(size) });
        return;
      }
      setLoading(file);
      try {
        const data = await readDiagram(root, file);
        if (token !== loads.current) return;
        parseDiagram(data.content);
        setLoading(null);
        show(
          {
            root,
            name: file,
            modifiedMs: data.modified_ms,
            read: null,
            taken: 0,
            timer: null,
            chain: Promise.resolve(),
            conflict: false,
          },
          data.content,
          fromDisk,
        );
      } catch (error) {
        if (token !== loads.current) return;
        setLoading(null);
        setProblem({ file, message: errorMessage(error) });
      }
    },
    [root, close, show],
  );

  /** Opens another diagram, once the open one is safely on disk. */
  const select = useCallback(
    async (file: string, size?: number) => {
      const target = current.current;
      if (target?.name === file) return;
      // If the save fails the open diagram stays, with the reason on screen.
      if (target && !(await persist(target))) return;
      await load(file, size);
    },
    [persist, load],
  );

  /**
   * Picks up what an agent (or anyone) changed on disk. Without unsaved edits
   * the new version is shown; with them nothing is touched and the user is
   * asked which version to keep.
   */
  const catchUp = useCallback(async () => {
    if (checking.current) return;
    checking.current = true;
    try {
      void refresh();
      const target = current.current;
      if (!target || target.conflict) return;
      await target.chain;
      if (current.current !== target || target.conflict) return;
      const base = target.modifiedMs;
      const chain = target.chain;
      let data: Awaited<ReturnType<typeof readDiagram>>;
      try {
        data = await readDiagram(target.root, target.name);
      } catch {
        // Deleted or unreadable: keep showing what we have. Saving will say so.
        return;
      }
      // Our own save went out meanwhile: what was read may be older than it.
      const stale = target.modifiedMs !== base || target.chain !== chain;
      if (current.current !== target || target.conflict || stale) return;
      if (data.modified_ms === base) return;
      if (target.read !== null) {
        if (target.timer !== null) clearTimeout(target.timer);
        target.timer = null;
        target.conflict = true;
        report(target, { state: "conflict" });
        return;
      }
      try {
        parseDiagram(data.content);
      } catch {
        return;
      }
      show(
        { ...target, modifiedMs: data.modified_ms, chain: Promise.resolve() },
        data.content,
        true,
      );
    } finally {
      checking.current = false;
    }
  }, [refresh, report, show]);

  useEffect(() => {
    if (!visible) {
      // Leaving the tab is a good moment to get edits onto disk.
      if (current.current) void persist(current.current);
      return;
    }
    void catchUp();
    const onFocus = () => void catchUp();
    window.addEventListener("focus", onFocus);
    // An agent may be rewriting the file in the pane next to this one, with
    // the window focused the whole time: nothing else would say so.
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") void catchUp();
    }, DISK_CHECK_MS);
    return () => {
      window.removeEventListener("focus", onFocus);
      clearInterval(timer);
    };
  }, [visible, catchUp, persist]);

  // Switching worktree unmounts this component: write what is pending first.
  useEffect(
    () => () => {
      if (current.current) void persist(current.current);
    },
    [persist],
  );

  // With nothing shown, the tab's diagram opens if the folder has it, else the first one.
  useEffect(() => {
    if (list.status !== "ready" || shownFile !== null || removing.current) return;
    const entry = list.entries.find((candidate) => candidate.name === wanted) ?? list.entries[0];
    if (entry) void load(entry.name, entry.size);
    else if (wanted !== null) onFileRef.current?.(null);
  }, [list, shownFile, wanted, load]);

  // The tab was pointed at another diagram from outside (a file list, an agent's report).
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of the wanted file matters; the rest is read when it does.
  useEffect(() => {
    if (wanted === null || wanted === shownRef.current || list.status !== "ready") return;
    const known = entriesRef.current.find((entry) => entry.name === wanted);
    if (known) {
      void select(wanted, known.size);
      return;
    }
    // It may have been written a moment ago.
    void refresh().then((entries) => {
      const found = entries?.find((entry) => entry.name === wanted);
      if (found) void select(found.name, found.size);
      else onFileRef.current?.(shownRef.current);
    });
  }, [wanted]);

  const pick = (row: Row) => {
    setListOpen(false);
    setMode(null);
    void select(row.name, row.size);
  };

  const create = async () => {
    const taken = new Set(list.entries.map((entry) => entry.name.toLowerCase()));
    let n = 1;
    while (taken.has(`untitled-${n}${EXTENSION}`)) n += 1;
    const file = `untitled-${n}${EXTENSION}`;
    try {
      await createDiagram(root, file, emptyDiagram());
    } catch (error) {
      toast(`Not created: ${errorMessage(error)}`);
      void refresh();
      return;
    }
    setFresh(file);
    await refresh();
    await select(file);
    // Named on the spot, as the prototype does.
    if (shownRef.current === file || current.current?.name === file) {
      setMode({ file, mode: "rename" });
    }
  };

  /** Renames a diagram to what was typed. Resolves to false when the name is refused. */
  const rename = async (from: string, typed: string): Promise<boolean> => {
    const name = toFileName(typed);
    if (!name.ok) return false;
    const to = name.file;
    if (to === from) return true;
    const clash = list.entries.some(
      (entry) => entry.name !== from && entry.name.toLowerCase() === to.toLowerCase(),
    );
    if (clash) return false;
    const target = current.current?.name === from ? current.current : null;
    if (target && !(await persist(target))) {
      toast("Save this diagram before renaming it");
      return false;
    }
    try {
      await renameDiagram(root, from, to);
    } catch (error) {
      toast(`Not renamed: ${errorMessage(error)}`);
      return false;
    }
    renamed.current.set(from, to);
    if (fresh === from) setFresh(to);
    if (target) {
      target.name = to;
      setOpen((value) => (value?.doc === target ? { ...value } : value));
      onFileRef.current?.(to);
    }
    await refresh();
    return true;
  };

  const remove = async (file: string) => {
    const target = current.current?.name === file ? current.current : null;
    const shown = shownRef.current === file;
    const index = list.entries.findIndex((entry) => entry.name === file);
    const unsaved = target?.read ?? null;
    removing.current = true;
    setMode(null);
    try {
      if (target) {
        if (target.timer !== null) clearTimeout(target.timer);
        target.timer = null;
        if (unsaved) {
          target.read = null;
          target.taken += 1;
        }
        // A write still in flight would bring the file back after the delete.
        await target.chain;
      }
      await deleteDiagram(root, file);
    } catch (error) {
      removing.current = false;
      // The diagram is still there, so what was not saved yet still has to be.
      if (target && unsaved && target.read === null) onEdit(target, unsaved);
      toast(`${displayName(file)} was not deleted: ${errorMessage(error)}`);
      void refresh();
      return;
    }
    if (shown) close();
    const entries = await refresh();
    removing.current = false;
    if (!shown) return;
    // The next diagram takes its place, else the one before it.
    const left = (entries ?? list.entries).filter((entry) => entry.name !== file);
    const next = left[Math.min(Math.max(index, 0), left.length - 1)];
    if (next) void load(next.name, next.size);
    else onFileRef.current?.(null);
  };

  // The list over the canvas goes away on Escape, like a menu.
  const overlay = narrow && listOpen;
  useEffect(() => {
    if (!overlay) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !isComposing(event)) setListOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [overlay]);

  const empty = list.status === "ready" && list.entries.length === 0 && shownFile === null;
  const listHidden = narrow && !listOpen;

  return (
    <div
      className="dg-root"
      ref={rootElement}
      data-narrow={narrow}
      data-list={narrow && listOpen ? "open" : "closed"}
      data-empty={empty}
    >
      <aside className="dg-list" aria-label="Diagrams" inert={listHidden}>
        <div className="dg-list-head">
          <span className="dg-list-title">DIAGRAMS</span>
          <button
            type="button"
            className="ws-iconbtn"
            aria-label="New diagram"
            onClick={() => void create()}
          >
            <Plus size={14} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </div>
        {list.status === "error" ? (
          <p className="dg-note" role="alert">
            Could not list diagrams: {list.message}
          </p>
        ) : null}
        <ul className="dg-rows" aria-label="Diagram files">
          {rows.map((row) => (
            <ListRow
              key={row.key}
              row={row}
              current={!row.leaving && row.name === shownFile}
              fresh={row.name === fresh}
              mode={!row.leaving && mode?.file === row.name ? mode.mode : null}
              onOpen={() => pick(row)}
              onMode={(next) => setMode(next ? { file: row.name, mode: next } : null)}
              onRename={(value) => rename(row.name, value)}
              onDelete={() => void remove(row.name)}
            />
          ))}
        </ul>
      </aside>

      <section className="dg-main" aria-label="Diagram">
        <Header
          name={shownFile ? displayName(shownFile) : null}
          title={doc ? `${root}/${DIAGRAMS_DIR}/${doc.name}` : undefined}
          status={doc ? <SaveStatus state={save.state} /> : null}
          handle={doc ? canvas.handle : null}
          switching={loading !== null}
          list={{ open: narrow && listOpen, toggle: () => setListOpen((value) => !value) }}
        />

        <Banner open={doc !== null && save.state === "conflict"}>
          <span>This diagram changed on disk while you were editing.</span>
          <div className="dg-banner-btns">
            <button type="button" className="dg-btn" onClick={() => doc && void persist(doc, true)}>
              Overwrite
            </button>
            <button
              type="button"
              className="dg-btn dg-primary"
              onClick={() => doc && void load(doc.name, undefined, true)}
            >
              Reload from disk
            </button>
          </div>
        </Banner>
        <Banner open={doc !== null && save.state === "error"} tone="danger">
          <span>{save.message}</span>
          <div className="dg-banner-btns">
            <button type="button" className="dg-btn" onClick={() => doc && void persist(doc)}>
              Try again
            </button>
          </div>
        </Banner>

        <div
          className="dg-canvas"
          data-ready={open !== null}
          // A press on the drawing puts the list away, as a press outside a menu does.
          onPointerDownCapture={() => {
            if (listOpen) setListOpen(false);
          }}
        >
          {open ? (
            <div key={open.rev} className={open.fromDisk ? "dg-stage dg-from-disk" : "dg-stage"}>
              <Canvas
                initialText={open.text}
                name={displayName(open.doc.name)}
                theme={theme}
                visible={visible}
                onChange={(read) => onEdit(open.doc, read)}
                onReady={canvas.onReady}
                onZoom={canvas.onZoom}
              />
            </div>
          ) : loading ? (
            <Loader label={`Opening ${displayName(loading)}`} fill />
          ) : problem ? (
            <p className="dg-message" role="alert">
              <strong>{displayName(problem.file)} cannot be opened.</strong>
              {problem.message}
            </p>
          ) : null}
          {open ? <ZoomStrip handle={canvas.handle} zoom={canvas.zoom} /> : null}
          {empty ? (
            <div className="dg-empty">
              <button type="button" className="dg-btn" onClick={() => void create()}>
                <Plus size={14} strokeWidth={1.6} aria-hidden="true" />
                New diagram
              </button>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
