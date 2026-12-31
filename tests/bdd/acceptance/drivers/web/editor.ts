import type { VerbContext } from "@sageox/attest";
import { click, open, read, shortcut, textContaining, typeKeys } from "./page.js";
import { connected, openFileFromTree, selectWorktree } from "./shell.js";

// Editor tabs (apps/desktop/src/features/editor): one tab of the stage is one
// file, opened from the Files tab of the Environment tray.

/** The word in the editor's header that says where the file stands: Saved, Edited, Not saved... */
async function statusWord(ctx: VerbContext, view: string, wanted: string): Promise<string> {
  const found = await read<{ word: string }>(
    ctx,
    `${view} .ed-status`,
    '(status) => ({ word: (status.textContent ?? "").trim() })',
    `Wait for the editor to say "${wanted}"`,
    { done: `(value) => value.word === ${JSON.stringify(wanted)}` },
  );
  return found?.word ?? "";
}

/** Opens a file of the selected worktree and types `text` into it. Returns its view. */
export async function typeIntoFile(ctx: VerbContext, file: string, text: string): Promise<string> {
  const view = await openFileFromTree(ctx, file);
  await typeInView(ctx, view, text);
  return view;
}

/** Types `text` into the file an editor view shows, and sees that it counts as edited. */
export async function typeInView(ctx: VerbContext, view: string, text: string): Promise<void> {
  await click(ctx, `${view} .cm-content`, "Click into the file");
  await typeKeys(ctx, text, "Type the text");
  const word = await statusWord(ctx, view, "Edited");
  if (word !== "Edited") {
    throw new Error(`The editor does not show the file as edited; it says "${word}".`);
  }
}

export const verbs = {
  /**
   * Opens a file of the selected worktree, types `text` into it and saves.
   * Saving is Cmd/Ctrl+S: only a phone or tablet has a button for it
   * (./phone.ts), and `shortcut` is how the suite presses the keys.
   */
  async addTextAndSave(
    ctx: VerbContext,
    body: { file: string; text: string },
  ): Promise<{ saved: boolean; status: string }> {
    const view = await typeIntoFile(ctx, body.file, body.text);
    await shortcut(ctx, "s", "Save the file (Cmd/Ctrl+S)");
    // The header says "Saved" only after the daemon accepted the save.
    const status = await statusWord(ctx, view, "Saved");
    return { saved: status === "Saved", status };
  },

  /**
   * Reloads Workspace, which forgets everything the window held, opens the
   * file again and reports whether it contains `text`.
   */
  async showsAfterReload(
    ctx: VerbContext,
    body: { repo: string; branch: string; file: string; text: string },
  ): Promise<{ shown: boolean; content: string }> {
    await open(ctx, "Reload Workspace");
    await connected(ctx, "Workspace reaches the daemon again");
    await selectWorktree(ctx, body.repo, body.branch);
    const view = await openFileFromTree(ctx, body.file);
    const content = await textContaining(
      ctx,
      `${view} .cm-content`,
      body.text,
      `Read ${body.file} in the editor`,
    );
    return { shown: content.includes(body.text), content };
  },
};

export const verbsMeta = {
  addTextAndSave: { title: "Type into a file and save it" },
  showsAfterReload: { title: "Reload Workspace and read the file again" },
};
