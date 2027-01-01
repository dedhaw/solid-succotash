import { test as base, type Page } from "@playwright/test";
import { Daemon } from "./daemon";

export { expect } from "@playwright/test";

interface Repo {
  path: string;
  name: string;
}

/** The app on a phone that is paired with the test's daemon. */
export class Phone {
  constructor(
    readonly page: Page,
    readonly daemon: Daemon,
  ) {}

  /** What the app keeps about its machine, as after connecting once. */
  async pair(): Promise<void> {
    const record = JSON.stringify({ url: this.daemon.url, token: this.daemon.token });
    await this.page.addInitScript((value) => {
      if (!localStorage.getItem("workspace.daemon"))
        localStorage.setItem("workspace.daemon", value);
    }, record);
  }

  /** Makes a repository the daemon knows, and opens it. */
  async openRepo(): Promise<Repo> {
    const repo = this.daemon.makeRepo();
    await this.daemon.api("/api/worktrees/repos", { method: "POST", body: { path: repo.path } });
    await this.page.goto("/");
    await this.page.getByRole("button", { name: repo.name }).first().tap();
    return repo;
  }

  /** Starts a chat with the stand-in agent, as another device would. */
  chat(repo: Repo, prompt: string): Promise<{ id: string }> {
    return this.daemon.api("/api/agents/chats", {
      method: "POST",
      body: { provider: "claude", worktree: repo.path, prompt },
    });
  }
}

export const test = base.extend<{ phone: Phone; daemon: Daemon }>({
  // One for each test: what another left running would show on the start screen.
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixture's names from the pattern.
  daemon: async ({}, use) => {
    const daemon = await Daemon.start();
    await use(daemon);
    await daemon.remove();
  },
  phone: async ({ page, daemon }, use) => {
    const phone = new Phone(page, daemon);
    await phone.pair();
    await use(phone);
  },
});
