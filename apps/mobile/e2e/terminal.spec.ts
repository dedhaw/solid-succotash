import type { Locator, Page } from "@playwright/test";
import type { Daemon } from "./daemon";
import { expect, type Phone, test } from "./fixtures";

/** A phone with a terminal in front, its shell at the prompt. */
async function openTerminal(phone: Phone): Promise<Locator> {
  const { page } = phone;
  await phone.openRepo();
  await page.getByRole("button", { name: "Sidebar" }).tap();
  await page.getByRole("button", { name: "New terminal" }).tap();
  const rows = rowsOf(page);
  await expect(rows).toContainText("workspace$");
  return rows;
}

/** What the terminal shows: xterm draws one element for each line. */
const rowsOf = (page: Page) => page.locator(".xterm-rows");
const screenOf = (page: Page) => page.locator(".xterm-screen");
const key = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function run(page: Page, command: string): Promise<void> {
  await screenOf(page).tap();
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
}

/** The id of the daemon's newest terminal. */
async function newest(daemon: Daemon): Promise<string> {
  const all = await daemon.api<{ id: string }[]>("/api/terminal");
  return all.at(-1)?.id ?? "";
}

/**
 * One finger on the terminal, as WebKit tells the page of it. Playwright can
 * only tap. `steps` are offsets from the middle of the screen, 16ms apart.
 */
async function finger(
  page: Page,
  from: { x: number; y: number },
  moves: { x: number; y: number }[],
  hold = 0,
): Promise<void> {
  await screenOf(page).evaluate(
    async (screen, { from, moves, hold }) => {
      const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
      const box = screen.getBoundingClientRect();
      const send = (type: string, at: { x: number; y: number }) => {
        // WebKit has no constructor for a touch.
        const touch = { clientX: box.left + at.x, clientY: box.top + at.y };
        const event = new Event(type, { bubbles: true, cancelable: true });
        screen.dispatchEvent(Object.assign(event, { touches: type === "touchend" ? [] : [touch] }));
      };
      send("touchstart", from);
      await wait(hold);
      let last = from;
      for (const move of moves) {
        last = move;
        send("touchmove", move);
        await wait(16);
      }
      send("touchend", last);
    },
    { from, moves, hold },
  );
}

/** A drag of `distance` pixels, down for more than 0. */
const drag = (page: Page, distance: number) => {
  const from = { x: 120, y: distance > 0 ? 40 : 40 - distance };
  const moves = Array.from({ length: 10 }, (_, step) => ({
    x: 120,
    y: from.y + (distance * (step + 1)) / 10,
  }));
  return finger(page, from, moves);
};

/** Where the middle of `text` is on the terminal's screen. */
async function placeOf(page: Page, text: string): Promise<{ x: number; y: number }> {
  return screenOf(page).evaluate((screen, wanted) => {
    const box = screen.getBoundingClientRect();
    for (const row of screen.querySelectorAll(".xterm-rows > div")) {
      const at = (row.textContent ?? "").indexOf(wanted);
      if (at < 0) continue;
      const line = row.getBoundingClientRect();
      // 44 columns or so: the width of one is that of the row's text.
      const probe = document.createRange();
      probe.selectNodeContents(row);
      const width = probe.getBoundingClientRect().width / (row.textContent ?? "").length;
      return {
        x: line.left - box.left + (at + wanted.length / 2) * width,
        y: line.top - box.top + line.height / 2,
      };
    }
    throw new Error(`"${wanted}" is not on the screen`);
  }, text);
}

/** Gives the page a clipboard that needs no permission. Returns how to read it. */
async function fakeClipboard(page: Page, text = ""): Promise<() => Promise<string>> {
  await page.addInitScript((initial) => {
    let held = initial;
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (next: string) => {
          held = next;
        },
        readText: async () => held,
      },
    });
  }, text);
  return () => page.evaluate(() => navigator.clipboard.readText());
}

