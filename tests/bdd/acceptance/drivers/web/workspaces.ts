import type { VerbContext } from "@sageox/attest";
import {
  click,
  clickText,
  fill,
  functionKey,
  gone,
  open,
  press,
  q,
  read,
  see,
  shortcut,
} from "./page.js";
import { connected, openRepository, rowAt, WORKSPACE_ROW, WORKSPACES, WORKTREE_ROW } from "./shell.js";

// Workspaces of several worktrees in the sidebar (docs/features/worktrees.md,
// "Workspaces: groups of worktrees"). A row's own buttons (add, close)
// show while the pointer or the keyboard is on the row, so each step selects
// the row first, as a person on a touch screen does.

/** One workspace as the sidebar draws it. */
interface Drawn {
  name: string;
  /** Its current worktree's path: what its row is found by. */
  path: string;
  selected: boolean;
  /** The worktrees listed under it, in order; none while it has just one. */
  worktrees: { branch: string; path: string }[];
}

const DRAWN = `(list) => {
  const reachable = (row) => !row.closest('[inert], [aria-hidden="true"]');
  const name = (row) => (row.querySelector(".sb-branch")?.textContent ?? "").trim();
  const path = (row) => (row.getAttribute("title") ?? "").split("\\n")[0];
  return {
    all: Array.from(list.querySelectorAll(${JSON.stringify(WORKSPACE_ROW)})).filter(reachable).map((row) => ({
      name: name(row),
      path: path(row),
      selected: row.getAttribute("aria-current") === "true",
      worktrees: Array.from(
        row.closest("li").querySelectorAll(${JSON.stringify(WORKTREE_ROW)}),
      ).filter(reachable).map((nested) => ({ branch: name(nested), path: path(nested) })),
    })),
  };
}`;

async function drawn(ctx: VerbContext, label: string, done: string): Promise<Drawn[]> {
  const found = await read<{ all: Drawn[] }>(ctx, WORKSPACES, DRAWN, label, {
    done,
    waitMs: 15_000,
  });
  return found?.all ?? [];
}

async function workspace(ctx: VerbContext, name: string): Promise<Drawn> {
  const all = await drawn(
    ctx,
    `Find the workspace ${name} in the sidebar`,
    `(value) => value.all.some((each) => each.name === ${JSON.stringify(name)})`,
  );
  const found = all.find((each) => each.name === name);
  if (!found) {
    throw new Error(
      `The sidebar lists no workspace ${name}; it lists: ${all.map((each) => each.name).join(", ") || "nothing"}.`,
    );
  }
  return found;
}

/** Clicks a workspace's row, which also brings its buttons up. */
async function pick(ctx: VerbContext, name: string): Promise<Drawn> {
  const found = await workspace(ctx, name);
  await click(ctx, rowAt(found.path), `Select the workspace ${name}`);
  return found;
}

