import type { VerbContext } from "@sageox/attest";
import { click, gone, open, q, see, textContaining, typeKeys } from "./page.js";
import { showMainTab } from "./shell.js";
import { selectWorktree } from "./worktrees.js";

// The Editor tab (apps/desktop/src/features/editor): the file tree on the
// left, CodeMirror on the right.

const DOC = ".editor-doc:not([hidden])";
/** CodeMirror's editable area. It is a contenteditable, so typing is key presses. */
const TEXT = `${DOC} .cm-content`;

async function openFile(ctx: VerbContext, file: string): Promise<void> {
  await showMainTab(ctx, "Editor");
  await click(ctx, `.tree .tree-file[title=${q(file)}]`, `Open ${file} from the file tree`);
  await see(ctx, TEXT, `${file} opens in the editor`);
}

export const verbs = {
  /**
   * Opens a file of the selected worktree, types `text` into it and saves.
   * The editor saves with Cmd/Ctrl+S, which the browser executor cannot
   * press, so this takes the other route the app offers: close the tab and
   * answer "Save and close".
   */
  async addTextAndSave(
    ctx: VerbContext,
    body: { file: string; text: string },
  ): Promise<{ saved: boolean }> {
    await openFile(ctx, body.file);
    await click(ctx, TEXT, "Click into the file");
    await typeKeys(ctx, body.text, "Type the text");
    await see(ctx, ".editor-tab.active .editor-dirty", "The tab shows unsaved changes");
    await click(ctx, ".editor-tab.active .editor-tab-close", "Close the file");
    await click(ctx, ".editor-notice .editor-button.primary", "Choose Save and close");
    // The tab closes only after the daemon accepted the save.
    await gone(ctx, ".editor-tab", "The file's tab closes");
    return { saved: true };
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
    await see(ctx, ".topbar .status.status-online", "Workspace reaches the daemon again");
    await selectWorktree(ctx, body.repo, body.branch);
    await openFile(ctx, body.file);
    const content = await textContaining(ctx, TEXT, body.text, `Read ${body.file} in the editor`);
    return { shown: content.includes(body.text), content };
  },
};

export const verbsMeta = {
  addTextAndSave: { title: "Type into a file and save it" },
  showsAfterReload: { title: "Reload Workspace and read the file again" },
};
