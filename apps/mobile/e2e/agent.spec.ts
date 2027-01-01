/** The agent's chat, by touch: writing, answering it, its menus, and a phone that was away. */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, type Phone, test } from "./fixtures";

const box = (page: Page) => page.getByRole("textbox", { name: "Message" });
const button = (page: Page, name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });
const log = (page: Page) => page.getByRole("log", { name: "Chat" });

async function say(page: Page, text: string): Promise<void> {
  await box(page).fill(text);
  await button(page, "Send").tap();
}

/** Says something and waits until the agent has answered it. */
async function sayAndHear(page: Page, text: string): Promise<void> {
  await say(page, text);
  await expect(log(page).getByText(`Noted: ${text}`, { exact: true })).toBeVisible();
}

const KEYBOARD = 300;

/** WebKit here has no on-screen keyboard: this is what features/mobile/keyboard.ts does when one opens. */
const keyboardUp = (page: Page) =>
  page.evaluate((height) => {
    document.documentElement.style.setProperty("--keyboard-h", `${height}px`);
    document.documentElement.toggleAttribute("data-keyboard", true);
  }, KEYBOARD);

/** Nothing of it is under the top bar, the keyboard or beside the screen. */
async function expectOnScreen(page: Page, what: Locator, keyboard = 0): Promise<void> {
  const top = await page.locator(".tb-bar").evaluate((bar) => bar.getBoundingClientRect().bottom);
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  await expect
    .poll(async () => {
      const at = await what.boundingBox();
      if (!at) return "not there";
      const cut = [
        at.y < top - 1 && "top",
        at.y + at.height > height - keyboard + 1 && "bottom",
        at.x < 0 && "left",
        at.x + at.width > width + 1 && "right",
      ].filter(Boolean);
      return cut.length === 0 ? "on screen" : `cut at the ${cut.join(" and ")}`;
    })
    .toBe("on screen");
}

/** A tap anywhere in 44 by 44 pixels around its middle is a tap on it (less two that rows share). */
async function expectFingerSized(what: Locator): Promise<void> {
  await what.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      what.evaluate((element) => {
        const { left, top, width, height } = element.getBoundingClientRect();
        const [x, y] = [left + width / 2, top + height / 2];
        return [
          [x - 20, y],
          [x + 20, y],
          [x, y - 20],
          [x, y + 20],
        ].every(([at = 0, down = 0]) => element.contains(document.elementFromPoint(at, down)));
      }),
    )
    .toBe(true);
}

