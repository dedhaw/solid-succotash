import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setDaemon } from "../../lib/daemon";
import { MAX_RECORDING_MS, VoiceInput } from "./VoiceInput";

const fetchMock = vi.fn();
const stopTrack = vi.fn();
const getUserMedia = vi.fn();
let recorders: FakeRecorder[] = [];

/** Stands in for the browser's MediaRecorder: one chunk, delivered on stop. */
class FakeRecorder {
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm;codecs=opus";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly stream: unknown) {
    recorders.push(this);
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["spoken words"], { type: this.mimeType }) });
    this.onstop?.();
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function named(name: string) {
  const error = new Error(name);
  error.name = name;
  return error;
}

beforeEach(() => {
  recorders = [];
  fetchMock.mockReset();
  stopTrack.mockReset();
  getUserMedia.mockReset();
  getUserMedia.mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  setDaemon({ url: "http://daemon:7433", token: "secret" });
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "mediaDevices");
});

describe("VoiceInput", () => {
  it("records, sends the audio to the daemon and hands back the text", async () => {
    fetchMock.mockResolvedValue(json({ text: "hello there", backend: "whisper", duration_ms: 5 }));
    const onText = vi.fn();
    render(<VoiceInput onText={onText} language="en" />);

    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    const stop = await screen.findByRole("button", { name: "Stop" });
    expect(stop).toHaveAttribute("aria-pressed", "true");
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(fetchMock).not.toHaveBeenCalled();

    await userEvent.click(stop);
    await waitFor(() => expect(onText).toHaveBeenCalledWith("hello there"));

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://daemon:7433/api/models/transcribe?language=en");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer secret",
      "Content-Type": "audio/webm;codecs=opus",
    });
    expect(init.body).toBeInstanceOf(Blob);
    expect((init.body as Blob).size).toBe("spoken words".length);

    // The microphone is released and the button is ready again.
    expect(stopTrack).toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: "Dictate" })).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("explains a denied microphone permission", async () => {
    getUserMedia.mockRejectedValue(named("NotAllowedError"));
    const onText = vi.fn();
    const onError = vi.fn();
    render(<VoiceInput onText={onText} onError={onError} />);

    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Microphone access was denied");
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("Microphone access was denied"));
    expect(onText).not.toHaveBeenCalled();
    expect(recorders).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Dictate" })).toBeEnabled();
  });

  it("says so when there is no microphone", async () => {
    getUserMedia.mockRejectedValue(named("NotFoundError"));
    render(<VoiceInput onText={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No microphone was found.");
  });

  it("points to settings when no model is configured", async () => {
    fetchMock.mockResolvedValue(
      json({ code: "not_configured", message: "no speech-to-text backend is selected" }, 409),
    );
    const onText = vi.fn();
    render(<VoiceInput onText={onText} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "No speech-to-text model is set up. Add one in Settings, Local models.",
    );
    expect(onText).not.toHaveBeenCalled();
    expect(stopTrack).toHaveBeenCalled();
  });

  it("shows the model's own error when transcription fails", async () => {
    fetchMock.mockResolvedValue(
      json(
        { code: "backend_failed", message: "the command ended with exit code 1: no model" },
        502,
      ),
    );
    render(<VoiceInput onText={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Transcription failed: the command ended with exit code 1: no model",
    );
  });

  it("reports that recording is unavailable instead of throwing", async () => {
    Reflect.deleteProperty(navigator, "mediaDevices");
    render(<VoiceInput onText={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Recording is not available in this window.",
    );
  });

  it("says a plain http page cannot record, instead of blaming permissions", async () => {
    // What a browser gives a page on http://<some-ip>: no mediaDevices at all.
    Reflect.deleteProperty(navigator, "mediaDevices");
    vi.stubGlobal("isSecureContext", false);
    const onError = vi.fn();
    render(<VoiceInput onText={vi.fn()} onError={onError} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The browser only allows recording on a secure page.");
    expect(alert).toHaveTextContent("https");
    expect(alert).not.toHaveTextContent("denied");
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("secure page"));
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Dictate" })).toBeEnabled();
  });

  it("tells the failure modes apart", async () => {
    const shown = new Set<string>();
    for (const name of ["NotAllowedError", "NotFoundError", "NotReadableError"]) {
      getUserMedia.mockRejectedValueOnce(named(name));
      const { unmount } = render(<VoiceInput onText={vi.fn()} />);
      await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
      shown.add((await screen.findByRole("alert")).textContent ?? "");
      unmount();
    }
    expect(shown.size).toBe(3);
  });

  it("clears an earlier error when recording starts again", async () => {
    getUserMedia.mockRejectedValueOnce(named("NotAllowedError"));
    render(<VoiceInput onText={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    await screen.findByRole("alert");
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    await screen.findByRole("button", { name: "Stop" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("releases the microphone and sends nothing if removed mid-recording", async () => {
    const onText = vi.fn();
    const { unmount } = render(<VoiceInput onText={onText} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    await screen.findByRole("button", { name: "Stop" });

    unmount();

    expect(stopTrack).toHaveBeenCalled();
    expect(recorders[0]?.state).toBe("inactive");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onText).not.toHaveBeenCalled();
  });

  it("says so when the microphone is taken, or the recorder cannot start", async () => {
    getUserMedia.mockRejectedValueOnce(named("NotReadableError"));
    const { unmount } = render(<VoiceInput onText={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("in use by another app");
    unmount();

    vi.spyOn(FakeRecorder.prototype, "start").mockImplementationOnce(() => {
      throw named("InvalidStateError");
    });
    render(<VoiceInput onText={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Recording could not be started.");
    // The microphone was already open: it does not stay on.
    expect(stopTrack).toHaveBeenCalled();
  });

  it("lets go of the microphone when removed before permission is given", async () => {
    let allow: (media: unknown) => void = () => {};
    getUserMedia.mockReturnValue(
      new Promise((resolve) => {
        allow = resolve;
      }),
    );
    const { unmount } = render(<VoiceInput onText={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    expect(screen.getByRole("button", { name: "Starting…" })).toBeDisabled();
    unmount();
    allow({ getTracks: () => [{ stop: stopTrack }] });
    await waitFor(() => expect(stopTrack).toHaveBeenCalledTimes(1));
    expect(recorders).toHaveLength(0);
  });

  it("recovers when the recorder breaks off", async () => {
    render(<VoiceInput onText={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    await screen.findByRole("button", { name: "Stop" });
    act(() => recorders[0]?.onerror?.());
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dictate" })).toBeEnabled();
    expect(stopTrack).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not send an empty recording", async () => {
    render(<VoiceInput onText={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    const stop = await screen.findByRole("button", { name: "Stop" });
    const recorder = recorders[0] as FakeRecorder;
    const deliver = recorder.ondataavailable;
    recorder.ondataavailable = () => deliver?.({ data: new Blob([]) });
    await userEvent.click(stop);
    expect(await screen.findByRole("alert")).toHaveTextContent("Nothing was recorded.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Dictate" })).toBeEnabled();
  });

  it("says the daemon could not be reached, and keeps quiet about it once removed", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { unmount } = render(<VoiceInput onText={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not reach the daemon");
    unmount();

    let answer: (response: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const onText = vi.fn();
    const later = render(<VoiceInput onText={onText} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    await userEvent.click(await screen.findByRole("button", { name: "Stop" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    later.unmount();
    await act(async () => answer(json({ text: "too late", backend: "whisper", duration_ms: 5 })));
    expect(onText).not.toHaveBeenCalled();
  });

  it("can be disabled", () => {
    render(<VoiceInput onText={vi.fn()} disabled label="Speak" />);
    expect(screen.getByRole("button", { name: "Speak" })).toBeDisabled();
  });

  it("does not touch the microphone until what comes before agrees", async () => {
    const before = vi.fn().mockResolvedValue(false);
    render(<VoiceInput onText={vi.fn()} before={before} />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    expect(before).toHaveBeenCalledTimes(1);
    expect(getUserMedia).not.toHaveBeenCalled();
    before.mockResolvedValue(true);
    await userEvent.click(await screen.findByRole("button", { name: "Dictate" }));
    expect(await screen.findByRole("button", { name: "Stop" })).toBeInTheDocument();
  });

  it("ends a recording whose button goes off the screen, and keeps the words", async () => {
    fetchMock.mockResolvedValue(json({ text: "half a", backend: "whisper", duration_ms: 5 }));
    const onText = vi.fn();
    const { rerender } = render(<VoiceInput onText={onText} shown />);
    await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
    await screen.findByRole("button", { name: "Stop" });
    rerender(<VoiceInput onText={onText} shown={false} />);
    await waitFor(() => expect(onText).toHaveBeenCalledWith("half a"));
    expect(stopTrack).toHaveBeenCalled();
  });

  it("ends by itself before the recording is too long to be taken", async () => {
    fetchMock.mockResolvedValue(json({ text: "long", backend: "whisper", duration_ms: 5 }));
    const onText = vi.fn();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<VoiceInput onText={onText} />);
      await act(async () => screen.getByRole("button", { name: "Dictate" }).click());
      expect(recorders[0]?.state).toBe("recording");
      await act(async () => vi.advanceTimersByTime(MAX_RECORDING_MS));
      expect(recorders[0]?.state).toBe("inactive");
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => expect(onText).toHaveBeenCalledWith("long"));
  });
});
