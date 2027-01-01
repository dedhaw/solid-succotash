import type { Page } from "@playwright/test";
import { audit, underEdges, withInsets } from "./audit";
import { expect, test } from "./fixtures";

const SIZES = {
  // Also what a larger iPhone has with Display Zoom on.
  "a small phone": { width: 320, height: 568 },
  "a large phone": { width: 430, height: 932 },
};
const SCHEMES = ["dark", "light"] as const;

const settings = (page: Page) => page.getByRole("dialog", { name: "Settings" });

async function openSettings(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Sidebar" }).tap();
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  await expect(settings(page)).toBeVisible();
}

/** Nothing moves any more: a control that slides in is not where it will be. */
async function still(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(async () => {
        // What the last tap moves has started moving by then.
        for (let frame = 0; frame < 3; frame++) await new Promise(requestAnimationFrame);
        return document
          .getAnimations()
          .filter(
            (one) =>
              one.playState === "running" &&
              one.effect?.getComputedTiming().iterations !== Number.POSITIVE_INFINITY,
          ).length;
      }),
    )
    .toBe(0);
}

for (const [size, portrait] of Object.entries(SIZES)) {
  for (const scheme of SCHEMES) {
    test.describe(`${size}, ${scheme}`, () => {
      test.beforeEach(async ({ page }, info) => {
        const turned = info.project.name.endsWith("landscape");
        await page.setViewportSize(
          turned ? { width: portrait.height, height: portrait.width } : portrait,
        );
        await page.emulateMedia({ colorScheme: scheme });
      });

      const check = async (page: Page, screen: string) => {
        await still(page);
        expect.soft(await audit(page), screen).toEqual([]);
      };

      test("connecting", async ({ page }) => {
        // A phone that knows no machine, and nothing at the usual address.
        await page.route("http://127.0.0.1:7433/**", (route) => route.abort());
        await page.goto("/");
        await expect(page.getByRole("dialog").first()).toBeVisible();
        await check(page, "connect");
      });

      test("the start screen, an agent, the sidebar and a terminal", async ({ phone }) => {
        const { page, daemon } = phone;
        const repo = daemon.makeRepo();
        await daemon.api("/api/worktrees/repos", { method: "POST", body: { path: repo.path } });
        await phone.chat(repo, "please run npm run build");
        await phone.chat(repo, "a message that is rather long for the narrow screen of a phone");
        await page.goto("/");
        await expect(
          page.getByRole("button", { name: "Allow", exact: true }).first(),
        ).toBeVisible();
        await check(page, "start");

        await page
          .getByRole("list", { name: "Repositories" })
          .getByText(repo.name, { exact: true })
          .tap();
        await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
        await check(page, "agent");

        await page.getByRole("button", { name: /^Needs your attention/ }).tap();
        await expect(
          page.getByRole("button", { name: "Allow", exact: true }).first(),
        ).toBeVisible();
        await check(page, "bell");
        await page.getByRole("button", { name: /^Needs your attention/ }).tap();

        await page.getByRole("button", { name: "Sidebar" }).tap();
        await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
        await check(page, "sidebar");
        await page.getByRole("button", { name: "New terminal" }).tap();
        await expect(page.locator(".xterm")).toBeVisible();
        await check(page, "terminal");
      });

      test("every section of Settings", async ({ phone }) => {
        test.slow();
        const { page } = phone;
        await phone.openRepo();
        await openSettings(page);
        const sections = settings(page).getByRole("navigation").getByRole("button");
        for (const title of await sections.allTextContents()) {
          await sections.filter({ hasText: title }).first().tap();
          await expect(settings(page).getByRole("heading").first()).toBeVisible();
          await check(page, title);
        }
      });
    });
  }
}

test("nothing to tap is under the island, a rounded side or the home indicator", async ({
  phone,
}, info) => {
  const { page, daemon } = phone;
  const insets = info.project.name.endsWith("landscape")
    ? { top: 0, right: 59, bottom: 21, left: 59 }
    : { top: 59, right: 0, bottom: 34, left: 0 };
  await withInsets(page, insets);
  const check = async (screen: string) => {
    await still(page);
    expect.soft(await underEdges(page, insets), screen).toEqual([]);
  };
  const repo = daemon.makeRepo();
  await daemon.api("/api/worktrees/repos", { method: "POST", body: { path: repo.path } });
  await phone.chat(repo, "please run npm run build");
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Allow", exact: true }).first()).toBeVisible();
  await expect(page.getByRole("status").first()).toHaveText("Connected");
  await daemon.api("/api/notify/test", { method: "POST" });
  await expect(page.getByRole("button", { name: "Dismiss" })).toBeVisible();
  await check("start, with a notification");
  await page.getByText(repo.name, { exact: true }).last().tap();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  await check("agent, with a notification");
  await page.getByRole("button", { name: /^Needs your attention/ }).tap();
  await check("bell");
  await page.getByRole("button", { name: /^Needs your attention/ }).tap();
  await page.getByRole("button", { name: "Sidebar" }).tap();
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  await check("sidebar");
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  await settings(page).getByRole("button", { name: "Chats" }).tap();
  await settings(page).getByLabel("Delete chats not used for").selectOption({ label: "30 days" });
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await check("question");
  await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).tap();
  await check("settings");
});

test("with reduced motion the sidebar and the bell's list are just there", async ({ phone }) => {
  const { page } = phone;
  await page.emulateMedia({ reducedMotion: "reduce" });
  await phone.openRepo();
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  const longest = () =>
    page.evaluate(() =>
      Math.max(
        0,
        ...document
          .getAnimations()
          .map((one) => Number(one.effect?.getComputedTiming().duration) || 0),
      ),
    );
  await page.getByRole("button", { name: /^Needs your attention/ }).tap();
  expect(await longest()).toBeLessThanOrEqual(1);
  await page.getByRole("button", { name: /^Needs your attention/ }).tap();
  await page.getByRole("button", { name: "Sidebar" }).tap();
  expect(await longest()).toBeLessThanOrEqual(1);
});
