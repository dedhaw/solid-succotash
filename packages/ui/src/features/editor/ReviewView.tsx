/**
 * The review tab: every uncommitted change of one worktree, or everything its
 * branch changed, on one scrolling page, like the "Files changed" page of a
 * pull request. A list of the files to jump from, then a section per file with
 * its diff, whose lines can be commented on (`notes.ts`). It is an editor tab
 * whose `ref` is `review:<worktree>` (`open.ts`); the Environment tray's
 * "Review changes" opens it. See docs/features/changes.md.
 */
import {
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  List,
  RefreshCw,
  WrapText,
} from "lucide-react";
import {
  type KeyboardEvent,
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { CodeIcon } from "../../app/icons/ws";
import { Loader } from "../../app/ui/Loader";
import { useWorkspace, type Workspace } from "../../app/workspace/store";
import {
  type Against,
  type ChangeStatus,
  type FileChange,
  splitPath,
} from "../environment/changes";
import { useOffered } from "../offered";
import type { TabViewProps } from "../tabs";
import { DiffTable } from "./DiffTable";
import { NoteBox, NotesBar } from "./NoteBox";
import { type Note, placeOf, useNotes } from "./notes";
import { openFile, setReviewAgainst, useReviewAgainst } from "./open";
import { type DiffEntry, useDiffs, useReviewFeed } from "./reviewData";
import { useCurrentFile } from "./reviewNav";
import { rootName, sameRoot } from "./store";
import "./editor.css";
import "./review.css";

/** A file with more changed lines than this shows "Load diff" instead of its diff. */
export const LARGE_CHANGE = 1000;
/** Rows of one diff drawn before "Show … more lines". */
export const ROW_LIMIT = 2000;
/** How far outside the page a section may be when its diff is asked for. */
const NEAR = "600px 0px";

const STATUS: Record<ChangeStatus, { word: string; letter: string }> = {
  added: { word: "Added", letter: "A" },
  modified: { word: "Modified", letter: "M" },
  deleted: { word: "Deleted", letter: "D" },
  renamed: { word: "Renamed", letter: "R" },
  untracked: { word: "Untracked", letter: "U" },
  conflicted: { word: "Conflict", letter: "!" },
};

const AGAINST: { value: Against; label: string; title: string }[] = [
  { value: "head", label: "Uncommitted", title: "What is not committed yet" },
  {
    value: "branch",
    label: "Branch",
    title: "Everything since this branch left the default one, committed or not",
  },
];

const NONE: FileChange[] = [];
const NO_NOTES: Note[] = [];
const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

/** An untracked folder that is a repository of its own: git lists it, not its files. */
const isNested = (file: FileChange) => file.path.endsWith("/");
/** Nothing to ask the daemon for: there is no text to show. */
const hasNoDiff = (file: FileChange) => file.binary || isNested(file);
/** Shown only when asked for: a removed file, or a very long diff. */
const isDeferred = (file: FileChange) =>
  file.status === "deleted" || file.added + file.removed > LARGE_CHANGE;

/** "+12 −3", in the colours of the tray, with words for a screen reader. A side with none is left out. */
function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="rv-counts">
      {added > 0 ? <span className="rv-add" aria-hidden="true">{`+${added}`}</span> : null}
      {removed > 0 ? <span className="rv-del" aria-hidden="true">{`\u2212${removed}`}</span> : null}
      <span className="sr-only">{`${added} added, ${removed} removed`}</span>
    </span>
  );
}

/** A file's path, its name brighter than its folders: a long path loses folders, never the name. */
function PathText({ file }: { file: FileChange }) {
  const cut = file.path.replace(/\/$/, "").lastIndexOf("/") + 1;
  return (
    <span className="rv-path">
      {file.old_path ? <span className="rv-path-old">{`${file.old_path} → `}</span> : null}
      {cut > 0 ? <span className="rv-path-dir">{file.path.slice(0, cut - 1)}</span> : null}
      <span className="rv-path-name">
        {cut > 0 ? <span className="rv-path-slash">/</span> : null}
        {file.path.slice(cut)}
      </span>
    </span>
  );
}

