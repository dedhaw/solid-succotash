/**
 * The shell on a phone: the start screen, the drawer, workspaces and tabs, and
 * that only agents, terminals and changes are offered (docs/features/mobile.md).
 */
import type { Locator, Page } from "@playwright/test";
import type { Daemon } from "./daemon";
import { expect, type Phone, test } from "./fixtures";
import { Native } from "./native";

const sidebar = (page: Page) => page.getByRole("button", { name: "Sidebar", exact: true });
const inDrawer = (page: Page, section: string) => page.getByRole("region", { name: section });
const message = (page: Page) => page.getByRole("textbox", { name: "Message" });
/** The conversation in front: the drawer and the bell name the same agents. */
const chat = (page: Page) => page.getByRole("log", { name: "Chat" });
const tabs = (page: Page) => page.getByRole("tablist").getByRole("tab");

/** The drawer, open. */
async function openDrawer(page: Page): Promise<void> {
  await sidebar(page).tap();
  await expect(sidebar(page)).toHaveAttribute("aria-expanded", "true");
}

const drawerIsClosed = (page: Page) =>
  expect(sidebar(page)).toHaveAttribute("aria-expanded", "false");

/** A repository the daemon knows and the phone has not opened. */
async function knownRepo(daemon: Daemon) {
  const repo = daemon.makeRepo();
  await daemon.openOnComputer(repo.path);
  return repo;
}

/** An agent started on the computer, not on the phone. */
const startChat = (daemon: Daemon, worktree: string, prompt: string) =>
  daemon.api("/api/agents/chats", {
    method: "POST",
    body: { provider: "claude", worktree, prompt },
  });

/** Makes a workspace as a person does: "+" in the drawer, then a name. */
async function newWorkspace(page: Page, name: string): Promise<void> {
  await openDrawer(page);
  await page.getByRole("button", { name: "New workspace" }).tap();
  const field = page.getByRole("textbox", { name: "Workspace name" });
  await field.tap();
  await field.fill(name);
  await field.press("Enter");
  await expect(field).toHaveCount(0);
  await drawerIsClosed(page);
}

/** By its title: "feat/kettle" is listed as "Kettle". */
const workspaceRow = (page: Page, name: string) =>
  inDrawer(page, "Workspaces").getByRole("button", { name: new RegExp(`^${name}\\b`) });

async function bigEnough(control: Locator): Promise<void> {
  const box = await control.boundingBox();
  expect(Math.round(box?.width ?? 0), String(control)).toBeGreaterThanOrEqual(44);
  expect(Math.round(box?.height ?? 0), String(control)).toBeGreaterThanOrEqual(44);
}

const fits = (page: Page) =>
  expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
    .toBeLessThanOrEqual(0);

