/**
 * "New workspace": a command-palette command, not a sidebar button (the
 * design keeps the sidebar to its three lists). It asks for a branch name in
 * a field where the palette was, creates a worktree for that branch, and
 * selects it; the new row then grows into the Workspaces list.
 */
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type Command, isComposing, useCommands } from "../../app/commands";
import { useCover } from "../../app/covers";
import { BranchIcon } from "../../app/icons/ws";
import { LoaderMark } from "../../app/ui/Loader";
import { selectWorktree, useWorkspace, workspaceOfPath } from "../../app/workspace/store";
import { refreshWorktrees } from "../../app/workspace/sync";
import { createWorktree } from "../worktrees/api";

/** Selects the workspace now, or as soon as the daemon's list has it. */
function selectWhenListed(path: string): void {
  const select = () => {
    if (!workspaceOfPath(path, useWorkspace.getState().workspaces)) return false;
    selectWorktree(path);
    return true;
  };
  if (select()) return;
  const stop = useWorkspace.subscribe(() => {
    if (select()) done();
  });
  const timer = setTimeout(() => stop(), 10_000);
  const done = () => {
    clearTimeout(timer);
    stop();
  };
}

export function NewWorkspace() {
  const repo = useWorkspace((state) => state.repo);
  const [open, setOpen] = useState(false);
  const available = repo !== null && !repo.provisional;

  const commands: Command[] = [
    {
      id: "workspace.new",
      title: "New workspace",
      group: "Workspace",
      keywords: ["worktree", "branch", "create", "add"],
      enabled: available,
      run: () => setOpen(true),
    },
  ];
  useCommands(commands);

  if (!open || !available) return null;
  return createPortal(
    <BranchPrompt key={repo.id} repoId={repo.id} onClose={() => setOpen(false)} />,
    document.body,
  );
}

function BranchPrompt({ repoId, onClose }: { repoId: string; onClose: () => void }) {
  const [branch, setBranch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const dialog = useRef<HTMLFormElement>(null);
  useCover("dialog", true, dialog);

  useEffect(() => input.current?.focus(), []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const name = branch.trim();
    if (!name || busy) return;
    setBusy(true);
    setError(null);
    try {
      const created = await createWorktree({ repo: repoId, branch: name });
      await refreshWorktrees();
      selectWhenListed(created.path);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setBusy(false);
    }
  };

  return (
    <div
      className="sb-new-scrim"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <form
        className="sb-new"
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label="New workspace"
        onSubmit={submit}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !isComposing(event)) {
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <div className="sb-new-row">
          <BranchIcon size={15} />
          <input
            ref={input}
            className="sb-new-input"
            value={branch}
            onChange={(event) => setBranch(event.target.value)}
            placeholder="Branch name"
            aria-label="Branch name"
            aria-describedby={error ? errorId : undefined}
            aria-invalid={error ? true : undefined}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
          <button type="submit" className="ws-btn ws-btn-primary" disabled={!branch.trim() || busy}>
            {busy ? <LoaderMark /> : null}
            {busy ? "Creating" : "Create"}
          </button>
        </div>
        {error ? (
          <p className="sb-new-error" id={errorId} role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </div>
  );
}