/** What an on-screen keyboard does to the focused field when no key is pressed. */
async function edit(page: Page, inputType: string, value: string, data: string | null = null) {
  await page.evaluate(
    ({ inputType, value, data }) => {
      const field = document.activeElement as HTMLTextAreaElement;
      const init = { inputType, data, bubbles: true, cancelable: true, composed: true };
      field.dispatchEvent(new InputEvent("beforeinput", init));
      field.value = value;
      field.dispatchEvent(new InputEvent("input", init));
    },
    { inputType, value, data },
  );
}

test("a command is typed and answered", async ({ phone }) => {
  const rows = await openTerminal(phone);
  // Opening a terminal does not bring up the keyboard; tapping it does.
  await expect(phone.page.locator(".xterm-helper-textarea")).not.toBeFocused();
  await run(phone.page, "echo $((40 + 2)) apples");
  await expect(rows).toContainText("42 apples");
  await expect(phone.page.locator(".xterm-helper-textarea")).toBeFocused();
});

test("VoiceOver finds what the terminal shows, line by line, and where to type", async ({
  phone,
}) => {
  const { page } = phone;
  await openTerminal(phone);
  await run(page, "clear; printf 'plain \\033[31mred\\033[0m end\\n'");
  const terminal = page.getByRole("group", { name: /^Terminal: / });
  await expect.poll(() => terminal.ariaSnapshot()).toContain("plain red end");
  await expect(terminal.getByRole("textbox", { name: "Terminal input" })).toBeFocused();
  // Turned and back, it has new lines: they can be read too.
  const lines = rowsOf(page).locator("> div");
  await page.setViewportSize({ width: 852, height: 393 });
  await expect.poll(() => lines.count()).toBeLessThan(15);
  await page.setViewportSize({ width: 393, height: 659 });
  await expect.poll(() => lines.count()).toBeGreaterThan(20);
  await expect(rowsOf(page).locator("> div:not([role=text])")).toHaveCount(0);
});