export const verbs = {
  async add(
    ctx: VerbContext,
    body: { workspace: string; branch: string },
  ): Promise<{ added: boolean }> {
    await pick(ctx, body.workspace);
    const button = `${WORKSPACES} button[aria-label=${q(`Add a worktree to ${body.workspace}`)}]`;
    await click(ctx, button, `Add a worktree to ${body.workspace}`);
    const field = `${WORKSPACES} input[aria-label=${q(`New worktree in ${body.workspace}`)}]`;
    await see(ctx, field, "A field for the branch opens");
    await fill(ctx, field, body.branch, "Type the branch's name");
    await press(ctx, "Enter", "Create the worktree");
    await gone(ctx, field, "The field closes once the worktree is there");
    return { added: true };
  },

  async move(
    ctx: VerbContext,
    body: { branch: string; workspace: string },
  ): Promise<{ moved: boolean }> {
    const all = await drawn(
      ctx,
      `Find the worktree ${body.branch} under its workspace`,
      `(value) => value.all.some((each) => each.worktrees.some((one) => one.branch === ${JSON.stringify(body.branch)}))`,
    );
    const found = all
      .flatMap((each) => each.worktrees)
      .find((worktree) => worktree.branch === body.branch);
    if (!found) throw new Error(`The sidebar lists no worktree ${body.branch} under a workspace.`);
    // In the sidebar a branch is moved by dragging it, which the executor
    // cannot do: the command palette has the same move for the branch that
    // is current in the selected workspace.
    await click(ctx, rowAt(found.path, WORKTREE_ROW), `Select the worktree ${body.branch}`);
    await shortcut(ctx, "k", "Open the command palette");
    const palette = '[role="dialog"][aria-label="Command palette"]';
    const title = `Move ${body.branch} to workspace: ${body.workspace}`;
    await fill(ctx, `${palette} [role="combobox"]`, title, "Look for the move");
    await clickText(
      ctx,
      { within: palette, candidates: '[role="option"]', text: title },
      `Move it to ${body.workspace}`,
    );
    return { moved: true };
  },

  async rename(
    ctx: VerbContext,
    body: { workspace: string; name: string },
  ): Promise<{ renamed: boolean }> {
    await pick(ctx, body.workspace);
    await functionKey(ctx, "F2", "Rename the workspace");
    const field = `${WORKSPACES} input[aria-label=${q(`Name for workspace ${body.workspace}`)}]`;
    await see(ctx, field, "Its name becomes a field");
    await fill(ctx, field, body.name, "Type the new name");
    await press(ctx, "Enter", "Keep the name");
    await gone(ctx, field, "The field closes");
    return { renamed: true };
  },

  async close(
    ctx: VerbContext,
    body: { workspace: string },
  ): Promise<{ named: boolean; closed: boolean; question: string }> {
    const found = await pick(ctx, body.workspace);
    const button = `${WORKSPACES} button[aria-label=${q(`Close workspace ${body.workspace}`)}]`;
    await click(ctx, button, `Close the workspace ${body.workspace}`);
    const dialog = '[role="alertdialog"]';
    const asked = await read<{ text: string }>(
      ctx,
      dialog,
      `(dialog) => ({ text: dialog.closest("[inert]") ? "" : (dialog.textContent ?? "") })`,
      "Read what Workspace asks",
      { done: '(value) => value.text !== ""' },
    );
    const question = asked?.text ?? "";
    await clickText(
      ctx,
      { within: dialog, candidates: "button", text: "Close and delete folders" },
      "Agree",
    );
    return {
      named:
        found.worktrees.length > 1 && found.worktrees.every((each) => question.includes(each.path)),
      closed: true,
      question,
    };
  },

  /** Whether exactly `first` and `second` are listed under the workspace. */
  async holds(
    ctx: VerbContext,
    body: { workspace: string; first: string; second: string },
  ): Promise<{ holds: boolean; worktrees: string[] }> {
    const wanted = JSON.stringify([body.first, body.second].sort());
    const all = await drawn(
      ctx,
      `Read the worktrees under ${body.workspace}`,
      `(value) => value.all.some((each) => each.name === ${JSON.stringify(body.workspace)} &&
        JSON.stringify(each.worktrees.map((one) => one.branch).sort()) === ${JSON.stringify(wanted)})`,
    );
    const worktrees =
      all.find((each) => each.name === body.workspace)?.worktrees.map((each) => each.branch) ?? [];
    return { holds: JSON.stringify([...worktrees].sort()) === wanted, worktrees };
  },

  /** Whether the workspace is there with nothing listed under it. */
  async alone(
    ctx: VerbContext,
    body: { workspace: string },
  ): Promise<{ listed: boolean; alone: boolean }> {
    const all = await drawn(
      ctx,
      `Read the worktrees under ${body.workspace}`,
      `(value) => value.all.some((each) => each.name === ${JSON.stringify(body.workspace)} && each.worktrees.length === 0)`,
    );
    const found = all.find((each) => each.name === body.workspace);
    return { listed: !!found, alone: found?.worktrees.length === 0 };
  },

  async afterReload(ctx: VerbContext, body: { workspace: string }): Promise<{ listed: boolean }> {
    await open(ctx, "Reload Workspace");
    await connected(ctx, "Workspace reaches the daemon again");
    const all = await drawn(
      ctx,
      `Look for the workspace ${body.workspace}`,
      `(value) => value.all.some((each) => each.name === ${JSON.stringify(body.workspace)})`,
    );
    return { listed: all.some((each) => each.name === body.workspace) };
  },

  /** Whether `workspace` is the only one `repo` has left, and is selected. */
  async only(
    ctx: VerbContext,
    body: { repo: string; workspace: string },
  ): Promise<{ only: boolean; selected: boolean; workspaces: string[] }> {
    await openRepository(ctx, body.repo);
    const all = await drawn(
      ctx,
      "Read the workspaces in the sidebar",
      "(value) => value.all.length === 1 && value.all[0].selected",
    );
    const [first] = all;
    return {
      only: all.length === 1 && first?.name === body.workspace,
      selected: first?.selected === true,
      workspaces: all.map((each) => each.name),
    };
  },
};

export const verbsMeta = {
  add: { title: "Add a worktree to a workspace" },
  move: { title: "Move a worktree to another workspace" },
  rename: { title: "Rename a workspace" },
  close: { title: "Close a workspace and delete its folders" },
  holds: { title: "Read the worktrees a workspace holds" },
  alone: { title: "Check that a workspace has one worktree" },
  afterReload: { title: "Reload Workspace and look for a workspace" },
  only: { title: "Check that one workspace is left" },
};
