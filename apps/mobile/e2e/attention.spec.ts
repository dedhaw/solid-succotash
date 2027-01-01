import type { Locator, Page } from "@playwright/test";
import { expect, type Phone, test } from "./fixtures";

const bell = (page: Page) => page.getByRole("button", { name: /^Needs your attention/ });
/** The row of one request, in the bell's list or on the start screen. */
const row = (page: Page, title: string) =>
  page.locator(".at-item:not([inert])").filter({ hasText: title }).filter({ visible: true });

/** A second repository the daemon knows, next to the one that is open. */
async function another(phone: Phone) {
  const repo = phone.daemon.makeRepo();
  await phone.daemon.api("/api/worktrees/repos", { method: "POST", body: { path: repo.path } });
  return repo;
}

/** What the daemon says this chat's last message is. */
const lastWords = (phone: Phone, id: string) => async () =>
  JSON.stringify(await phone.daemon.api(`/api/agents/chats/${id}`));

async function overlap(one: Locator, other: Locator): Promise<boolean> {
  const [a, b] = await Promise.all([one.boundingBox(), other.boundingBox()]);
  if (!a || !b) throw new Error("not on screen");
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** The daemon is the worker's: what one test leaves waiting would count in the next. */
test.afterEach(async ({ daemon }) => {
  const chats = await daemon.api<{ id: string }[]>("/api/agents/chats");
  for (const { id } of chats) {
    await daemon.api(`/api/agents/chats/${id}/stop`, { method: "POST" }).catch(() => {});
    await daemon.api(`/api/agents/chats/${id}`, { method: "DELETE" });
  }
});

test("the bell allows and denies what agents in another repository ask", async ({ phone }) => {
  const { page } = phone;
  await phone.openRepo();
  const other = await another(phone);
  const first = await phone.chat(other, "please run npm run build");
  await expect(bell(page)).toHaveAccessibleName("Needs your attention: 1");
  const second = await phone.chat(other, "please run npm run lint");
  await expect(bell(page)).toHaveAccessibleName("Needs your attention: 2");

  await bell(page).tap();
  await expect(page.getByText("2 tasks")).toBeVisible();
  await expect(row(page, "npm run build")).toContainText(other.name);
  await row(page, "npm run build").getByRole("button", { name: "Allow" }).tap();
  await expect(bell(page)).toHaveAccessibleName(/^Needs your attention: 1\b/);
  await row(page, "npm run lint").getByRole("button", { name: "Deny" }).tap();
  await expect(bell(page)).toHaveAccessibleName(/^Needs your attention(, \d finished)?$/);

  await expect.poll(lastWords(phone, first.id)).toContain("Ran: npm run build");
  await expect.poll(lastWords(phone, second.id)).toContain("Did not run it");
});

test("a row of the bell opens the agent in its own repository", async ({ phone }) => {
  const { page } = phone;
  await phone.openRepo();
  const other = await another(phone);
  await phone.chat(other, "please run npm run build");
  await expect(bell(page)).toHaveAccessibleName("Needs your attention: 1");
  await bell(page).tap();
  await row(page, "npm run build").getByRole("button").first().tap();

  await expect(page.getByRole("button", { name: "Switch repository" })).toContainText(other.name);
  await expect(page.getByText("2 tasks").or(page.getByText("1 task"))).toBeHidden();
  await page
    .getByRole("button", { name: /^Allow/ })
    .filter({ visible: true })
    .first()
    .tap();
  await expect(page.getByText("Ran: npm run build")).toBeVisible();
});

test("from Settings, the bell leads to the agent and Settings closes", async ({ phone }) => {
  const { page } = phone;
  await phone.openRepo();
  const other = await another(phone);
  await phone.chat(other, "please run npm run build");
  await page.getByRole("button", { name: "Sidebar" }).tap();
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  await bell(page).tap();
  await row(page, "npm run build").getByRole("button").first().tap();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Switch repository" })).toContainText(other.name);
});

test("a command too long to show whole cannot be allowed unread", async ({ phone }) => {
  const { page } = phone;
  const repo = await phone.openRepo();
  await phone.chat(repo, "please run the long script");
  await expect(bell(page)).toHaveAccessibleName("Needs your attention: 1");
  await bell(page).tap();
  const request = row(page, "please run the long script");
  await expect(request.getByText("There is more to it.")).toBeVisible();
  await expect(request.getByRole("button", { name: "Allow" })).toHaveCount(0);
  await request.getByRole("button", { name: "Go to workspace", exact: true }).last().tap();
  await expect(page.getByRole("button", { name: "Show all of it" })).toBeVisible();
});

test("a list of requests longer than the screen scrolls to its last button", async ({ phone }) => {
  const { page } = phone;
  const repo = await phone.openRepo();
  for (const job of ["one", "two", "three", "four", "five", "six"]) {
    await phone.chat(repo, `please run npm run ${job}`);
  }
  await expect(bell(page)).toHaveAccessibleName("Needs your attention: 6");
  await bell(page).tap();
  const last = page.locator(".at-pop .at-item").last();
  await last.getByRole("button", { name: "Deny" }).tap();
  await expect(bell(page)).toHaveAccessibleName(/^Needs your attention: 5\b/);
});

test("the start screen allows, denies and opens", async ({ phone }) => {
  const { page } = phone;
  const repo = await another(phone);
  const first = await phone.chat(repo, "please run npm run build");
  const second = await phone.chat(repo, "please run npm run lint");
  await phone.chat(repo, "please ask which kettle");
  await page.goto("/");

  await row(page, "npm run build").getByRole("button", { name: "Allow" }).tap();
  await expect.poll(lastWords(phone, first.id)).toContain("Ran: npm run build");
  await row(page, "npm run lint").getByRole("button", { name: "Deny" }).tap();
  await expect.poll(lastWords(phone, second.id)).toContain("Did not run it");
  await expect(page.getByRole("heading", { name: "Finished" })).toBeVisible();

  // A question is answered in the chat.
  await row(page, "which kettle").getByRole("button").first().tap();
  await expect(page.getByRole("button", { name: "Switch repository" })).toContainText(repo.name);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
});

test("a repository's path is there to read whole on the start screen", async ({ phone }) => {
  const { page } = phone;
  const repo = await another(phone);
  await page.goto("/");
  const path = page.getByText(repo.path, { exact: true });
  await expect(path).toBeVisible();
  expect(await path.evaluate((one) => one.scrollWidth - one.clientWidth)).toBeLessThanOrEqual(0);
});

test("a notification leaves the message box and Send free", async ({ phone }) => {
  const { page, daemon } = phone;
  await phone.openRepo();
  const message = page.getByRole("textbox", { name: "Message" });
  await message.fill("half a thought");
  await daemon.api("/api/notify/test", { method: "POST" });
  const toast = page.getByRole("status").filter({ hasText: "Test notification" });
  await expect(toast).toBeVisible();
  expect(await overlap(toast, page.locator(".ag-foot"))).toBe(false);
  expect(await overlap(toast, page.locator(".tb-bar"))).toBe(false);
  // The field keeps what was typed, and the notification goes at a tap.
  await expect(message).toHaveValue("half a thought");
  await toast.getByRole("button", { name: "Dismiss" }).tap();
  await expect(toast).toBeHidden();
});

test("a notification does not lie over Allow on the start screen or in the bell", async ({
  phone,
}) => {
  const { page, daemon } = phone;
  const repo = await another(phone);
  await phone.chat(repo, "please run npm run build");
  const toast = page.getByRole("status").filter({ hasText: "Test notification" });
  const allow = row(page, "npm run build").getByRole("button", { name: "Allow" });

  await page.goto("/");
  await expect(allow).toBeVisible();
  await expect(page.getByRole("status").first()).toHaveText("Connected");
  await daemon.api("/api/notify/test", { method: "POST" });
  await expect(toast).toBeVisible();
  expect(await overlap(toast, allow)).toBe(false);
  await toast.getByRole("button", { name: "Dismiss" }).tap();

  await page.getByText(repo.name, { exact: true }).tap();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  await bell(page).tap();
  await expect(allow).toBeVisible();
  await daemon.api("/api/notify/test", { method: "POST" });
  await expect(toast).toBeVisible();
  expect(await overlap(toast, allow)).toBe(false);
});
