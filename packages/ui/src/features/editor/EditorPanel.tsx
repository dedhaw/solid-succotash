import { ChevronLeft, Eye, EyeOff, FilePlus, RefreshCw, X } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { type Command, isComposing, useCommands } from "../../app/commands";
import { useIsFront, useShell } from "../../app/store";
import { getDaemon, onDaemonChange } from "../../lib/daemon";
import { subscribe } from "../../lib/events";
import { createEntry, locate } from "./api";
import { CodeEditor } from "./CodeEditor";
import { FileTree } from "./FileTree";
import { isMarkdown, MarkdownEditor } from "./markdown/MarkdownEditor";
import { isDirty, rootName, sameRoot, type Tab, useEditor } from "./store";
import "./editor.css";
import { Loader } from "../../app/ui/Loader";

/** Detail of the `workspace:open-file` window event. */
interface OpenFileDetail {
  /** Absolute path on the daemon's machine. */
  path?: unknown;
}

function NewFile({ root, onDone }: { root: string; onDone: (created: string | null) => void }) {
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const wanted = path.trim();
    if (!wanted || busy) return;
    setBusy(true);
    setError(null);
    try {
      const entry = await createEntry(root, wanted, "file");
      onDone(entry.path);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setBusy(false);
    }
  };

  return (
    <form className="tree-new" onSubmit={submit}>
      <label>
        <span className="sr-only">New file path</span>
        <input
          // biome-ignore lint/a11y/noAutofocus: the user just pressed "New file"; typing the name is the next step.
          autoFocus
          value={path}
          placeholder="folder/name.ext"
          spellCheck={false}
          onChange={(event) => setPath(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !isComposing(event)) onDone(null);
          }}
        />
      </label>
      <button type="submit" className="editor-button" disabled={busy || !path.trim()}>
        Create
      </button>
      {error ? (
        <p className="tree-note tree-error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

/**
 * How a tab is named. A file from the active worktree goes by its name; any
 * other one also says where it lives, so two files with the same name in two
 * worktrees can be told apart.
 */
function tabLabel(tab: Tab, worktree: string | null): string {
  return isForeign(tab, worktree) ? `${tab.name} in ${rootName(tab.root)}` : tab.name;
}

function isForeign(tab: Tab, worktree: string | null): boolean {
  return tab.gone !== null || !sameRoot(tab.root, worktree);
}

/** Shown on a tab that has unsaved text and nowhere left to save it. */
function GoneNotice({ tab }: { tab: Tab }) {
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(tab.content);
      setCopied("yes");
    } catch {
      // No clipboard access (an insecure page, or permission refused).
      setCopied("failed");
    }
  };

  return (
    <div className="editor-notice danger" role="alert">
      <span>
        {tab.gone === "daemon"
          ? `${tab.name} was opened on another daemon, so it can’t be saved from here.`
          : `The worktree ${rootName(tab.root)} no longer exists, so ${tab.name} can’t be saved.`}{" "}
        Copy your unsaved text to keep it, or discard it.
        {copied === "yes" ? " Copied." : null}
        {copied === "failed"
          ? " Copying was not allowed; select the text below and copy it yourself."
          : null}
      </span>
      <button type="button" className="editor-button primary" onClick={copy}>
        Copy text
      </button>
      <button
        type="button"
        className="editor-button"
        onClick={() => useEditor.getState().close(tab.id, true)}
      >
        Discard changes
      </button>
    </div>
  );
}

