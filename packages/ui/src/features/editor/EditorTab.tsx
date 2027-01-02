/**
 * The editor tab: one tab is one file. The header names the file and says
 * whether it is saved; the body is the code. The file tree is not here: it is
 * the Environment tray's Files tab. A tab with no file yet is `UntitledView`;
 * one whose `ref` names a worktree to review is `ReviewView`. After `design/prototype/js/editor.js`.
 */

import { useEffect, useRef, useState } from "react";
import { CodeIcon, PlayIcon } from "../../app/icons/ws";
import { confirm } from "../../app/overlays";
import { everyTab, findTabAnywhere, showTab, useWorkspace } from "../../app/workspace/store";
import { LanguageServerChip, useLanguageServer } from "../lsp";
import type { TabLabelProps, TabViewProps } from "../tabs";
import { fileDiff } from "./api";
import { CodeEditor } from "./CodeEditor";
import { useTabRoot } from "./home";
import { languageLabel, languageName } from "./language";
import { isMarkdown, MarkdownEditor } from "./markdown/MarkdownEditor";
import { type LineMark, marksFromDiff } from "./marks";
import { fileRef, parseFileRef, parseReviewRef } from "./open";
import { ReviewTabLabel, ReviewView } from "./ReviewView";
import { canRun, runFile } from "./run";
import { type Tab as Doc, isDirty, rootName, sameRoot, tabId, useEditor } from "./store";
import { UntitledView } from "./UntitledView";
import { dropUntitled, untitledText } from "./untitled";
import "./editor.css";
import { Loader } from "../../app/ui/Loader";

/** How long "Updated from disk" shows before the header settles. */
const UPDATED_MS = 2200;
/** How often a visible file with unsaved edits is compared with the one on disk. */
const DISK_CHECK_MS = 4000;
/** The header's word fades out, changes, and fades back in. */
const WORD_SWAP_MS = 130;
/** Sent to a file's view when a save was refused because of an open conflict. */
const NUDGE_EVENT = "editor:nudge";

type Status = "saved" | "edited" | "saving" | "conflict" | "updated";

const WORDS: Record<Status, string> = {
  saved: "Saved",
  edited: "Edited",
  saving: "Saving…",
  conflict: "Not saved",
  updated: "Updated from disk",
};

const findDoc = (id: string) => useEditor.getState().tabs.find((doc) => doc.id === id);

/** The open document of an editor tab, if its file has been opened. */
function useDoc(ref: string | undefined): Doc | undefined {
  const file = parseFileRef(ref);
  const id = file ? tabId(file.root, file.path) : null;
  return useEditor((state) => (id ? state.tabs.find((doc) => doc.id === id) : undefined));
}

/**
 * Saves a document. While the file is known to have changed on disk the save
 * is refused until the banner is answered; the banner shakes instead.
 */
export function saveDoc(id: string): Promise<boolean> {
  const doc = findDoc(id);
  if (doc?.notice?.kind === "conflict") {
    window.dispatchEvent(new CustomEvent(NUDGE_EVENT, { detail: id }));
    return Promise.resolve(false);
  }
  return useEditor.getState().save(id);
}

/**
 * Runs the file of a document as it is in the editor: unsaved text is saved
 * first, and nothing is run when that is refused.
 */
export async function runDoc(id: string): Promise<boolean> {
  const doc = findDoc(id);
  if (!doc || doc.gone || doc.status !== "ready") return false;
  if (isDirty(doc) && !(await saveDoc(id))) return false;
  return runFile(doc.root, doc.path);
}

/**
 * The close guard of the editor kind (docs/ui-shell.md): a file with unsaved
 * changes, or an untitled tab with text in it, asks before its tab closes.
 */
export function guardClose(tab: { id: string; ref?: string }, paneId: string): boolean {
  const file = parseFileRef(tab.ref);
  const doc = file && findDoc(tabId(file.root, file.path));
  const untitled = !file && untitledText(tab.id) !== "";
  if (!untitled && (!doc || !isDirty(doc))) return true;
  // The tab may be in the stage of a workspace that is not the selected one.
  if (!showTab(tab.id)) useWorkspace.getState().activateTab(paneId, tab.id);
  void confirm({
    title: `Close ${doc ? doc.name : "Untitled"}?`,
    body: doc ? "It has unsaved changes." : "Its text has not been saved to a file.",
    confirmLabel: "Discard",
    danger: true,
  }).then((discard) => {
    if (!discard) return;
    if (doc) useEditor.getState().close(doc.id, true);
    else dropUntitled(tab.id);
    // The tab may have moved to another pane while the question was open.
    const workspace = useWorkspace.getState();
    const hit = findTabAnywhere(workspace, (candidate) => candidate.id === tab.id);
    if (hit) workspace.closeTab(hit.pane.id, tab.id, true);
  });
  return false;
}

