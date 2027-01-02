import { invoke } from "@tauri-apps/api/core";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands, runCommand } from "../../app/commands";
import { useShell } from "../../app/store";
import { getDaemon, resetDaemon, setDaemon } from "../../lib/daemon";
import feature from "./index";
import { checkMachine, loadMachines, saveMachine } from "./machines";
import type { PeersResponse, SelfInfo } from "./types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

/** Pretends to be the desktop app, whose built-in daemon is at `url`. */
function insideDesktopApp(url: string): () => void {
  Object.defineProperty(window, "__TAURI_INTERNALS__", { value: {}, configurable: true });
  vi.mocked(invoke).mockResolvedValue({ url, token: "t" });
  return () => {
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  };
}

const LOCAL = "http://127.0.0.1:7433";
const BUILD_BOX = "http://100.64.10.2:7433";

const peers: PeersResponse = {
  providers: [
    {
      id: "tailscale",
      name: "Tailscale",
      installed: true,
      running: true,
      detail: null,
      self_name: "studio-mac",
      self_addresses: ["100.64.10.1"],
    },
    {
      id: "zerotier",
      name: "ZeroTier",
      installed: false,
      running: false,
      detail: null,
      self_name: null,
      self_addresses: [],
    },
    {
      id: "netbird",
      name: "NetBird",
      installed: true,
      running: false,
      detail: "Daemon status: NeedsLogin",
      self_name: null,
      self_addresses: [],
    },
  ],
  peers: [
    {
      provider: "tailscale",
      name: "build-box",
      dns_name: "build-box.example-net.ts.net",
      addresses: ["100.64.10.2", "fd7a:115c:a1e0::a02"],
      online: true,
      os: "linux",
      workspace: {
        address: "100.64.10.2",
        port: 7433,
        url: BUILD_BOX,
        reachable: true,
        workspace: true,
        version: "0.1.0",
      },
    },
    {
      provider: "tailscale",
      name: "pocket-phone",
      dns_name: null,
      addresses: ["100.64.10.4"],
      online: true,
      os: "iOS",
      workspace: {
        address: "100.64.10.4",
        port: 7433,
        url: "http://100.64.10.4:7433",
        reachable: false,
        workspace: false,
        version: null,
      },
    },
    {
      provider: "tailscale",
      name: "old-laptop",
      dns_name: null,
      addresses: ["100.64.10.3"],
      online: false,
      os: "windows",
      workspace: null,
    },
  ],
};