function NoticeBar({ tab }: { tab: Tab }) {
  const { save, close, cancelClose, reload, dismissNotice } = useEditor.getState();

  if (tab.gone) return <GoneNotice tab={tab} />;
  if (tab.confirmClose) {
    return (
      <div className="editor-notice" role="alert">
        <span>{tab.name} has unsaved changes.</span>
        <button
          type="button"
          className="editor-button primary"
          onClick={async () => {
            if (await save(tab.id)) close(tab.id, true);
            else cancelClose(tab.id);
          }}
        >
          Save and close
        </button>
        <button type="button" className="editor-button" onClick={() => close(tab.id, true)}>
          Discard changes
        </button>
        <button type="button" className="editor-button" onClick={() => cancelClose(tab.id)}>
          Cancel
        </button>
      </div>
    );
  }
  if (tab.notice?.kind === "conflict") {
    return (
      <div className="editor-notice warn" role="alert">
        <span>
          Not saved: {tab.notice.message}. Reload to see the version on disk (your edits here are
          dropped), or overwrite it with yours.
        </span>
        <button type="button" className="editor-button" onClick={() => reload(tab.id)}>
          Reload from disk
        </button>
        <button type="button" className="editor-button" onClick={() => save(tab.id, true)}>
          Overwrite
        </button>
      </div>
    );
  }
  if (tab.notice) {
    return (
      <div className="editor-notice danger" role="alert">
        <span>{tab.notice.message}</span>
        <button type="button" className="editor-button" onClick={() => dismissNotice(tab.id)}>
          Dismiss
        </button>
      </div>
    );
  }
  return null;
}

function Document({ tab }: { tab: Tab }) {
  const { edit, reload } = useEditor.getState();
  if (tab.status === "loading") {
    return (
      <div className="editor-message">
        <Loader size="inline" label={`Opening ${tab.name}…`} />
      </div>
    );
  }
  if (tab.status === "error") {
    return (
      <div className="editor-message" role="alert">
        <strong>{tab.name} can’t be opened here</strong>
        <span>{tab.error}</span>
        <button type="button" className="editor-button" onClick={() => reload(tab.id)}>
          Try again
        </button>
      </div>
    );
  }
  const text = {
    path: tab.path,
    initialValue: tab.content,
    onChange: (value: string) => edit(tab.id, value),
  };
  // A new revision means the text was replaced from disk.
  return isMarkdown(tab.path) ? (
    <MarkdownEditor key={tab.revision} root={tab.root} {...text} />
  ) : (
    <CodeEditor key={tab.revision} {...text} />
  );
}

/** Brings the Editor tab to the front, past the welcome screen. */
function showPanel() {
  const shell = useShell.getState();
  shell.dismissWelcome();
  shell.setActiveMain("editor");
}

