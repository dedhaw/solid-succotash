import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listCommands, runCommand } from "../../app/commands";
import { useShell } from "../../app/store";
import { setDaemon } from "../../lib/daemon";
import { useModelsAsk } from "./commands";
import feature from "./index";
import { joinedArgLines, ModelsPanel, splitJoinedArgs } from "./ModelsPanel";
import type { Backend, ModelsConfig } from "./types";

const WHISPER: Backend = {
  name: "whisper.cpp",
  kind: "command",
  program: "whisper-cli",
  args: ["-f", "{input}"],
};
const SERVER: Backend = {
  name: "speaches",
  kind: "http",
  base_url: "http://127.0.0.1:8000/v1",
  model: "small",
  api_key_env: "SPEACHES_KEY",
};

function config(selected: string | undefined, ...backends: Backend[]): ModelsConfig {
  return { speech_to_text: { selected, backends } };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

interface Call {
  method: string;
  path: string;
  body: unknown;
}

/**
 * A fake daemon. GET returns `stored`; PUT replaces it unless `rejectSave` is
 * set; POST /test returns `testResponse`.
 */
function daemon(initial: ModelsConfig) {
  const state = {
    stored: initial,
    rejectSave: null as string | null,
    testResponse: json({ ok: true, backend: "whisper.cpp", duration_ms: 42, output: "" }),
    calls: [] as Call[],
  };
  const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    const call: Call = {
      method: init.method ?? "GET",
      path: new URL(url).pathname,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    };
    state.calls.push(call);
    if (call.path === "/api/models/config" && call.method === "GET") return json(state.stored);
    if (call.path === "/api/models/config" && call.method === "PUT") {
      if (state.rejectSave) return json({ code: "invalid", message: state.rejectSave }, 400);
      state.stored = call.body as ModelsConfig;
      return json(state.stored);
    }
    if (call.path === "/api/models/test") return state.testResponse;
    return json({ code: "not_found", message: "no such route" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return state;
}

function saves(state: { calls: Call[] }) {
  return state.calls.filter((call) => call.method === "PUT").map((call) => call.body);
}

beforeEach(() => {
  setDaemon({ url: "http://daemon:7433" });
});

describe("Local models panel", () => {
  it("is registered as a settings panel", () => {
    expect(feature).toMatchObject({ id: "models", title: "Local models", area: "settings" });
  });

  it("shows a loading line, then an empty state that says what to add", async () => {
    daemon(config(undefined));
    render(<ModelsPanel />);
    expect(screen.getByRole("heading", { name: "Local models" })).toBeInTheDocument();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(await screen.findByText(/No speech-to-text model yet/)).toBeInTheDocument();
    expect(screen.getByText(/Add a backend and select it to try dictation/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Record" })).not.toBeInTheDocument();
  });

  it("copes with a daemon that returns an empty object", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({})));
    render(<ModelsPanel />);
    expect(await screen.findByText(/No speech-to-text model yet/)).toBeInTheDocument();
  });

  it("explains a failed load and can retry", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(json({ code: "internal", message: "config.toml is not valid" }, 500))
      .mockResolvedValueOnce(json(config("whisper.cpp", WHISPER)));
    vi.stubGlobal("fetch", fetchMock);
    render(<ModelsPanel />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not load your local models: config.toml is not valid",
    );
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("radio", { name: /whisper\.cpp/ })).toBeChecked();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("lists backends with the selected one checked", async () => {
    daemon(config("speaches", WHISPER, SERVER));
    render(<ModelsPanel />);
    const radios = await screen.findAllByRole("radio");
    expect(radios).toHaveLength(2);
    expect(screen.getByRole("radio", { name: /whisper\.cpp/ })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: /speaches/ })).toBeChecked();
    expect(screen.getByText("Command: whisper-cli -f {input}")).toBeInTheDocument();
    expect(screen.getByText("Server: http://127.0.0.1:8000/v1 (small)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Record" })).toBeInTheDocument();
  });

  it("adds a command backend, one argument per line, and selects the first one", async () => {
    const state = daemon(config(undefined));
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Add a backend" }));

    const form = within(screen.getByRole("form", { name: "Add backend" }));
    expect(form.getByText(/For whisper\.cpp/)).toBeInTheDocument();
    // The example is laid out the way the box must be filled in.
    expect(screen.getByRole("form").querySelector("pre")?.textContent).toBe(
      "-m\n/path/to/model.bin\n-f\n{input}\n-nt\n-np",
    );
    await userEvent.type(form.getByLabelText("Name"), "my whisper");
    await userEvent.type(form.getByLabelText("Program"), "/opt/bin/whisper-cli");
    await userEvent.type(
      form.getByLabelText("Arguments"),
      "-m{Enter}/models/base with space.bin{Enter}{Enter}-f{Enter}{{input}",
    );
    await userEvent.type(form.getByLabelText("Timeout (seconds)"), "30");
    await userEvent.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(saves(state)).toHaveLength(1));
    expect(saves(state)[0]).toEqual({
      speech_to_text: {
        selected: "my whisper",
        backends: [
          {
            name: "my whisper",
            kind: "command",
            program: "/opt/bin/whisper-cli",
            args: ["-m", "/models/base with space.bin", "-f", "{input}"],
            timeout_secs: 30,
          },
        ],
      },
    });
    // The form closes and the new backend is listed and in use.
    expect(await screen.findByRole("radio", { name: /my whisper/ })).toBeChecked();
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
  });

  it("switches fields with the kind and saves a server backend with a key variable", async () => {
    const state = daemon(config("whisper.cpp", WHISPER));
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Add a backend" }));
    const form = within(screen.getByRole("form", { name: "Add backend" }));

    expect(form.queryByLabelText("Base URL")).not.toBeInTheDocument();
    await userEvent.selectOptions(form.getByLabelText("Kind"), "OpenAI-compatible server");
    expect(form.queryByLabelText("Program")).not.toBeInTheDocument();
    expect(form.getByText(/not the key itself/)).toBeInTheDocument();

    // The example fills in a working shape to edit.
    await userEvent.click(form.getByRole("button", { name: "Fill in an example" }));
    expect(form.getByLabelText("Base URL")).toHaveValue("http://127.0.0.1:8000/v1");
    expect(form.getByLabelText("Model")).toHaveValue("Systran/faster-whisper-small");

    await userEvent.clear(form.getByLabelText("Name"));
    await userEvent.type(form.getByLabelText("Name"), "localai");
    await userEvent.type(form.getByLabelText("API key variable"), "LOCALAI_API_KEY");
    await userEvent.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(saves(state)).toHaveLength(1));
    expect(saves(state)[0]).toEqual({
      speech_to_text: {
        // Adding a second backend does not change which one is in use.
        selected: "whisper.cpp",
        backends: [
          WHISPER,
          {
            name: "localai",
            kind: "http",
            base_url: "http://127.0.0.1:8000/v1",
            model: "Systran/faster-whisper-small",
            api_key_env: "LOCALAI_API_KEY",
          },
        ],
      },
    });
  });

  it("fills in the whisper.cpp example for a command", async () => {
    daemon(config(undefined));
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Add a backend" }));
    await userEvent.click(screen.getByRole("button", { name: "Fill in an example" }));
    expect(screen.getByLabelText("Program")).toHaveValue("whisper-cli");
    expect((screen.getByLabelText("Arguments") as HTMLTextAreaElement).value).toContain("{input}");
  });

  it("warns about a command line typed on one line and splits it on request", async () => {
    const state = daemon(config(undefined));
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Add a backend" }));
    const form = within(screen.getByRole("form", { name: "Add backend" }));
    expect(form.queryByRole("button", { name: "Split into one per line" })).toBeNull();

    await userEvent.type(form.getByLabelText("Name"), "w");
    await userEvent.type(form.getByLabelText("Program"), "whisper-cli");
    await userEvent.type(
      form.getByLabelText("Arguments"),
      '-m "/models/my base.bin" -f {{input} -nt -np',
    );
    expect(form.getByRole("status")).toHaveTextContent("single argument");

    await userEvent.click(form.getByRole("button", { name: "Split into one per line" }));
    expect(form.getByLabelText("Arguments")).toHaveValue(
      "-m\n/models/my base.bin\n-f\n{input}\n-nt\n-np",
    );
    expect(form.queryByRole("status")).toBeNull();

    await userEvent.click(form.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(saves(state)).toHaveLength(1));
    expect(saves(state)[0]).toMatchObject({
      speech_to_text: {
        backends: [{ args: ["-m", "/models/my base.bin", "-f", "{input}", "-nt", "-np"] }],
      },
    });
  });

  it("only flags lines that look like several arguments", () => {
    // One argument per line, including a path with a space: nothing to fix.
    const good = "-m\n/models/base with space.bin\n-f\n{input}";
    expect(joinedArgLines(good)).toEqual([]);
    expect(splitJoinedArgs(good)).toBe(good);
    expect(joinedArgLines("{input}")).toEqual([]);
    expect(joinedArgLines("")).toEqual([]);

    // An option and its value sharing a line, among correct lines.
    expect(joinedArgLines("-m model.bin\n-f\n{input}")).toEqual(["-m model.bin"]);
    expect(splitJoinedArgs("-m model.bin\n-f\n{input}")).toBe("-m\nmodel.bin\n-f\n{input}");
    // A whole command on the only line, even when it does not start with "-".
    expect(joinedArgLines("{input} --language en")).toEqual(["{input} --language en"]);
    expect(splitJoinedArgs("--file='a b.wav' {input}")).toBe("--file=a b.wav\n{input}");
  });

  it("keeps the form open and shows the daemon's reason when a save is refused", async () => {
    const state = daemon(config(undefined));
    state.rejectSave = 'speech-to-text backend "x": one argument must contain {input}';
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Add a backend" }));
    await userEvent.type(screen.getByLabelText("Name"), "x");
    await userEvent.type(screen.getByLabelText("Program"), "whisper-cli");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("one argument must contain {input}");
    expect(screen.getByRole("form", { name: "Add backend" })).toBeInTheDocument();
    expect(screen.getByLabelText("Program")).toHaveValue("whisper-cli");
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
  });

  it("edits a backend, and a renamed selected backend stays selected", async () => {
    const state = daemon(config("speaches", WHISPER, SERVER));
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit speaches" }));

    const form = within(screen.getByRole("form", { name: "Edit backend" }));
    expect(form.getByLabelText("Kind")).toHaveValue("http");
    expect(form.getByLabelText("Base URL")).toHaveValue("http://127.0.0.1:8000/v1");
    expect(form.getByLabelText("API key variable")).toHaveValue("SPEACHES_KEY");

    await userEvent.clear(form.getByLabelText("Name"));
    await userEvent.type(form.getByLabelText("Name"), "faster");
    await userEvent.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(saves(state)).toHaveLength(1));
    expect(saves(state)[0]).toEqual(config("faster", WHISPER, { ...SERVER, name: "faster" }));
  });

  it("saves a changed address and model, and keeps the timeout and the selection", async () => {
    const slow: Backend = { ...SERVER, timeout_secs: 300 };
    const state = daemon(config("whisper.cpp", WHISPER, slow));
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit speaches" }));
    const form = within(screen.getByRole("form", { name: "Edit backend" }));
    expect(form.getByLabelText("Timeout (seconds)")).toHaveValue(300);
    await userEvent.clear(form.getByLabelText("Base URL"));
    await userEvent.type(form.getByLabelText("Base URL"), " http://gpu-box:9000/v1 ");
    await userEvent.clear(form.getByLabelText("Model"));
    await userEvent.type(form.getByLabelText("Model"), "large-v3");
    await userEvent.click(form.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(saves(state)).toHaveLength(1));
    expect(saves(state)[0]).toEqual(
      config("whisper.cpp", WHISPER, {
        ...slow,
        base_url: "http://gpu-box:9000/v1",
        model: "large-v3",
      }),
    );
  });

  it("removing a backend that is not selected keeps the selection", async () => {
    const state = daemon(config("whisper.cpp", WHISPER, SERVER));
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Remove speaches" }));
    await waitFor(() => expect(saves(state)).toHaveLength(1));
    expect(saves(state)[0]).toEqual(config("whisper.cpp", WHISPER));
  });

  it("shows what the model made of a recording, and drops it when the next one fails", async () => {
    const speech = [{ text: "hello there" }, { text: "" }, null];
    const state = daemon(config("whisper.cpp", WHISPER));
    const daemonFetch = fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (!url.includes("/api/models/transcribe")) return daemonFetch(url, init);
      const next = speech.shift();
      return Promise.resolve(
        next ? json(next) : json({ code: "backend_failed", message: "no model" }, 502),
      );
    });
    vi.stubGlobal(
      "MediaRecorder",
      class {
        state = "inactive";
        mimeType = "audio/webm";
        ondataavailable: ((event: { data: Blob }) => void) | null = null;
        onstop: (() => void) | null = null;
        start() {
          this.state = "recording";
        }
        stop() {
          this.state = "inactive";
          this.ondataavailable?.({ data: new Blob(["spoken"]) });
          this.onstop?.();
        }
      },
    );
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [] }) },
    });
    try {
      render(<ModelsPanel />);
      const record = async () => {
        await userEvent.click(await screen.findByRole("button", { name: "Record" }));
        await userEvent.click(await screen.findByRole("button", { name: "Stop" }));
      };
      await record();
      expect(await screen.findByLabelText("Transcript")).toHaveTextContent("hello there");
      await record();
      expect(await screen.findByText("(The model returned no text.)")).toBeInTheDocument();
      await record();
      expect(await screen.findByRole("alert")).toHaveTextContent("Transcription failed: no model");
      expect(screen.queryByLabelText("Transcript")).not.toBeInTheDocument();
      expect(saves(state)).toHaveLength(0);
    } finally {
      Reflect.deleteProperty(navigator, "mediaDevices");
    }
  });

  it("cancelling the form saves nothing", async () => {
    const state = daemon(config("whisper.cpp", WHISPER));
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Edit whisper.cpp" }));
    await userEvent.type(screen.getByLabelText("Program"), "-changed");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("form")).not.toBeInTheDocument();
    expect(saves(state)).toHaveLength(0);
  });

  it("selects another backend", async () => {
    const state = daemon(config("whisper.cpp", WHISPER, SERVER));
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("radio", { name: /speaches/ }));
    await waitFor(() => expect(saves(state)).toHaveLength(1));
    expect(saves(state)[0]).toEqual(config("speaches", WHISPER, SERVER));
    await waitFor(() => expect(screen.getByRole("radio", { name: /speaches/ })).toBeChecked());
  });

  it("removes a backend and moves the selection off it", async () => {
    const state = daemon(config("whisper.cpp", WHISPER, SERVER));
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Remove whisper.cpp" }));
    await waitFor(() => expect(saves(state)).toHaveLength(1));
    expect(saves(state)[0]).toEqual(config("speaches", SERVER));
    await waitFor(() =>
      expect(screen.queryByRole("radio", { name: /whisper\.cpp/ })).not.toBeInTheDocument(),
    );
  });

  it("tests a backend and shows that it works", async () => {
    const state = daemon(config("whisper.cpp", WHISPER, SERVER));
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Test speaches" }));

    expect(await screen.findByText("Works. Answered in 42 ms.")).toBeInTheDocument();
    const call = state.calls.find((entry) => entry.path === "/api/models/test");
    expect(call).toMatchObject({
      method: "POST",
      body: { task: "speech_to_text", backend: "speaches" },
    });
  });

  it("shows why a backend test failed", async () => {
    const state = daemon(config("whisper.cpp", WHISPER));
    state.testResponse = json({
      ok: false,
      backend: "whisper.cpp",
      duration_ms: 3,
      error: "program not found: whisper-cli",
    });
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Test whisper.cpp" }));
    expect(await screen.findByText("Failed: program not found: whisper-cli")).toBeInTheDocument();
  });

  it("says so when the test request itself fails", async () => {
    const state = daemon(config("whisper.cpp", WHISPER));
    state.testResponse = json({ code: "not_found", message: "there is no backend named x" }, 404);
    render(<ModelsPanel />);
    await userEvent.click(await screen.findByRole("button", { name: "Test whisper.cpp" }));
    expect(
      await screen.findByText("Could not run the test: there is no backend named x"),
    ).toBeInTheDocument();
  });
});