const selfInfo: SelfInfo = {
  hostname: "studio-mac",
  port: 7433,
  addresses: [
    {
      provider: "tailscale",
      address: "100.64.10.1",
      url: "http://100.64.10.1:7433",
      reachable: true,
    },
  ],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

interface Remote {
  /** What `/health` answers; "down" means the connection fails. */
  health: "workspaced" | "other" | "down";
  token?: string;
}

/**
 * Stands in for the network: the local daemon's discovery routes plus any
 * number of remote machines, keyed by base URL.
 */
function network(remotes: Record<string, Remote> = {}, discovery: "ok" | "broken" = "ok") {
  const calls: { url: string; auth: string | undefined }[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    calls.push({ url, auth });
    const { origin, pathname } = new URL(url);

    const remote = remotes[origin];
    if (origin !== LOCAL && (!remote || remote.health === "down")) {
      throw new TypeError("Failed to fetch");
    }
    if (pathname === "/health") {
      return remote?.health === "other"
        ? new Response("<html>router admin</html>", { status: 200 })
        : json({ name: "workspaced", version: "0.1.0" });
    }
    if (remote?.token && auth !== `Bearer ${remote.token}`) {
      return json({ code: "unauthorized", message: "missing or wrong token" }, 401);
    }
    if (discovery === "broken") {
      return json({ code: "not_implemented", message: "not implemented yet: network" }, 501);
    }
    if (pathname === "/api/network/peers")
      return json(remote ? { providers: [], peers: [] } : peers);
    if (pathname === "/api/network/self")
      return json(remote ? { ...selfInfo, addresses: [] } : selfInfo);
    return json({ code: "not_found", message: "no such route" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

const def = Array.isArray(feature) ? feature[0] : feature;
if (!def) throw new Error("the network feature exports nothing");
const { Panel } = def;

const commandIds = () => listCommands().map((command) => command.id);

/** Runs a command the way the palette does, and waits for what it sets off. */
async function run(id: string) {
  await act(async () => {
    expect(runCommand(id)).toBe(true);
  });
}

beforeEach(async () => {
  vi.stubGlobal("fetch", vi.fn());
  await resetDaemon();
});

describe("Machines panel", () => {
  it("registers as the Machines settings panel", () => {
    expect(def).toMatchObject({ id: "network", title: "Machines", area: "settings" });
  });

  it("lists discovered machines by provider and marks the ones running Workspace", async () => {
    network();
    render(<Panel />);

    expect(screen.getByRole("status")).toHaveTextContent("Looking for machines");
    const tailscale = await screen.findByRole("region", { name: /Tailscale/ });
    const rows = within(tailscale).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent("build-box");
    expect(rows[0]).toHaveTextContent("100.64.10.2 · linux");
    expect(rows[0]).toHaveTextContent("Runs Workspace");
    expect(rows[1]).toHaveTextContent("Workspace not found");
    expect(rows[2]).toHaveTextContent("Offline");
    // The mesh's full name tells look-alike machines apart.
    expect(rows[0]).toHaveTextContent("build-box.example-net.ts.net · 100.64.10.2 · linux");

    // Installed but stopped providers explain themselves; missing ones are one quiet line.
    const netbird = screen.getByRole("region", { name: /NetBird/ });
    expect(netbird).toHaveTextContent("not connected");
    expect(netbird).toHaveTextContent("Daemon status: NeedsLogin");
    expect(screen.getByText("Not installed: ZeroTier.")).toBeInTheDocument();

    // The address to type on another device.
    expect(await screen.findByText("http://100.64.10.1:7433")).toBeInTheDocument();
  });

  it("connects to a discovered machine after asking for its token", async () => {
    const calls = network({ [BUILD_BOX]: { health: "workspaced", token: "s3cret" } });
    render(<Panel />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Connect to build-box" }));
    const form = screen.getByRole("form", { name: "Token for build-box" });
    await user.type(within(form).getByLabelText("Token for build-box"), "s3cret");
    await user.click(within(form).getByRole("button", { name: "Connect" }));

    await waitFor(() => expect(getDaemon().url).toBe(BUILD_BOX));
    expect(getDaemon().token).toBe("s3cret");
    expect(loadMachines()).toEqual([{ name: "build-box", url: BUILD_BOX, token: "s3cret" }]);

    // It was checked before switching: health first, then the token.
    const remote = calls.filter((call) => call.url.startsWith(BUILD_BOX)).slice(0, 2);
    expect(remote).toEqual([
      { url: `${BUILD_BOX}/health`, auth: undefined },
      { url: `${BUILD_BOX}/api/network/self`, auth: "Bearer s3cret" },
    ]);

    const current = screen.getByRole("region", { name: "Connected machine" });
    await waitFor(() => expect(current).toHaveTextContent("build-box"));
    expect(current).toHaveTextContent(BUILD_BOX);
    const saved = await screen.findByRole("list", { name: "Saved machines" });
    expect(within(saved).getByText("Connected")).toBeInTheDocument();
  });

  it("does not switch when the token is wrong", async () => {
    network({ [BUILD_BOX]: { health: "workspaced", token: "s3cret" } });
    render(<Panel />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Connect to build-box" }));
    const form = screen.getByRole("form", { name: "Token for build-box" });
    await user.type(within(form).getByLabelText("Token for build-box"), "nope");
    await user.click(within(form).getByRole("button", { name: "Connect" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("did not accept the token");
    expect(getDaemon().url).toBe(LOCAL);
    expect(loadMachines()).toEqual([]);
  });

  it("connects to a typed address, adding the scheme and default port", async () => {
    network({ "http://10.9.0.7:7433": { health: "workspaced", token: "wg" } });
    render(<Panel />);
    const user = userEvent.setup();
    const form = screen.getByRole("form", { name: "Connect to an address" });

    await user.type(within(form).getByLabelText("Address"), "10.9.0.7");
    await user.type(within(form).getByLabelText("Token"), "wg");
    await user.type(within(form).getByLabelText("Name (optional)"), "Garage server");
    await user.click(within(form).getByRole("button", { name: "Connect" }));

    await waitFor(() => expect(getDaemon().url).toBe("http://10.9.0.7:7433"));
    expect(loadMachines()).toEqual([
      { name: "Garage server", url: "http://10.9.0.7:7433", token: "wg" },
    ]);
    await waitFor(() => expect(within(form).getByLabelText("Address")).toHaveValue(""));
  });

  it("refuses an address that is not Workspace, or that does not answer", async () => {
    network({ "http://192.168.1.1:7433": { health: "other" } });
    render(<Panel />);
    const user = userEvent.setup();
    const form = screen.getByRole("form", { name: "Connect to an address" });
    const address = within(form).getByLabelText("Address");
    const submit = within(form).getByRole("button", { name: "Connect" });

    await user.type(address, "192.168.1.1");
    await user.click(submit);
    expect(await within(form).findByRole("alert")).toHaveTextContent("it is not Workspace");

    await user.clear(address);
    await user.type(address, "http://10.0.0.99:7433");
    await user.click(submit);
    await waitFor(() =>
      expect(within(form).getByRole("alert")).toHaveTextContent("Nothing answered at"),
    );

    await user.clear(address);
    await user.type(address, "ftp://files.example");
    await user.click(submit);
    await waitFor(() =>
      expect(within(form).getByRole("alert")).toHaveTextContent("does not look like an address"),
    );

    expect(getDaemon().url).toBe(LOCAL);
    expect(loadMachines()).toEqual([]);
  });

  it("reconnects to and forgets saved machines", async () => {
    saveMachine({ name: "Build box", url: BUILD_BOX, token: "s3cret" });
    saveMachine({ name: "Old server", url: "http://10.0.0.5:7433", token: "x" });
    network({ [BUILD_BOX]: { health: "workspaced", token: "s3cret" } });
    render(<Panel />);
    const user = userEvent.setup();
    const saved = screen.getByRole("list", { name: "Saved machines" });
    expect(within(saved).getAllByRole("listitem")).toHaveLength(2);

    // A saved machine that is switched off is reported, not connected to.
    await user.click(within(saved).getByRole("button", { name: "Connect to Old server" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Nothing answered at");
    expect(getDaemon().url).toBe(LOCAL);

    await user.click(within(saved).getByRole("button", { name: "Forget Old server" }));
    expect(within(saved).getAllByRole("listitem")).toHaveLength(1);
    expect(loadMachines().map((machine) => machine.name)).toEqual(["Build box"]);

    await user.click(within(saved).getByRole("button", { name: "Connect to Build box" }));
    await waitFor(() => expect(getDaemon()).toMatchObject({ url: BUILD_BOX, token: "s3cret" }));
  });

  it("does not push Connect for a machine where Workspace was not found", async () => {
    network();
    render(<Panel />);
    const user = userEvent.setup();
    const tailscale = await screen.findByRole("region", { name: /Tailscale/ });
    const row = within(tailscale).getAllByRole("listitem")[1] as HTMLElement;
    expect(row).toHaveTextContent("pocket-phone");
    expect(row).toHaveTextContent(/No Workspace daemon answered on port 7433\. Start workspaced/);
    expect(within(row).queryByRole("button", { name: /^Connect/ })).not.toBeInTheDocument();

    // Still possible, as a quiet second choice.
    const anyway = within(row).getByRole("button", { name: "Try pocket-phone anyway" });
    expect(anyway).toHaveClass("net-button-quiet");
    await user.click(anyway);
    expect(within(row).getByRole("form", { name: "Token for pocket-phone" })).toBeInTheDocument();

    // Machines that run it, or were not asked, keep the plain button.
    expect(screen.getByRole("button", { name: "Connect to build-box" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect to old-laptop" })).toBeInTheDocument();
  });

  it("in the desktop app, goes back to this Mac", async () => {
    const leave = insideDesktopApp("http://127.0.0.1:50000");
    try {
      network({ [BUILD_BOX]: { health: "workspaced" } });
      setDaemon({ url: BUILD_BOX, token: "s3cret" });
      render(<Panel />);
      const user = userEvent.setup();
      const current = screen.getByRole("region", { name: "Connected machine" });
      expect(current).toHaveTextContent(BUILD_BOX);

      await user.click(await within(current).findByRole("button", { name: "Back to this Mac" }));
      await waitFor(() => expect(getDaemon().url).toBe("http://127.0.0.1:50000"));
      await waitFor(() => expect(current).toHaveTextContent("This Mac"));
      expect(localStorage.getItem("workspace.daemon")).toBeNull();
      expect(within(current).queryByRole("button")).not.toBeInTheDocument();
    } finally {
      leave();
    }
  });

  it("with no daemon of its own, offers Disconnect, never Back to this Mac", async () => {
    network({ [BUILD_BOX]: { health: "workspaced" } });
    setDaemon({ url: BUILD_BOX, token: "s3cret" });
    render(<Panel />);
    const user = userEvent.setup();
    const current = screen.getByRole("region", { name: "Connected machine" });
    // Let the question "is there a built-in daemon?" be answered first.
    await screen.findByRole("region", { name: /Tailscale|Machines on your network/ });
    await waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Back to this Mac" })).not.toBeInTheDocument();

    await user.click(within(current).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(getDaemon().url).toBe(LOCAL));
    expect(localStorage.getItem("workspace.daemon")).toBeNull();
    await waitFor(() =>
      expect(within(current).queryByRole("button", { name: "Disconnect" })).not.toBeInTheDocument(),
    );
    // Nothing was chosen any more, so there is nothing left to undo.
    expect(
      within(current).queryByRole("button", { name: /Disconnect|Back to/ }),
    ).not.toBeInTheDocument();
  });

  it("a browser tab on the local daemon is told so, and is not sent Back to this Mac", async () => {
    network();
    setDaemon({ url: LOCAL });
    render(<Panel />);
    const current = screen.getByRole("region", { name: "Connected machine" });
    expect(await within(current).findByText(`Local daemon · ${LOCAL}`)).toBeInTheDocument();
    await screen.findByRole("region", { name: /Tailscale/ });
    expect(screen.queryByRole("button", { name: "Back to this Mac" })).not.toBeInTheDocument();
  });

  it("still offers manual connect when discovery is unavailable", async () => {
    network({}, "broken");
    render(<Panel />);
    expect(await screen.findByText(/Could not look for machines/)).toHaveTextContent(
      "not implemented yet: network.",
    );
    expect(screen.getByRole("form", { name: "Connect to an address" })).toBeInTheDocument();
    expect(screen.getByText("Machines you connect to are remembered here.")).toBeInTheDocument();
  });
});

describe("how to reach the connected machine from elsewhere", () => {
  /** The panel on a daemon that says this about itself; everything else as usual. */
  function on(info: SelfInfo, daemon: Parameters<typeof setDaemon>[0] = { url: LOCAL }) {
    network();
    const usual = fetch;
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
      if (input.endsWith("/api/network/self")) return Promise.resolve(json(info));
      if (input.endsWith("/api/network/phone")) return Promise.resolve(json(phoneOff));
      return usual(input, init);
    });
    setDaemon(daemon);
    render(<Panel />);
    return screen.getByRole("region", { name: "Connected machine" });
  }
  const phoneOff = { on: false, port: null, urls: [], local_url: null, problem: null };
  const closed: SelfInfo = {
    ...selfInfo,
    port: 9000,
    addresses: selfInfo.addresses.map((address) => ({ ...address, reachable: false })),
  };

  it("gives the command that opens a daemon which only answers on its own machine", async () => {
    const current = on(closed);
    await waitFor(() =>
      expect(current).toHaveTextContent(
        "this daemon only answers on the machine itself. To reach it from another device, run this there and keep it running: workspaced --host 100.64.10.1 --port 9000 --token <a-long-secret>",
      ),
    );
  });

  it("offers the switch for phones with the app's built-in daemon, and no command", async () => {
    const current = on(closed, { url: "http://127.0.0.1:50000", embedded: true });
    expect(
      await within(current).findByRole("switch", { name: "Let your phone connect" }),
    ).not.toBeChecked();
    expect(current).not.toHaveTextContent("workspaced");
  });

  it("offers no switch with a daemon that is not built in", async () => {
    const current = on(closed);
    await waitFor(() => expect(current).toHaveTextContent("workspaced --host"));
    expect(within(current).queryByRole("switch")).toBeNull();
  });

  it("says so when the machine is on no mesh network", async () => {
    const current = on({ ...selfInfo, addresses: [] });
    await waitFor(() => expect(current).toHaveTextContent("is not on a mesh network"));
  });
});

describe("Machines panel without a mesh network", () => {
  it("names the ones it knows, and looks again on Refresh", async () => {
    network();
    let installed = false;
    const usual = fetch;
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
      input.includes("/api/network/peers") && !installed
        ? Promise.resolve(json({ providers: [], peers: [] }))
        : usual(input, init),
    );
    render(<Panel />);
    expect(await screen.findByText(/No mesh network was found/)).toHaveTextContent("Tailscale");

    installed = true;
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("build-box")).toBeInTheDocument();
    expect(screen.queryByText(/No mesh network was found/)).not.toBeInTheDocument();
  });

  it("lists a machine whose address is not known, with nothing to connect to", async () => {
    network();
    const usual = fetch;
    const nowhere = { ...peers.peers[2], name: "ghost", addresses: [] };
    vi.stubGlobal("fetch", (input: string, init?: RequestInit) =>
      input.includes("/api/network/peers")
        ? Promise.resolve(json({ ...peers, peers: [nowhere] }))
        : usual(input, init),
    );
    render(<Panel />);
    const row = (await screen.findByText("ghost")).closest("li") as HTMLElement;
    expect(row).toHaveTextContent("address unknown");
    expect(within(row).queryByRole("button")).not.toBeInTheDocument();
  });
});

describe("Machines panel with an unexpected daemon", () => {
  it("does not break when the daemon answers with a different shape", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({})),
    );
    render(<Panel />);
    expect(await screen.findByText(/Could not look for machines/)).toHaveTextContent(
      "unexpected answer",
    );
    expect(screen.getByRole("form", { name: "Connect to an address" })).toBeInTheDocument();
  });
});

describe("checkMachine", () => {
  it("asks for a token when the machine needs one and none was given", async () => {
    network({ [BUILD_BOX]: { health: "workspaced", token: "s3cret" } });
    expect(await checkMachine(BUILD_BOX, "")).toEqual({
      ok: false,
      message: "That machine needs a token. Enter the one workspaced was started with.",
    });
    expect(await checkMachine(BUILD_BOX, "s3cret")).toEqual({ ok: true, version: "0.1.0" });
  });

  it("says the connection dropped when only the first question was answered", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/health")) return json({ name: "workspaced", version: "0.1.0" });
      throw new TypeError("Failed to fetch");
    });
    expect(await checkMachine(BUILD_BOX, "s3cret")).toEqual({
      ok: false,
      message: `The connection to ${BUILD_BOX} dropped while checking the token.`,
    });
  });

  it("gives up on a machine that never answers", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError")));
        }),
    );
    try {
      const checked = checkMachine(BUILD_BOX, "");
      await vi.advanceTimersByTimeAsync(5000);
      expect(await checked).toMatchObject({
        ok: false,
        message: expect.stringContaining("Nothing answered"),
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("saved machines", () => {
  it("ignores damaged storage", () => {
    localStorage.setItem("workspace.network.machines", "{not json");
    expect(loadMachines()).toEqual([]);
    localStorage.setItem(
      "workspace.network.machines",
      JSON.stringify([{ name: "ok", url: "http://a:1", token: "" }, { name: 3 }, null]),
    );
    expect(loadMachines()).toEqual([{ name: "ok", url: "http://a:1", token: "" }]);
  });
});

describe("Machines commands", () => {
  const { Background } = def;
  if (!Background) throw new Error("the network feature has no Background");

  beforeEach(() => useShell.setState({ settings: null }));

  it("are there while the settings page is closed", () => {
    network();
    render(<Background />);
    expect(
      listCommands()
        .filter((command) => command.group === "Machines")
        .map((command) => [command.id, command.title, command.shortcut]),
    ).toEqual([
      ["network.connect", "Connect to another machine", undefined],
      ["network.reset", "Back to this machine", undefined],
      ["network.refresh", "Refresh machines", undefined],
    ]);
  });

  it("opens the Machines page to connect", async () => {
    network();
    render(<Background />);
    await run("network.connect");
    expect(useShell.getState().settings).toBe("network");
  });

  it("goes back to this machine, and offers that only away from the built-in daemon", async () => {
    network();
    render(<Background />);
    act(() => setDaemon({ url: BUILD_BOX, token: "s3cret" }));

    await run("network.reset");
    await waitFor(() => expect(getDaemon().url).toBe(LOCAL));

    act(() => setDaemon({ url: LOCAL, embedded: true }));
    expect(commandIds()).not.toContain("network.reset");
  });

  it("makes the open page look for machines again", async () => {
    const calls = network();
    render(
      <>
        <Background />
        <Panel />
      </>,
    );
    await screen.findByRole("region", { name: /Tailscale/ });
    const searches = () => calls.filter((call) => call.url.includes("/api/network/peers")).length;
    const before = searches();

    await run("network.refresh");
    await waitFor(() => expect(searches()).toBe(before + 1));
    expect(useShell.getState().settings).toBe("network");
  });
});