export function EditorPanel() {
  const worktree = useShell((state) => state.activeWorktree);
  const visible = useShell((state) => state.activeMain === "editor");
  // The tab shortcuts are shared with the terminal and the browser: whichever
  // panel is on screen answers them. The welcome screen covers all three.
  const front = useIsFront("editor");
  const tabs = useEditor((state) => state.tabs);
  const activeId = useEditor((state) => state.activeId);
  const active = tabs.find((tab) => tab.id === activeId) ?? null;

  const [showIgnored, setShowIgnored] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [creating, setCreating] = useState(false);
  // A narrow screen shows the tree or the open files, not both (editor.css).
  const [pane, setPane] = useState<"files" | "editor">("files");
  const panel = useRef<HTMLDivElement>(null);

  // Other features ask for a file with a window event; see docs/features/editor.md.
  useEffect(() => {
    const onOpenFile = (event: Event) => {
      const detail = (event as CustomEvent<OpenFileDetail | null>).detail;
      if (typeof detail?.path !== "string" || !detail.path.startsWith("/")) return;
      const { root, path } = locate(detail.path, useShell.getState().activeWorktree);
      if (!path) return;
      setPane("editor");
      useEditor.getState().open(root, path);
    };
    window.addEventListener("workspace:open-file", onOpenFile);
    return () => window.removeEventListener("workspace:open-file", onOpenFile);
  }, []);

  // Cmd/Ctrl+S anywhere in the panel saves the file in front. The "Save file"
  // command has the same keys and, where a command layer is mounted, takes the
  // key press before it gets here, so one press never saves twice. This stays
  // for windows with no command layer (a widget).
  useEffect(() => {
    const element = panel.current;
    if (!element) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== "s") {
        return;
      }
      event.preventDefault();
      const { activeId: id, save } = useEditor.getState();
      if (id) save(id);
    };
    element.addEventListener("keydown", onKeyDown);
    return () => element.removeEventListener("keydown", onKeyDown);
  }, []);

  // Agents change files behind the editor's back. Coming back to the panel or
  // the window refreshes the tree and any open file that has no local edits.
  const firstRender = useRef(true);
  useEffect(() => {
    const catchUp = () => {
      setRefreshKey((key) => key + 1);
      const { activeId: id, revalidate } = useEditor.getState();
      if (id) revalidate(id);
    };
    if (firstRender.current) firstRender.current = false;
    else if (visible) catchUp();
    window.addEventListener("focus", catchUp);
    return () => window.removeEventListener("focus", catchUp);
  }, [visible]);

  useEffect(() => {
    if (activeId) useEditor.getState().revalidate(activeId);
  }, [activeId]);

  // A tab outlives the worktree it was opened from only while it has unsaved
  // text. The daemon says when the set of worktrees changed; the sidebar (or
  // another window) says when the active one did.
  useEffect(() => {
    const check = () => {
      useEditor.getState().checkRoots();
    };
    const stops = [subscribe(check, "worktrees"), subscribe(check, "connection")];
    return () => {
      for (const stop of stops) stop();
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the active worktree changing is the signal; the check reads the tabs.
  useEffect(() => {
    useEditor.getState().checkRoots();
  }, [worktree]);

  // Paths of open files belong to the machine they were opened on.
  useEffect(() => {
    let url = getDaemon().url;
    return onDaemonChange((target) => {
      if (target.url === url) return;
      url = target.url;
      useEditor.getState().daemonChanged();
    });
  }, []);

  const { activate, close, save } = useEditor.getState();
  const open = (root: string, path: string) => {
    setPane("editor");
    useEditor.getState().open(root, path);
  };

  const cycle = (delta: -1 | 1) => {
    const index = tabs.findIndex((tab) => tab.id === activeId);
    const next = tabs[(index + delta + tabs.length) % tabs.length];
    if (next) activate(next.id);
  };

  const commands: Command[] = [
    {
      id: "editor.save",
      title: "Save file",
      group: "Editor",
      shortcut: "Mod+S",
      keywords: ["write"],
      enabled: front && active !== null,
      run: async () => {
        if (active) await save(active.id);
      },
    },
    {
      id: "editor.close",
      title: "Close file",
      group: "Editor",
      shortcut: "Mod+W",
      keywords: ["tab"],
      enabled: front && active !== null,
      run: () => {
        if (active) close(active.id);
      },
    },
    {
      id: "editor.next",
      title: "Next open file",
      group: "Editor",
      // With Shift held the key arrives as "}", not "]".
      shortcut: "Mod+Shift+]",
      keywords: ["tab", "switch"],
      enabled: front && tabs.length > 1,
      run: () => cycle(1),
    },
    {
      id: "editor.previous",
      title: "Previous open file",
      group: "Editor",
      shortcut: "Mod+Shift+[",
      keywords: ["tab", "switch"],
      enabled: front && tabs.length > 1,
      run: () => cycle(-1),
    },
    {
      id: "editor.newFile",
      title: "New file",
      group: "Editor",
      keywords: ["create", "add"],
      enabled: worktree !== null,
      run: () => {
        showPanel();
        setCreating(true);
      },
    },
    {
      id: "editor.refreshTree",
      title: "Refresh file tree",
      group: "Editor",
      keywords: ["reload", "files"],
      enabled: worktree !== null,
      run: () => setRefreshKey((key) => key + 1),
    },
    {
      id: "editor.toggleIgnored",
      title: "Show or hide ignored files",
      group: "Editor",
      keywords: ["toggle", "gitignore", "hidden"],
      enabled: worktree !== null,
      run: () => {
        showPanel();
        setShowIgnored((now) => !now);
      },
    },
    ...tabs.map(
      (tab): Command => ({
        id: `editor.show.${tab.root}/${tab.path}`,
        // The path, not the name: several open files may share a name.
        title: `Open file: ${tab.path}`,
        group: "Editor",
        keywords: [tab.root, "switch"],
        run: () => {
          showPanel();
          activate(tab.id);
        },
      }),
    ),
  ];
  useCommands(commands);

  return (
    <div className="editor" ref={panel} data-pane={tabs.length > 0 ? pane : "files"}>
      <aside className="editor-files">
        <div className="editor-files-bar">
          <span className="editor-files-title">
            Files
            {worktree ? (
              <span className="editor-files-worktree" title={worktree}>
                {rootName(worktree)}
              </span>
            ) : null}
          </span>
          <button
            type="button"
            className="icon-button"
            disabled={!worktree}
            onClick={() => setCreating((now) => !now)}
          >
            <FilePlus size={14} aria-hidden="true" />
            <span className="sr-only">New file</span>
          </button>
          <button
            type="button"
            className="icon-button"
            aria-pressed={showIgnored}
            disabled={!worktree}
            onClick={() => setShowIgnored((now) => !now)}
          >
            {showIgnored ? (
              <Eye size={14} aria-hidden="true" />
            ) : (
              <EyeOff size={14} aria-hidden="true" />
            )}
            <span className="sr-only">Show ignored files</span>
          </button>
          <button
            type="button"
            className="icon-button"
            disabled={!worktree}
            onClick={() => setRefreshKey((key) => key + 1)}
          >
            <RefreshCw size={13} aria-hidden="true" />
            <span className="sr-only">Refresh files</span>
          </button>
        </div>
        {worktree ? (
          <>
            {creating ? (
              <NewFile
                root={worktree}
                onDone={(created) => {
                  setCreating(false);
                  if (!created) return;
                  setRefreshKey((key) => key + 1);
                  open(worktree, created);
                }}
              />
            ) : null}
            <FileTree
              root={worktree}
              showIgnored={showIgnored}
              refreshKey={refreshKey}
              activePath={active && active.root === worktree ? active.path : null}
              onOpen={(path) => open(worktree, path)}
            />
          </>
        ) : (
          <p className="tree-note">Select a worktree to browse its files.</p>
        )}
      </aside>

      <section className="editor-main" aria-label="Editor">
        {tabs.length > 0 ? (
          <div className="editor-tabs">
            <button
              type="button"
              className="icon-button editor-back"
              onClick={() => setPane("files")}
            >
              <ChevronLeft size={16} aria-hidden="true" />
              <span className="sr-only">Back to files</span>
            </button>
            <div className="editor-tablist" role="tablist" aria-label="Open files">
              {tabs.map((tab) => {
                const label = tabLabel(tab, worktree);
                return (
                  <div
                    key={tab.id}
                    className={tab.id === activeId ? "editor-tab active" : "editor-tab"}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tab.id === activeId}
                      aria-label={isDirty(tab) ? `${label}, unsaved changes` : label}
                      title={`${tab.root}/${tab.path}`}
                      onClick={() => activate(tab.id)}
                    >
                      {tab.name}
                      {isForeign(tab, worktree) ? (
                        <span className="editor-tab-root">{rootName(tab.root)}</span>
                      ) : null}
                      {isDirty(tab) ? (
                        <span className="editor-dirty" aria-hidden="true">
                          ●
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className="icon-button editor-tab-close"
                      onClick={() => close(tab.id)}
                    >
                      <X size={12} aria-hidden="true" />
                      <span className="sr-only">Close {label}</span>
                    </button>
                  </div>
                );
              })}
            </div>
            <span className="editor-status" role="status">
              {active?.saving ? "Saving…" : ""}
            </span>
          </div>
        ) : null}

        {active ? <NoticeBar tab={active} /> : null}

        {tabs.length === 0 ? (
          <p className="editor-message">
            {worktree
              ? "Choose a file on the left to open it."
              : "No file open. Select a worktree, then choose a file."}
          </p>
        ) : null}

        {/* Every open file stays mounted so it keeps its cursor, scroll and undo history. */}
        {tabs.map((tab) => (
          <div
            key={tab.id}
            className="editor-doc"
            role="tabpanel"
            aria-label={
              isForeign(tab, worktree) ? `${tab.path} in ${rootName(tab.root)}` : tab.path
            }
            hidden={tab.id !== activeId}
          >
            <Document tab={tab} />
          </div>
        ))}
      </section>
    </div>
  );
}
