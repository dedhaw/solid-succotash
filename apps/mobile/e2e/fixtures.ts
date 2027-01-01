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

declare global {
  interface Window {
    typed?: string[];
  }
}

/**
 * Text put in the message box right after the screen changed was gone, about
 * once in 700 times, and nobody could say where it went. A test that fails has
 * this attached: whether the page was given the text, and what the app kept.
 */
function recordTyping(): void {
  const typed: string[] = [];
  window.typed = typed;
  const note = (what: string) => typed.push(`${performance.now().toFixed(1)} ${what}`);
  for (const type of ["focusin", "focusout", "input"])
    document.addEventListener(
      type,
      ({ target }) => {
        if (target instanceof HTMLTextAreaElement)
          note(`${type} ${target.className} ${JSON.stringify(target.value)}`);
      },
      true,
    );
  const { setItem, removeItem } = Storage.prototype;
  Storage.prototype.setItem = function (key, value) {
    if (key === "agents.drafts") note(`kept ${value}`);
    setItem.call(this, key, value);
  };
  Storage.prototype.removeItem = function (key) {
    if (key === "agents.drafts") note("kept nothing");
    removeItem.call(this, key);
  };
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
    await page.addInitScript(recordTyping);
    await use(phone);
    const info = test.info();
    if (info.status === info.expectedStatus) return;
    const typed = await page.evaluate(() => window.typed?.join("\n")).catch(() => undefined);
    if (typed) await info.attach("typing", { body: typed, contentType: "text/plain" });
  },
});
