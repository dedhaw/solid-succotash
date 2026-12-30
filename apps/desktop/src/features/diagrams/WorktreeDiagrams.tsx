import { Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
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
import { Canvas, type SaveState, SaveStatus, useTheme } from "./canvas";
import {
  byteLength,
  emptyDiagram,
  MAX_DIAGRAM_BYTES,
  parseDiagram,
  tooLargeMessage,
} from "./format";
import { DIAGRAMS_DIR, displayName, toFileName } from "./names";

/** How long after the last edit a diagram is saved. */
export const SAVE_DELAY_MS = 800;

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
}

interface Save {
  state: SaveState;
  message?: string;
}

type List =
  | { status: "loading"; entries: DiagramEntry[] }
  | { status: "ready"; entries: DiagramEntry[] }
  | { status: "error"; entries: DiagramEntry[]; message: string };

type NameForm = { mode: "new" } | { mode: "rename"; file: string };

function NameEntry({
  form,
  onSubmit,
  onCancel,
}: {
  form: NameForm;
  /** Resolves to an error to show, or null when done. */
  onSubmit: (file: string) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(form.mode === "rename" ? displayName(form.file) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = form.mode === "new" ? "New diagram name" : `New name for ${displayName(form.file)}`;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const name = toFileName(value);
    if (!name.ok) {
      setError(name.message);
      return;
    }
    setBusy(true);
    setError(null);
    const failure = await onSubmit(name.file);
    if (failure !== null) {
      setError(failure);
      setBusy(false);
    }
  };

  return (
    <form className="diagrams-form" onSubmit={submit}>
      <label>
        <span className="sr-only">{label}</span>
        <input
          // biome-ignore lint/a11y/noAutofocus: the user just asked to name a diagram; typing is the next step.
          autoFocus
          value={value}
          placeholder="checkout-flow"
          spellCheck={false}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") onCancel();
          }}
        />
      </label>
      <button type="submit" className="diagrams-button primary" disabled={busy || !value.trim()}>
        {form.mode === "new" ? "Create" : "Rename"}
      </button>
      <button type="button" className="diagrams-button" onClick={onCancel}>
        Cancel
      </button>
      {error ? (
        <p className="diagrams-note diagrams-error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

let revisions = 0;

/** The diagrams of one worktree: the file list and the open diagram. */
export function WorktreeDiagrams({ root, visible }: { root: string; visible: boolean }) {
  const theme = useTheme();
  const [list, setList] = useState<List>({ status: "loading", entries: [] });
  const [open, setOpen] = useState<Open | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [problem, setProblem] = useState<{ file: string; message: string } | null>(null);
  const [save, setSave] = useState<Save>({ state: "saved" });
  const [form, setForm] = useState<NameForm | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [listNotice, setListNotice] = useState<string | null>(null);

  const current = useRef<Doc | null>(null);
  const loads = useRef(0);

  const report = useCallback((doc: Doc, next: Save) => {
    if (current.current === doc) setSave(next);
  }, []);

  /**
   * Writes a document's unsaved drawing, if any. Resolves to true when the
   * file on disk is up to date. `force` overwrites whatever is on disk.
   */
  const persist = useCallback(
    (doc: Doc, force = false): Promise<boolean> => {
      if (doc.timer !== null) clearTimeout(doc.timer);
      doc.timer = null;
      const read = doc.read;
      if (!read) return doc.chain.then(() => doc.read === null);
      if (doc.conflict && !force) return Promise.resolve(false);

      // Taken now, not when the write starts: the canvas may be gone by then.
      let text: string;
      try {
        text = read();
      } catch (error) {
        report(doc, { state: "error", message: errorMessage(error) });
        return Promise.resolve(false);
      }
      const size = byteLength(text);
      if (size > MAX_DIAGRAM_BYTES) {
        report(doc, { state: "error", message: tooLargeMessage(size) });
        return Promise.resolve(false);
      }
      doc.read = null;

      const write = async (): Promise<boolean> => {
        const keep = () => {
          // A newer edit, if there is one, already replaced this text.
          doc.read ??= () => text;
        };
        if (doc.conflict && !force) {
          keep();
          return false;
        }
        report(doc, { state: "saving" });
        try {
          const stat = await writeDiagram(
            doc.root,
            doc.name,
            text,
            force ? undefined : doc.modifiedMs,
          );
          doc.modifiedMs = stat.modified_ms;
          doc.conflict = false;
          report(doc, { state: doc.read ? "unsaved" : "saved" });
          return true;
        } catch (error) {
          keep();
          if (isConflict(error)) {
            doc.conflict = true;
            report(doc, { state: "conflict" });
          } else {
            report(doc, { state: "error", message: errorMessage(error) });
          }
          return false;
        }
      };
      const result = doc.chain.then(write);
      doc.chain = result.then(() => undefined);
      return result;
    },
    [report],
  );

  const onEdit = useCallback(
    (doc: Doc, read: () => string) => {
      doc.read = read;
      // While in conflict nothing is written until the user chooses.
      if (doc.conflict) return;
      report(doc, { state: "unsaved" });
      if (doc.timer !== null) clearTimeout(doc.timer);
      doc.timer = setTimeout(() => {
        doc.timer = null;
        void persist(doc);
      }, SAVE_DELAY_MS);
    },
    [persist, report],
  );

  const refresh = useCallback(async () => {
    try {
      const entries = await listDiagrams(root);
      setList({ status: "ready", entries });
    } catch (error) {
      setList((prev) => ({ status: "error", entries: prev.entries, message: errorMessage(error) }));
    }
  }, [root]);

  const show = useCallback((doc: Doc, text: string) => {
    current.current = doc;
    revisions += 1;
    setOpen({ doc, text, rev: revisions });
    setSave({ state: "saved" });
  }, []);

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
    async (file: string, size?: number) => {
      close();
      const token = loads.current;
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
            timer: null,
            chain: Promise.resolve(),
            conflict: false,
          },
          data.content,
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
      const doc = current.current;
      if (doc?.name === file) return;
      // If the save fails the open diagram stays, with the reason on screen.
      if (doc && !(await persist(doc))) return;
      await load(file, size);
    },
    [persist, load],
  );

  /** Picks up what an agent (or anyone) changed on disk while we were not looking. */
  const catchUp = useCallback(async () => {
    void refresh();
    const doc = current.current;
    if (!doc) return;
    const untouched = () => current.current === doc && doc.read === null && !doc.conflict;
    await doc.chain;
    if (!untouched()) return;
    try {
      const data = await readDiagram(doc.root, doc.name);
      if (!untouched() || data.modified_ms === doc.modifiedMs) return;
      parseDiagram(data.content);
      show({ ...doc, modifiedMs: data.modified_ms, chain: Promise.resolve() }, data.content);
    } catch {
      // Deleted or unreadable: keep showing what we have. Saving will say so.
    }
  }, [refresh, show]);

  useEffect(() => {
    if (!visible) {
      // Leaving the tab is a good moment to get edits onto disk.
      if (current.current) void persist(current.current);
      return;
    }
    void catchUp();
    const onFocus = () => void catchUp();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [visible, catchUp, persist]);

  // Switching worktree unmounts this component: write what is pending first.
  useEffect(
    () => () => {
      if (current.current) void persist(current.current);
    },
    [persist],
  );

  const submitName = async (file: string): Promise<string | null> => {
    if (!form) return null;
    try {
      if (form.mode === "new") {
        await createDiagram(root, file, emptyDiagram());
        setForm(null);
        await refresh();
        await select(file);
        return null;
      }
      if (file === form.file) {
        setForm(null);
        return null;
      }
      const doc = current.current?.name === form.file ? current.current : null;
      if (doc && !(await persist(doc))) return "Save this diagram before renaming it.";
      await renameDiagram(root, form.file, file);
      if (doc) {
        doc.name = file;
        setOpen((value) => (value?.doc === doc ? { ...value } : value));
      }
      setForm(null);
      await refresh();
      return null;
    } catch (error) {
      return errorMessage(error);
    }
  };

  const remove = async (file: string) => {
    setListNotice(null);
    const doc = current.current?.name === file ? current.current : null;
    try {
      if (doc) {
        if (doc.timer !== null) clearTimeout(doc.timer);
        doc.timer = null;
        doc.read = null;
        close();
        // A write still in flight would bring the file back after the delete.
        await doc.chain;
      }
      await deleteDiagram(root, file);
    } catch (error) {
      setListNotice(`${displayName(file)} was not deleted: ${errorMessage(error)}`);
    }
    setDeleting(null);
    await refresh();
  };

  const doc = open?.doc ?? null;
  const shownFile = doc?.name ?? loading ?? problem?.file ?? null;

  return (
    <div className="diagrams">
      <aside className="diagrams-files">
        <div className="diagrams-bar">
          <span className="diagrams-title">Diagrams</span>
          <button type="button" className="icon-button" onClick={() => void catchUp()}>
            <RefreshCw size={13} aria-hidden="true" />
            <span className="sr-only">Refresh diagrams</span>
          </button>
          <button type="button" className="icon-button" onClick={() => setForm({ mode: "new" })}>
            <Plus size={15} aria-hidden="true" />
            <span className="sr-only">New diagram</span>
          </button>
        </div>

        {form ? (
          <NameEntry
            key={form.mode === "new" ? "new" : form.file}
            form={form}
            onSubmit={submitName}
            onCancel={() => setForm(null)}
          />
        ) : null}

        {listNotice ? (
          <p className="diagrams-note diagrams-error" role="alert">
            {listNotice}
          </p>
        ) : null}
        {list.status === "error" ? (
          <p className="diagrams-note diagrams-error" role="alert">
            Could not list diagrams: {list.message}
          </p>
        ) : null}
        {list.status === "loading" ? <p className="diagrams-note">Loading…</p> : null}
        {list.status === "ready" && list.entries.length === 0 ? (
          <p className="diagrams-note">
            No diagrams yet. They are saved in <code>{DIAGRAMS_DIR}/</code> in this worktree.
          </p>
        ) : null}

        <ul className="diagrams-list" aria-label="Diagram files">
          {list.entries.map((entry) =>
            deleting === entry.name ? (
              <li key={entry.name} className="diagrams-confirm">
                <span>Delete {displayName(entry.name)}?</span>
                <button
                  type="button"
                  className="diagrams-button danger"
                  onClick={() => void remove(entry.name)}
                >
                  Delete
                </button>
                <button type="button" className="diagrams-button" onClick={() => setDeleting(null)}>
                  Cancel
                </button>
              </li>
            ) : (
              <li key={entry.name} className="diagrams-row">
                <button
                  type="button"
                  className="diagrams-open"
                  title={`${DIAGRAMS_DIR}/${entry.name}`}
                  aria-current={entry.name === shownFile ? "true" : undefined}
                  onClick={() => void select(entry.name, entry.size)}
                >
                  {displayName(entry.name)}
                </button>
                <button
                  type="button"
                  className="icon-button diagrams-row-action"
                  onClick={() => setForm({ mode: "rename", file: entry.name })}
                >
                  <Pencil size={12} aria-hidden="true" />
                  <span className="sr-only">Rename {displayName(entry.name)}</span>
                </button>
                <button
                  type="button"
                  className="icon-button diagrams-row-action"
                  onClick={() => setDeleting(entry.name)}
                >
                  <Trash2 size={12} aria-hidden="true" />
                  <span className="sr-only">Delete {displayName(entry.name)}</span>
                </button>
              </li>
            ),
          )}
        </ul>
      </aside>

      <section className="diagrams-main" aria-label="Diagram">
        {doc ? (
          <div className="diagrams-bar">
            <span className="diagrams-name" title={`${root}/${DIAGRAMS_DIR}/${doc.name}`}>
              {displayName(doc.name)}
            </span>
            <SaveStatus state={save.state} />
          </div>
        ) : null}

        {doc && save.state === "conflict" ? (
          <div className="diagrams-notice warn" role="alert">
            <span>
              {displayName(doc.name)} changed on disk since you opened it (an agent may have edited
              it). Your edits are not saved yet.
            </span>
            <button
              type="button"
              className="diagrams-button"
              onClick={() => void load(doc.name)}
              title="Drop your edits and show the version on disk"
            >
              Reload from disk
            </button>
            <button
              type="button"
              className="diagrams-button primary"
              onClick={() => void persist(doc, true)}
              title="Replace the version on disk with your drawing"
            >
              Overwrite
            </button>
          </div>
        ) : null}
        {doc && save.state === "error" ? (
          <div className="diagrams-notice danger" role="alert">
            <span>Not saved: {save.message}</span>
            <button type="button" className="diagrams-button" onClick={() => void persist(doc)}>
              Try again
            </button>
          </div>
        ) : null}

        <div className="diagrams-stage">
          {open ? (
            <Canvas
              key={open.rev}
              initialText={open.text}
              name={displayName(open.doc.name)}
              theme={theme}
              onChange={(read) => onEdit(open.doc, read)}
            />
          ) : loading ? (
            <p className="diagrams-message">Opening {displayName(loading)}…</p>
          ) : problem ? (
            <p className="diagrams-message" role="alert">
              <strong>{displayName(problem.file)} cannot be opened.</strong>
              {problem.message}
            </p>
          ) : (
            <div className="diagrams-message">
              <strong>
                {list.entries.length > 0
                  ? "Pick a diagram, or start a new one."
                  : "No diagram open."}
              </strong>
              <span>
                Diagrams are files in <code>{DIAGRAMS_DIR}/</code> in this worktree, so git tracks
                them and agents can read and edit them.
              </span>
              <button
                type="button"
                className="diagrams-button primary"
                onClick={() => setForm({ mode: "new" })}
              >
                New diagram
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
