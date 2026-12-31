import type { VerbContext } from "@sageox/attest";
import { typeInView } from "./editor.js";
import { click, clickText, q, read, see } from "./page.js";
import { openRepository, SHELL, tabView } from "./shell.js";

// Workspace on a phone: 390 wide, touch, no Cmd or Ctrl key. Robin has one
// (`browser.devices` in attest.server.ts). The page is one column there: the
// sidebar is a drawer, and the Environment tray drops down from its button in
// the top bar.

const TRAY_BUTTON = `${SHELL} button[aria-controls="env-tray"]`;
const TRAY = `${SHELL} aside[aria-label="Environment"]`;

/** Opens a file of the worktree on screen from the tray's Files tab. Returns its view. */
async function openFile(ctx: VerbContext, file: string): Promise<string> {
  await click(ctx, TRAY_BUTTON, "Drop the Environment tray down");
  await clickText(
    ctx,
    { within: `${TRAY} [role="tablist"]`, candidates: '[role="tab"]', text: "Files" },
    "Show the Files tab",
  );
  const entry = `${TRAY} nav[aria-label="Files"] button[title=${q(file)}]`;
  await see(ctx, entry, `${file} is in the file tree`);
  await click(ctx, entry, `Open ${file}`);
  const view = `${tabView("Editor")}:has(.ed-crumbs[title$=${q(`/${file}`)}])`;
  await see(ctx, `${view} .cm-content`, `${file} opens in the editor`);
  return view;
}

export const verbs = {
  /** Opens a repository on the phone. Fails unless the browser really is one. */
  async openRepository(ctx: VerbContext, body: { repo: string }): Promise<{ phone: boolean }> {
    const page = await read<{ phone: boolean }>(
      ctx,
      SHELL,
      `() => ({ phone: innerWidth < 500 && matchMedia("(hover: none) and (pointer: coarse)").matches })`,
      "See that this is a phone",
      { highlight: false },
    );
    await openRepository(ctx, body.repo);
    return { phone: page?.phone === true };
  },

  /** Opens a file, types into it and saves it with what is on the screen. */
  async editAndSave(
    ctx: VerbContext,
    body: { file: string; text: string },
  ): Promise<{ saved: boolean; status: string }> {
    const view = await openFile(ctx, body.file);
    await typeInView(ctx, view, body.text);
    await click(ctx, `${view} button[aria-label=${q(`Save ${body.file}`)}]`, "Tap Save");
    const found = await read<{ word: string }>(
      ctx,
      `${view} .ed-status`,
      '(status) => ({ word: (status.textContent ?? "").trim() })',
      "Wait for the editor to say it is saved",
      { done: '(value) => value.word === "Saved"' },
    );
    const status = found?.word ?? "";
    return { saved: status === "Saved", status };
  },
};

export const verbsMeta = {
  openRepository: { title: "Open a repository on the phone" },
  editAndSave: { title: "Type into a file on the phone and tap Save" },
};