test.describe("the start screen", () => {
  test("with nothing open there says so, and lists what is opened there as it happens", async ({
    phone: { page, daemon },
  }) => {
    const repo = daemon.makeRepo();
    const known = daemon.makeRepo();
    // The daemon knows one that is closed again.
    await daemon.openOnComputer(known.path);
    await daemon.closeOnComputer(known.path);
    await page.goto("/");
    await expect(
      page.getByRole("heading", { name: "Nothing is open on danas-laptop" }),
    ).toBeVisible();
    await expect(page.getByText("⌘").filter({ visible: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: known.name })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /open a repository/i })).toHaveCount(0);
    await fits(page);

    await daemon.openOnComputer(repo.path);
    const row = page.getByRole("button", { name: repo.name });
    await bigEnough(row);
    await expect(page.getByRole("heading", { name: /^Nothing is open on / })).toHaveCount(0);
    await daemon.closeOnComputer(repo.path);
    await expect(row).toHaveCount(0);

    await daemon.openOnComputer(repo.path);
    await row.tap();
    await expect(page.getByRole("button", { name: "Switch repository" })).toHaveText(repo.name);
    await expect(message(page)).toBeVisible();
  });

  test("lists every repository of a computer no app has spoken for", async ({
    phone: { page, daemon },
  }) => {
    const repo = daemon.makeRepo();
    await daemon.api("/api/worktrees/repos", { method: "POST", body: { path: repo.path } });
    await page.goto("/");
    await expect(page.getByRole("button", { name: repo.name })).toBeVisible();
  });

  test("comes first again when the repository was closed while the phone was away", async ({
    phone,
  }) => {
    const { page, daemon } = phone;
    const other = await knownRepo(daemon);
    const repo = await phone.openRepo();
    await expect(message(page)).toBeVisible();
    await daemon.closeOnComputer(repo.path);
    // Not pulled away from someone who is in it.
    await expect(page.getByRole("button", { name: "Switch repository" })).toHaveText(repo.name);
    await page.reload();
    await expect(page.getByRole("button", { name: other.name })).toBeVisible();
    await expect(page.getByRole("button", { name: repo.name })).toHaveCount(0);
  });

  test("lists what needs a person, what works, what is done, then the repositories", async ({
    phone: { page, daemon },
  }) => {
    const other = await knownRepo(daemon);
    const repo = await knownRepo(daemon);
    await startChat(daemon, repo.path, "please run make tea");
    await startChat(daemon, repo.path, "wait for me");
    await startChat(daemon, repo.path, "say hello");
    await page.goto("/");

    const needs = page.getByRole("region", { name: "Needs your attention" });
    await expect(needs).toContainText("make tea");
    await expect(page.getByRole("region", { name: "Working" })).toContainText("wait for me");
    await expect(page.getByRole("region", { name: "Finished" })).toContainText("say hello");
    const known = page.getByRole("region", { name: "Open on danas-laptop" });
    await expect(known.getByRole("button")).toHaveCount(2);
    // Two folders of one name are told apart by the end of their paths.
    for (const { path } of [other, repo]) {
      const shown = known.getByText(path, { exact: true });
      expect(await shown.evaluate((text) => text.scrollWidth - text.clientWidth)).toBe(0);
    }
    await fits(page);

    await needs.getByRole("button", { name: /^Allow/ }).tap();
    await expect(needs).toHaveCount(0);
    await page.getByRole("region", { name: "Working" }).getByRole("button").first().tap();
    await expect(page.getByRole("button", { name: "Switch repository" })).toHaveText(repo.name);
    await expect(chat(page).getByText("wait for me")).toBeVisible();
  });
});

test.describe("what is offered", () => {
  test("agents, terminals and changes, in the drawer, the new-tab menu and the top bar", async ({
    phone,
  }) => {
    const { page } = phone;
    await phone.openRepo();
    await expect(page.getByRole("button", { name: "Environment" })).toHaveCount(0);

    await openDrawer(page);
    const headings = page.getByRole("navigation", { name: "Workspace" }).getByRole("heading");
    await expect(headings).toHaveText(["Workspaces", "Agents", "Terminals"]);
    await expect(page.getByText("⌘").filter({ visible: true })).toHaveCount(0);

    await page.getByRole("button", { name: "New terminal" }).tap();
    await drawerIsClosed(page);
    await page.getByRole("button", { name: "New tab" }).tap();
    await expect(page.getByRole("menuitem")).toHaveText(["Agent", "Terminal", "Changes"]);
    await page.getByRole("menuitem", { name: "Changes" }).tap();
    await openDrawer(page);
    await expect(headings).toHaveText(["Workspaces", "Agents", "Terminals", "Changes"]);
  });

  test("a tab of another kind from before stays, with its close button", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    // As a window that was wide when the tab was opened, or an older app.
    await page.setViewportSize({ width: 1100, height: 800 });
    await page.getByRole("button", { name: "New editor tab" }).tap();
    await page.locator(".cm-content").first().tap();
    await page.keyboard.type("half an idea");
    await page.setViewportSize({ width: 393, height: 659 });

    await expect(page.getByText("half an idea")).toBeVisible();
    await tabs(page).first().tap();
    await expect(message(page)).toBeVisible();
    await openDrawer(page);
    const editors = inDrawer(page, "Editor");
    await expect(editors.getByRole("button", { name: "New editor tab" })).toHaveCount(0);
    await editors.getByRole("listitem").getByRole("button").first().tap();
    await expect(page.getByText("half an idea")).toBeVisible();
  });

  test("a file an agent names is text, and a web address opens outside the app", async ({
    phone,
  }) => {
    const { page } = phone;
    await page.context().route("https://example.com/**", (route) => route.fulfill({ body: "ok" }));
    await phone.openRepo();
    await message(page).fill("look at `README.md` and https://example.com/tea");
    await page.getByRole("button", { name: "Send" }).tap();
    const link = page.getByRole("link", { name: "https://example.com/tea" });
    await expect(link).toBeVisible();
    await expect(chat(page).getByText("README.md").last()).toBeVisible();
    await expect(page.getByRole("button", { name: "README.md" })).toHaveCount(0);

    const opened = page.context().waitForEvent("page");
    await link.tap();
    await expect((await opened).getByText("ok")).toBeVisible();
    await expect(message(page)).toBeVisible();
    await openDrawer(page);
    await expect(inDrawer(page, "Browsers")).toHaveCount(0);
  });

  test("in the iPhone app a link opens in Safari", async ({ phone }) => {
    const { page } = phone;
    const native = new Native(page);
    await native.install();
    await phone.openRepo();
    await message(page).fill("see https://example.com/tea");
    await page.getByRole("button", { name: "Send" }).tap();
    await page.getByRole("link", { name: "https://example.com/tea" }).tap();
    await expect.poll(() => native.safari).toEqual(["https://example.com/tea"]);
    await expect(page.getByText(/^Link copied/)).toHaveCount(0);
  });

  test("where no page can be opened a link is copied", async ({ phone }) => {
    const { page } = phone;
    await page.addInitScript(() => {
      window.open = () => null;
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (text: string) => {
            document.title = text;
          },
        },
      });
    });
    await phone.openRepo();
    await message(page).fill("see https://example.com/tea");
    await page.getByRole("button", { name: "Send" }).tap();
    await page.getByRole("link", { name: "https://example.com/tea" }).tap();
    await expect(page.getByText(/^Link copied/)).toBeVisible();
    await expect(page).toHaveTitle("https://example.com/tea");
  });
});

