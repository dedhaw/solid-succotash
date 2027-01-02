/** Reading, on a phone, what changed in a workspace. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { audit } from "./audit";
import { expect, test } from "./fixtures";

/** Once a tab that is opening has faded in. */
const readable = (page: Page) => expect.poll(() => audit(page)).toEqual([]);

test("what changed is one tap away, and kept current", async ({ phone }) => {
  const { page } = phone;
  const repo = await phone.openRepo();
  writeFileSync(join(repo.path, "greeting"), "greetings\nand welcome\n");
  const button = page.getByRole("button", { name: /^Review changes/ });
  await expect(button).toHaveAccessibleName("Review changes, 1 file", { timeout: 30_000 });
  const box = await button.boundingBox();
  expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(44);

  await button.tap();
  const file = page.getByRole("region", { name: "greeting" });
  await expect(file.getByText("and welcome")).toBeVisible();
  // To read, not to edit.
  await expect(page.getByRole("button", { name: /^Open file/ })).toHaveCount(0);
  await readable(page);

  writeFileSync(join(repo.path, "second"), "another one\n");
  await page.getByRole("button", { name: "Refresh" }).tap();
  await expect(page.getByRole("region", { name: "second" }).getByText("another one")).toBeVisible();
  await page.getByRole("button", { name: "Show changed files" }).tap();
  await page
    .getByRole("navigation", { name: "Changed files" })
    .getByRole("button", { name: /second/ })
    .tap();
  await expect(page.getByRole("region", { name: "second" })).toBeInViewport();
});

test("a line is commented on, and the comment goes to the agent", async ({ phone }) => {
  const { page } = phone;
  const repo = await phone.openRepo();
  writeFileSync(join(repo.path, "greeting"), "greetings\nand welcome\n");
  await page.getByRole("button", { name: /^Review changes/ }).tap();
  await page.locator(".rv-row.is-add .rv-num.is-new").tap();
  const field = page.getByRole("textbox", { name: /^Comment on line 2 of greeting/ });
  await expect(field).toBeVisible();
  await readable(page);
  await field.fill("Say it louder");
  await page.getByRole("button", { name: "Save comment" }).tap();
  await expect(page.getByText("Say it louder")).toBeVisible();
  await readable(page);
  await page.getByRole("button", { name: "Add to message" }).tap();
  await expect(page.getByRole("textbox", { name: "Message" })).toHaveValue(/Say it louder/);
});

test("with nothing changed it says so", async ({ phone }) => {
  const { page } = phone;
  await phone.openRepo();
  await page.getByRole("button", { name: "Review changes" }).tap();
  await expect(page.getByText(/^No uncommitted changes in /)).toBeVisible();
  await page.getByRole("button", { name: "Show the whole branch" }).tap();
  await readable(page);
});
