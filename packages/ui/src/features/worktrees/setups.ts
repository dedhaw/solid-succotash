/**
 * How the setup commands of the worktrees stand, as the daemon's last list
 * said (`Worktree.setup`), and what a person can do about one.
 */
import { create } from "zustand";
import { toast } from "../../app/overlays";
import { useShell } from "../../app/store";
import {
  baseName,
  describeWorktree,
  samePath,
  selectWorkspace,
  selectWorktree,
  useWorkspace,
} from "../../app/workspace/store";
import { focusTerminal } from "../terminal/terminals";
import {
  dismissSetup,
  type RepoWorktrees,
  runSetup,
  type WorktreeSetup,
  type WorktreeSetupChanged,
} from "./api";

/** By worktree path. */
export const useSetups = create<Record<string, WorktreeSetup>>(() => ({}));

/** Takes over what a list of every repository's worktrees says. */
export function noteSetups(list: RepoWorktrees[]): void {
  const next: Record<string, WorktreeSetup> = {};
  for (const { worktrees } of list) {
    for (const { path, setup } of worktrees) if (setup) next[path] = setup;
  }
  // The list is read often; only news may draw anything again.
  if (JSON.stringify(next) !== JSON.stringify(useSetups.getState())) {
    useSetups.setState(next, true);
  }
}

/** What to call a worktree: its branch, else its folder. */
export const setupName = (path: string): string => describeWorktree(path)?.branch ?? baseName(path);

function said(failure: unknown): string {
  if (!(failure instanceof Error) || !failure.message) return "Something went wrong.";
  return failure.message.replace(/^invalid request: /, "");
}

/** Runs it, again or for the first time. `approve`: the text the person was shown. */
export async function startSetup(path: string, approve?: string): Promise<void> {
  try {
    const setup = await runSetup(path, approve);
    useSetups.setState({ [path]: setup });
    if (approve !== undefined && setup.state === "waiting") {
      toast("The command changed meanwhile. Read it again before you run it.");
    } else if (setup.state === "waiting" && useShell.getState().settings !== null) {
      // The question is on the stage, which Settings covers.
      toast(`${setupName(path)} waits for its setup`, showing(path));
    }
  } catch (failure) {
    toast(`Could not run the setup of ${setupName(path)}: ${said(failure)}`);
  }
}

export async function forgetSetup(path: string): Promise<void> {
  try {
    await dismissSetup(path);
    const { [path]: _, ...rest } = useSetups.getState();
    useSetups.setState(rest, true);
  } catch (failure) {
    toast(`Could not dismiss that: ${said(failure)}`);
  }
}

/** Shows the terminal it runs in, in the workspace of its worktree. */
export async function showSetupOutput(path: string, setup: WorktreeSetup): Promise<void> {
  if (!setup.terminal_id) return;
  selectWorktree(path);
  await focusTerminal(setup.terminal_id);
}

const showing = (path: string) => ({
  action: {
    label: "Show",
    run: () => {
      useShell.getState().closeSettings();
      selectWorktree(path);
    },
  },
});

/** Says what needs a person in a workspace that is not on screen; the one that is shows it. */
export function announceSetup(changed: Partial<WorktreeSetupChanged> | null): void {
  const { path, setup } = changed ?? {};
  if (!path || !setup || (setup.state !== "waiting" && setup.state !== "failed")) return;
  const onScreen = selectWorkspace(useWorkspace.getState())?.worktrees ?? [];
  if (onScreen.some((worktree) => samePath(worktree.path, path))) return;
  const name = setupName(path);
  toast(
    setup.state === "failed" ? `Setup failed in ${name}` : `${name} waits for its setup`,
    showing(path),
  );
}
