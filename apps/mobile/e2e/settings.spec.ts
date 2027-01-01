import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const settings = (page: Page) => page.getByRole("dialog", { name: "Settings" });
const sections = (page: Page) => settings(page).getByRole("navigation").getByRole("button");

async function open(page: Page, section: string): Promise<void> {
  await page.getByRole("button", { name: "Sidebar" }).tap();
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  await sections(page).filter({ hasText: section }).tap();
  await expect(settings(page).getByRole("heading", { name: section, exact: true })).toBeVisible();
}

test("lists what a phone has, and closes", async ({ phone }) => {
  const { page } = phone;
  await phone.openRepo();
  await open(page, "Machines");
  // No windows, no keys to press, no Option key.
  await expect(sections(page)).toHaveText([
    "Machines",
    "Agent accounts",
    "Terminal agents",
    "Chats",
    "Worktrees",
    "Notifications",
    "Local models",
    "Relay",
    "Connection",
  ]);
  await page.getByRole("button", { name: "Close settings" }).tap();
  await expect(settings(page)).toBeHidden();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
});

test("Chats: a choice is kept, and deleting asks first", async ({ phone }) => {
  const { page } = phone;
  await phone.openRepo();
  await open(page, "Chats");
  const idle = settings(page).getByLabel("Shut down an agent that has been idle for");
  const unused = settings(page).getByLabel("Delete chats not used for");
  await idle.selectOption({ label: "1 hour" });
  await unused.selectOption({ label: "30 days" });
  const question = page.getByRole("alertdialog");
  await expect(question).toContainText("Delete chats not used for 30 days?");
  await question.getByRole("button", { name: "Cancel" }).tap();
  await expect(question).toBeHidden();
  await expect(unused).toHaveValue("0");

  // Only a daemon on a Mac can keep its machine awake, and the setting is only there then.
  const awake = settings(page).getByLabel("Keep the Mac awake while agents work");
  const state = settings(page).getByText(/the Mac (may sleep|is being kept awake)/);
  const mac = process.platform === "darwin";
  await expect(awake).toHaveCount(mac ? 1 : 0);
  if (mac) {
    await awake.tap();
    await expect(state).toBeVisible();
  }
  await page.reload();
  await open(page, "Chats");
  await expect(idle).toHaveValue("3600");
  if (mac) {
    await expect(awake).toBeChecked();
    await awake.tap();
    await expect(state).toBeHidden();
  }
});

test("Notifications: switches are kept, and a test arrives", async ({ phone }) => {
  const { page } = phone;
  await phone.openRepo();
  await open(page, "Notifications");
  const agents = settings(page).getByLabel("An agent finishes");
  await expect(agents).toBeChecked();
  // By its text, as a thumb does.
  await settings(page).getByText("An agent finishes").tap();
  await expect(agents).not.toBeChecked();
  await settings(page).getByLabel("A terminal command exits").selectOption("failures");
  await page.reload();
  await open(page, "Notifications");
  await expect(agents).not.toBeChecked();
  await expect(settings(page).getByLabel("A terminal command exits")).toHaveValue("failures");
  await agents.tap();
  await expect(agents).toBeChecked();

  await settings(page).getByRole("button", { name: "Send test notification" }).tap();
  await page.getByRole("button", { name: "Dismiss" }).tap();
  await expect(settings(page).getByRole("heading", { name: /^Recent/ })).toBeVisible();
  await expect(
    settings(page).getByRole("listitem").filter({ hasText: "Test notification" }).first(),
  ).toBeVisible();
  await settings(page).getByRole("button", { name: "Clear", exact: true }).tap();
  await expect(settings(page).getByText("Nothing yet.")).toBeVisible();
});

test("Worktrees: a repository is added, and a bad path is explained on screen", async ({
  phone,
}) => {
  const { page, daemon } = phone;
  await phone.openRepo();
  // More of them than fit on the screen.
  for (let count = 0; count < 5; count++) {
    const { path } = daemon.makeRepo();
    await daemon.api("/api/worktrees/repos", { method: "POST", body: { path } });
  }
  const added = daemon.makeRepo();
  await open(page, "Worktrees");
  const field = settings(page).getByRole("textbox", { name: "Repository path" });
  const add = settings(page).getByRole("button", { name: "Add", exact: true });
  await field.fill("/no/such/folder");
  await add.tap();
  const problem = settings(page).getByRole("alert");
  await expect(problem).toBeInViewport({ ratio: 1 });
  await field.fill(added.path);
  await add.tap();
  await expect(problem).toBeHidden();
  await expect(settings(page).getByText(added.name, { exact: true })).toBeVisible();
});

