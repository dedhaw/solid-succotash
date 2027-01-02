/**
 * Getting to a machine and staying with it: the connect screen, pairing by link
 * and by camera, saved machines, and a connection that is lost.
 */
import type { Page } from "@playwright/test";
import { Daemon } from "./daemon";
import { test as base, expect } from "./fixtures";
import { Native, pairingLink } from "./native";
import { Link, strangeServer } from "./network";

const test = base.extend<{ native: Native; link: Link }, { other: Daemon }>({
  /** The app with nothing saved, and a phone's native side. */
  native: async ({ page }, use) => {
    // Where the app looks before a machine was chosen: somebody's own daemon may be there.
    await page.route("http://127.0.0.1:7433/**", (route) => route.abort());
    await page.routeWebSocket("ws://127.0.0.1:7433/**", (socket) => socket.close());
    const native = new Native(page);
    await native.install();
    await use(native);
  },
  /** The way to the test's daemon, which can be cut. */
  link: async ({ daemon }, use) => {
    const link = await Link.to(daemon.url);
    await use(link);
    await link.close();
  },
  /** A second machine. */
  other: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixture's names from the pattern.
    async ({}, use) => {
      const other = await Daemon.start();
      await use(other);
      await other.remove();
    },
    { scope: "worker" },
  ],
});

const dialog = (page: Page, name: string | RegExp) => page.getByRole("dialog", { name });
const stored = (page: Page) => page.evaluate(() => JSON.stringify({ ...localStorage }));

async function enter(page: Page, address: string, token = "") {
  await page.getByRole("textbox", { name: "Address" }).fill(address);
  await page.getByRole("textbox", { name: "Token" }).fill(token);
  await page.getByRole("button", { name: "Connect", exact: true }).tap();
}

async function connected(page: Page) {
  await expect(page.locator(".connect-screen")).toHaveCount(0);
  await expect(page.getByRole("status").first()).toHaveText("Connected");
}

/** Saves `daemons` as machines, the first one chosen, as after connecting to each. */
function remember(native: Native, page: Page, ...daemons: { url: string; token: string }[]) {
  native.keychain = Object.fromEntries(daemons.map(({ url, token }) => [url, token]));
  return page.addInitScript(
    (urls) => {
      if (localStorage.getItem("workspace.network.machines")) return;
      localStorage.setItem("workspace.daemon", JSON.stringify({ url: urls[0] }));
      localStorage.setItem(
        "workspace.network.machines",
        JSON.stringify(urls.map((url, at) => ({ name: `machine-${at + 1}`, url }))),
      );
    },
    daemons.map(({ url }) => url),
  );
}

async function openSettings(page: Page, section: "Machines" | "Connection") {
  await page.getByRole("button", { name: "Sidebar" }).tap();
  await page.getByRole("button", { name: "Settings", exact: true }).tap();
  await page.getByRole("button", { name: section, exact: true }).tap();
  await expect(page.getByRole("heading", { name: section, exact: true })).toBeVisible();
}

async function addRepo(daemon: Daemon, kind?: string) {
  const repo = daemon.makeRepo(kind);
  await daemon.openOnComputer(repo.path);
  return repo;
}

