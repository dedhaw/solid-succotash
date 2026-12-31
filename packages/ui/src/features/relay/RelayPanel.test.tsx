import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands, runCommand } from "../../app/commands";
import { DaemonError, setDaemon } from "../../lib/daemon";
import type { DaemonEvent } from "../../lib/events";
import { Background } from "./Background";
import feature from "./index";
import { RelayPanel } from "./RelayPanel";
import type { RelayStatus } from "./types";

const { api, subscribe, unsubscribe } = vi.hoisted(() => ({
  api: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
}));

vi.mock("../../lib/daemon", async (original) => ({
  ...(await original<typeof import("../../lib/daemon")>()),
  api,
}));
vi.mock("../../lib/events", () => ({ subscribe }));

const SECRET = "registration-secret";
const TOKEN = "3f9c0d5e6a7b4c8d9e0f1a2b3c4d5e6f";
const DAEMON_URL = "http://127.0.0.1:7433";
const PUBLIC_URL = "https://relay.example.com/m/0123456789abcdef0123456789abcdef";

function status(overrides: Partial<RelayStatus> = {}): RelayStatus {
  return {
    state: "disconnected",
    relay_url: null,
    machine_id: null,
    public_url: null,
    local_url: null,
    secret_env: null,
    has_secret: false,
    insecure: false,
    last_error: null,
    connected_at_ms: null,
    ...overrides,
  };
}

const connected = status({
  state: "connected",
  relay_url: "https://relay.example.com",
  machine_id: "0123456789abcdef0123456789abcdef",
  public_url: PUBLIC_URL,
  local_url: "http://127.0.0.1:7433",
  has_secret: true,
  connected_at_ms: 1,
});

/** Delivers a daemon event to the panel's subscription for its topic. */
function publish(event: Partial<DaemonEvent>) {
  const full = { topic: "relay", kind: "status", payload: null, ts_ms: 0, ...event };
  const calls = subscribe.mock.calls as [(event: DaemonEvent) => void, string][];
  const call = calls.filter(([, topic]) => topic === full.topic).pop();
  act(() => call?.[0](full));
}

/** Replaces the clipboard, which jsdom does not provide. */
function stubClipboard(clipboard: unknown) {
  Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
}

beforeEach(() => {
  api.mockReset();
  subscribe.mockReset();
  unsubscribe.mockReset();
  subscribe.mockReturnValue(unsubscribe);
  localStorage.clear();
  // What a browser tab starts with: a local daemon and no token.
  setDaemon({ url: DAEMON_URL });
});

