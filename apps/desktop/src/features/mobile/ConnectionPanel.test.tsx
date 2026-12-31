import { invoke } from "@tauri-apps/api/core";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useShell } from "../../app/store";
import { getDaemon, resetDaemon, setDaemon } from "../../lib/daemon";
import { ConnectionPanel } from "./ConnectionPanel";
import { DAEMON, fakeDaemon, insideTauri } from "./testing";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

beforeEach(async () => {
  vi.stubGlobal("fetch", fakeDaemon());
  await resetDaemon();
  useShell.setState({ daemonStatus: "online" });
});

function fact(term: string): HTMLElement {
  const value = screen.getByText(term, { selector: "dt" }).nextElementSibling;
  if (!(value instanceof HTMLElement)) throw new Error(`no value for ${term}`);
  return value;
}

describe("Connection panel", () => {
  it("shows a chosen remote daemon without revealing its token", () => {
    setDaemon({ url: DAEMON, token: "secret" });
    render(<ConnectionPanel />);
    expect(screen.getByRole("heading", { name: "Connection" })).toBeInTheDocument();
    expect(fact("Daemon")).toHaveTextContent(DAEMON);
    expect(fact("Kind")).toHaveTextContent("Another machine");
    expect(fact("Status")).toHaveTextContent("Connected");
    expect(fact("Token")).toHaveTextContent("Set");
    expect(screen.queryByText(/secret/)).not.toBeInTheDocument();
  });

  it("calls a daemon on this machine local, with no VPN advice, outside the desktop app", async () => {
    // A browser tab (`make dev-web`) pointed at the daemon on the same machine.
    setDaemon({ url: "http://127.0.0.1:7433" });
    render(<ConnectionPanel />);
    expect(fact("Kind")).toHaveTextContent("This machine (local daemon)");
    // Wait until the panel knows there is no built-in daemon.
    expect(await screen.findByText(/Disconnecting forgets this machine/)).toBeInTheDocument();
    expect(screen.queryByText(/Another machine/)).not.toBeInTheDocument();
    expect(screen.queryByText(/VPN/)).not.toBeInTheDocument();
  });

  it.each(["http://localhost:7650", "http://[::1]:7433"])(
    "treats %s as this machine too",
    (url) => {
      setDaemon({ url });
      render(<ConnectionPanel />);
      expect(fact("Kind")).toHaveTextContent("This machine (local daemon)");
    },
  );

  it("keeps the VPN advice for a remote machine on a device with no daemon", async () => {
    setDaemon({ url: DAEMON, token: "secret" });
    render(<ConnectionPanel />);
    expect(await screen.findByText(/Turn on your VPN/)).toBeInTheDocument();
  });

  it("says to start the daemon when the local one is not answering", async () => {
    setDaemon({ url: "http://127.0.0.1:7433" });
    useShell.setState({ daemonStatus: "offline" });
    render(<ConnectionPanel />);
    const panel = screen.getByRole("region", { name: "Connection" });
    await waitFor(() => expect(panel).toHaveTextContent(/Start workspaced on this machine/));
    expect(screen.queryByText(/VPN/)).not.toBeInTheDocument();
  });

  it("follows the shell's connection status", () => {
    setDaemon({ url: DAEMON, token: "secret" });
    useShell.setState({ daemonStatus: "offline" });
    render(<ConnectionPanel />);
    expect(fact("Status")).toHaveTextContent("Not reachable");
  });

  it("says when the daemon is the one built into the app", async () => {
    const leaveTauri = insideTauri();
    try {
      vi.mocked(invoke).mockResolvedValue({ url: "http://127.0.0.1:50000", token: "t" });
      await resetDaemon();
      render(<ConnectionPanel />);
      expect(invoke).toHaveBeenCalledWith("daemon_info");
      expect(fact("Daemon")).toHaveTextContent("http://127.0.0.1:50000");
      expect(fact("Kind")).toHaveTextContent("Built into this app");
      expect(
        screen.getByRole("button", { name: "Connect to another machine" }),
      ).toBeInTheDocument();
      // There is nothing to disconnect from.
      expect(screen.queryByRole("button", { name: "Disconnect" })).not.toBeInTheDocument();
    } finally {
      leaveTauri();
    }
  });

  it("on desktop, disconnecting from a remote machine returns to the built-in daemon", async () => {
    const leaveTauri = insideTauri();
    try {
      vi.mocked(invoke).mockResolvedValue({ url: "http://127.0.0.1:50000", token: "t" });
      setDaemon({ url: DAEMON, token: "secret" });
      render(<ConnectionPanel />);
      expect(await screen.findByText(/goes back to the daemon built into this app/)).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Disconnect" }));
      await waitFor(() => expect(fact("Kind")).toHaveTextContent("Built into this app"));
      expect(getDaemon().url).toBe("http://127.0.0.1:50000");
    } finally {
      leaveTauri();
    }
  });

  it("disconnects: forgets the machine and falls back to the default", async () => {
    setDaemon({ url: DAEMON, token: "secret" });
    render(<ConnectionPanel />);
    await userEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(fact("Daemon")).toHaveTextContent("http://127.0.0.1:7433"));
    expect(fact("Kind")).toHaveTextContent("none chosen");
    expect(fact("Token")).toHaveTextContent("None");
    expect(localStorage.getItem("workspace.daemon")).toBeNull();
  });

  it("changes to another machine only after it passes the checks", async () => {
    setDaemon({ url: DAEMON, token: "secret" });
    vi.stubGlobal("fetch", fakeDaemon({ base: "http://100.64.0.7:7433", token: "other" }));
    render(<ConnectionPanel />);
    await userEvent.click(screen.getByRole("button", { name: "Change" }));

    const address = screen.getByLabelText("Address");
    expect(address).toHaveValue(DAEMON);
    // Changing machine starts with an empty token field.
    expect(screen.getByLabelText("Token")).toHaveValue("");

    await userEvent.clear(address);
    await userEvent.type(address, "100.64.0.7");
    await userEvent.type(screen.getByLabelText("Token"), "wrong");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/rejected that token/);
    expect(getDaemon().url).toBe(DAEMON);

    await userEvent.clear(screen.getByLabelText("Token"));
    await userEvent.type(screen.getByLabelText("Token"), "other");
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(fact("Daemon")).toHaveTextContent("http://100.64.0.7:7433"));
    expect(getDaemon()).toMatchObject({ url: "http://100.64.0.7:7433", token: "other" });
    expect(screen.queryByLabelText("Address")).not.toBeInTheDocument();
  });

  it("cancels a change without touching the connection", async () => {
    setDaemon({ url: DAEMON, token: "secret" });
    render(<ConnectionPanel />);
    await userEvent.click(screen.getByRole("button", { name: "Change" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Address")).not.toBeInTheDocument();
    expect(getDaemon()).toMatchObject({ url: DAEMON, token: "secret" });
  });
});