const WRAP_KEY = "workspace.review.wrap";

function savedWrap(): boolean {
  try {
    return localStorage.getItem(WRAP_KEY) !== "off";
  } catch {
    return true;
  }
}

interface Actions {
  toggle: (path: string) => void;
  load: (path: string) => void;
  showAll: (path: string) => void;
  retry: (path: string) => void;
  open: (path: string) => void;
  /** A section's element: watched for coming near the page, and jumped to. */
  register: (path: string, element: HTMLElement) => () => void;
}

interface SectionProps {
  worktree: string;
  file: FileChange;
  entry: DiffEntry | undefined;
  collapsed: boolean;
  /** "Load diff" was pressed. */
  forced: boolean;
  /** "Show … more lines" was pressed. */
  whole: boolean;
  /** Long lines wrap. */
  wrap: boolean;
  actions: Actions;
}

const Section = memo(function Section({
  worktree,
  file,
  entry,
  collapsed,
  forced,
  whole,
  wrap,
  actions,
}: SectionProps) {
  const bodyId = useId();
  const element = useRef<HTMLElement>(null);
  const { path } = file;
  const { register } = actions;
  useEffect(() => {
    const section = element.current;
    return section ? register(path, section) : undefined;
  }, [path, register]);

  const all = entry?.state === "ready" ? entry.rows : null;
  const rows = useMemo(() => (all && !whole ? all.slice(0, ROW_LIMIT) : all), [all, whole]);

  const notes = useNotes(
    useShallow((all) => (all[worktree] ?? NO_NOTES).filter((note) => note.path === path)),
  );
  // Comments whose lines are not drawn: changed since, or in a diff that is not shown.
  const adrift = notes.filter((note) => !rows || placeOf(note, rows) < 0);
  /** The diff is on its way, and may have their lines. */
  const waiting = !entry && !hasNoDiff(file) && !(isDeferred(file) && !forced);

  let body = null;
  if (collapsed) {
    body = null;
  } else if (isNested(file)) {
    body = (
      <p className="rv-note">A folder with a repository of its own: its files are not listed.</p>
    );
  } else if (file.binary) {
    body = <p className="rv-note">Binary file, or one too large to read: no diff to show.</p>;
  } else if (isDeferred(file) && !forced) {
    const lines = file.added + file.removed;
    body = (
      <p className="rv-note">
        <span>
          {file.status === "deleted"
            ? "This file was deleted."
            : `Large diff: ${lines} lines changed.`}
        </span>
        <button
          type="button"
          className="ed-btn ed-quiet"
          aria-label={`Load diff of ${path}`}
          onClick={() => actions.load(path)}
        >
          Load diff
        </button>
      </p>
    );
  } else if (!entry) {
    // Roughly the room the diff will take, so the page moves less when it comes.
    const room = Math.min(file.added + file.removed + 4, 24) * 20;
    body = (
      <div className="rv-wait" style={{ minHeight: room }}>
        <Loader size="inline" label="Loading diff…" />
      </div>
    );
  } else if (entry.state === "error") {
    body = (
      <p className="rv-note" role="alert">
        <span>{`The diff could not be loaded: ${entry.message}`}</span>
        <button
          type="button"
          className="ed-btn ed-quiet"
          aria-label={`Try again: ${path}`}
          onClick={() => actions.retry(path)}
        >
          Try again
        </button>
      </p>
    );
  } else if (entry.binary) {
    body = <p className="rv-note">Binary file: no diff to show.</p>;
  } else if (!rows || rows.length === 0) {
    body = (
      <p className="rv-note">
        {entry.truncated
          ? "The diff is too large to show."
          : (entry.mode ??
            (file.status === "untracked" || file.status === "added"
              ? "Empty file."
              : file.status === "renamed"
                ? "Moved without changes."
                : "No text changes."))}
      </p>
    );
  } else {
    const more = (all?.length ?? 0) - rows.length;
    body = (
      <>
        {entry.mode ? <p className="rv-note rv-mode">{entry.mode}</p> : null}
        <div className="rv-lines">
          <DiffTable worktree={worktree} path={path} rows={rows} wrap={wrap} notes={notes} />
        </div>
        {more > 0 ? (
          <p className="rv-note">
            <button
              type="button"
              className="ed-btn ed-quiet"
              aria-label={`Show ${more} more lines of ${path}`}
              onClick={() => actions.showAll(path)}
            >
              {`Show ${more} more ${plural(more, "line", "lines")}`}
            </button>
          </p>
        ) : null}
        {entry.truncated ? (
          <p className="rv-note">
            Truncated: this diff is longer than 1 MiB, and the rest is not shown.
          </p>
        ) : null}
      </>
    );
  }

  const editor = useOffered("editor");
  const canOpen = editor && file.status !== "deleted" && !isNested(file);
  return (
    <section
      className="rv-file"
      ref={element}
      data-path={path}
      data-status={file.status}
      data-collapsed={collapsed || undefined}
      aria-label={path}
    >
      <div className="rv-file-head">
        <h3 className="rv-file-title">
          <button
            type="button"
            className="rv-toggle"
            aria-expanded={!collapsed}
            aria-controls={bodyId}
            aria-label={file.old_path ? `${file.old_path} → ${path}` : path}
            title={file.old_path ? `${file.old_path} → ${path}` : path}
            onClick={() => actions.toggle(path)}
          >
            <ChevronRight className="rv-chev" size={14} aria-hidden="true" />
            <PathText file={file} />
          </button>
        </h3>
        {/* Most files are only modified: that is said, not shown. */}
        <span
          className={file.status === "modified" ? "sr-only" : "rv-badge"}
          data-status={file.status}
        >
          {STATUS[file.status]?.word ?? file.status}
        </span>
        {file.binary ? (
          <span className="rv-counts rv-binary">binary</span>
        ) : (
          <Counts added={file.added} removed={file.removed} />
        )}
        {canOpen ? (
          <button
            type="button"
            className="ed-btn rv-open"
            aria-label={`Open file ${path}`}
            onClick={() => actions.open(path)}
          >
            Open file
          </button>
        ) : null}
      </div>
      <div className="rv-file-body" id={bodyId} hidden={collapsed}>
        {collapsed || waiting || adrift.length === 0 ? null : (
          <Adrift worktree={worktree} notes={adrift} />
        )}
        {body}
      </div>
    </section>
  );
});