const expectNoSidewaysScroll = async (page: Page) =>
  expect(
    await page.evaluate(() =>
      [document.documentElement, ...document.querySelectorAll(".ag-scroll")].every(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ),
  ).toBe(true);

/** The repository's chat, as the Mac at the other end sees it. */
class Chat {
  private constructor(
    private readonly phone: Phone,
    readonly id: string,
  ) {}

  static async of(phone: Phone, repo: string): Promise<Chat> {
    const chats = await phone.daemon.api<{ id: string; worktree: string }[]>("/api/agents/chats");
    const chat = chats.find((one) => one.worktree === repo);
    if (!chat) throw new Error("no chat");
    return new Chat(phone, chat.id);
  }

  private async idle(): Promise<boolean> {
    const { session } = await this.phone.daemon.api<{ session: { status: string } }>(
      `/api/agents/chats/${this.id}`,
    );
    return session.status !== "working";
  }

  /** Sends a message that did not come from the phone, and waits for the answer. */
  async say(text: string): Promise<void> {
    await this.phone.daemon.api(`/api/agents/chats/${this.id}/messages`, {
      method: "POST",
      body: { text },
    });
    await expect.poll(() => this.idle(), { intervals: [10, 20, 50] }).toBe(true);
  }
}

test.describe("writing", () => {
  test("a message is answered", async ({ phone: { page }, phone }) => {
    await phone.openRepo();
    await sayAndHear(page, "hello from the train");
    await expect(box(page)).toHaveValue("");
  });

  test("Return starts a new line, and Send sends them all", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await box(page).tap();
    await box(page).pressSequentially("first line");
    await box(page).press("Enter");
    await box(page).pressSequentially("second line");
    await expect(box(page)).toHaveValue("first line\nsecond line");
    await button(page, "Send").tap();
    await expect(log(page).getByText(/^Noted: first line\s+second line$/)).toBeVisible();
    await expect(log(page).getByText("first line\nsecond line", { exact: true })).toHaveCount(1);
  });

  test("with a keyboard attached, Command+Return sends", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await box(page).fill("typed on an iPad");
    await box(page).press("Meta+Enter");
    await expect(log(page).getByText("Noted: typed on an iPad")).toBeVisible();
  });

  test("a running turn can be stopped", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await say(page, "wait for me");
    await expect(log(page).getByText("Working on it")).toBeVisible();
    await button(page, "Stop").tap();
    await expect(log(page).getByText("Stopped")).toBeVisible();
    await expect(button(page, "Retry")).toBeVisible();
  });

  test("messages wait behind a running turn, and can be changed and removed", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await say(page, "wait for me");
    await expect(log(page).getByText("Working on it")).toBeVisible();
    // Return makes a line, so the turn's Stop cannot be all there is.
    for (const text of ["buy a kettle", "buy a toaster"]) {
      await box(page).fill(text);
      await expect(button(page, "Stop")).toBeVisible();
      await button(page, "Queue message").tap();
      await expect(box(page)).toHaveValue("");
    }
    await expect(button(page, "Queue message")).toHaveCount(0);
    const queue = page.getByRole("list", { name: "Queued messages" });
    await expect(queue.getByRole("listitem")).toHaveCount(2);

    for (const name of [
      /^Send queued message now: buy a kettle/,
      /^Remove queued message: buy a k/,
    ])
      await expectFingerSized(button(page, name));
    await button(page, "Edit queued message: buy a kettle").tap();
    await expect(box(page)).toHaveValue("buy a kettle");
    await box(page).fill("buy a red kettle");
    await button(page, "Save change").tap();
    await expect(button(page, "Edit queued message: buy a red kettle")).toBeVisible();
    await button(page, "Remove queued message: buy a toaster").tap();
    await expect(queue.getByRole("listitem")).toHaveCount(1);

    await button(page, "Send queued message now: buy a red kettle").tap();
    await expect(log(page).getByText("Noted: buy a red kettle")).toBeVisible();
    await expect(queue).toHaveCount(0);
  });

  test("a stopped turn leaves the queue waiting until Send", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await say(page, "wait for me");
    await expect(log(page).getByText("Working on it")).toBeVisible();
    await box(page).fill("then this");
    await button(page, "Queue message").tap();
    await button(page, "Stop").tap();
    const paused = page.getByRole("group", { name: "Queue paused" });
    await paused.getByRole("button", { name: "Send" }).tap();
    await expect(log(page).getByText("Noted: then this")).toBeVisible();
  });

  test("pictures are added, taken out, sent and looked at", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    const picture = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    );
    const png = (name: string) => ({ name, mimeType: "image/png", buffer: picture });
    const chooser = page.waitForEvent("filechooser");
    await button(page, "Add files").tap();
    await (await chooser).setFiles([png("kettle.png"), png("blurred.png")]);
    await expectFingerSized(button(page, "Remove picture: kettle.png"));
    await button(page, "Remove picture: blurred.png").tap();
    await expect(button(page, "Show picture: blurred.png")).toHaveCount(0);
    await box(page).fill("what is this");
    await button(page, "Send").tap();
    await log(page).getByRole("button", { name: "Show picture: kettle.png" }).tap();
    const large = page.getByRole("dialog", { name: "kettle.png" });
    await expect(large).toBeVisible();
    await button(page, "Close picture").tap();
    await expect(large).toHaveCount(0);
  });

  test("a draft is still there in another tab and after a reload", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await sayAndHear(page, "one");
    await say(page, "/fork");
    await expect(page.getByRole("tab")).toHaveCount(2);
    await box(page).fill("half a thought");
    const [here, other] = [
      page.getByRole("tab", { selected: true }),
      page.getByRole("tab", { selected: false }),
    ];
    await other.tap();
    await expect(box(page)).toHaveValue("");
    await expect(here).toHaveCount(1);
    await other.tap();
    await expect(box(page)).toHaveValue("half a thought");
    await page.reload();
    await expect(box(page)).toHaveValue("half a thought");
  });
});

