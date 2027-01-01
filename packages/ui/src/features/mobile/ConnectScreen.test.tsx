import { invoke } from "@tauri-apps/api/core";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useShell } from "../../app/store";
import { getDaemon, resetDaemon, setDaemon } from "../../lib/daemon";
import { saveMachine } from "../network/machines";
import { ConnectScreen } from "./ConnectScreen";
import { DAEMON, fakeDaemon, insideTauri } from "./testing";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

beforeEach(async () => {
  vi.stubGlobal("fetch", fakeDaemon());
  await resetDaemon();
  useShell.setState({ daemonStatus: "offline" });
});

async function renderScreen() {
  render(<ConnectScreen />);
  return screen.findByRole("dialog");
}

async function fill(address: string, token: string) {
  await userEvent.type(screen.getByLabelText("Address"), address);
  if (token) await userEvent.type(screen.getByLabelText("Token"), token);
  await userEvent.click(screen.getByRole("button", { name: "Connect" }));
}

describe("connect screen", () => {
  it("asks for a machine on a phone's first run, with a hint to turn on the VPN", async () => {
    const leaveTauri = insideTauri();
    try {
      vi.mocked(invoke).mockRejectedValue("this build has no embedded daemon");
      const dialog = await renderScreen();
      expect(dialog).toHaveAccessibleName("Connect to your machine");
      // The app's mark is over the heading, as decoration.
      const mark = dialog.querySelector(".ws-mark");
      expect(mark).toHaveAttribute("aria-hidden", "true");
      expect(mark?.compareDocumentPosition(screen.getByRole("heading", { level: 1 }))).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
      expect(screen.getByText(/Turn on your VPN/)).toBeInTheDocument();
      expect(screen.getByLabelText("Address")).toHaveValue("");
      expect(screen.getByLabelText("Token")).toHaveAttribute("type", "password");
      // Nothing to fall back to, so there is no way to wave it away.
      expect(screen.queryByRole("button", { name: "Keep waiting" })).not.toBeInTheDocument();
    } finally {
      leaveTauri();
    }
  });

  it("in a browser tab on the default local address, says to start the daemon, not the VPN", async () => {
    const dialog = await renderScreen();
    expect(dialog).toHaveAccessibleName("Can't reach the daemon on this machine");
    expect(dialog).toHaveTextContent(
      /http:\/\/127\.0\.0\.1:7433 isn't answering\. Start workspaced/,
    );
    expect(screen.queryByText(/Turn on your VPN/)).not.toBeInTheDocument();
    // Another machine can still be entered, starting from an empty form.
    expect(screen.getByLabelText("Address")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Keep waiting" })).toBeInTheDocument();
  });

  it("asks for the token when the daemon answers but refuses to go on without it", async () => {
    vi.stubGlobal("fetch", fakeDaemon({ base: "http://127.0.0.1:7433" }));
    useShell.setState({ daemonStatus: "online" });
    const dialog = await renderScreen();
    expect(dialog).toHaveAccessibleName("This daemon needs its token");
    expect(dialog).toHaveTextContent("it only answers with its token");
    expect(screen.queryByText(/Turn on your VPN/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Keep waiting" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Address")).toHaveValue("http://127.0.0.1:7433");

    await userEvent.type(screen.getByLabelText("Token"), "secret");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(getDaemon()).toMatchObject({ url: "http://127.0.0.1:7433", token: "secret" });
  });

  it("says so when the saved token is no longer the daemon's", async () => {
    vi.stubGlobal("fetch", fakeDaemon());
    setDaemon({ url: DAEMON, token: "old" });
    useShell.setState({ daemonStatus: "online" });
    const dialog = await renderScreen();
    expect(dialog).toHaveTextContent("it does not accept the token saved here");
  });

  it("stays away when the daemon takes the token", async () => {
    const fetch = fakeDaemon();
    vi.stubGlobal("fetch", fetch);
    setDaemon({ url: DAEMON, token: "secret" });
    useShell.setState({ daemonStatus: "online" });
    render(<ConnectScreen />);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("gives no VPN advice for a chosen daemon on this machine", async () => {
    setDaemon({ url: "http://127.0.0.1:7650" });
    const dialog = await renderScreen();
    expect(dialog).toHaveAccessibleName("Can't reach the daemon on this machine");
    expect(screen.queryByText(/Turn on your VPN/)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Address")).toHaveValue("http://127.0.0.1:7650");
  });

  it("keeps the VPN advice for a chosen machine elsewhere", async () => {
    setDaemon({ url: DAEMON, token: "secret" });
    await renderScreen();
    expect(screen.getByText(/Turn on your VPN/)).toBeInTheDocument();
  });

  it("saves the daemon once it answers and accepts the token", async () => {
    await renderScreen();
    await fill("100.64.0.2", "secret");
    expect(getDaemon()).toMatchObject({ url: DAEMON, token: "secret" });
    expect(JSON.parse(localStorage.getItem("workspace.daemon") ?? "{}")).toEqual({
      url: DAEMON,
      token: "secret",
    });
  });

  it("explains an unreachable machine and saves nothing", async () => {
    await renderScreen();
    await fill("100.64.0.9", "secret");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Couldn't reach http:\/\/100\.64\.0\.9:7433.*VPN/,
    );
    expect(localStorage.getItem("workspace.daemon")).toBeNull();
    expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled();
  });

  it("explains a wrong token and saves nothing", async () => {
    await renderScreen();
    await fill("100.64.0.2", "wrong");
    expect(await screen.findByRole("alert")).toHaveTextContent(/rejected that token/);
    expect(localStorage.getItem("workspace.daemon")).toBeNull();
  });

  it("asks for an address before checking anything", async () => {
    await renderScreen();
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Enter the address/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("goes away once the daemon is online", async () => {
    await renderScreen();
    act(() => useShell.setState({ daemonStatus: "online" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("names a saved machine that stopped answering, and lets the user keep waiting", async () => {
    setDaemon({ url: DAEMON, token: "secret" });
    const dialog = await renderScreen();
    expect(dialog).toHaveAccessibleName("Can't reach your machine");
    expect(screen.getByLabelText("Address")).toHaveValue(DAEMON);

    await userEvent.click(screen.getByRole("button", { name: "Keep waiting" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // It comes back the next time the connection drops.
    act(() => useShell.setState({ daemonStatus: "online" }));
    act(() => useShell.setState({ daemonStatus: "offline" }));
    expect(await screen.findByRole("dialog", {}, { timeout: 3000 })).toBeInTheDocument();
  });

  it("does not cover the app for a machine that is back in a moment", async () => {
    vi.useFakeTimers();
    try {
      setDaemon({ url: DAEMON, token: "secret" });
      useShell.setState({ daemonStatus: "online" });
      render(<ConnectScreen />);
      await act(() => vi.advanceTimersByTimeAsync(0));
      act(() => useShell.setState({ daemonStatus: "offline" }));
      await act(() => vi.advanceTimersByTimeAsync(1400));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      act(() => useShell.setState({ daemonStatus: "online" }));
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      act(() => useShell.setState({ daemonStatus: "offline" }));
      await act(() => vi.advanceTimersByTimeAsync(1600));
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says why a saved machine cannot be used, and stays where it is", async () => {
    saveMachine({ name: "attic", url: DAEMON, token: "old" });
    const before = getDaemon();
    await renderScreen();
    await userEvent.click(screen.getByRole("button", { name: "Connect to attic" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/attic: .*rejected that token/);
    expect(getDaemon()).toBe(before);
  });

  it("appears when a connection attempt hangs, but not for a quick one", async () => {
    vi.useFakeTimers();
    try {
      useShell.setState({ daemonStatus: "connecting" });
      render(<ConnectScreen />);
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays out of the way when the app has its own daemon (desktop)", async () => {
    const leaveTauri = insideTauri();
    try {
      vi.mocked(invoke).mockResolvedValue({ url: "http://127.0.0.1:50000", token: "t" });
      render(<ConnectScreen />);
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      expect(invoke).toHaveBeenCalledWith("daemon_info");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    } finally {
      leaveTauri();
    }
  });

  it("appears in the mobile app, where asking for the built-in daemon is refused", async () => {
    const leaveTauri = insideTauri();
    try {
      vi.mocked(invoke).mockRejectedValue("this build has no embedded daemon");
      const dialog = await renderScreen();
      expect(invoke).toHaveBeenCalledWith("daemon_info");
      expect(dialog).toHaveAccessibleName("Connect to your machine");
    } finally {
      leaveTauri();
    }
  });
});