describe("Local models commands", () => {
  const Background = Array.isArray(feature) ? undefined : feature.Background;
  if (!Background) throw new Error("the models feature has no Background");

  beforeEach(() => {
    useShell.setState({ settings: null });
    useModelsAsk.setState({ addAsked: false });
  });

  it("opens the settings page on its add-a-backend form", async () => {
    daemon(config("whisper.cpp", WHISPER));
    render(<Background />);
    expect(listCommands().find((command) => command.id === "models.addBackend")).toMatchObject({
      title: "Add a speech-to-text backend",
      group: "Local models",
    });

    await act(async () => {
      expect(runCommand("models.addBackend")).toBe(true);
    });
    expect(useShell.getState().settings).toBe("models");

    // The shell mounts the page once settings open.
    render(<ModelsPanel />);
    expect(await screen.findByRole("form", { name: "Add backend" })).toBeInTheDocument();
    // The request is spent: closing the form does not bring it back.
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Add a backend" })).toBeInTheDocument();
  });

  it("opens the form on a page that is already showing, without discarding an edit", async () => {
    daemon(config("whisper.cpp", WHISPER));
    render(
      <>
        <Background />
        <ModelsPanel />
      </>,
    );
    await userEvent.click(await screen.findByRole("button", { name: "Edit whisper.cpp" }));
    await act(async () => {
      runCommand("models.addBackend");
    });
    expect(screen.getByRole("form", { name: "Edit backend" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => {
      runCommand("models.addBackend");
    });
    expect(screen.getByRole("form", { name: "Add backend" })).toBeInTheDocument();
  });
});
