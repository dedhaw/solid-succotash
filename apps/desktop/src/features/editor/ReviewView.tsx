/**
 * The review tab: every uncommitted change of one worktree on one scrolling
 * page, like the "Files changed" page of a pull request. A list of the files
 * to jump from, then a section per file with its diff. It is an editor tab
 * whose `ref` is `review:<worktree>` (`open.ts`); the Environment tray's
 * "Review changes" opens it. See docs/features/changes.md.
 */
import { ChevronRight } from "lucide-react";
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { CodeIcon } from "../../app/icons/ws";
import { Loader } from "../../app/ui/Loader";
import { useWorkspace, type Workspace } from "../../app/workspace/store";
import { type ChangeStatus, type FileChange, splitPath } from "../environment/changes";
import { type DiffRow, SIGNS } from "../environment/diff";
import type { TabViewProps } from "../tabs";
import { openFile } from "./open";
import { type DiffEntry, useDiffs, useReviewFeed } from "./reviewData";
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

const NONE: FileChange[] = [];
const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

/** An untracked folder that is a repository of its own: git lists it, not its files. */
const isNested = (file: FileChange) => file.path.endsWith("/");
/** Nothing to ask the daemon for: there is no text to show. */
const hasNoDiff = (file: FileChange) => file.binary || isNested(file);
/** Shown only when asked for: a removed file, or a very long diff. */
const isDeferred = (file: FileChange) =>
  file.status === "deleted" || file.added + file.removed > LARGE_CHANGE;

/** "+12 −3", in the colours of the tray, with words for a screen reader. */
function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="rv-counts">
      <span className="rv-add" aria-hidden="true">{`+${added}`}</span>{" "}
      <span className="rv-del" aria-hidden="true">{`\u2212${removed}`}</span>
      <span className="sr-only">{`${added} added, ${removed} removed`}</span>
    </span>
  );
}

const DiffTable = memo(function DiffTable({ path, rows }: { path: string; rows: DiffRow[] }) {
  return (
    <table className="rv-diff" aria-label={`Diff of ${path}`}>
      <thead className="sr-only">
        <tr>
          <th scope="col">Old line</th>
          <th scope="col">New line</th>
          <th scope="col">Change</th>
          <th scope="col">Text</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) =>
          row.kind === "hunk" ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity; the list is replaced whole.
            <tr key={index} className="rv-row is-hunk">
              <td className="rv-num" colSpan={3} />
              <td className="rv-code">{`@@ ${row.text}`}</td>
            </tr>
          ) : (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity; the list is replaced whole.
            <tr key={index} className={`rv-row is-${row.kind}`}>
              <td className="rv-num">{row.old}</td>
              <td className="rv-num">{row.new}</td>
              <td className="rv-sign">{SIGNS[row.kind]}</td>
              <td className="rv-code">{row.text}</td>
            </tr>
          ),
        )}
      </tbody>
    </table>
  );
});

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
  file: FileChange;
  entry: DiffEntry | undefined;
  collapsed: boolean;
  /** "Load diff" was pressed. */
  forced: boolean;
  /** "Show … more lines" was pressed. */
  whole: boolean;
  actions: Actions;
}

const Section = memo(function Section({
  file,
  entry,
  collapsed,
  forced,
  whole,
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
    const room = Math.min(file.added + file.removed + 4, 24) * 19;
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
          : file.status === "untracked" || file.status === "added"
            ? "Empty file."
            : "No text changes."}
      </p>
    );
  } else {
    const more = (all?.length ?? 0) - rows.length;
    body = (
      <>
        <div className="rv-lines">
          <DiffTable path={path} rows={rows} />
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

  const canOpen = file.status !== "deleted" && !isNested(file);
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
            title={file.old_path ? `${file.old_path} → ${path}` : path}
            onClick={() => actions.toggle(path)}
          >
            <ChevronRight className="rv-chev" size={14} aria-hidden="true" />
            <span className="rv-path">{file.old_path ? `${file.old_path} → ${path}` : path}</span>
          </button>
        </h3>
        <span className="rv-badge" data-status={file.status}>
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
        {body}
      </div>
    </section>
  );
});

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
  const { changes, error, asking, ask } = useReviewFeed(worktree, visible);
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
  const { diffs, retry } = useDiffs(worktree, files, wanted, round, visible);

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
      toggle: (path) =>
        setCollapsed((flags) => (flags[path] ? withoutFlag(flags, path) : withFlag(flags, path))),
      load: (path) => setForced((flags) => withFlag(flags, path)),
      showAll: (path) => setWhole((flags) => withFlag(flags, path)),
      retry,
      open: (path) => openFile(worktree, path),
      register,
    }),
    [retry, register, worktree],
  );

  const jump = (path: string) => {
    const section = sections.current.get(path);
    if (!section) return;
    setNear((flags) => withFlag(flags, path));
    section.scrollIntoView?.({ block: "start" });
    section.querySelector<HTMLElement>(".rv-toggle")?.focus({ preventScroll: true });
  };

  const refresh = () => {
    setRound((before) => before + 1);
    void ask();
  };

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
    page = <p className="rv-note rv-alone">{`No uncommitted changes in ${where}.`}</p>;
  } else {
    page = files.map((file) => (
      <Section
        key={file.path}
        file={file}
        entry={diffs[file.path]}
        collapsed={collapsed[file.path] === true}
        forced={forced[file.path] === true}
        whole={whole[file.path] === true}
        actions={actions}
      />
    ));
  }

  return (
    <div className="ed-root rv-root">
      <div className="ed-head rv-head">
        <h2 className="rv-title">
          {changes
            ? `${count}${changes.truncated ? "+" : ""} ${plural(count, "file changed", "files changed")}`
            : "Changes"}
        </h2>
        {changes ? <Counts added={added} removed={removed} /> : null}
        <span className="rv-where" title={worktree}>
          {where}
        </span>
        {changes && error ? (
          <span className="rv-warn" role="status" title={error}>
            Could not refresh
          </span>
        ) : null}
        <button type="button" className="ed-btn" disabled={count === 0} onClick={toggleAll}>
          {allCollapsed ? "Expand all" : "Collapse all"}
        </button>
        <button type="button" className="ed-btn ed-quiet" aria-busy={asking} onClick={refresh}>
          Refresh
        </button>
      </div>
      {changes?.truncated ? (
        <p className="rv-cut">{`Truncated: more files changed than can be listed. These are the first ${count}.`}</p>
      ) : null}
      <div className="rv-main">
        {count > 0 ? (
          <nav className="rv-nav" aria-label="Changed files">
            <ul>
              {files.map((file) => {
                const { name, dir } = splitPath(file.path);
                const status = STATUS[file.status];
                return (
                  <li key={file.path}>
                    <button
                      type="button"
                      className="rv-nav-row"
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
        <div className="rv-scroll" ref={scroller}>
          {page}
        </div>
      </div>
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