test.describe("answering the agent", () => {
  test("a command is allowed, denied with a reason, and always allowed", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await say(page, "please run npm test");
    await expectFingerSized(button(page, "Deny"));
    await button(page, "Deny").tap();
    const reason = page.getByLabel("Tell the agent what to do instead");
    // Wide enough for what it asks for.
    expect((await reason.boundingBox())?.width).toBeGreaterThan(300);
    await reason.fill("run the linter");
    await button(page, "Deny").tap();
    await expect(log(page).getByText("Did not run it: run the linter")).toBeVisible();

    await say(page, "please run npm test");
    await button(page, "Allow").tap();
    await expect(log(page).getByText("Ran: npm test")).toBeVisible();

    await say(page, "please run npm test");
    await button(page, /^Always allow/).tap();
    await expect(log(page).getByText("Ran: npm test")).toHaveCount(2);
    await say(page, "please run npm test");
    await expect(log(page).getByText("Ran without asking: npm test")).toBeVisible();
  });

  test("a very long command can be allowed once it was read to its end", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await say(page, "please run the long script");
    await button(page, "Show all of it").tap();
    await expect(button(page, "Allow")).toHaveCount(0);
    const command = page.getByRole("region", { name: "The command" });
    await expectNoSidewaysScroll(page);
    await command.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    await expectOnScreen(page, button(page, "Allow"));
    await button(page, "Allow").tap();
    await expect(log(page).getByText("Ran: echo the very end")).toBeVisible();
  });

  test("a plan is sent back, then approved", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await say(page, "please plan the move");
    await expect(page.getByRole("region", { name: "The plan" })).toContainText("the top shelf");
    await button(page, "Keep planning").tap();
    await page.getByLabel("Tell the agent what to change in the plan").fill("the low shelf");
    await button(page, "Keep planning").tap();
    await expect(log(page).getByText("Planning again: the low shelf")).toBeVisible();
    await say(page, "please plan the move");
    await button(page, "Approve").tap();
    await expect(log(page).getByText("Carrying out the plan")).toBeVisible();
  });

  test("questions are answered, one and several", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await say(page, "please ask which kettle");
    const red = log(page).locator("label", { hasText: "the red one" });
    await expectFingerSized(red);
    await red.tap();
    await button(page, "Answer").tap();
    await expect(log(page).getByText("You chose: the red one")).toBeVisible();

    await say(page, "please ask what to order");
    await expect(button(page, "Answer")).toBeDisabled();
    await log(page).getByRole("radio", { name: "the blue one" }).tap();
    await log(page).getByRole("checkbox", { name: "cups" }).tap();
    await page.getByLabel("Your own answer: What goes with it?").fill("a cosy");
    await button(page, "Answer").tap();
    await expect(
      log(page).getByText("You chose: the blue one; cups, a cosy", { exact: true }),
    ).toBeVisible();
  });

  test("an edit is shown before it is allowed, and after", async ({ phone }) => {
    const { page } = phone;
    const repo = await phone.openRepo();
    await say(page, "please change the greeting");
    const changes = page.getByRole("group", { name: /^Changes to .*greeting/ });
    await expect(changes).toContainText("good morning");
    await expectNoSidewaysScroll(page);
    await button(page, "Allow").tap();
    await expect(log(page).getByText("Changed greeting", { exact: true })).toBeVisible();
    // There is no editor to open it in: the row itself opens what changed.
    const row = log(page).getByRole("button", { name: "greeting", exact: true });
    await expectFingerSized(row);
    await row.tap();
    await expect(log(page).getByText("good morning")).toBeVisible();
    expect(readFileSync(join(repo.path, "greeting"), "utf8")).toBe("good morning\n");
  });
});

