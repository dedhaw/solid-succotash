import { ChevronDown, ChevronRight, Folder } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Loader } from "../../app/ui/Loader";
import { FileIcon } from "../environment/FilesTab";
import { type Entry, listDir } from "./api";
import { parentOf, useFileDrop } from "./fileDrop";

interface DirState {
  status: "loading" | "ready" | "error";
  entries: Entry[];
  truncated: boolean;
  error?: string;
}

export interface FileTreeProps {
  /** Absolute path of the worktree to browse. */
  root: string;
  showIgnored: boolean;
  /** Change this to reload every folder that is currently open. */
  refreshKey: number;
  /** Relative path of the file shown in the editor, to mark it in the tree. */
  activePath: string | null;
  onOpen: (path: string) => void;
}

/** A lazily loaded file tree: a folder is fetched the first time it is opened. */
export function FileTree({ root, showIgnored, refreshKey, activePath, onOpen }: FileTreeProps) {
  const [dirs, setDirs] = useState<Record<string, DirState>>({});
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const expandedNow = useRef(expanded);
  const shownRoot = useRef<string | null>(null);
  // Bumped on every reload so answers to superseded requests are dropped.
  const generation = useRef(0);

  const load = useCallback(
    async (path: string) => {
      const mine = generation.current;
      setDirs((all) => ({
        ...all,
        // Keep showing what is there while it refreshes.
        [path]:
          all[path]?.status === "ready"
            ? all[path]
            : { status: "loading", entries: [], truncated: false },
      }));
      try {
        const listing = await listDir(root, path, showIgnored);
        if (mine !== generation.current) return;
        setDirs((all) => ({
          ...all,
          [path]: { status: "ready", entries: listing.entries, truncated: listing.truncated },
        }));
      } catch (error) {
        if (mine !== generation.current) return;
        setDirs((all) => ({
          ...all,
          [path]: {
            status: "error",
            entries: [],
            truncated: false,
            error: error instanceof Error ? error.message : String(error),
          },
        }));
      }
    },
    [root, showIgnored],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey is a reload signal, not a value the effect reads.
  useEffect(() => {
    generation.current += 1;
    if (shownRoot.current !== root) {
      // A different worktree: start from a closed tree.
      shownRoot.current = root;
      expandedNow.current = new Set();
      setExpanded(expandedNow.current);
      setDirs({});
    }
    load("");
    for (const path of expandedNow.current) load(path);
  }, [root, load, refreshKey]);

  const toggle = (path: string) => {
    const next = new Set(expandedNow.current);
    if (next.has(path)) {
      next.delete(path);
    } else {
      next.add(path);
      if (dirs[path]?.status !== "ready") load(path);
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

  const level = (path: string, depth: number): ReactNode => {
    const dir = dirs[path];
    const indent = { paddingLeft: 8 + depth * 14 };
    if (!dir || (dir.status === "loading" && dir.entries.length === 0)) {
      return (
        <li className="tree-note" style={indent}>
          <Loader size="inline" label="Loading…" />
        </li>
      );
    }
    if (dir.status === "error") {
      return (
        <li className="tree-note tree-error" style={indent} role="alert">
          {dir.error}
        </li>
      );
    }
    if (dir.entries.length === 0) {
      return (
        <li className="tree-note" style={indent}>
          {path === "" ? "No files here." : "Empty folder"}
        </li>
      );
    }
    return (
      <>
        {dir.entries.map((entry) => {
          const open = entry.kind === "dir" && expanded.has(entry.path);
          return (
            <li key={entry.path}>
              {entry.kind === "dir" ? (
                <button
                  type="button"
                  className="tree-row"
                  style={indent}
                  aria-expanded={open}
                  data-dir={entry.path}
                  data-dropping={drop.over === entry.path || undefined}
                  title={entry.path}
                  onClick={() => toggle(entry.path)}
                >
                  {open ? (
                    <ChevronDown size={13} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={13} aria-hidden="true" />
                  )}
                  <span className="tree-folder" aria-hidden="true">
                    <Folder size={14} />
                  </span>
                  <span className="tree-name">{entry.name}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="tree-row tree-file"
                  style={indent}
                  data-dir={parentOf(entry.path)}
                  aria-current={entry.path === activePath ? "true" : undefined}
                  title={entry.path}
                  onClick={() => onOpen(entry.path)}
                >
                  <FileIcon path={entry.path} />
                  <span className="tree-name">{entry.name}</span>
                </button>
              )}
              {open ? <ul>{level(entry.path, depth + 1)}</ul> : null}
            </li>
          );
        })}
        {dir.truncated ? (
          <li className="tree-note" style={indent}>
            Too many files to show them all.
          </li>
        ) : null}
      </>
    );
  };

  return (
    <nav
      className="tree"
      aria-label="Files"
      data-dropping={drop.over === "" || undefined}
      {...drop.handlers}
    >
      <ul>{level("", 0)}</ul>
    </nav>
  );
}
