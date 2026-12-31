import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settleConfirm, useOverlays } from "../../app/overlays";
import { type DaemonTarget, setDaemon } from "../../lib/daemon";
import { Dictation } from "./Dictation";
import { audioRoute } from "./route";
import type { ModelsConfig } from "./types";

const LOCAL = "http://127.0.0.1:7433";
const command: ModelsConfig = {
  speech_to_text: {
    selected: "whisper.cpp",
    backends: [{ name: "whisper.cpp", kind: "command", program: "whisper-cli", args: ["{input}"] }],
  },
};
const server = (base_url: string): ModelsConfig => ({
  speech_to_text: {
    selected: "server",
    backends: [{ name: "server", kind: "http", base_url, model: "small" }],
  },
});

describe("where a recording goes", () => {
  const away = (config: ModelsConfig, daemon: DaemonTarget) => audioRoute(config, daemon)?.away;

  it("stays here with a local daemon and a program or a server on this machine", () => {
    expect(away(command, { url: LOCAL })).toEqual([]);
    expect(away(command, { url: "http://tauri.local", embedded: true })).toEqual([]);
    expect(away(server("http://localhost:8000/v1"), { url: LOCAL })).toEqual([]);
    expect(away(server("http://[::1]:8000/v1"), { url: LOCAL })).toEqual([]);
  });

  it("names every other machine on the way", () => {
    expect(away(server("https://api.example.com/v1"), { url: LOCAL })).toEqual(["api.example.com"]);
    expect(away(command, { url: "http://100.64.0.2:7433" })).toEqual(["100.64.0.2:7433"]);
    expect(away(server("http://10.0.0.5:8000/v1"), { url: "http://100.64.0.2:7433" })).toEqual([
      "100.64.0.2:7433",
      "10.0.0.5:8000",
    ]);
    // Looks local, is not.
    expect(away(server("http://127.0.0.1.example.com/v1"), { url: LOCAL })).toEqual([
      "127.0.0.1.example.com",
    ]);
  });

  it("is nowhere without a selected backend", () => {
    expect(audioRoute({ speech_to_text: { backends: [] } }, { url: LOCAL })).toBeNull();
  });
});

/** Stands in for the microphone: nothing is recorded on the machine that runs the tests. */
const getUserMedia = vi.fn();
class FakeRecorder {
  state = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["spoken"], { type: this.mimeType }) });
    this.onstop?.();
  }
}

let config: ModelsConfig;
let heard: string;
const onText = vi.fn();
const onError = vi.fn();

beforeEach(() => {
  localStorage.clear();
  onText.mockReset();
  onError.mockReset();
  getUserMedia.mockReset().mockResolvedValue({ getTracks: () => [] });
  heard = " fix the login ";
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.stubGlobal("fetch", async (url: string) =>
    String(url).endsWith("/config")
      ? new Response(JSON.stringify(config))
      : new Response(JSON.stringify({ text: heard, backend: "x", duration_ms: 1 })),
  );
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  useOverlays.setState({ confirm: null, toasts: [] });
  setDaemon({ url: LOCAL });
});
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "mediaDevices");
});

const press = async (name: string) => userEvent.click(await screen.findByRole("button", { name }));
const asked = () => useOverlays.getState().confirm;

describe("dictating in a text bar", () => {
  it("records at once when the backend is on this computer, and says where the recording goes", async () => {
    config = command;
    render(<Dictation onText={onText} onError={onError} />);
    await press("Dictate");
    await press("Stop dictating");
    await waitFor(() => expect(onText).toHaveBeenCalledWith("fix the login"));
    expect(asked()).toBeNull();
    expect(screen.getByRole("button", { name: "Dictate" })).toHaveAttribute(
      "title",
      "Dictate. The recording goes to whisper.cpp, on this computer.",
    );
  });

  it("asks before the first recording that leaves the computer, once for each place", async () => {
    config = server("https://api.example.com/v1");
    render(<Dictation onText={onText} onError={onError} />);
    await press("Dictate");
    await waitFor(() => expect(asked()?.body).toContain("sent to api.example.com"));
    act(() => settleConfirm(false));
    await screen.findByRole("button", { name: "Dictate" });
    expect(getUserMedia).not.toHaveBeenCalled();

    await press("Dictate");
    await waitFor(() => expect(asked()).not.toBeNull());
    act(() => settleConfirm(true));
    await press("Stop dictating");
    await waitFor(() => expect(onText).toHaveBeenCalledTimes(1));

    await press("Dictate");
    await press("Stop dictating");
    await waitFor(() => expect(onText).toHaveBeenCalledTimes(2));
    expect(asked()).toBeNull();

    config = server("https://other.example.com/v1");
    await press("Dictate");
    await waitFor(() => expect(asked()?.body).toContain("other.example.com"));
    act(() => settleConfirm(false));
  });

  it("records nothing when no model is set up, and says where to add one", async () => {
    config = { speech_to_text: { backends: [] } };
    render(<Dictation onText={onText} onError={onError} />);
    await press("Dictate");
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(expect.stringContaining("Settings, Local models")),
    );
    expect(getUserMedia).not.toHaveBeenCalled();
    // An earlier problem is over with the next press.
    config = command;
    await press("Dictate");
    expect(onError).toHaveBeenLastCalledWith(null);
  });

  it("says so when no words were heard", async () => {
    config = command;
    heard = " ";
    render(<Dictation onText={onText} onError={onError} />);
    await press("Dictate");
    await press("Stop dictating");
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("No words were heard in the recording."),
    );
    expect(onText).not.toHaveBeenCalled();
  });
});