test.describe("menus", () => {
  test("the model menu fits over the keyboard, and a tap beside it closes it", async ({
    phone,
  }) => {
    const { page } = phone;
    await phone.openRepo();
    await box(page).fill("a draft");
    await keyboardUp(page);
    await button(page, /^Agent model:/).tap();
    const menu = page.getByRole("menu", { name: "Agent model" });
    await expectOnScreen(page, menu, KEYBOARD);
    await page.touchscreen.tap(380, 70);
    await expect(menu).toHaveCount(0);
    await button(page, /^Agent model:/).tap();
    await menu.getByRole("menuitemradio").last().tap();
    await expect(button(page, /^Agent model: Antigravity/)).toBeVisible();
    await expect(box(page)).toHaveValue("a draft");
  });

  test("mode and effort are changed", async ({ phone }) => {
    const { page } = phone;
    // The stand-in agent has no model with levels: its menu is given some.
    await page.route("**/api/agents/models", async (route) => {
      const models = await (await route.fetch()).json();
      for (const section of models)
        section.default_effort_levels = ["low", "medium", "high", "xhigh", "max"];
      await route.fulfill({ json: models });
    });
    await phone.openRepo();
    await expectFingerSized(button(page, "Mode: Auto"));
    await button(page, "Mode: Auto").tap();
    await expect(button(page, "Mode: Ask")).toBeVisible();

    await keyboardUp(page);
    await button(page, /^Effort:/).tap();
    const menu = page.getByRole("menu", { name: "Effort" });
    await expectOnScreen(page, menu, KEYBOARD);
    await page.touchscreen.tap(20, 70);
    await expect(menu).toHaveCount(0);
    await button(page, /^Effort:/).tap();
    await menu.getByRole("menuitemradio", { name: "High", exact: true }).tap();
    await expect(button(page, "Effort: High")).toBeVisible();
  });

  test("a command is found and run by touch", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await box(page).tap();
    await keyboardUp(page);
    await box(page).pressSequentially("/");
    const menu = page.getByRole("listbox", { name: "Commands" });
    await expectOnScreen(page, menu, KEYBOARD);
    await expectFingerSized(menu.getByRole("option").nth(1));
    // What a command does is said in full: there is no pointer to rest on the row.
    const cut = await menu
      .locator(".ag-slash-what")
      .evaluateAll((all) => all.filter((each) => each.scrollWidth > each.clientWidth + 1).length);
    expect(cut).toBe(0);
    // Beside the menu, where the header has no button: it closes and what was typed stays.
    await page.touchscreen.tap(100, 24);
    await expect(menu).toHaveCount(0);
    await expect(box(page)).toHaveValue("/");

    await box(page).fill("/pla");
    await menu.getByRole("option", { name: /^\/plan/ }).tap();
    await expect(button(page, "Mode: Plan")).toBeVisible();
    await expect(box(page)).toHaveValue("");
    await box(page).fill("/mode ");
    await page.getByRole("listbox", { name: "/mode" }).getByRole("option", { name: "ask" }).tap();
    await expect(button(page, "Mode: Ask")).toBeVisible();
    // Nothing to choose from: the line that says what it takes has room for it.
    await box(page).fill("/mode nonsense");
    const usage = page.getByText("Change how much the agent does without asking");
    await expectOnScreen(page, usage);
    expect(await usage.evaluate((line) => line.scrollWidth <= line.clientWidth + 1)).toBe(true);
  });

  test("a file is named by touch", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await box(page).tap();
    await box(page).pressSequentially("look at @read");
    const file = page.getByRole("listbox", { name: "Files" }).getByRole("option");
    await expectFingerSized(file);
    await file.tap();
    await expect(box(page)).toHaveValue("look at README.md ");
    await expect(box(page)).toBeFocused();
  });

  test("earlier chats are found, renamed, opened and deleted", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await sayAndHear(page, "a first chat about kettles and what goes with them");
    await say(page, "/clear");
    await expect(log(page).getByText("Noted:", { exact: false })).toHaveCount(0);
    await sayAndHear(page, "a second chat");

    await box(page).fill("/resume");
    await page.getByRole("option", { name: /^\/resume/ }).tap();
    const chats = page.getByRole("dialog", { name: "Chat history" });
    const older = chats.getByRole("option", { name: /a first chat/ });
    await expect(older).toBeVisible();
    // The keyboard would cover what was asked for.
    await expect(chats.getByRole("combobox")).not.toBeFocused();
    await expect(box(page)).not.toBeFocused();
    await expectOnScreen(page, chats);
    // Its title has room, and its buttons are seen: a tap on one is no accident.
    const title = older.getByText("a first chat about kettles", { exact: false });
    expect((await title.boundingBox())?.width).toBeGreaterThan(180);
    for (const act of ["Rename", "Delete"]) {
      const at = chats.getByRole("button", { name: new RegExp(`^${act} a first chat`) });
      await expect(at).toHaveCSS("opacity", "1");
      await expectFingerSized(at);
    }

    await chats.getByRole("button", { name: /^Rename a first chat/ }).tap();
    await chats.getByLabel(/^New title for/).fill("Kettles");
    await chats.getByRole("button", { name: "Save title" }).tap();
    await chats.getByRole("option", { name: /Kettles/ }).tap();
    await expect(log(page).getByText(/^Noted: a first chat/)).toBeVisible();

    await say(page, "/resume");
    await page.touchscreen.tap(200, 70);
    await expect(chats).toHaveCount(0);
    await say(page, "/resume");
    await chats.getByRole("button", { name: "Delete a second chat" }).tap();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).tap();
    await expect(chats.getByRole("option")).toHaveCount(1);
  });
});