/** Comments with no line to be under, so that none is out of sight. */
function Adrift({ worktree, notes }: { worktree: string; notes: Note[] }) {
  return (
    <div className="rv-adrift">
      <p>These comments are on lines that are not in the diff shown now.</p>
      {notes.map((note) => (
        <NoteBox key={note.id} worktree={worktree} note={note} />
      ))}
    </div>
  );
}

type Flags = Record<string, true>;
const NO_FLAGS: Flags = {};

const withFlag = (flags: Flags, path: string): Flags =>
  flags[path] ? flags : { ...flags, [path]: true };

function withoutFlag(flags: Flags, path: string): Flags {
  if (!flags[path]) return flags;
  const next = { ...flags };
  delete next[path];
  return next;
}

/** The branch of the worktree at `root`, in whichever of the open repository's workspaces holds it. */
function branchOfRoot(workspaces: readonly Workspace[], root: string): string | null {
  for (const workspace of workspaces) {
    const own = workspace.worktrees.find((worktree) => sameRoot(worktree.path, root));
    if (own) return own.branch;
  }
  return workspaces.find((each) => sameRoot(each.path, root))?.branch ?? null;
}

export function ReviewView({ tab, visible, worktree }: TabViewProps & { worktree: string }) {
  const against = useReviewAgainst((state) => state[worktree]) ?? "head";
  const { changes, error, asking, ask } = useReviewFeed(worktree, visible, against);
  const base = changes?.base;
  const files = changes?.files ?? NONE;
  const branch = useWorkspace((state) => branchOfRoot(state.workspaces, worktree));
  const where = branch ?? rootName(worktree);

  // Kept by path for as long as the tab is open: a refresh changes none of it.
  const [collapsed, setCollapsed] = useState<Flags>(NO_FLAGS);
  const [forced, setForced] = useState<Flags>(NO_FLAGS);
  const [whole, setWhole] = useState<Flags>(NO_FLAGS);
  /** Sections that have come near the page. */
  const [near, setNear] = useState<Flags>(NO_FLAGS);
  /** Bumped by Refresh: every diff is asked for again. */
  const [round, setRound] = useState(0);
  const [wrap, setWrap] = useState(savedWrap);
  const toggleWrap = () => {
    setWrap(!wrap);
    try {
      localStorage.setItem(WRAP_KEY, wrap ? "off" : "on");
    } catch {
      // Storage is unavailable or full: the choice lasts for this tab only.
    }
  };

  // Where there is no way to tell what is near, every diff is wanted.
  const lazy = typeof IntersectionObserver !== "undefined";
  const wanted = useMemo(() => {
    const paths = new Set<string>();
    for (const file of files) {
      if (collapsed[file.path] || hasNoDiff(file)) continue;
      if (lazy && !near[file.path]) continue;
      if (isDeferred(file) && !forced[file.path]) continue;
      paths.add(file.path);
    }
    return paths;
  }, [files, collapsed, forced, near, lazy]);
  const { diffs, retry } = useDiffs(worktree, files, wanted, round, visible, against, base?.commit);

  // The strip and the close button name the tab by its title (docs/ui-shell.md).
  useEffect(() => {
    useWorkspace.getState().updateTab(tab.id, { title: "Changes", sub: where });
  }, [tab.id, where]);

  const scroller = useRef<HTMLDivElement>(null);
  const sections = useRef(new Map<string, HTMLElement>());
  const watcher = useRef<IntersectionObserver | null>(null);
  useEffect(
    () => () => {
      watcher.current?.disconnect();
      watcher.current = null;
    },
    [],
  );

  const register = useCallback((path: string, element: HTMLElement) => {
    sections.current.set(path, element);
    if (typeof IntersectionObserver !== "undefined") {
      watcher.current ??= new IntersectionObserver(
        (entries) => {
          const seen = entries
            .filter((entry) => entry.isIntersecting)
            .map((entry) => (entry.target as HTMLElement).dataset.path)
            .filter((each): each is string => typeof each === "string");
          if (seen.length === 0) return;
          setNear((flags) => seen.reduce(withFlag, flags));
        },
        { root: scroller.current, rootMargin: NEAR },
      );
      watcher.current.observe(element);
    }
    return () => {
      if (sections.current.get(path) === element) sections.current.delete(path);
      watcher.current?.unobserve(element);
    };
  }, []);

  const actions = useMemo<Actions>(
    () => ({
      toggle: (path) => {
        // Folded from its stuck header, a file stays under the pointer.
        const section = sections.current.get(path);
        const page = scroller.current;
        if (section && page) {
          const above = section.getBoundingClientRect().top - page.getBoundingClientRect().top;
          if (above < 0) page.scrollTop += above;
        }
        setCollapsed((flags) => (flags[path] ? withoutFlag(flags, path) : withFlag(flags, path)));
      },
      load: (path) => setForced((flags) => withFlag(flags, path)),
      showAll: (path) => setWhole((flags) => withFlag(flags, path)),
      retry,
      open: (path) => openFile(worktree, path),
      register,
    }),
    [retry, register, worktree],
  );

  const { current, hold } = useCurrentFile(scroller, sections, files);
  const list = useRef<HTMLElement>(null);
  // The list keeps the current file's row in view. (`scrollIntoView` could move the page too.)
  useEffect(() => {
    const nav = list.current;
    const row = current === null ? null : nav?.querySelector('[aria-current="true"]');
    if (!nav || !row) return;
    const box = nav.getBoundingClientRect();
    const at = row.getBoundingClientRect();
    if (at.top < box.top) nav.scrollTop -= box.top - at.top + 8;
    else if (at.bottom > box.bottom) nav.scrollTop += at.bottom - box.bottom + 8;
  }, [current]);

  /** In a narrow tab the list is a menu, opened from the header. */
  const [listOpen, setListOpen] = useState(false);
  const listButton = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const closeOnEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !listOpen) return;
    event.stopPropagation();
    setListOpen(false);
    listButton.current?.focus();
  };

  const jump = (path: string) => {
    const section = sections.current.get(path);
    if (!section) return;
    setListOpen(false);
    hold(path);
    setNear((flags) => withFlag(flags, path));
    section.scrollIntoView?.({ block: "start" });
    section.querySelector<HTMLElement>(".rv-toggle")?.focus({ preventScroll: true });
  };

  const refresh = () => {
    setRound((before) => before + 1);
    void ask();
  };

  // On files that are no longer in the list.
  const lost = useNotes(
    useShallow((all) =>
      changes
        ? (all[worktree] ?? NO_NOTES).filter(
            (note) => !files.some((file) => file.path === note.path),
          )
        : NO_NOTES,
    ),
  );

  const count = files.length;
  const added = changes?.totals?.added ?? files.reduce((sum, file) => sum + file.added, 0);
  const removed = changes?.totals?.removed ?? files.reduce((sum, file) => sum + file.removed, 0);
  const allCollapsed = count > 0 && files.every((file) => collapsed[file.path]);
  const toggleAll = () => {
    setCollapsed(
      allCollapsed ? NO_FLAGS : Object.fromEntries(files.map((file) => [file.path, true])),
    );
  };

  let page = null;
  if (!changes) {
    page = error ? (
      <p className="rv-note rv-alone" role="alert">
        <span>{`The changes of ${where} could not be read: ${error}`}</span>
        <button type="button" className="ed-btn ed-quiet" onClick={refresh}>
          Try again
        </button>
      </p>
    ) : (
      <Loader label="Loading changes…" fill />
    );
  } else if (count === 0) {
    page =
      against === "head" ? (
        <p className="rv-note rv-alone">
          <span>{`No uncommitted changes in ${where}.`}</span>
          <button
            type="button"
            className="ed-btn ed-quiet"
            onClick={() => setReviewAgainst(worktree, "branch")}
          >
            Show the whole branch
          </button>
        </p>
      ) : (
        <p className="rv-note rv-alone">
          {base ? `${where} has no changes since ${base.name}.` : `No changes in ${where}.`}
        </p>
      );
  } else {
    page = files.map((file) => (
      <Section
        key={file.path}
        worktree={worktree}
        file={file}
        entry={diffs[file.path]}
        collapsed={collapsed[file.path] === true}
        forced={forced[file.path] === true}
        whole={whole[file.path] === true}
        wrap={wrap}
        actions={actions}
      />
    ));
  }

  return (
    <div className="ed-root rv-root">
      <div className="ed-head rv-head">
        <button
          ref={listButton}
          type="button"
          className="ws-iconbtn rv-list-btn"
          aria-label="Show changed files"
          aria-expanded={listOpen}
          aria-controls={listId}
          disabled={count === 0}
          onClick={() => setListOpen(!listOpen)}
          onKeyDown={closeOnEscape}
        >
          <List size={15} aria-hidden="true" />
        </button>
        <h2 className="rv-title">
          {changes
            ? `${count}${changes.truncated ? "+" : ""} ${plural(count, "file changed", "files changed")}`
            : "Changes"}
        </h2>
        {changes ? <Counts added={added} removed={removed} /> : null}
        <span className="rv-where" title={worktree}>
          {base ? `${where} since ${base.name}` : where}
        </span>
        {changes && error ? (
          <span className="rv-warn" role="status" title={error}>
            Could not refresh
          </span>
        ) : null}
        {/* biome-ignore lint/a11y/useSemanticElements: a fieldset is for form controls */}
        <div className="rv-against" role="group" aria-label="Compare with">
          {AGAINST.map((each) => (
            <button
              key={each.value}
              type="button"
              aria-pressed={against === each.value}
              title={each.title}
              onClick={() => setReviewAgainst(worktree, each.value)}
            >
              {each.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="ws-iconbtn rv-wrap"
          aria-label="Wrap long lines"
          aria-pressed={wrap}
          title={wrap ? "Long lines wrap" : "Long lines scroll sideways"}
          onClick={toggleWrap}
        >
          <WrapText size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="ws-iconbtn"
          aria-label={allCollapsed ? "Expand all" : "Collapse all"}
          title={allCollapsed ? "Expand all" : "Collapse all"}
          disabled={count === 0}
          onClick={toggleAll}
        >
          {allCollapsed ? (
            <ChevronsUpDown size={15} aria-hidden="true" />
          ) : (
            <ChevronsDownUp size={15} aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          className="ws-iconbtn"
          aria-label="Refresh"
          title="Refresh"
          aria-busy={asking}
          onClick={refresh}
        >
          <RefreshCw size={14} aria-hidden="true" />
        </button>
      </div>
      {changes?.truncated ? (
        <p className="rv-cut">{`Truncated: more files changed than can be listed. These are the first ${count}.`}</p>
      ) : null}
      {against === "branch" && changes && !base ? (
        <p className="rv-cut">
          There is no other branch to compare this one with: only uncommitted changes are shown.
        </p>
      ) : null}
      <div className="rv-main">
        {count > 0 ? (
          <nav
            ref={list}
            id={listId}
            className="rv-nav"
            data-open={listOpen || undefined}
            aria-label="Changed files"
            onKeyDown={closeOnEscape}
          >
            <ul>
              {files.map((file) => {
                const { name, dir } = splitPath(file.path);
                const status = STATUS[file.status];
                return (
                  <li key={file.path}>
                    <button
                      type="button"
                      className="rv-nav-row"
                      aria-current={file.path === current || undefined}
                      title={file.old_path ? `${file.old_path} → ${file.path}` : file.path}
                      onClick={() => jump(file.path)}
                    >
                      <span className="rv-letter" data-status={file.status} aria-hidden="true">
                        {status?.letter ?? "?"}
                      </span>
                      <span className="rv-nav-text">
                        <span className="rv-nav-name">{name}</span>
                        {dir ? <span className="rv-nav-dir">{dir}</span> : null}
                      </span>
                      <span className="sr-only">{status?.word ?? file.status}</span>
                      {file.binary ? (
                        <span className="rv-counts rv-binary">binary</span>
                      ) : (
                        <Counts added={file.added} removed={file.removed} />
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>
        ) : null}
        <div className="rv-scroll" ref={scroller} onPointerDown={() => setListOpen(false)}>
          {lost.length > 0 ? <Adrift worktree={worktree} notes={lost} /> : null}
          {page}
        </div>
      </div>
      <NotesBar worktree={worktree} />
    </div>
  );
}

/** In the tab strip: "Changes" and the branch they are on. */
export function ReviewTabLabel({ worktree }: { worktree: string }) {
  const branch = useWorkspace((state) => branchOfRoot(state.workspaces, worktree));
  return (
    <>
      <span className="st-tab-icon">
        <CodeIcon size={13} />
      </span>
      <span className="st-tab-title ed-tab" title={`Changes in ${worktree}`}>
        Changes
        <span className="ed-tab-root">{branch ?? rootName(worktree)}</span>
      </span>
    </>
  );
}