test.describe("workspaces", () => {
  test("one is made, renamed and closed with taps", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await newWorkspace(page, "feat/kettle");

    await openDrawer(page);
    await expect(workspaceRow(page, "Kettle")).toHaveAttribute("aria-current", "true");
    const more = page.getByRole("button", { name: "More for Kettle" });
    await bigEnough(more);
    await more.tap();
    await page.getByRole("menuitem", { name: "Rename" }).tap();
    const name = page.getByRole("textbox", { name: "Name for workspace Kettle" });
    await name.fill("The kettle");
    await name.press("Enter");
    await expect(workspaceRow(page, "The kettle")).toBeVisible();

    await page.getByRole("button", { name: "More for The kettle" }).tap();
    await page.getByRole("menuitem", { name: "Close workspace" }).tap();
    await page.getByRole("button", { name: "Close and delete folder" }).tap();
    await expect(page.getByText(/^Deleted /)).toBeVisible();
    await drawerIsClosed(page);
    await openDrawer(page);
    await expect(workspaceRow(page, "The kettle")).toHaveCount(0);
    await expect(workspaceRow(page, "main")).toHaveAttribute("aria-current", "true");
  });

  test("the drawer stays for a new workspace's name, whichever one was selected", async ({
    phone,
  }) => {
    const { page } = phone;
    await phone.openRepo();
    await newWorkspace(page, "feat/one");
    await openDrawer(page);
    await page.getByRole("button", { name: "New workspace" }).tap();
    const field = page.getByRole("textbox", { name: "Workspace name" });
    await expect(field).toBeVisible();

    // Left unnamed, and named later from another workspace.
    await workspaceRow(page, "One").tap();
    await drawerIsClosed(page);
    await openDrawer(page);
    await field.tap();
    await field.fill("feat/two");
    await field.press("Enter");
    await expect(field).toHaveCount(0);
    await drawerIsClosed(page);
    await openDrawer(page);
    await expect(workspaceRow(page, "Two")).toHaveAttribute("aria-current", "true");
  });

  test("picking one closes the drawer, the selected one too, and brings its tabs", async ({
    phone,
  }) => {
    const { page } = phone;
    await phone.openRepo();
    await openDrawer(page);
    await page.getByRole("button", { name: "New terminal" }).tap();
    await expect(tabs(page)).toHaveCount(2);
    await newWorkspace(page, "feat/side");
    await expect(message(page)).toBeVisible();

    await openDrawer(page);
    await workspaceRow(page, "Side").tap();
    await drawerIsClosed(page);
    await openDrawer(page);
    await workspaceRow(page, "main").tap();
    await drawerIsClosed(page);
    await expect(tabs(page)).toHaveCount(2);
  });

  test("a second worktree is added to one and taken away again", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await newWorkspace(page, "feat/pair");
    await openDrawer(page);
    await page.getByRole("button", { name: "More for Pair" }).tap();
    await page.getByRole("menuitem", { name: "Add a worktree" }).tap();
    const field = page.getByRole("textbox", { name: "New worktree in Pair" });
    await field.fill("feat/pair-two");
    await field.press("Enter");
    await expect(field).toHaveCount(0);

    if ((await sidebar(page).getAttribute("aria-expanded")) === "false") await openDrawer(page);
    const remove = page.getByRole("button", { name: "Remove worktree feat/pair-two" });
    await bigEnough(remove);
    await remove.tap();
    await page.getByRole("button", { name: "Remove and delete folder" }).tap();
    await expect(page.getByText(/^Deleted /)).toBeVisible();
    await expect(remove).toHaveCount(0);
  });

  test("agents started on the computer are in the drawer, and open from there", async ({
    phone,
  }) => {
    const { page, daemon } = phone;
    const repo = await phone.openRepo();
    // The tab on the phone has an agent of its own.
    await message(page).fill("hello");
    await page.getByRole("button", { name: "Send" }).tap();
    await expect(chat(page).getByText("Noted: hello")).toBeVisible();
    await startChat(daemon, repo.path, "wait for me");
    await startChat(daemon, repo.path, "please run make tea");
    await openDrawer(page);
    const agents = inDrawer(page, "Agents");
    await expect(agents.getByRole("button", { name: /make tea.*needs you/ })).toBeVisible();
    await agents.getByRole("button", { name: /wait for me.*working/ }).tap();
    await drawerIsClosed(page);
    await expect(chat(page).getByText("wait for me")).toBeVisible();
    await openDrawer(page);
    await expect(agents.getByText("wait for me")).toHaveCount(1);
  });
});