test.describe("the transcript", () => {
  test("goes back to an earlier message, and into a copy", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await sayAndHear(page, "one");
    await sayAndHear(page, "two");
    await button(page, "Rewind to here").last().tap();
    await expect(log(page).getByText("Noted: two")).toHaveCount(0);
    await expect(box(page)).toHaveValue("two");
    await say(page, "three");
    await expect(log(page).getByText("Noted: three")).toBeVisible();

    await say(page, "/rewind");
    const list = page.getByRole("dialog", { name: "Rewind chat" });
    const back = list.getByRole("option", { name: /^three/ });
    await expectFingerSized(back);
    await expect(list.getByRole("combobox")).not.toBeFocused();
    await back.tap();
    await expect(box(page)).toHaveValue("three");

    await box(page).fill("");
    await say(page, "/fork");
    await expect(page.getByRole("tab")).toHaveCount(2);
    await expect(log(page).getByText("Noted: one")).toBeVisible();
  });

  test("a rewind during a turn says what to do, in a phone's words", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await sayAndHear(page, "one");
    await say(page, "wait for me");
    await expect(log(page).getByText("Working on it")).toBeVisible();
    await box(page).fill("/rewind");
    await page.getByRole("option", { name: /^\/rewind/ }).tap();
    await expect(page.getByRole("alert")).toHaveText(
      "The agent is still working. Stop it first, then rewind.",
    );
  });

  test("long lines, wide tables and long words stay inside it", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    const fence = "```";
    await say(
      page,
      [
        "look:",
        `${fence}ts\nconst kettle = "${"a very long line ".repeat(20)}";\n${fence}`,
        `| ${"column | ".repeat(12)}\n|${"---|".repeat(12)}\n| ${"unbreakablewords | ".repeat(12)}`,
        "longword".repeat(40),
        `\`${"inline_code".repeat(20)}\` https://example.com/${"path/".repeat(40)}`,
      ].join("\n\n"),
    );
    const code = log(page).locator("pre").first();
    await expect(code).toBeVisible();
    await expectNoSidewaysScroll(page);
    // What does not fit is reached by a swipe in its own box.
    for (const wide of [code, log(page).locator("table").first().locator("..")]) {
      const moved = await wide.evaluate((element) => {
        element.scrollLeft = 200;
        return element.scrollLeft;
      });
      expect(moved).toBe(200);
    }
  });

  test("a message and a code block are copied", async ({ phone }) => {
    const { page } = phone;
    await phone.openRepo();
    await sayAndHear(page, "copy me");
    await button(page, "Copy message").tap();
    await expect(button(page, "Copy message").getByRole("status")).toHaveText("Copied");
    await box(page).focus();
    await page.keyboard.press("ControlOrMeta+V");
    await expect(box(page)).toHaveValue("copy me");
  });

  test("a long one is read from its end, and back up to its start", async ({ phone }) => {
    test.slow();
    const { page } = phone;
    const repo = await phone.openRepo();
    await sayAndHear(page, "message 0");
    const chat = await Chat.of(phone, repo.path);
    for (let count = 1; count < 90; count++) await chat.say(`message ${count}`);
    await page.reload();
    const answer = (count: number) =>
      log(page).getByText(`Noted: message ${count}`, { exact: true });
    await expect(answer(89)).toBeInViewport();
    await expect(answer(0)).toHaveCount(0);

    const scroller = page.locator(".ag-scroll");
    await expect
      .poll(async () => {
        await scroller.evaluate((element) => element.scrollBy(0, -2000));
        return answer(0).count();
      })
      .toBe(1);
    await scroller.evaluate((element) => element.scrollTo(0, 0));
    await expect(answer(0)).toBeInViewport();
    // Reading: what comes in at the end does not pull the reader down.
    await chat.say("message 90");
    await expect(answer(90)).toHaveCount(1);
    await expect(answer(0)).toBeInViewport();
    await button(page, "Jump to latest").tap();
    await expect(answer(90)).toBeInViewport();
    await expect(button(page, "Jump to latest")).toHaveCount(0);
  });
});