test("the key row has what the keyboard lacks", async ({ phone }) => {
  const { page } = phone;
  const rows = await openTerminal(phone);
  await run(page, "cat -v");
  await key(page, "Esc").tap();
  await key(page, "Left").tap();
  await key(page, "Ctrl").tap();
  await key(page, "Right").tap();
  await page.keyboard.press("Enter");
  await expect(rows).toContainText("^[^[[D^[[1;5C");
  await key(page, "Ctrl").tap();
  await expect(key(page, "Ctrl")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.type("c");
  await expect(key(page, "Ctrl")).toHaveAttribute("aria-pressed", "false");
  await run(page, "echo back");
  await expect(rows).toContainText("workspace$ echo back");
  // The keyboard stays: the field keeps the focus.
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  for (const button of await page.locator(".tl-keys button").all()) {
    const box = await button.boundingBox();
    expect(Math.round(box?.width ?? 0)).toBeGreaterThanOrEqual(44);
    expect(Math.round(box?.height ?? 0)).toBeGreaterThanOrEqual(44);
  }
});

test("arrows and Esc work in vi and less", async ({ phone }) => {
  const { page } = phone;
  const rows = await openTerminal(phone);
  await run(page, "seq 1 200 > n.txt; less n.txt");
  await expect(rows).toContainText("n.txt");
  await expect(rows.locator("> div").first()).toHaveText("1");
  await key(page, "Down").tap();
  await key(page, "Down").tap();
  await expect(rows.locator("> div").first()).toHaveText("3");
  // less reads a finger as its arrow keys.
  await drag(page, -160);
  await expect(rows.locator("> div").first()).not.toHaveText("3");
  await expect(rows).not.toContainText("workspace$");
  await page.keyboard.type("q");
  await expect(rows).toContainText("workspace$");

  await run(page, "vi -u NONE n.txt");
  await expect(rows.locator("> div").first()).toHaveText("1");
  await key(page, "Down").tap();
  await page.keyboard.type("ihello ");
  await key(page, "Esc").tap();
  await page.keyboard.type(":wq");
  await page.keyboard.press("Enter");
  await run(page, "clear; head -2 n.txt");
  await expect(rows).toContainText("hello 2");
});

test("a finger scrolls back, glides on, and typing returns to the end", async ({ phone }) => {
  const { page } = phone;
  const rows = await openTerminal(phone);
  await run(page, "seq 1 500");
  await expect(rows.locator("> div").filter({ hasText: /^500$/ })).toHaveCount(1);
  const first = async () => Number(await rows.locator("> div").first().textContent());
  const before = await first();
  await drag(page, 200);
  // 200 pixels are 12 lines; the glide goes further.
  await expect.poll(first).toBeLessThan(before - 20);
  // A finger stops the glide, and does not open anything by doing so.
  await finger(page, { x: 100, y: 100 }, []);
  const stopped = await first();
  await drag(page, -40);
  await expect.poll(first).toBeGreaterThan(stopped);
  await key(page, "Esc").tap();
  await expect(rows).toContainText("workspace$");
});

test("text is selected by a long press, copied, and pasted", async ({ phone }) => {
  const { page } = phone;
  const clipboard = await fakeClipboard(page, "echo from elsewhere");
  const rows = await openTerminal(phone);
  await key(page, "Paste").tap();
  await expect(rows).toContainText("workspace$ echo from elsewhere");
  await screenOf(page).tap();
  await page.keyboard.press("Enter");
  await expect(rows).toContainText(/(from elsewhere\s*.*){2}/);

  // A word is a whole path, also where the line breaks.
  const path = "/opt/a-rather/long-path/that-does/not-fit/on-one/line.txt";
  await run(page, `clear; echo ${path} end`);
  // The command itself has the same words in it, until the screen is cleared.
  await expect(rows.locator("> div").first()).toHaveText(/^\/opt/);
  await expect(rows).toContainText("line.txt end");
  await finger(page, await placeOf(page, "line.txt end"), [], 600);
  await key(page, "Copy").tap();
  await expect(key(page, "Paste")).toBeVisible();
  expect(await clipboard()).toBe(path);

  await run(page, "clear; printf 'alpha beta\\ngamma delta\\n'");
  await expect(rows.locator("> div").first()).toHaveText("alpha beta");
  const beta = await placeOf(page, "beta");
  await finger(page, beta, [await placeOf(page, "gamma")], 600);
  await key(page, "Copy").tap();
  expect(await clipboard()).toMatch(/^beta\ngam/);
});

test("words no key was pressed for arrive as they were meant", async ({ phone }) => {
  const { page } = phone;
  const rows = await openTerminal(phone);
  await screenOf(page).tap();
  const field = page.locator(".xterm-helper-textarea");
  await expect(field).toHaveAttribute("autocapitalize", "off");
  await expect(field).toHaveAttribute("autocorrect", "off");
  // WebKit turns curly quotes and long dashes off with this.
  await expect(field).toHaveAttribute("spellcheck", "false");
  // iOS repeats a held delete only while the field has something in it.
  const pad = await field.inputValue();
  expect(pad).not.toBe("");

  // Dictation puts in what it heard, then corrects it.
  await edit(page, "insertText", `${pad}echo high their`, "echo high their");
  await edit(page, "insertReplacementText", `${pad}echo hi there`, "hi there");
  await expect(rows).toContainText("workspace$ echo hi there");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Enter");
  await expect(rows.locator("> div").nth(1)).toHaveText("hi ther");
  expect(await field.inputValue()).toBe(pad);

  // Held for long, delete takes whole words.
  await page.keyboard.type("echo one two");
  await edit(page, "deleteWordBackward", "");
  await page.keyboard.press("Enter");
  await expect(rows.locator("> div").nth(3)).toHaveText("one");
  expect(await field.inputValue()).toBe(pad);
});

test("a tap on an address asks for it", async ({ phone }) => {
  const { page } = phone;
  const rows = await openTerminal(phone);
  await run(page, "clear; echo see http://localhost:5173/docs now");
  // Not the command, which has the same words and is there until the screen is cleared.
  await expect(rows.locator("> div").first()).toHaveText(/^see http/);
  const asked = page.evaluate(
    () =>
      new Promise<string>((done) => {
        const listen = (event: Event) => done((event as CustomEvent).detail.url);
        window.addEventListener("workspace:open-url", listen, { once: true });
        // Where there are no browser tabs it opens outside the app.
        window.open = (url) => {
          done(String(url));
          return window;
        };
      }),
  );
  await screenOf(page).tap({ position: await placeOf(page, "localhost") });
  expect(await asked).toBe("http://localhost:5173/docs");
});

test("the program gets the new size when the phone turns or the keyboard opens", async ({
  phone,
}) => {
  const { page } = phone;
  const rows = await openTerminal(phone);
  await run(page, "trap 'stty size' WINCH; seq 1 60; stty size");
  await expect(rows).toContainText(/\d+ 4\d/);
  const last = rows.locator("> div").filter({ hasText: "workspace$" }).last();

  // What features/mobile/keyboard.ts does when the keyboard opens.
  await page.evaluate(() => {
    document.documentElement.style.setProperty("--keyboard-h", "336px");
    document.documentElement.toggleAttribute("data-keyboard", true);
  });
  const count = () => rows.locator("> div").count();
  await expect.poll(count).toBeLessThan(15);
  await expect(last).toBeInViewport();
  await page.keyboard.press("Enter");
  await expect(rows).toContainText(`${await count()} 4`);

  await page.evaluate(() => {
    document.documentElement.style.removeProperty("--keyboard-h");
    document.documentElement.removeAttribute("data-keyboard");
  });
  await page.setViewportSize({ width: 852, height: 393 });
  await page.keyboard.press("Enter");
  await expect(rows).toContainText(/\d+ (8|9|10)\d/);
  await expect(last).toBeInViewport();
  await expect(key(page, "Esc")).toBeInViewport({ ratio: 1 });
});

test("a shell that ended says so, clear of the output, and starts again", async ({ phone }) => {
  const { page } = phone;
  const rows = await openTerminal(phone);
  await run(page, "exit 3");
  const restart = page.getByRole("button", { name: "Restart" });
  await expect(restart).toBeVisible();
  await expect(rows).toContainText("[Shell ended.]");
  const note = await page.locator(".tl-ended").boundingBox();
  const keys = await page.locator(".tl-keys").boundingBox();
  const button = await restart.boundingBox();
  expect(note?.y).toBeGreaterThanOrEqual((keys?.y ?? 0) + (keys?.height ?? 0));
  expect(button?.height).toBeGreaterThanOrEqual(44);
  await restart.tap();
  await expect(restart).toBeHidden();
  await run(page, "echo again");
  await expect(rows).toContainText("workspace$ echo again");
});

test("closing a terminal ends what runs in it", async ({ phone }) => {
  const { page, daemon } = phone;
  await openTerminal(phone);
  const id = await newest(daemon);
  await run(page, "sleep 600");
  await page.getByRole("button", { name: /^Close/ }).tap();
  await expect(rowsOf(page)).toHaveCount(0);
  await expect
    .poll(async () => (await daemon.api<{ id: string }[]>("/api/terminal")).map((one) => one.id))
    .not.toContain(id);
});

/** The Mac's window on the same terminal. */
async function macAt(daemon: Daemon, id: string, cols: number, rows: number) {
  const url = `${daemon.url.replace("http", "ws")}/api/terminal/${id}/ws?token=${daemon.token}`;
  const socket = new WebSocket(url);
  await new Promise((done, failed) => {
    socket.onopen = done;
    socket.onerror = failed;
  });
  socket.send(JSON.stringify({ type: "resize", cols, rows }));
  return socket;
}

test("whoever comes to type in a shared terminal gets its size", async ({ phone }) => {
  const { page, daemon } = phone;
  const rows = await openTerminal(phone);
  const mac = await macAt(daemon, await newest(daemon), 120, 40);
  const size = async () => {
    mac.send(new TextEncoder().encode("clear; stty size\r"));
  };
  await size();
  await expect(rows).toContainText("40 120");
  await screenOf(page).tap();
  await page.keyboard.type("clear; stty size");
  await page.keyboard.press("Enter");
  await expect(rows).toContainText(/\d+ 4\d/);
  await expect(rows).not.toContainText("40 120");
  mac.close();
});

test.describe("when the connection drops", () => {
  /** Lets a test close the terminal's connection and keep the next ones out. */
  async function proxy(page: Page) {
    const open = new Set<{ close: () => Promise<void> }>();
    let shut = false;
    await page.routeWebSocket(/\/api\/terminal\/.*\/ws/, (socket) => {
      if (shut) {
        void socket.close();
        return;
      }
      socket.connectToServer();
      open.add(socket);
    });
    return {
      drop: async () => {
        shut = true;
        await Promise.all([...open].map((socket) => socket.close()));
        open.clear();
      },
      restore: () => {
        shut = false;
      },
    };
  }

  test("what was typed meanwhile is sent, and the output is there once", async ({ phone }) => {
    const { page } = phone;
    const connection = await proxy(page);
    const rows = await openTerminal(phone);
    await run(page, "clear; echo first-line");
    await connection.drop();
    const notice = page.getByText("Connection lost. Reconnecting…");
    await expect(notice).toBeVisible();
    const box = await notice.boundingBox();
    const keys = await page.locator(".tl-keys").boundingBox();
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(keys?.y ?? 0);
    await page.keyboard.type("echo typed-blind");
    connection.restore();
    await expect(notice).toBeHidden();
    await expect(rows).toContainText("workspace$ echo typed-blind");
    await page.keyboard.press("Enter");
    await expect(rows.locator("> div").filter({ hasText: /^typed-blind$/ })).toHaveCount(1);
    await expect(rows.locator("> div").filter({ hasText: /^first-line$/ })).toHaveCount(1);
  });

  test("a question an old program asked is not answered again", async ({ phone }) => {
    const { page } = phone;
    const connection = await proxy(page);
    const rows = await openTerminal(phone);
    // vi, fish and agents ask what the terminal is. The answer is 1;2c.
    await run(page, "clear; printf '\\033[c'");
    await expect(rows.locator("> div").first()).toHaveText("workspace$ 1;2c");
    await connection.drop();
    const notice = page.getByText("Connection lost. Reconnecting…");
    await expect(notice).toBeVisible();
    connection.restore();
    await expect(notice).toBeHidden();
    await page.keyboard.type("-one");
    await expect(rows.locator("> div").first()).toHaveText("workspace$ 1;2c-one");
    await page.reload();
    await screenOf(page).tap();
    await page.keyboard.type("-two");
    await expect(rows.locator("> div").first()).toHaveText("workspace$ 1;2c-one-two");
  });

  test("a machine that restarted gets nothing that was meant for the old shell", async ({
    phone,
  }) => {
    const { page, daemon } = phone;
    const rows = await openTerminal(phone);
    await run(page, "echo before-the-restart");
    await expect(rows.locator("> div").filter({ hasText: /^before-the-restart$/ })).toHaveCount(1);
    await daemon.down();
    await expect(page.getByText("Connection lost. Reconnecting…")).toBeAttached();
    await page.locator(".xterm-helper-textarea").evaluate((field) => field.focus());
    await page.keyboard.type("touch wrong-place");
    await page.keyboard.press("Enter");
    await daemon.up();
    await expect(rows).toContainText("[restored: new shell]");
    await expect(page.getByText("What you typed without a connection was not sent")).toBeVisible();
    await expect(rows.locator("> div").filter({ hasText: /^before-the-restart$/ })).toHaveCount(1);
    await expect(rows).not.toContainText("wrong-place");
  });
});