test.describe("repositories", () => {
  test("the switcher lists those open on the computer, and leads back to the start screen", async ({
    phone,
  }) => {
    const { page, daemon } = phone;
    const other = await knownRepo(daemon);
    const repo = await phone.openRepo();
    const switcher = page.getByRole("button", { name: "Switch repository" });
    await switcher.tap();
    const menu = page.getByRole("menu", { name: "Repositories" });
    await expect(menu.getByRole("menuitemradio", { name: repo.name })).toBeChecked();
    await fits(page);
    await menu.getByRole("menuitemradio", { name: new RegExp(`^${other.name}\\b`) }).tap();
    await expect(switcher).toHaveText(other.name);

    await switcher.tap();
    await expect(menu.getByRole("textbox")).toHaveCount(0);
    await menu.getByRole("menuitem", { name: "All repositories" }).tap();
    await expect(switcher).toHaveCount(0);
    for (const each of [repo, other])
      await expect(
        page.getByRole("list", { name: "Repositories" }).getByRole("button", { name: each.name }),
      ).toBeVisible();
    // Nothing was closed on the computer.
    expect(await daemon.api("/api/worktrees/open")).toEqual({ paths: [repo.path, other.path] });
  });
});

test.describe("tabs", () => {
  async function manyTabs(phone: Phone): Promise<void> {
    const { page } = phone;
    await phone.openRepo();
    for (let count = 2; count <= 6; count++) {
      await openDrawer(page);
      await page.getByRole("button", { name: count < 4 ? "New terminal" : "New agent" }).tap();
      // Also when a tab of the same kind was in front already.
      await drawerIsClosed(page);
      await expect(tabs(page)).toHaveCount(count);
    }
  }

  test("more than fit are reached by a swipe or from the drawer, and closed", async ({ phone }) => {
    const { page } = phone;
    await manyTabs(phone);
    await expect(tabs(page).last()).toBeInViewport({ ratio: 0.9 });
    await expect(tabs(page).first()).not.toBeInViewport();
    await fits(page);

    // The first is the agent the workspace began with.
    await openDrawer(page);
    await inDrawer(page, "Agents").getByRole("listitem").first().getByRole("button").first().tap();
    await expect(tabs(page).first()).toBeInViewport({ ratio: 0.9 });
    await expect(tabs(page).first()).toHaveAttribute("aria-selected", "true");

    // Only the tab in front can be closed in the strip: never the wrong one.
    const close = page.getByRole("tablist").getByRole("button", { name: /^Close / });
    await expect(close).toHaveCount(1);
    await bigEnough(close);
    await close.tap();
    await expect(tabs(page)).toHaveCount(5);

    // Any other from its row in the drawer, which stays for the next.
    await openDrawer(page);
    const terminals = inDrawer(page, "Terminals").getByRole("button", { name: /^Close / });
    await expect(terminals).toHaveCount(2);
    await terminals.last().tap();
    await expect(terminals).toHaveCount(1);
    await expect(sidebar(page)).toHaveAttribute("aria-expanded", "true");
  });
});
