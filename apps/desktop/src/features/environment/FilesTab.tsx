/**
 * Environment > Files: the files of the worktree the focused tab works in
 * (`useTrayWorktree`), else of the selected workspace's current one. A
 * folder is listed the first time it is opened; a dot marks what is
 * uncommitted (a folder shows it while closed); a click opens the file in an
 * editor tab, in that worktree.
 */

import { Braces, ChevronRight, Code, File, FileText, Folder, Shapes } from "lucide-react";
import {
  type ComponentType,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { leaveTrayMenu } from "../../app/shell/leaveTrayMenu";
import { Loader } from "../../app/ui/Loader";
import { activeTab } from "../../app/workspace/model";
import { useWorkspace } from "../../app/workspace/store";
import { DIAGRAMS_DIR, isDiagramFile } from "../diagrams/names";
import { openDiagram } from "../diagrams/ref";
import { type Entry, listDir } from "../editor/api";
import { parentOf, useFileDrop } from "../editor/fileDrop";
import { type ChangeStatus, changeMarks, type FileChange } from "./changes";
import { useEnv, useTrayWorktree } from "./data";
import { Fold } from "./motion";

interface Dir {
  entries: Entry[];
  truncated: boolean;
  error?: string;
}

type Look = [ComponentType<{ size?: number; strokeWidth?: number }>, string];

const CODE: Look = [Code, "var(--info)"];
const DATA: Look = [Braces, "var(--warn)"];
const TEXT: Look = [FileText, "var(--text-muted)"];
const LOOKS: Record<string, Look> = {
  ts: CODE,
  tsx: CODE,
  js: CODE,
  jsx: CODE,
  mjs: CODE,
  rs: CODE,
  py: CODE,
  go: CODE,
  sh: CODE,
  html: CODE,
  json: DATA,
  toml: DATA,
  yaml: DATA,
  yml: DATA,
  css: [Braces, "var(--pop)"],
  excalidraw: [Shapes, "var(--ok)"],
  mts: CODE,
  cts: CODE,
  cjs: CODE,
  jsonc: DATA,
  md: TEXT,
  txt: TEXT,
};

/** The icon and colour of a file, by its extension. */
export function fileLook(path: string): Look {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return (dot > 0 && LOOKS[name.slice(dot + 1).toLowerCase()]) || [File, "var(--text-muted)"];
}

export function FileIcon({ path }: { path: string }) {
  const [Icon, color] = fileLook(path);
  return (
    <span className="env-fico" style={{ color }} aria-hidden="true">
      <Icon size={14} strokeWidth={1.8} />
    </span>
  );
}

/**
 * Opens a file of a workspace in an editor tab, or jumps to the tab already
 * showing it. `path` is relative to the worktree: the tab's `ref`
 * (docs/ui-shell.md). The `workspace:open-file` event is for the editor panel
 * that still keeps its own open files (docs/features/editor.md). A diagram
 * (`diagrams/<name>.excalidraw`) opens as a drawing in the Diagrams tab, not
 * as its JSON.
 */
export function openFile(worktree: string, path: string): void {
  const state = useWorkspace.getState();
  const [folder, file, ...deeper] = path.split("/");
  if (folder === DIAGRAMS_DIR && file && deeper.length === 0 && isDiagramFile(file)) {
    openDiagram(path);
    return;
  }
  // In that worktree: a workspace of several opens it there, not in its current one.
  state.openTab("editor", { ref: path, wt: worktree });
  const absolute = `${worktree.replace(/\/+$/, "")}/${path}`;
  // After the tab's view has mounted and is listening.
  setTimeout(() => {
    window.dispatchEvent(new CustomEvent("workspace:open-file", { detail: { path: absolute } }));
  }, 0);
}

/** New files are green, every other change amber. */
const isNew = (status: ChangeStatus | undefined) => status === "untracked" || status === "added";

/** Changes when files appeared, went or moved: the tree is then listed again. */
function shapeOf(files: FileChange[] | undefined): string {
  if (!files) return "";
  return files
    .filter((file) => file.status !== "modified" && file.status !== "conflicted")
    .map((file) => `${file.status}:${file.path}`)
    .join("\n");
}

const NO_FILES: FileChange[] = [];

export function FilesTab({ active }: { active: boolean }) {
  const root = useTrayWorktree();
  const files = useEnv((state) => (root ? state.changes[root]?.files : undefined));
  const marks = changeMarks(files ?? NO_FILES);
  const shape = shapeOf(files);
  // The file the editor in front shows, else the one last opened from here.
  const shownFile = useWorkspace((state) => {
    const pane = state.panes.find((candidate) => candidate.id === state.focusedPane);
    const tab = pane ? activeTab(pane) : undefined;
    return tab?.kind === "editor" ? (tab.ref ?? null) : null;
  });
  const [picked, setPicked] = useState<string | null>(null);
  const selected = shownFile ?? picked;

  const [dirs, setDirs] = useState<Record<string, Dir>>({});
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const expandedNow = useRef(expanded);
  const shownRoot = useRef<string | null>(null);
  // Bumped on every reload so answers to superseded requests are dropped.
  const generation = useRef(0);
  // Folders may load before the tab is first shown; nothing is asked until then.
  const [wanted, setWanted] = useState(active);
  if (active && !wanted) setWanted(true);

  const load = useCallback(
    async (path: string) => {
      if (!root) return;
      const mine = generation.current;
      try {
        const listing = await listDir(root, path);
        if (mine !== generation.current) return;
        const entries = Array.isArray(listing?.entries) ? listing.entries : [];
        setDirs((all) => ({ ...all, [path]: { entries, truncated: listing?.truncated === true } }));
      } catch (error) {
        if (mine !== generation.current) return;
        const message = error instanceof Error ? error.message : String(error);
        setDirs((all) => ({ ...all, [path]: { entries: [], truncated: false, error: message } }));
      }
    },
    [root],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: shape is a reload signal, not a value the effect reads.
  useEffect(() => {
    if (!wanted || !root) return;
    generation.current += 1;
    if (shownRoot.current !== root) {
      // Another workspace: start from a closed tree.
      shownRoot.current = root;
      expandedNow.current = new Set();
      setExpanded(expandedNow.current);
      setDirs({});
      setPicked(null);
    }
    void load("");
    for (const path of expandedNow.current) void load(path);
  }, [wanted, root, load, shape]);

  const toggle = (path: string) => {
    const next = new Set(expandedNow.current);
    if (next.has(path)) {
      next.delete(path);
    } else {
      next.add(path);
      // One that could not be listed is tried again.
      if (!dirs[path] || dirs[path].error) void load(path);
    }
    expandedNow.current = next;
    setExpanded(next);
  };

  // Shows what was added: its folder is opened, or listed again.
  const drop = useFileDrop(root, (dir) => {
    if (dir && !expandedNow.current.has(dir)) {
      expandedNow.current = new Set(expandedNow.current).add(dir);
      setExpanded(expandedNow.current);
    }
    void load(dir);
  });

  const open = (path: string) => {
    if (!root) return;
    setPicked(path);
    openFile(root, path);
    leaveTrayMenu();
  };

  const dot = (path: string) => {
    const status = marks.get(path);
    return (
      <span
        className={`env-dot${status ? " is-on" : ""}${isNew(status) ? " is-new" : ""}`}
        aria-hidden="true"
      />
    );
  };

  const level = (path: string, depth: number): ReactNode => {
    const dir = dirs[path];
    if (!dir) return null;
    // The tray is narrow: a level steps in 12px, and past the sixth the rows
    // stop stepping in, so a name deep in the tree keeps room to be read.
    const pad = { paddingLeft: 8 + Math.min(depth, 6) * 12 };
    if (dir.error) {
      return (
        <div className="env-note" style={pad} role="alert">
          {dir.error}
        </div>
      );
    }
    return (
      <>
        {dir.entries.map((entry) => {
          const changed = marks.get(entry.path);
          if (entry.kind === "dir") {
            const isOpen = expanded.has(entry.path);
            return (
              <div key={entry.path} className={`env-dir${isOpen ? " is-open" : ""}`}>
                <button
                  type="button"
                  className="env-row is-dir"
                  style={pad}
                  aria-expanded={isOpen}
                  data-dir={entry.path}
                  data-dropping={drop.over === entry.path || undefined}
                  title={entry.path}
                  onClick={() => toggle(entry.path)}
                >
                  <span className="env-chev" aria-hidden="true">
                    <ChevronRight size={12} />
                  </span>
                  <span className="env-folder" aria-hidden="true">
                    <Folder size={14} />
                  </span>
                  <span className="env-row-name">{entry.name}</span>
                  {dot(entry.path)}
                </button>
                {/* Kept once listed, so closing folds what is there. */}
                <Fold className="env-kids" open={isOpen && dirs[entry.path] !== undefined}>
                  {level(entry.path, depth + 1)}
                </Fold>
              </div>
            );
          }
          return (
            <button
              key={entry.path}
              type="button"
              className={`env-row${entry.path === selected ? " is-sel" : ""}`}
              style={pad}
              title={entry.path}
              data-dir={parentOf(entry.path)}
              aria-current={entry.path === selected ? "true" : undefined}
              aria-label={changed ? `${entry.name}, ${changed}` : undefined}
              onClick={() => open(entry.path)}
            >
              <span className="env-chev" aria-hidden="true" />
              <FileIcon path={entry.path} />
              <span className="env-row-name">{entry.name}</span>
              {dot(entry.path)}
            </button>
          );
        })}
        {dir.truncated ? (
          <div className="env-note" style={pad}>
            More files not shown
          </div>
        ) : null}
      </>
    );
  };

  const top = dirs[""];
  if (!root) return <div className="env-none">No workspace</div>;
  if (!top && wanted)
    return (
      <div className="env-none">
        <Loader size="inline" label="Loading files…" />
      </div>
    );
  const empty = top && !top.error && top.entries.length === 0;
  return (
    <nav
      className="env-files"
      aria-label="Files"
      data-dropping={drop.over === "" || undefined}
      {...drop.handlers}
    >
      {empty ? <div className="env-none">No files</div> : level("", 0)}
    </nav>
  );
}