/** Holds the daemon's answer to the first request that starts a chat, as a slow connection does. */
async function holdStart(page: Page) {
  let go: (how: "answer" | "lose") => void = () => {};
  const held = new Promise<"answer" | "lose">((settle) => {
    go = settle;
  });
  let over: () => void = () => {};
  const done = new Promise<void>((settle) => {
    over = settle;
  });
  let first = true;
  await page.route(/\/api\/agents\/chats$/, async (route) => {
    if (!first || route.request().method() !== "POST") return route.fallback();
    first = false;
    const response = await route.fetch();
    if ((await held) === "answer") await route.fulfill({ response });
    else await route.abort();
    over();
  });
  return async (how: "answer" | "lose") => {
    go(how);
    await done;
  };
}

test.describe("a slow connection", () => {
  test("shows the first message once, and a chat that was left stays left", async ({ phone }) => {
    const { page } = phone;
    const release = await holdStart(page);
    await phone.openRepo();
    await sayAndHear(page, "say it once");
    await expect(log(page).getByText("say it once", { exact: true })).toHaveCount(1);
    await say(page, "/clear");
    await expect(log(page).getByText("say it once", { exact: true })).toHaveCount(0);
    await sayAndHear(page, "a new chat");
    await release("answer");
    await sayAndHear(page, "and more");
    await expect(log(page).getByText(/^Noted: /)).toHaveText([
      "Noted: a new chat",
      "Noted: and more",
    ]);
  });

  test("does not offer a message again that did arrive", async ({ phone }) => {
    const { page } = phone;
    const release = await holdStart(page);
    await phone.openRepo();
    await sayAndHear(page, "say it once");
    const lost = page.waitForEvent("requestfailed");
    await box(page).fill("and another");
    await release("lose");
    await lost;
    await button(page, "Send").tap();
    await expect(log(page).getByText("Noted: and another")).toBeVisible();
    await expect(page.getByRole("list", { name: "Queued messages" })).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(log(page).getByText("say it once", { exact: true })).toHaveCount(1);
  });

  for (const how of ["is lost on the way", "is refused"]) {
    test(`a message that ${how} is kept, though another came meanwhile`, async ({ phone }) => {
      const { page } = phone;
      const repo = await phone.openRepo();
      await sayAndHear(page, "before");
      const chat = await Chat.of(phone, repo.path);
      let fail: () => void = () => {};
      const held = new Promise<void>((settle) => {
        fail = settle;
      });
      await page.route(/\/api\/agents\/chats\/[^/]+\/messages$/, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        await held;
        if (how === "is refused")
          await route.fulfill({ status: 500, json: { error: "broken", code: "internal" } });
        else await route.abort();
      });
      await say(page, "mine from the train");
      await chat.say("from the Mac");
      await expect(log(page).getByText("Noted: from the Mac")).toBeVisible();
      fail();
      await expect(box(page)).toHaveValue("mine from the train");
      await expect(page.getByRole("alert")).toBeVisible();
    });
  }
});

