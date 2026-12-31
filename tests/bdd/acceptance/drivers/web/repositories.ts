import type { VerbContext } from "@sageox/attest";
import { click, clickText, fill, press, read, see } from "./page.js";
import { openRepository, REPO_MENU, repositoryOpen, SHELL, SWITCHER } from "./shell.js";

/** The repositories the switcher lists, by name. Opens it, and leaves it open. */
async function listed(ctx: VerbContext): Promise<string[]> {
  await click(ctx, SWITCHER, "Open the repository switcher");
  await see(ctx, REPO_MENU, "The switcher opens");
  const project = `(menu) => ({
    names: Array.from(menu.querySelectorAll('[role="menuitemradio"] .tb-repo-name')).map((name) =>
      (name.textContent ?? "").trim(),
    ),
  })`;
  const found = await read<{ names: string[] }>(
    ctx,
    REPO_MENU,
    project,
    "Read the open repositories",
    { done: "(value) => value.names.length > 0" },
  );
  return found?.names ?? [];
}

export const verbs = {
  /** Closes a repository from the switcher. It has to be the open one, as for a person. */
  async close(ctx: VerbContext, body: { repo: string }): Promise<{ closed: boolean; now: string }> {
    await openRepository(ctx, body.repo);
    await click(ctx, SWITCHER, "Open the repository switcher");
    await clickText(
      ctx,
      { within: REPO_MENU, candidates: '[role="menuitem"]', text: "Close repository" },
      `Close ${body.repo}`,
    );
    const project = `(shell) => {
      const switcher = shell.querySelector('button[aria-label="Switch repository"]');
      const reachable = switcher && !switcher.closest('[inert], [aria-hidden="true"]');
      return { name: reachable ? (switcher.textContent ?? "").trim() : "" };
    }`;
    const now = await read<{ name: string }>(ctx, SHELL, project, "Read the open repository", {
      done: `(value) => value.name !== ${JSON.stringify(body.repo)}`,
    });
    return { closed: !!now && now.name !== body.repo, now: now?.name ?? "" };
  },

  /** Opens a closed repository by typing its name, not its path, in the switcher. */
  async reopen(
    ctx: VerbContext,
    body: { repo: string },
  ): Promise<{ listedBefore: boolean; opened: boolean }> {
    const before = await listed(ctx);
    const field = `${REPO_MENU} input[aria-label="Path of the repository to open"]`;
    await fill(ctx, field, body.repo, "Type the repository's name");
    await clickText(
      ctx,
      {
        within: `${REPO_MENU} form`,
        candidates: '[role="menuitem"]',
        text: `/${body.repo}`,
        endsWith: true,
      },
      `Open ${body.repo}`,
    );
    await repositoryOpen(ctx, body.repo);
    return { listedBefore: before.includes(body.repo), opened: true };
  },

  /** Whether the switcher lists `repo`, and whether it still lists `closed`. */
  async listed(
    ctx: VerbContext,
    body: { repo: string; closed: string },
  ): Promise<{ open: boolean; closed: boolean; names: string[] }> {
    const names = await listed(ctx);
    await press(ctx, "Escape", "Close the switcher");
    return { open: names.includes(body.repo), closed: names.includes(body.closed), names };
  },
};

export const verbsMeta = {
  close: { title: "Close a repository" },
  reopen: { title: "Open a closed repository by its name" },
  listed: { title: "Read the open repositories in the switcher" },
};
