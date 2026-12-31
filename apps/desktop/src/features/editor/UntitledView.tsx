/**
 * An editor tab with no file yet: the worktree's files beside an empty
 * buffer called "Untitled". The buffer is plain text until what is typed or
 * pasted reads as a language (`detect.ts`); saving asks for a path, writes
 * the file, and the tab becomes that file's tab.
 */
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import { formatShortcut, isComposing } from "../../app/commands";
import { confirm } from "../../app/overlays";
import { findTab } from "../../app/workspace/model";
import { findTabAnywhere, useWorkspace } from "../../app/workspace/store";
import { DaemonError } from "../../lib/daemon";
import type { TabViewProps } from "../tabs";
import { createEntry, writeFile } from "./api";
import { CodeEditor } from "./CodeEditor";
import { detectLanguage } from "./detect";
import { FileTree } from "./FileTree";
import { useTabRoot } from "./home";
import { languageLabel } from "./language";
import { fileRef, openFile } from "./open";
import { tabId as docIdOf, useEditor } from "./store";
import {
  askSave,
  cancelSave,
  dropUntitled,
  editUntitled,
  suggestedName,
  untitledText,
  useUntitled,
} from "./untitled";

/** How long typing pauses before the language is guessed again. */
const DETECT_MS = 250;
/** Narrower than this, the pane shows the buffer alone. */
const TREE_MIN_WIDTH = 520;

export const SAVE_AS_SHORTCUT = "Mod+Shift+S";

/** A path as typed, made relative to the worktree. */
function cleanPath(typed: string): string {
  return typed.trim().replace(/^\.?\/+/, "");
}

/**
 * Writes an untitled tab's text to `path` in `root` and points the tab at the
 * file. Resolves to an error to show, or null when it is done or was called off.
 */
export async function saveUntitled(
  tabId: string,
  root: string,
  typed: string,
): Promise<string | null> {
  const path = cleanPath(typed);
  if (!path) return null;
  if (path.endsWith("/")) return "Name a file, not a folder.";
  let content = untitledText(tabId);
  try {
    // An empty buffer over a file that is there still has to empty it.
    let replacing = false;
    try {
      // Makes any missing folders, which a plain write does not.
      await createEntry(root, path, "file");
    } catch (failure) {
      if (!(failure instanceof DaemonError && /already exists$/.test(failure.message))) {
        throw failure;
      }
      const replace = await confirm({
        title: `Replace ${path.split("/").pop()}?`,
        body: `${path} is already there. Saving here replaces what it holds.`,
        confirmLabel: "Replace",
        danger: true,
      });
      if (!replace) return null;
      replacing = true;
    }
    if (content || replacing) await writeFile(root, path, content);
    // The buffer takes typing all the while, and is dropped below: what came
    // since goes into the file too. A tab closed meanwhile has no text to ask.
    const open = () => findTabAnywhere(useWorkspace.getState(), (tab) => tab.id === tabId);
    while (untitledText(tabId) !== content && open()) {
      content = untitledText(tabId);
      await writeFile(root, path, content);
    }
  } catch (failure) {
    return failure instanceof Error ? failure.message : String(failure);
  }

  const workspace = useWorkspace.getState();
  const ref = fileRef(root, path);
  // Wherever the tab is by now: another workspace may have been selected
  // while the file was being written, and the tab is then in a parked stage.
  const mine = findTabAnywhere(workspace, (tab) => tab.id === tabId);
  const parked = mine && mine.ws !== null && mine.ws !== workspace.workspaceId;
  const stage = (parked && mine.ws !== null ? workspace.parked[mine.ws] : undefined) ?? workspace;
  const other = findTab(stage, (tab) => tab.ref === ref && tab.id !== tabId);
  dropUntitled(tabId);
  workspace.setTabDirty(tabId, false);
  if (other) {
    // The file replaced is open already: go there, and let it pick the new text up.
    if (stage === workspace) workspace.activateTab(other.pane.id, other.tab.id);
    void useEditor.getState().revalidate(docIdOf(root, path));
    if (mine) useWorkspace.getState().closeTab(mine.pane.id, tabId, true);
  } else {
    workspace.updateTab(tabId, { ref });
  }
  return null;
}