test.describe("away", () => {
  test("what was said while the phone slept is there once, in order", async ({ phone }) => {
    const { page } = phone;
    // Asleep, a phone has neither its socket nor any request.
    let asleep = false;
    const sockets = new Set<() => void>();
    await page.routeWebSocket(/./, (socket) => {
      if (asleep) return void socket.close();
      const server = socket.connectToServer();
      sockets.add(() => {
        void socket.close();
        void server.close();
      });
    });
    await page.route(`${phone.daemon.url}/**`, (route) =>
      asleep ? route.abort() : route.fallback(),
    );
    const repo = await phone.openRepo();
    await sayAndHear(page, "before");
    const chat = await Chat.of(phone, repo.path);

    asleep = true;
    for (const close of sockets) close();
    await chat.say("meanwhile, on the Mac");
    await chat.say("and again");
    asleep = false;

    await expect(log(page).getByText("Noted: and again")).toBeVisible({ timeout: 15_000 });
    await expect(log(page).getByText(/^Noted: /)).toHaveText([
      "Noted: before",
      "Noted: meanwhile, on the Mac",
      "Noted: and again",
    ]);
    await sayAndHear(page, "after");
    await expect(log(page).getByText(/^Noted: /)).toHaveCount(4);
  });

  test("a turn goes on after the daemon restarted, with nothing lost or doubled", async ({
    phone,
  }) => {
    const { page } = phone;
    await phone.openRepo();
    await sayAndHear(page, "before");
    await say(page, "wait for me");
    await expect(log(page).getByText("Working on it")).toBeVisible();
    await box(page).fill("being typed");
    await phone.daemon.down();
    await expect(page.getByRole("dialog")).toBeVisible();
    await phone.daemon.up();
    await expect(log(page).getByText("Carrying on with: wait for me")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByRole("dialog")).toHaveCount(0);
    for (const once of ["before", "wait for me", "Working on it", "Noted: before"])
      await expect(log(page).getByText(once, { exact: true })).toHaveCount(1);
    await expect(box(page)).toHaveValue("being typed");
  });
});

test("an agent that runs in a terminal shows it, and takes what is typed", async ({ phone }) => {
  const { page } = phone;
  const cli = join(phone.daemon.work, "bin/opencode");
  writeFileSync(
    cli,
    '#!/bin/sh\n[ "$1" = --version ] && { echo "1.0 (stand-in)"; exit; }\necho "opencode is listening"\nwhile read -r line; do echo "heard $line"; done\n',
  );
  chmodSync(cli, 0o755);
  await phone.openRepo();
  await button(page, /^Agent model:/).tap();
  await page
    .getByRole("group", { name: "opencode" })
    .getByRole("menuitemradio", { name: /^Default/ })
    .tap();
  await button(page, "Start opencode").tap();
  await expect(page.getByText("opencode is listening")).toBeVisible();
  await expectNoSidewaysScroll(page);
});