describe("Relay settings panel", () => {
  it("is registered as a settings panel titled Relay", () => {
    expect(feature).toMatchObject({ id: "relay", title: "Relay", area: "settings" });
  });

  it("shows loading, then the disconnected form", async () => {
    let resolve: (value: RelayStatus) => void = () => {};
    api.mockReturnValue(new Promise<RelayStatus>((r) => (resolve = r)));
    render(<RelayPanel />);
    expect(screen.getByText("Loading…")).toBeInTheDocument();

    await act(async () => resolve(status()));
    expect(screen.getByText("Not connected")).toBeInTheDocument();
    expect(api).toHaveBeenCalledWith("/api/relay/status");
    expect(screen.getByLabelText("Relay URL")).toHaveValue("");
    // Nothing to connect to yet, nothing to disconnect from.
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Disconnect" })).toBeDisabled();
    expect(screen.queryByText("URL for cloud agents")).not.toBeInTheDocument();
  });

  it("explains a failed load and retries", async () => {
    api.mockRejectedValueOnce(new DaemonError(500, "internal", "daemon is not reachable"));
    render(<RelayPanel />);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load the relay status: daemon is not reachable",
    );

    api.mockResolvedValueOnce(status());
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Not connected")).toBeInTheDocument();
  });

  it("connects with the URL and secret, then follows live status events", async () => {
    api.mockResolvedValueOnce(status());
    render(<RelayPanel />);
    await screen.findByText("Not connected");

    await userEvent.type(screen.getByLabelText("Relay URL"), "https://relay.example.com");
    await userEvent.type(screen.getByLabelText("Registration secret"), SECRET);
    expect(screen.getByLabelText("Registration secret")).toHaveAttribute("type", "password");

    api.mockResolvedValueOnce({ ...connected, state: "connecting", connected_at_ms: null });
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect(api).toHaveBeenLastCalledWith("/api/relay/connect", {
      method: "POST",
      body: { relay_url: "https://relay.example.com", secret: SECRET },
    });
    expect(await screen.findByText("Connecting…")).toBeInTheDocument();
    // The page drops its copy of the secret once the daemon has it.
    expect(screen.getByLabelText("Registration secret")).toHaveValue("");
    expect(screen.queryByText("URL for cloud agents")).not.toBeInTheDocument();
    expect(subscribe).toHaveBeenCalledWith(expect.any(Function), "relay");

    publish({ payload: connected });
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.getByText(PUBLIC_URL)).toBeInTheDocument();
    expect(screen.getByText(/api\/agents\/sessions/)).toHaveTextContent(
      `${PUBLIC_URL}/api/agents/sessions`,
    );
    expect(document.body).not.toHaveTextContent(SECRET);

    // A dropped link shows up without the user doing anything.
    publish({
      payload: {
        ...connected,
        state: "connecting",
        last_error: "the connection to the relay was lost",
      },
    });
    expect(screen.getByText("Connecting…")).toBeInTheDocument();
    expect(screen.getByText(/the connection to the relay was lost/)).toBeInTheDocument();
    expect(screen.queryByText("URL for cloud agents")).not.toBeInTheDocument();
  });

  it("keeps the reason a relay could not be reached when it arrives before the answer", async () => {
    api.mockResolvedValueOnce(status());
    render(<RelayPanel />);
    await screen.findByText("Not connected");
    await userEvent.type(screen.getByLabelText("Relay URL"), "http://127.0.0.1:9");

    // The connection is refused at once: the event with the reason is
    // delivered while `connect` is still on its way back with an older view.
    const trying = status({ state: "connecting", relay_url: "http://127.0.0.1:9" });
    const failing = { ...trying, last_error: "could not reach the relay: connection failed" };
    let answer: (value: RelayStatus) => void = () => {};
    api.mockReturnValueOnce(new Promise<RelayStatus>((resolve) => (answer = resolve)));
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    publish({ payload: failing });

    api.mockResolvedValueOnce(failing);
    await act(async () => answer(trying));
    expect(api).toHaveBeenLastCalledWith("/api/relay/status");
    expect(screen.getByText("Connecting…")).toBeInTheDocument();
    expect(screen.getByText(/could not reach the relay: connection failed/)).toBeInTheDocument();
  });

  it("ignores events that are not a relay status", async () => {
    api.mockResolvedValueOnce(connected);
    render(<RelayPanel />);
    await screen.findByText("Connected");
    publish({ kind: "something-else", payload: status() });
    publish({ payload: null });
    expect(screen.getByText("Connected")).toBeInTheDocument();
  });

  it("reuses the saved URL and held secret when the secret is left blank", async () => {
    api.mockResolvedValueOnce(
      status({ relay_url: "https://relay.example.com", has_secret: true, public_url: PUBLIC_URL }),
    );
    render(<RelayPanel />);
    expect(await screen.findByLabelText("Relay URL")).toHaveValue("https://relay.example.com");
    expect(screen.getByText(/Leave this blank to reuse it/)).toBeInTheDocument();

    api.mockResolvedValueOnce(connected);
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(api).toHaveBeenLastCalledWith("/api/relay/connect", {
      method: "POST",
      body: { relay_url: "https://relay.example.com" },
    });
  });

  it("shows why connecting failed and keeps what was typed", async () => {
    api.mockResolvedValueOnce(status());
    render(<RelayPanel />);
    await screen.findByText("Not connected");
    await userEvent.type(screen.getByLabelText("Relay URL"), "https://relay.example.com");
    await userEvent.type(screen.getByLabelText("Registration secret"), SECRET);

    api.mockRejectedValueOnce(
      new DaemonError(
        400,
        "invalid",
        "the daemon at http://127.0.0.1:7433 answers without a token",
      ),
    );
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("answers without a token");
    expect(screen.getByText("Not connected")).toBeInTheDocument();
    expect(screen.getByLabelText("Relay URL")).toHaveValue("https://relay.example.com");
    expect(screen.getByLabelText("Registration secret")).toHaveValue(SECRET);
    expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled();
  });

  it("asks for the daemon's own address when the daemon cannot find itself", async () => {
    api.mockResolvedValueOnce(status({ relay_url: "https://relay.example.com" }));
    render(<RelayPanel />);
    await screen.findByText("Not connected");
    expect(screen.queryByLabelText("The daemon's own address")).not.toBeInTheDocument();

    api.mockRejectedValueOnce(new DaemonError(400, "own_address", "could not reach itself"));
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("could not reach itself");

    await userEvent.type(screen.getByLabelText("The daemon's own address"), DAEMON_URL);
    api.mockResolvedValueOnce(connected);
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(api).toHaveBeenLastCalledWith("/api/relay/connect", {
      method: "POST",
      body: { relay_url: "https://relay.example.com", local_url: DAEMON_URL },
    });
    expect(await screen.findByText("URL for cloud agents")).toBeInTheDocument();
  });

  it("reports a refused registration from the daemon's status", async () => {
    api.mockResolvedValueOnce(
      status({
        relay_url: "https://relay.example.com",
        last_error: "the relay rejected the registration secret",
      }),
    );
    render(<RelayPanel />);
    expect(
      await screen.findByText("the relay rejected the registration secret"),
    ).toBeInTheDocument();
    expect(screen.getByText("Not connected")).toBeInTheDocument();
  });

  it("copies the cloud agent URL", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard({ writeText });
    api.mockResolvedValueOnce(connected);
    render(<RelayPanel />);

    await user.click(await screen.findByRole("button", { name: "Copy URL" }));
    expect(writeText).toHaveBeenCalledWith(PUBLIC_URL);
    expect(await screen.findByText("Copied the URL.")).toBeInTheDocument();

    writeText.mockRejectedValueOnce(new Error("denied"));
    await user.click(screen.getByRole("button", { name: "Copy URL" }));
    expect(await screen.findByText(/Could not copy/)).toBeInTheDocument();
  });

  it("keeps the daemon's token masked until asked, then shows the real command", async () => {
    const user = userEvent.setup();
    setDaemon({ url: DAEMON_URL, token: TOKEN });
    api.mockResolvedValueOnce(connected);
    render(<RelayPanel />);
    await screen.findByText("Connected");

    // Both halves a cloud agent needs are offered, the token unreadable.
    expect(screen.getByText(PUBLIC_URL)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Daemon token" })).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(TOKEN);
    expect(document.body).not.toHaveTextContent("$WORKSPACE_TOKEN");
    expect(screen.getByText(/api\/agents\/sessions/)).toHaveTextContent("Bearer ••••");

    await user.click(screen.getByRole("button", { name: "Reveal token" }));
    expect(screen.getByTestId("relay-token")).toHaveTextContent(TOKEN);
    const example = screen.getByText(/api\/agents\/sessions/);
    expect(example).toHaveTextContent(`Authorization: Bearer ${TOKEN}"`);
    expect(example).toHaveTextContent(`${PUBLIC_URL}/api/agents/sessions`);
    expect(document.body).not.toHaveTextContent("$WORKSPACE_TOKEN");

    await user.click(screen.getByRole("button", { name: "Hide token" }));
    expect(document.body).not.toHaveTextContent(TOKEN);
    // A stable token on a daemon the user runs: nothing to warn about.
    expect(screen.queryByText(/Every time the app restarts/)).not.toBeInTheDocument();
  });

  it("copies the token and the whole command without putting the token on screen", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard({ writeText });
    setDaemon({ url: DAEMON_URL, token: TOKEN });
    api.mockResolvedValueOnce(connected);
    render(<RelayPanel />);

    await user.click(await screen.findByRole("button", { name: "Copy token" }));
    expect(writeText).toHaveBeenLastCalledWith(TOKEN);
    expect(await screen.findByText("Copied the token.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Copy command" }));
    expect(writeText).toHaveBeenLastCalledWith(
      `curl -H "Authorization: Bearer ${TOKEN}" \\\n  ${PUBLIC_URL}/api/agents/sessions`,
    );
    expect(await screen.findByText(/Copied the command/)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(TOKEN);
  });

  it("shows the token for copying by hand when the clipboard is not available", async () => {
    const user = userEvent.setup();
    // What a page served over plain HTTP gets.
    stubClipboard(undefined);
    setDaemon({ url: DAEMON_URL, token: TOKEN });
    api.mockResolvedValueOnce(connected);
    render(<RelayPanel />);

    await user.click(await screen.findByRole("button", { name: "Copy token" }));
    expect(await screen.findByText(/Could not copy. The token is now shown/)).toBeInTheDocument();
    expect(screen.getByTestId("relay-token")).toHaveTextContent(TOKEN);
  });

  it("warns that the desktop app's own daemon gets a new token on every restart", async () => {
    setDaemon({ url: DAEMON_URL, token: TOKEN, embedded: true });
    api.mockResolvedValueOnce(connected);
    render(<RelayPanel />);
    await screen.findByText("Connected");

    const warning = screen.getByText(/Every time the app restarts/);
    expect(warning).toHaveTextContent("new token");
    expect(warning).toHaveTextContent("connect again");
    expect(warning).toHaveTextContent("WORKSPACE_TOKEN");
    expect(document.body).not.toHaveTextContent(TOKEN);
  });

  it("names the daemon's variable when the app does not know the token", async () => {
    api.mockResolvedValueOnce(connected);
    render(<RelayPanel />);
    await screen.findByText("Connected");
    expect(screen.getByText(/api\/agents\/sessions/)).toHaveTextContent("Bearer $WORKSPACE_TOKEN");
    expect(screen.queryByRole("button", { name: "Reveal token" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy command" })).not.toBeInTheDocument();
  });

  it("hides a revealed token again when the daemon changes", async () => {
    const user = userEvent.setup();
    setDaemon({ url: DAEMON_URL, token: TOKEN });
    api.mockResolvedValueOnce(connected);
    render(<RelayPanel />);
    await user.click(await screen.findByRole("button", { name: "Reveal token" }));
    expect(screen.getByTestId("relay-token")).toHaveTextContent(TOKEN);

    // Every text that was in the page, also one that was replaced at once.
    const watch = new MutationObserver(() => {});
    watch.observe(document.body, {
      characterData: true,
      characterDataOldValue: true,
      subtree: true,
    });
    act(() => setDaemon({ url: DAEMON_URL, token: "another-token" }));
    const drawn = watch
      .takeRecords()
      .map((record) => record.oldValue)
      .join("\n");
    watch.disconnect();
    expect(screen.getByRole("button", { name: "Reveal token" })).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("another-token");
    expect(drawn).toContain(TOKEN);
    expect(drawn).not.toContain("another-token");
  });

  it("reloads the status when the event stream comes back", async () => {
    api.mockResolvedValueOnce(connected);
    render(<RelayPanel />);
    await screen.findByText("Connected");

    // The relay dropped while no events could arrive.
    api.mockResolvedValueOnce(
      status({ relay_url: "https://relay.example.com", last_error: "the relay went away" }),
    );
    publish({ topic: "connection", kind: "open", payload: {} });
    expect(await screen.findByText("Not connected")).toBeInTheDocument();
    expect(screen.getByText("the relay went away")).toBeInTheDocument();
  });

  it("disconnects", async () => {
    api.mockResolvedValueOnce(connected);
    render(<RelayPanel />);
    await screen.findByText("Connected");
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeEnabled();

    api.mockResolvedValueOnce({ ...connected, state: "disconnected", connected_at_ms: null });
    await userEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(api).toHaveBeenLastCalledWith("/api/relay/disconnect", { method: "POST" });
    expect(await screen.findByText("Not connected")).toBeInTheDocument();
    expect(screen.queryByText("URL for cloud agents")).not.toBeInTheDocument();
    // The URL stays filled in for next time.
    expect(screen.getByLabelText("Relay URL")).toHaveValue("https://relay.example.com");
  });

  it("says why disconnecting failed, and stays connected", async () => {
    api.mockResolvedValueOnce(connected);
    render(<RelayPanel />);
    const button = await screen.findByRole("button", { name: "Disconnect" });
    api.mockRejectedValueOnce(new DaemonError(500, "internal", "daemon is not reachable"));
    await userEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("daemon is not reachable");
    expect(screen.getByText("URL for cloud agents")).toBeInTheDocument();
    expect(button).toBeEnabled();
  });

  it("warns about plain HTTP to another machine and names an env-var secret", async () => {
    api.mockResolvedValueOnce(
      status({
        relay_url: "http://relay.example.com",
        insecure: true,
        secret_env: "WORKSPACE_RELAY_SECRET",
        has_secret: true,
      }),
    );
    render(<RelayPanel />);
    expect(await screen.findByText(/plain HTTP on another machine/)).toBeInTheDocument();
    expect(screen.getByText(/WORKSPACE_RELAY_SECRET environment variable/)).toBeInTheDocument();
  });

  it("stops listening for events when it goes away", async () => {
    api.mockResolvedValueOnce(status());
    const { unmount } = render(<RelayPanel />);
    await screen.findByText("Not connected");
    unmount();
    expect(unsubscribe).toHaveBeenCalled();
  });
});

describe("Relay commands", () => {
  const ids = () =>
    listCommands()
      .filter((command) => command.group === "Relay")
      .map((command) => command.id);

  it("has a Background on the feature, and nothing to offer while disconnected", async () => {
    expect(feature).toMatchObject({ Background });
    api.mockResolvedValue(status());
    render(<Background />);
    await act(async () => {});
    expect(api).toHaveBeenCalledWith("/api/relay/status");
    expect(ids()).toEqual([]);
  });

  it("offers nothing when the relay's state cannot be read", async () => {
    api.mockRejectedValue(new DaemonError(0, "unreachable", "daemon unreachable"));
    render(<Background />);
    await act(async () => {});
    expect(ids()).toEqual([]);
  });

  it("disconnects and copies the URL once connected", async () => {
    api.mockResolvedValue(connected);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(<Background />);
    await act(async () => {});
    expect(ids()).toEqual(["relay.disconnect", "relay.copyUrl"]);

    await act(async () => {
      runCommand("relay.copyUrl");
    });
    expect(writeText).toHaveBeenCalledWith(PUBLIC_URL);

    api.mockResolvedValue(status({ relay_url: "https://relay.example.com", has_secret: true }));
    await act(async () => {
      runCommand("relay.disconnect");
    });
    expect(api).toHaveBeenCalledWith("/api/relay/disconnect", { method: "POST" });
    expect(ids()).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("follows the daemon's status events: connecting can be stopped, but has no URL yet", async () => {
    api.mockResolvedValue(status());
    render(<Background />);
    await act(async () => {});
    publish({ payload: status({ state: "connecting", relay_url: "https://relay.example.com" }) });
    expect(ids()).toEqual(["relay.disconnect"]);
    publish({ payload: connected });
    expect(ids()).toEqual(["relay.disconnect", "relay.copyUrl"]);
  });
});