/** The header's status word, cross-faded when it changes. */
function StatusWord({ status }: { status: Status }) {
  const [shown, setShown] = useState(status);
  useEffect(() => {
    if (shown === status) return;
    const timer = setTimeout(() => setShown(status), WORD_SWAP_MS);
    return () => clearTimeout(timer);
  }, [status, shown]);
  return (
    <span
      className="ed-status"
      role="status"
      data-state={shown}
      style={{ opacity: shown === status ? 1 : 0 }}
    >
      {WORDS[shown]}
    </span>
  );
}

type BannerKind = "conflict" | "error" | "gone";

function bannerOf(doc: Doc): BannerKind | null {
  if (doc.gone) return "gone";
  if (doc.notice?.kind === "conflict") return "conflict";
  return doc.notice ? "error" : null;
}

/** The strip under the header: the file changed on disk, a save failed, or it can no longer be saved. */
function Banner({ doc, onDiscard }: { doc: Doc; onDiscard: () => void }) {
  const kind = bannerOf(doc);
  // What it said stays while it folds away.
  const [last, setLast] = useState<{ kind: BannerKind; message: string } | null>(null);
  const [copied, setCopied] = useState<"yes" | "failed" | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const message = doc.notice?.message ?? "";

  useEffect(() => {
    if (kind) setLast({ kind, message });
  }, [kind, message]);

  useEffect(() => {
    const nudge = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== doc.id) return;
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      if (reduced || !strip.current?.animate) return;
      strip.current.animate(
        [
          { transform: "translateX(0)" },
          { transform: "translateX(-4px)" },
          { transform: "translateX(4px)" },
          { transform: "translateX(0)" },
        ],
        { duration: 240, easing: "ease-in-out" },
      );
    };
    window.addEventListener(NUDGE_EVENT, nudge);
    return () => window.removeEventListener(NUDGE_EVENT, nudge);
  }, [doc.id]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(doc.content);
      setCopied("yes");
    } catch {
      // No clipboard access (an insecure page, or permission refused).
      setCopied("failed");
    }
  };

  const { save, reload, dismissNotice } = useEditor.getState();
  const shown = kind ? { kind, message } : last;
  let text = "";
  if (shown?.kind === "conflict") text = "This file changed on disk while you were editing.";
  else if (shown?.kind === "error") text = shown.message;
  else if (shown?.kind === "gone") {
    text =
      doc.gone === "daemon"
        ? `${doc.name} was opened on another daemon, so it can’t be saved from here.`
        : `The worktree ${rootName(doc.root)} no longer exists, so ${doc.name} can’t be saved.`;
    if (copied === "yes") text += " Copied.";
    if (copied === "failed") text += " Copying was not allowed; select the text and copy it.";
  }

  return (
    <div className="ed-banner-wrap" data-open={kind !== null} inert={kind === null}>
      <div className="ed-banner-clip">
        <div
          className="ed-banner"
          data-kind={shown?.kind}
          role={kind ? "alert" : undefined}
          ref={strip}
        >
          <span>{text}</span>
          <div className="ed-banner-btns">
            {shown?.kind === "conflict" ? (
              <>
                <button type="button" className="ed-btn" onClick={() => save(doc.id, true)}>
                  Overwrite
                </button>
                <button type="button" className="ed-btn ed-primary" onClick={() => reload(doc.id)}>
                  Reload from disk
                </button>
              </>
            ) : null}
            {shown?.kind === "error" ? (
              <button type="button" className="ed-btn" onClick={() => dismissNotice(doc.id)}>
                Dismiss
              </button>
            ) : null}
            {shown?.kind === "gone" ? (
              <>
                <button type="button" className="ed-btn" onClick={onDiscard}>
                  Discard changes
                </button>
                <button type="button" className="ed-btn ed-primary" onClick={copy}>
                  Copy text
                </button>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Lines that differ from the last commit, refetched whenever the file on disk changes. */
function useMarks(doc: Doc | undefined): Map<number, LineMark> | null {
  const [marks, setMarks] = useState<Map<number, LineMark> | null>(null);
  const ready = doc?.status === "ready" && !doc.gone;
  const root = doc?.root;
  const path = doc?.path;
  const modifiedMs = doc?.modifiedMs;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `modifiedMs` is the signal that the file on disk is another version.
  useEffect(() => {
    if (!ready || !root || !path) return;
    let stale = false;
    fileDiff(root, path)
      .then((answer) => {
        if (!stale) setMarks(answer.binary ? null : marksFromDiff(answer.diff));
      })
      .catch(() => {
        // Not a worktree, or the daemon is away: no marks.
        if (!stale) setMarks(null);
      });
    return () => {
      stale = true;
    };
  }, [ready, root, path, modifiedMs]);
  return marks;
}

function FileView({
  tab,
  paneId,
  visible,
  focused,
  root,
  path,
}: TabViewProps & { root: string; path: string }) {
  const id = tabId(root, path);
  const doc = useEditor((state) => state.tabs.find((candidate) => candidate.id === id));
  const worktree = useTabRoot(tab);
  const element = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);

  // The document lives in the editor store for as long as this tab does.
  useEffect(() => {
    useEditor.getState().open(root, path);
    return () => {
      const left = findDoc(id);
      // Unsaved text is kept (the tab went with its repository, not by choice);
      // so is a document another tab still shows.
      const ref = fileRef(root, path);
      // In any workspace's stage: a tab that is hidden with its workspace is still open.
      const shared = everyTab(useWorkspace.getState()).some((other) => other.ref === ref);
      if (left && !isDirty(left) && !shared) useEditor.getState().close(id, true);
    };
  }, [id, root, path]);

  // The store closed the document under the tab (its worktree is gone and
  // nothing was unsaved): the tab goes too.
  const seen = useRef(false);
  useEffect(() => {
    if (doc) seen.current = true;
    else if (seen.current) useWorkspace.getState().closeTab(paneId, tab.id, true);
  }, [doc, paneId, tab.id]);

  // Agents change files behind the editor's back. Coming back to the tab or
  // the window picks the change up, unless there are local edits.
  const first = useRef(true);
  useEffect(() => {
    if (!visible) return;
    const catchUp = () => {
      useEditor.getState().revalidate(id);
    };
    if (first.current) first.current = false;
    else catchUp();
    window.addEventListener("focus", catchUp);
    return () => window.removeEventListener("focus", catchUp);
  }, [visible, id]);

  // The strip's unsaved dot (docs/ui-shell.md). Set from the view, which is
  // there for as long as the tab is; its label is not when the tab is alone.
  const dirty = doc ? isDirty(doc) : false;
  useEffect(() => {
    useWorkspace.getState().setTabDirty(tab.id, dirty);
  }, [tab.id, dirty]);

  // With unsaved edits on screen, a change on disk is worth knowing about
  // before saving: look now and then while the tab shows.
  useEffect(() => {
    if (!visible || !dirty) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") useEditor.getState().revalidate(id);
    }, DISK_CHECK_MS);
    return () => clearInterval(timer);
  }, [visible, dirty, id]);

  const refreshed = doc?.refreshed ?? 0;
  const [updated, setUpdated] = useState(false);
  const lastRefresh = useRef(refreshed);
  useEffect(() => {
    if (refreshed === lastRefresh.current) return;
    lastRefresh.current = refreshed;
    setUpdated(true);
    const timer = setTimeout(() => setUpdated(false), UPDATED_MS);
    return () => clearTimeout(timer);
  }, [refreshed]);

  useEffect(() => {
    const box = element.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setNarrow(box.clientWidth < 400));
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  const marks = useMarks(doc);
  // Not for a file that can no longer be saved: its folder may be gone.
  const support = useLanguageServer(root, path, doc?.status === "ready" && !doc.gone);

  const parts = path.split("/");
  const name = parts.pop() ?? path;
  const foreign = doc?.gone != null || !sameRoot(root, worktree);
  const language = languageName(path);

  // What the tab is called in lists (the sidebar): the file, and where it lives.
  const folder = foreign ? rootName(root) : parts[parts.length - 1];
  useEffect(() => {
    useWorkspace.getState().updateTab(tab.id, { title: name, sub: folder || undefined });
  }, [tab.id, name, folder]);

  let status: Status = "saved";
  if (doc?.saving) status = "saving";
  else if (doc?.notice?.kind === "conflict") status = "conflict";
  else if (doc && isDirty(doc)) status = "edited";
  else if (updated) status = "updated";

  const discard = () => {
    useEditor.getState().close(id, true);
    useWorkspace.getState().closeTab(paneId, tab.id, true);
  };

  const text = {
    docId: id,
    path,
    initialValue: doc?.content ?? "",
    revision: doc?.revision,
    value: doc?.content,
    marks,
    visible,
    takeFocus: focused,
    onChange: (value: string) => useEditor.getState().edit(id, value),
  };

  return (
    <div className="ed-root" ref={element} data-narrow={narrow}>
      <div className="ed-head">
        <div className="ed-crumbs" title={`${root}/${path}`}>
          {foreign || parts.length > 0 ? (
            <span className="ed-dirs">
              {foreign ? (
                <>
                  <span className="ed-dir ed-dir-root">{rootName(root)}</span>
                  <span className="ed-sep">/</span>
                </>
              ) : null}
              {parts.map((part, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: path segments never reorder.
                <span key={index} style={{ display: "contents" }}>
                  <span className="ed-dir">{part}</span>
                  <span className="ed-sep">/</span>
                </span>
              ))}
            </span>
          ) : null}
          <span className="ed-file">{name}</span>
        </div>
        {doc?.status === "ready" ? <StatusWord status={status} /> : null}
        {language ? <span className="ed-lang ws-mono">{languageLabel(language)}</span> : null}
        {doc?.status === "ready" && !doc.gone ? (
          <LanguageServerChip root={root} path={path} />
        ) : null}
        {doc?.status === "ready" && !doc.gone && canRun(path) ? (
          <button
            type="button"
            className="ed-run"
            aria-label={`Run ${name}`}
            title="Run this file in a terminal"
            onClick={() => void runDoc(id)}
          >
            <PlayIcon size={14} />
          </button>
        ) : null}
        {doc && dirty && !doc.gone ? (
          // Drawn on a phone or tablet only (editor.css): it may have no Cmd or Ctrl key.
          <button
            type="button"
            className="ed-btn ed-primary ed-save"
            aria-label={`Save ${name}`}
            disabled={doc.saving}
            onClick={() => void saveDoc(id)}
          >
            Save
          </button>
        ) : null}
      </div>

      {doc ? <Banner doc={doc} onDiscard={discard} /> : null}

      <div className="ed-body">
        {!doc || doc.status === "loading" ? (
          <Loader label={`Opening ${name}…`} fill />
        ) : doc.status === "error" ? (
          <div className="ed-note" role="alert">
            <strong>{name} can’t be opened here</strong>
            <span>{doc.error}</span>
            <button
              type="button"
              className="ed-btn ed-quiet"
              onClick={() => useEditor.getState().reload(id)}
            >
              Try again
            </button>
          </div>
        ) : isMarkdown(path) ? (
          <MarkdownEditor root={root} {...text} />
        ) : (
          <CodeEditor {...text} support={support} />
        )}
      </div>
    </div>
  );
}

export function EditorTabView(props: TabViewProps) {
  // A worktree's changes, not a file (`open.ts`).
  const review = parseReviewRef(props.tab.ref);
  if (review) return <ReviewView key={props.tab.ref} {...props} worktree={review} />;
  const file = parseFileRef(props.tab.ref);
  if (!file) return <UntitledView {...props} />;
  // Keyed: a tab shows one file for its whole life, but be safe if a ref changes.
  return <FileView key={props.tab.ref} {...props} root={file.root} path={file.path} />;
}

/** In the tab strip: what the tab shows, a file or a worktree's changes. */
export function EditorTabLabel(props: TabLabelProps) {
  const review = parseReviewRef(props.tab.ref);
  return review ? <ReviewTabLabel worktree={review} /> : <FileTabLabel {...props} />;
}

/** The file's name, where it lives if not in this worktree, and the unsaved mark. */
function FileTabLabel({ tab }: TabLabelProps) {
  const file = parseFileRef(tab.ref);
  const doc = useDoc(tab.ref);
  const worktree = useTabRoot(tab);
  const foreign = file !== null && (doc?.gone != null || !sameRoot(file.root, worktree));
  // A name the user typed wins over the file's.
  const name = tab.name ?? (file ? file.path.split("/").pop() || file.path : "Untitled");
  return (
    <>
      <span className="st-tab-icon">
        <CodeIcon size={13} />
      </span>
      <span className="st-tab-title ed-tab" title={file ? `${file.root}/${file.path}` : undefined}>
        {name}
        {file && foreign ? <span className="ed-tab-root">{rootName(file.root)}</span> : null}
      </span>
    </>
  );
}