/** The app leaves the screen, or comes back to it. iOS stops its timers meanwhile. */
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((value) => {
    Object.defineProperty(document, "hidden", { value, configurable: true });
    Object.defineProperty(document, "visibilityState", {
      value: value ? "hidden" : "visible",
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);

test.describe("the first run", () => {
  test("asks for a machine and connects with an address and a token", async ({
    page,
    native,
    daemon,
  }) => {
    await page.goto("/");
    const ask = dialog(page, "Connect to your machine");
    await expect(ask).toBeVisible();
    await expect(ask.getByText("Turn on your VPN")).toBeVisible();
    await expect(ask.getByRole("button", { name: "Keep waiting" })).toHaveCount(0);
    // The keyboard comes up over the form when a field is tapped, not before.
    await expect(page.getByRole("textbox", { name: "Address" })).not.toBeFocused();

    await ask.getByRole("button", { name: "Connect", exact: true }).tap();
    await expect(ask.getByRole("alert")).toHaveText(/Enter the address/);

    // As it is printed on a computer's screen: no scheme, with the port.
    await enter(page, ` ${daemon.url.replace("http://", "")} `, ` ${daemon.token} `);
    await connected(page);
    expect(native.keychain).toEqual({ [daemon.url]: daemon.token });
    expect(await stored(page)).not.toContain(daemon.token);

    // The next launch needs no questions.
    await page.reload();
    await connected(page);
  });

  test("says what is wrong, and keeps what was typed", async ({ page, native, daemon }) => {
    await page.goto("/");
    const alert = page.getByRole("alert");

    await enter(page, "not an address", "x");
    await expect(alert).toHaveText(/doesn't look like an address/);
    await enter(page, "http://127.0.0.1:1", "x");
    await expect(alert).toHaveText(/Couldn't reach http:\/\/127\.0\.0\.1:1/);
    await enter(page, daemon.url);
    await expect(alert).toHaveText(/needs a token/);
    await enter(page, daemon.url, "wrong");
    await expect(alert).toHaveText(/rejected that token/);
    await expect(alert).toBeInViewport();

    await expect(page.getByRole("textbox", { name: "Address" })).toHaveValue(daemon.url);
    await expect(page.getByRole("textbox", { name: "Token" })).toHaveValue("wrong");
    expect(native.keychain).toEqual({});
    expect(await stored(page)).not.toContain(daemon.url);
  });

  test("a server that is not a daemon is named as one", async ({ page, native: _ }) => {
    const web = await strangeServer(
      "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello",
    );
    await page.goto("/");
    await enter(page, web.url, "x");
    await expect(page.getByRole("alert")).toHaveText(/isn't a Workspace daemon/);
    web.close();
  });

  test("an address that never answers is given up on", async ({ page, native: _ }) => {
    const mute = await strangeServer(null);
    // It starts to answer and stops, as through a tunnel that drops.
    const half = await strangeServer(
      "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 500\r\n\r\n{",
      false,
    );
    await page.goto("/");
    for (const { url } of [mute, half]) {
      await enter(page, url, "x");
      await expect(page.getByRole("button", { name: "Checking…" })).toBeVisible();
      await expect(page.getByRole("alert")).toHaveText(/Couldn't reach/, { timeout: 9000 });
      await expect(page.getByRole("button", { name: "Connect", exact: true })).toBeEnabled();
    }
    mute.close();
    half.close();
  });

  test("the phone's own address is not taken for the computer's", async ({ page, native: _ }) => {
    await page.goto("/");
    await enter(page, "localhost:1", "x");
    await expect(page.getByRole("alert")).toHaveText(/that address is this device itself/);
  });
});

test.describe("pairing", () => {
  test("a link starts the app, asks, and gives this phone the token", async ({
    page,
    native,
    daemon,
  }) => {
    const claims: string[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith(daemon.url)) claims.push(request.url());
    });
    native.startWith(await pairingLink(daemon));
    await page.goto("/");
    const ask = dialog(page, "Connect to this machine?");
    await expect(ask).toContainText(daemon.url);
    expect(claims).toEqual([]);

    await ask.getByRole("button", { name: "Connect", exact: true }).tap();
    await connected(page);
    expect(native.keychain).toEqual({ [daemon.url]: daemon.token });
    expect(await stored(page)).not.toContain(daemon.token);
    expect(await daemon.api("/api/pair")).toEqual({ waiting: false });
  });

  test("declining sends nothing and leaves the code alone", async ({ page, native, daemon }) => {
    await page.goto("/");
    await expect(dialog(page, "Connect to your machine")).toBeVisible();
    await native.open(await pairingLink(daemon));
    await dialog(page, "Connect to this machine?").getByRole("button", { name: "Cancel" }).tap();
    await expect(dialog(page, "Connect to your machine")).toBeVisible();
    expect(await daemon.api("/api/pair")).toEqual({ waiting: true });
    expect(native.keychain).toEqual({});
  });

  test("a code that was used says so, and the next one works", async ({ page, native, daemon }) => {
    const used = await pairingLink(daemon);
    await daemon.api("/api/pair", { method: "DELETE" });
    await page.goto("/");
    await native.open(used);
    const ask = dialog(page, "Connect to this machine?");
    await ask.getByRole("button", { name: "Connect", exact: true }).tap();
    await expect(ask.getByRole("alert")).toHaveText(/expired, or was used already/);
    await expect(ask.getByRole("button", { name: "Try again" })).toHaveCount(0);

    await native.open(await pairingLink(daemon));
    await expect(ask.getByRole("alert")).toHaveCount(0);
    await ask.getByRole("button", { name: "Connect", exact: true }).tap();
    await connected(page);
  });

  test("a link that is not complete says what to do", async ({ page, native }) => {
    await page.goto("/");
    await native.open("workspace://pair?url=http://100.64.0.2:7433");
    const broken = dialog(page, "This pairing link does not work");
    await expect(broken).toContainText("show a new code");
    await broken.getByRole("button", { name: "Close" }).tap();
    await expect(broken).toHaveCount(0);
  });

  test("the scanner finds a code, and says what it cannot do", async ({ page, native, daemon }) => {
    await page.goto("/");
    const scan = page.getByRole("button", { name: "Scan a pairing code" });
    const view = dialog(page, "Scan a pairing code");
    const end = async (how: Parameters<Native["scanned"]>[0]) => {
      await scan.tap();
      await expect(view).toBeVisible();
      await expect.poll(() => native.cameraOn).toBe(true);
      native.scanned(how);
      await expect(view).toHaveCount(0);
    };
    await end({ failure: "denied" });
    await expect(page.getByRole("alert")).toHaveText(/may not use the camera.*Settings/);
    await end({ failure: "unavailable" });
    await expect(page.getByRole("alert")).toHaveText(/camera does not work here/);
    await end({ code: "https://example.com" });
    await expect(page.getByRole("alert")).toHaveText(/not a pairing code/);

    await scan.tap();
    await view.getByRole("button", { name: "Cancel" }).tap();
    await expect(view).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(native.cameraOn).toBe(false);

    await end({ code: await pairingLink(daemon) });
    await dialog(page, "Connect to this machine?")
      .getByRole("button", { name: "Connect", exact: true })
      .tap();
    await connected(page);
    expect(native.keychain).toEqual({ [daemon.url]: daemon.token });
  });

  test("a link that comes while the scanner is open is asked about", async ({
    page,
    native,
    daemon,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Scan a pairing code" }).tap();
    await expect(dialog(page, "Scan a pairing code")).toBeVisible();
    await native.open(await pairingLink(daemon));
    await expect(dialog(page, "Scan a pairing code")).toHaveCount(0);
    expect(native.cameraOn).toBe(false);
    await dialog(page, "Connect to this machine?")
      .getByRole("button", { name: "Connect", exact: true })
      .tap();
    await connected(page);
  });

  test("with a machine already: the link says which one it leaves, and both are kept", async ({
    page,
    native,
    daemon,
    other,
  }) => {
    const mine = await addRepo(daemon);
    const theirs = await addRepo(other, "teapot");
    await page.goto("/");
    await enter(page, daemon.url, daemon.token);
    await connected(page);
    await expect(page.getByRole("button", { name: mine.name })).toBeVisible();

    await native.open(await pairingLink(other));
    const ask = dialog(page, "Connect to this machine?");
    await expect(ask).toContainText(`This phone then leaves ${daemon.url}`);
    await ask.getByRole("button", { name: "Connect", exact: true }).tap();
    await connected(page);
    await expect(page.getByRole("button", { name: theirs.name })).toBeVisible();
    await expect(page.getByRole("button", { name: mine.name })).toHaveCount(0);
    expect(native.keychain).toEqual({
      [daemon.url]: daemon.token,
      [other.url]: other.token,
    });
  });
});

test.describe("the Keychain", () => {
  test("that fails: the app works, and no token is written elsewhere", async ({
    page,
    native,
    daemon,
  }) => {
    native.locked = true;
    await page.goto("/");
    await enter(page, daemon.url, daemon.token);
    await connected(page);
    expect(native.keychain).toEqual({});
    expect(await stored(page)).not.toContain(daemon.token);

    // The next launch has the address and asks for the token.
    await page.reload();
    await expect(dialog(page, "This daemon needs its token")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Address" })).toHaveValue(daemon.url);
    native.locked = false;
    await enter(page, daemon.url, daemon.token);
    await connected(page);
    await expect.poll(() => native.keychain).toEqual({ [daemon.url]: daemon.token });
  });
});

test.describe("several machines", () => {
  test("switching shows the other machine's work only", async ({ page, native, daemon, other }) => {
    const mine = await addRepo(daemon);
    const theirs = await addRepo(other, "teapot");
    await remember(native, page, daemon, other);
    await page.goto("/");
    await page.getByRole("button", { name: mine.name }).tap();
    await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();

    // The other machine is slow to say what it has: nothing of the first stands in for it.
    let answer = () => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route(`${other.url}/api/worktrees**`, async (route) => {
      await held;
      await route.continue();
    });
    await openSettings(page, "Machines");
    await page.getByRole("button", { name: "Connect to machine-2" }).tap();
    await expect(page.locator(".net-current")).toContainText("machine-2");
    await page.getByRole("button", { name: "Close settings" }).tap();
    await expect(page.getByRole("status").first()).toHaveText("Connected");
    await expect(page.getByText(mine.name).filter({ visible: true })).toHaveCount(0);

    answer();
    await page.getByRole("button", { name: theirs.name }).first().tap();
    await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
    await expect(page.getByText(mine.name).filter({ visible: true })).toHaveCount(0);
    expect(native.keychain).toEqual({
      [daemon.url]: daemon.token,
      [other.url]: other.token,
    });
  });

  test("the start screen leads to what is open on the other machine", async ({
    page,
    native,
    daemon,
    other,
  }) => {
    const here = await addRepo(daemon, "kettle");
    const there = await addRepo(other, "teapot");
    await remember(native, page, daemon, other);
    await page.goto("/");
    await expect(page.getByRole("button", { name: here.name })).toBeVisible();
    await expect(page.getByRole("button", { name: there.name })).toHaveCount(0);
    const machines = page.getByRole("list", { name: "Computers" });
    await expect(machines.getByRole("button", { name: /machine-1/ })).toHaveAttribute(
      "aria-current",
      "true",
    );
    await machines.getByRole("button", { name: /machine-2/ }).tap();
    await expect(page.getByRole("region", { name: "Open on machine-2" })).toContainText(there.name);
    await expect(page.getByRole("button", { name: here.name })).toHaveCount(0);
  });

  test("a machine that is off: another saved one is a tap away", async ({
    page,
    native,
    daemon,
    link,
  }) => {
    await remember(native, page, { url: link.url, token: daemon.token }, daemon);
    link.refuse(true);
    await page.goto("/");
    const away = dialog(page, /Can't reach/);
    await expect(away).toBeVisible();
    await away.getByRole("button", { name: "Connect to machine-2" }).tap();
    await connected(page);
    expect(await stored(page)).not.toContain(daemon.token);
  });

  test("disconnecting asks for a machine again, and keeps the saved ones", async ({
    page,
    native,
    daemon,
  }) => {
    await page.goto("/");
    await enter(page, daemon.url, daemon.token);
    await connected(page);
    await openSettings(page, "Connection");
    await page.getByRole("button", { name: "Disconnect" }).tap();
    const ask = dialog(page, "Connect to your machine");
    await expect(ask).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Token" })).toHaveValue("");

    // Saved by its address, until the daemon has said its name.
    await ask.getByRole("button", { name: /^Connect to (127\.0\.0\.1|danas-laptop)$/ }).tap();
    await connected(page);

    await page.getByRole("button", { name: "Machines", exact: true }).tap();
    await page.getByRole("button", { name: /^Forget (127\.0\.0\.1|danas-laptop)$/ }).tap();
    await page.getByRole("button", { name: "Disconnect" }).tap();
    await expect(ask).toBeVisible();
    await expect(ask.getByRole("button", { name: /^Connect to ./ })).toHaveCount(0);
    await expect.poll(() => native.keychain).toEqual({});
  });
});

test.describe("losing the machine", () => {
  test("it says so, and reconnects by itself", async ({ page, native, daemon, link }) => {
    await remember(native, page, { url: link.url, token: daemon.token });
    await page.goto("/");
    await connected(page);
    link.refuse(true);
    const away = dialog(page, /Can't reach/);
    await expect(away).toBeVisible();
    await expect(away).toContainText(link.url);

    await away.getByRole("button", { name: "Keep waiting" }).tap();
    await expect(away).toHaveCount(0);
    await expect(page.getByRole("status").first()).not.toHaveText("Connected");

    const repo = await addRepo(daemon);
    link.refuse(false);
    await connected(page);
    await expect(page.getByRole("button", { name: repo.name })).toBeVisible();
  });

  test("a message that was being typed is still there after it", async ({
    page,
    native,
    daemon,
    link,
  }) => {
    const repo = await addRepo(daemon);
    await remember(native, page, { url: link.url, token: daemon.token });
    await page.goto("/");
    await page.getByRole("button", { name: repo.name }).first().tap();
    const message = page.getByRole("textbox", { name: "Message" });
    // The workspace is settled: nobody types within a frame of opening it.
    await page.waitForLoadState("networkidle");
    await message.fill("half a thought");
    await expect(message).toHaveValue("half a thought");
    link.refuse(true);
    await expect(dialog(page, /Can't reach/)).toBeVisible();
    link.refuse(false);
    await connected(page);
    await expect(message).toHaveValue("half a thought");
  });

  test("back from the background, with sockets that died without a word", async ({
    page,
    native,
    daemon,
    link,
  }) => {
    await page.clock.install();
    await remember(native, page, { url: link.url, token: daemon.token });
    await page.goto("/");
    await connected(page);
    await page.waitForLoadState("networkidle");

    await setHidden(page, true);
    link.killSilently();
    const repo = await addRepo(daemon);
    await page.clock.fastForward(10 * 60_000);
    await setHidden(page, false);
    // Well before the stream's own check for silence, which takes 15 seconds.
    await expect(page.getByRole("button", { name: repo.name })).toBeVisible({ timeout: 6000 });
    await connected(page);

    // The new stream works: what happens now shows by itself.
    const next = await addRepo(daemon);
    await expect(page.getByRole("button", { name: next.name })).toBeVisible();
  });

  test("a daemon with a new token asks for it, though it was hardly away", async ({
    page,
    native,
    daemon,
    other,
    link,
  }) => {
    await remember(native, page, { url: link.url, token: daemon.token });
    await page.goto("/");
    await connected(page);
    // Its first look at the token is over.
    await page.waitForLoadState("networkidle");
    link.leadTo(other.url);
    const ask = dialog(page, "This daemon needs its token");
    await expect(ask).toContainText("does not accept the token saved here");
    await expect(page.getByRole("textbox", { name: "Address" })).toHaveValue(link.url);
    await enter(page, link.url, other.token);
    await connected(page);
    expect(native.keychain).toEqual({ [link.url]: other.token });
  });
});
