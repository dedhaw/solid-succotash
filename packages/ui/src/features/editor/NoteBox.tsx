/** Comments on the review tab's diffs (`notes.ts`): one of them, and the bar that hands them to an agent. */
import { useEffect, useRef, useState } from "react";
import { AgentPick, PUT_FAILED, type PutFailed, useAgentPick } from "../agents/AgentPick";
import {
  cancelNote,
  editNote,
  handOver,
  linesLabel,
  type Note,
  removeNote,
  saveNote,
  takeFocus,
  typeNote,
  useNotes,
  written,
} from "./notes";

const NONE: Note[] = [];
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** The comment whose box had the focus last. */
let typedIn: number | null = null;

export function NoteBox({ worktree, note }: { worktree: string; note: Note }) {
  const label = linesLabel(note.lines);
  const input = useRef<HTMLTextAreaElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const open = note.typed !== null;
  // The focus is the person's: a box takes it when they opened or moved it, not when an
  // agent's change to the line draws it in another place. If they were typing in it then,
  // the focus fell on nothing, and it is given back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: again when it moves to other lines.
  useEffect(() => {
    const field = input.current;
    if (!open || !field) return;
    const asked = takeFocus(note.id);
    const dropped =
      typedIn === note.id &&
      (document.activeElement === null || document.activeElement === document.body);
    if (!asked && !dropped) return;
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
    // Under the last line of the page it would open out of sight.
    if (asked) box.current?.scrollIntoView?.({ block: "nearest" });
  }, [open, note.lines]);

  if (note.typed === null) {
    return (
      <div className="rv-note-box">
        <p className="rv-note-lines">{capital(label)}</p>
        <p className="rv-note-text">{note.text}</p>
        <div className="rv-note-acts">
          <button
            type="button"
            className="ed-btn"
            aria-label={`Edit the comment on ${label} of ${note.path}`}
            onClick={() => editNote(worktree, note)}
          >
            Edit
          </button>
          <button
            type="button"
            className="ed-btn"
            aria-label={`Delete the comment on ${label} of ${note.path}`}
            onClick={() => removeNote(worktree, note.id)}
          >
            Delete
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="rv-note-box" ref={box}>
      <p className="rv-note-lines">{capital(label)}</p>
      <textarea
        ref={input}
        rows={3}
        value={note.typed}
        aria-label={`Comment on ${label} of ${note.path}`}
        placeholder="What should change here?"
        onFocus={() => {
          typedIn = note.id;
        }}
        onChange={(event) => typeNote(worktree, note.id, event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            saveNote(worktree, note.id);
          } else if (event.key === "Escape") {
            event.stopPropagation();
            cancelNote(worktree, note.id);
          }
        }}
      />
      <div className="rv-note-acts">
        <button type="button" className="ed-btn" onClick={() => cancelNote(worktree, note.id)}>
          Cancel
        </button>
        <button
          type="button"
          className="ed-btn ed-quiet"
          title="⌘ Enter"
          disabled={note.typed.trim() === ""}
          onClick={() => saveNote(worktree, note.id)}
        >
          Save comment
        </button>
      </div>
    </div>
  );
}

/** Under the page while there are comments, or one is being written: how many, and which agent gets them. */
export function NotesBar({ worktree }: { worktree: string }) {
  // There from the moment a box opens, so the page does not move under what is typed.
  const any = useNotes((all) => (all[worktree] ?? NONE).length > 0);
  return any ? <Bar worktree={worktree} /> : null;
}

function Bar({ worktree }: { worktree: string }) {
  const pick = useAgentPick(worktree);
  const count = useNotes((all) => written(all[worktree] ?? NONE).length);
  const [failed, setFailed] = useState<PutFailed | null>(null);
  const add = () => {
    const result = handOver(worktree, pick.tabId);
    setFailed(result === "done" ? null : result);
  };
  return (
    <section className="rv-notes-bar" aria-label="Comments">
      <span className="rv-notes-count">{`${count} ${count === 1 ? "comment" : "comments"}`}</span>
      {failed ? (
        <span className="ag-pick-none" role="alert">
          {`${PUT_FAILED[failed]} The comments are still here.`}
        </span>
      ) : null}
      <AgentPick pick={pick} label="Agent for the comments" onPick={() => setFailed(null)} />
      <button
        type="button"
        className="ed-btn ed-primary"
        title="Puts them in the agent's text bar. You send the message there."
        disabled={pick.none || count === 0}
        onClick={add}
      >
        Add to message
      </button>
    </section>
  );
}