/** The header's path field while a save is being asked about. */
function SaveField({
  suggestion,
  busy,
  onSave,
}: {
  suggestion: string;
  busy: boolean;
  onSave: (path: string) => void;
}) {
  const [path, setPath] = useState(suggestion);
  const input = useRef<HTMLInputElement>(null);

  // The name is selected, the extension is not: typing replaces "untitled".
  useEffect(() => {
    const field = input.current;
    if (!field) return;
    field.focus({ preventScroll: true });
    const dot = field.value.lastIndexOf(".");
    field.setSelectionRange(0, dot > 0 ? dot : field.value.length);
  }, []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!busy) onSave(path);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || isComposing(event)) return;
    event.preventDefault();
    event.stopPropagation();
    cancelSave();
  };

  return (
    <form className="ed-saveas" onSubmit={submit}>
      <input
        ref={input}
        className="ed-new-input ws-mono"
        aria-label="Save as"
        value={path}
        placeholder="folder/name.ext"
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        onChange={(event) => setPath(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <button type="submit" className="ed-btn ed-primary" disabled={busy || !cleanPath(path)}>
        Save
      </button>
      <button type="button" className="ed-btn ed-quiet" onClick={cancelSave}>
        Cancel
      </button>
    </form>
  );
}

export function UntitledView({ tab, paneId, visible, focused }: TabViewProps) {
  const worktree = useTabRoot(tab);
  const text = useUntitled((state) => state.texts[tab.id] ?? "");
  const asking = useUntitled((state) => state.asking === tab.id);
  const [language, setLanguage] = useState(() => detectLanguage(text));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const element = useRef<HTMLDivElement>(null);
  // What the editor starts with; after that it holds the text itself.
  const [initial] = useState(text);

  useEffect(() => {
    const timer = setTimeout(() => setLanguage(detectLanguage(text)), DETECT_MS);
    return () => clearTimeout(timer);
  }, [text]);

  // What the tab is called in lists (the sidebar) until it is saved as a file.
  useEffect(() => {
    useWorkspace.getState().updateTab(tab.id, { title: "Untitled", sub: undefined });
  }, [tab.id]);

  // The strip's unsaved dot (docs/ui-shell.md).
  const dirty = text !== "";
  useEffect(() => {
    useWorkspace.getState().setTabDirty(tab.id, dirty);
  }, [tab.id, dirty]);

  // Nothing is asked of a tab that is closing, or of one that is not in front.
  useEffect(() => {
    if (asking && !visible) cancelSave();
  }, [asking, visible]);
  useEffect(
    () => () => {
      if (useUntitled.getState().asking === tab.id) cancelSave();
    },
    [tab.id],
  );
  useEffect(() => {
    if (!asking) setError(null);
  }, [asking]);

  // Files come and go while the tab is away: list them again on the way back.
  const first = useRef(true);
  useEffect(() => {
    if (!visible) return;
    if (first.current) first.current = false;
    else setRefresh((count) => count + 1);
  }, [visible]);

  useEffect(() => {
    const box = element.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setNarrow(box.clientWidth < TREE_MIN_WIDTH));
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  const save = async (path: string) => {
    if (!worktree) return;
    setBusy(true);
    setError(null);
    const failure = await saveUntitled(tab.id, worktree, path);
    setBusy(false);
    setError(failure);
  };

  return (
    <div className="ed-root ed-untitled" ref={element} data-narrow={narrow}>
      <div className="ed-head">
        {asking && worktree ? (
          <SaveField suggestion={suggestedName(language)} busy={busy} onSave={save} />
        ) : (
          <>
            <div className="ed-crumbs">
              <span className="ed-file">Untitled</span>
            </div>
            {worktree ? (
              <button
                type="button"
                className="ed-btn ed-quiet"
                title={`Save as… (${formatShortcut(SAVE_AS_SHORTCUT)})`}
                onClick={() => askSave(tab.id)}
              >
                Save as…
              </button>
            ) : null}
          </>
        )}
        <span className="ed-lang ws-mono">{language ? languageLabel(language) : "Plain text"}</span>
      </div>
      {error ? (
        <p className="ed-new-error ed-saveas-error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="ed-split">
        {worktree && !narrow ? (
          <div className="ed-tree">
            <FileTree
              root={worktree}
              showIgnored={false}
              refreshKey={refresh}
              activePath={null}
              onOpen={(path) => openFile(worktree, path, paneId)}
            />
          </div>
        ) : null}
        <div className="ed-body">
          <CodeEditor
            path="Untitled"
            language={language}
            initialValue={initial}
            visible={visible}
            takeFocus={focused && !asking}
            onChange={(value) => editUntitled(tab.id, value)}
          />
        </div>
      </div>
    </div>
  );
}