test("Worktrees: one is made and removed again", async ({ phone }) => {
  const { page } = phone;
  const repo = await phone.openRepo();
  await open(page, "Worktrees");
  await settings(page)
    .getByRole("button", { name: `New worktree in ${repo.name}` })
    .tap();
  await settings(page)
    .getByLabel("Branch", { exact: true })
    .fill("feat/a-rather-long-branch-name-for-a-phone");
  await settings(page).getByRole("button", { name: "Create" }).tap();
  const remove = settings(page).getByRole("button", { name: /^Remove .*a-rather-long-branch/ });
  // There without a mouse over the row.
  await expect(remove).toHaveCSS("opacity", "1");
  await remove.tap();
  // The question is inside its frame, not across it.
  const question = settings(page).getByRole("group", { name: /^Remove/ });
  const text = await question.locator("legend").evaluate((legend) => {
    const range = document.createRange();
    range.selectNodeContents(legend);
    return range.getBoundingClientRect().top;
  });
  const button = await question.getByRole("button").first().boundingBox();
  const frame = await question.boundingBox();
  expect(text).toBeGreaterThan((frame?.y ?? 0) + 4);
  expect(button?.y).toBeGreaterThan(text);
  await settings(page)
    .getByRole("group")
    .getByRole("button", { name: /^Remove/ })
    .tap();
  await expect(remove).toBeHidden();
});

test("Local models: a server is added and removed", async ({ phone }) => {
  const { page } = phone;
  await phone.openRepo();
  await open(page, "Local models");
  await settings(page).getByRole("button", { name: "Add a backend" }).tap();
  const name = "a speech server with a long name";
  await settings(page).getByLabel("Name", { exact: true }).fill(name);
  await settings(page).getByLabel("Kind").selectOption({ index: 1 });
  await settings(page).getByLabel("Base URL").fill("http://127.0.0.1:8000/v1");
  await settings(page).getByLabel("Model", { exact: true }).fill("small");
  await settings(page)
    .getByRole("button", { name: /^(Save|Add)/ })
    .tap();
  await expect(settings(page).getByRole("radio", { name })).toBeVisible();
  await page.reload();
  await open(page, "Local models");
  await settings(page)
    .getByRole("button", { name: /^Remove/ })
    .tap();
  await expect(settings(page).getByRole("radio", { name })).toBeHidden();
});

test("Relay: says why it cannot connect, and stops trying", async ({ phone }) => {
  const { page } = phone;
  await phone.openRepo();
  await open(page, "Relay");
  // Nothing listens on port 1.
  await settings(page).getByLabel("Relay URL").fill("http://127.0.0.1:1");
  await settings(page).getByLabel("Registration secret").fill("made-up");
  await settings(page).getByRole("button", { name: "Connect", exact: true }).tap();
  await expect(settings(page).getByText(/could not reach the relay/i)).toBeVisible();
  await settings(page).getByRole("button", { name: "Disconnect" }).tap();
  await expect(settings(page).getByText("Not connected")).toBeVisible();
});

test("Agent accounts: the models of an agent can be hidden and shown", async ({ phone }) => {
  const { page } = phone;
  await phone.openRepo();
  await open(page, "Agent accounts");
  const models = settings(page)
    .getByRole("button", { name: /^Models/ })
    .first();
  await models.tap();
  const first = settings(page).getByRole("checkbox").first();
  const was = await first.isChecked();
  await first.tap();
  await expect(first).toBeChecked({ checked: !was });
  await first.tap();
  await expect(first).toBeChecked({ checked: was });
});

test("Connection: a machine that does not answer leaves the phone where it was", async ({
  phone,
}) => {
  const { page } = phone;
  await phone.openRepo();
  await open(page, "Connection");
  await settings(page).getByRole("button", { name: "Change" }).tap();
  await settings(page).getByLabel("Address").fill("127.0.0.1:1");
  await settings(page).getByLabel("Token").fill("x");
  await settings(page).getByRole("button", { name: "Connect", exact: true }).tap();
  await expect(settings(page).getByRole("alert")).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("status").first()).toHaveText("Connected");
});
