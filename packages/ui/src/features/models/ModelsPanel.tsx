import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { getConfig, saveConfig, testBackend } from "./api";
import { useModelsAsk } from "./commands";
import type { Backend, ModelsConfig, TaskConfig, TestResult } from "./types";
import { VoiceInput } from "./VoiceInput";
import "./models.css";
import { Loader, LoaderMark } from "../../app/ui/Loader";

/** The form's fields, all as text, for both kinds at once. */
interface Draft {
  name: string;
  kind: Backend["kind"];
  program: string;
  /** One argument per line. */
  args: string;
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  timeout: string;
}

const EMPTY_DRAFT: Draft = {
  name: "",
  kind: "command",
  program: "",
  args: "",
  baseUrl: "",
  model: "",
  apiKeyEnv: "",
  timeout: "",
};

const EXAMPLES: Record<Backend["kind"], Partial<Draft>> = {
  command: {
    name: "whisper.cpp",
    program: "whisper-cli",
    args: [
      "-m",
      "/path/to/ggml-base.en.bin",
      "-f",
      "{input}",
      "-l",
      "{language}",
      "-nt",
      "-np",
    ].join("\n"),
  },
  http: {
    name: "local server",
    baseUrl: "http://127.0.0.1:8000/v1",
    model: "Systran/faster-whisper-small",
  },
};

/** The short example under the arguments box, one argument per line. */
const HINT_ARGS = ["-m", "/path/to/model.bin", "-f", "{input}", "-nt", "-np"];

function toDraft(backend: Backend): Draft {
  const timeout = backend.timeout_secs === undefined ? "" : String(backend.timeout_secs);
  if (backend.kind === "command") {
    return {
      ...EMPTY_DRAFT,
      name: backend.name,
      kind: "command",
      program: backend.program,
      args: backend.args.join("\n"),
      timeout,
    };
  }
  return {
    ...EMPTY_DRAFT,
    name: backend.name,
    kind: "http",
    baseUrl: backend.base_url,
    model: backend.model,
    apiKeyEnv: backend.api_key_env ?? "",
    timeout,
  };
}

function fromDraft(draft: Draft): Backend {
  const seconds = Number.parseInt(draft.timeout, 10);
  const timeout_secs = Number.isFinite(seconds) ? seconds : undefined;
  const name = draft.name.trim();
  if (draft.kind === "command") {
    return {
      name,
      kind: "command",
      program: draft.program.trim(),
      args: draft.args
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
      timeout_secs,
    };
  }
  return {
    name,
    kind: "http",
    base_url: draft.baseUrl.trim(),
    model: draft.model.trim(),
    api_key_env: draft.apiKeyEnv.trim() || undefined,
    timeout_secs,
  };
}

/**
 * Splits text the way a shell would split a command line: on spaces, keeping
 * quoted parts together. Only used to offer a fix; nothing is run through it.
 */
function words(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)) {
    found.push(match[0].replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single));
  }
  return found;
}

/**
 * Whether a line of the arguments box looks like several arguments typed the
 * way they would be in a terminal. Each line is passed to the program as one
 * argument, so `-m model.bin` on a line can never work.
 */
function looksJoined(line: string, onlyLine: boolean): boolean {
  const trimmed = line.trim();
  return /\s/.test(trimmed) && (onlyLine || trimmed.startsWith("-"));
}

function argLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim().length > 0);
}

/** The lines that look like several arguments in one. */
export function joinedArgLines(text: string): string[] {
  const lines = argLines(text);
  return lines.filter((line) => looksJoined(line, lines.length === 1)).map((line) => line.trim());
}

/** The arguments box with those lines split, one argument per line. */
export function splitJoinedArgs(text: string): string {
  const lines = argLines(text);
  return lines
    .flatMap((line) => (looksJoined(line, lines.length === 1) ? words(line) : [line.trim()]))
    .join("\n");
}

function summary(backend: Backend): string {
  return backend.kind === "command"
    ? `Command: ${[backend.program, ...backend.args].join(" ")}`
    : `Server: ${backend.base_url} (${backend.model})`;
}

/** A config with every field present, whatever the daemon sent. */
function normalise(config: Partial<ModelsConfig> | undefined): ModelsConfig {
  const stt = config?.speech_to_text;
  return { speech_to_text: { selected: stt?.selected, backends: stt?.backends ?? [] } };
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong.";
}

function describe(result: TestResult): string {
  if (!result.ok) return `Failed: ${result.error ?? "no reason given"}`;
  const heard = result.output ? ` It returned "${result.output}".` : "";
  return `Works. Answered in ${result.duration_ms} ms.${heard}`;
}

interface BackendFormProps {
  initial: Draft;
  editing: boolean;
  saving: boolean;
  error: string | null;
  onSave: (backend: Backend) => void;
  onCancel: () => void;
}

function BackendForm({ initial, editing, saving, error, onSave, onCancel }: BackendFormProps) {
  const [draft, setDraft] = useState<Draft>(initial);
  const id = useId();
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const joined = draft.kind === "command" ? joinedArgLines(draft.args) : [];
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSave(fromDraft(draft));
  };

  return (
    <form
      className="models-form"
      onSubmit={submit}
      aria-label={editing ? "Edit backend" : "Add backend"}
    >
      <label htmlFor={`${id}-name`}>Name</label>
      <input
        id={`${id}-name`}
        value={draft.name}
        onChange={(event) => set({ name: event.target.value })}
        placeholder="whisper.cpp"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        required
      />

      <label htmlFor={`${id}-kind`}>Kind</label>
      <select
        id={`${id}-kind`}
        value={draft.kind}
        onChange={(event) => set({ kind: event.target.value as Backend["kind"] })}
      >
        <option value="command">Command on this machine</option>
        <option value="http">OpenAI-compatible server</option>
      </select>

      {draft.kind === "command" ? (
        <>
          <label htmlFor={`${id}-program`}>Program</label>
          <input
            id={`${id}-program`}
            value={draft.program}
            onChange={(event) => set({ program: event.target.value })}
            placeholder="whisper-cli"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            required
          />
          <label htmlFor={`${id}-args`}>Arguments</label>
          <div>
            <textarea
              id={`${id}-args`}
              value={draft.args}
              onChange={(event) => set({ args: event.target.value })}
              rows={8}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              aria-describedby={`${id}-args-help`}
            />
            <p id={`${id}-args-help`} className="models-hint">
              One argument per line, without the program's name. <code>{"{input}"}</code> becomes
              the path of the audio file (16 kHz WAV when recorded here) and{" "}
              <code>{"{language}"}</code> the language, or <code>auto</code>. Whatever the program
              prints is the transcript. For whisper.cpp:
            </p>
            <pre className="models-example">{HINT_ARGS.join("\n")}</pre>
            {joined.length > 0 ? (
              <div role="status" className="models-warning">
                <p>
                  <code>{joined[0]}</code> is on one line, so the program would get it as a single
                  argument. Put each argument on its own line.
                </p>
                <button
                  type="button"
                  className="models-button"
                  onClick={() => set({ args: splitJoinedArgs(draft.args) })}
                >
                  Split into one per line
                </button>
              </div>
            ) : null}
          </div>
        </>
      ) : (
        <>
          <label htmlFor={`${id}-url`}>Base URL</label>
          <div>
            <input
              id={`${id}-url`}
              value={draft.baseUrl}
              onChange={(event) => set({ baseUrl: event.target.value })}
              placeholder="http://127.0.0.1:8000/v1"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              required
              aria-describedby={`${id}-url-help`}
            />
            <p id={`${id}-url-help`} className="models-hint">
              Audio is posted to <code>/audio/transcriptions</code> under this address, as LocalAI,
              Speaches, LM Studio and similar servers expect.
            </p>
          </div>
          <label htmlFor={`${id}-model`}>Model</label>
          <input
            id={`${id}-model`}
            value={draft.model}
            onChange={(event) => set({ model: event.target.value })}
            placeholder="Systran/faster-whisper-small"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            required
          />
          <label htmlFor={`${id}-key`}>API key variable</label>
          <div>
            <input
              id={`${id}-key`}
              value={draft.apiKeyEnv}
              onChange={(event) => set({ apiKeyEnv: event.target.value })}
              placeholder="LOCALAI_API_KEY"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="off"
              aria-describedby={`${id}-key-help`}
            />
            <p id={`${id}-key-help`} className="models-hint">
              Optional. The name of an environment variable set for the daemon, not the key itself.
              Keys are never stored here.
            </p>
          </div>
        </>
      )}

      <label htmlFor={`${id}-timeout`}>Timeout (seconds)</label>
      <input
        id={`${id}-timeout`}
        type="number"
        min={1}
        max={3600}
        value={draft.timeout}
        onChange={(event) => set({ timeout: event.target.value })}
        placeholder="120"
      />

      {error ? (
        <p role="alert" className="models-error models-form-wide">
          {error}
        </p>
      ) : null}

      <div className="models-actions models-form-wide">
        <button type="submit" className="models-button models-primary" disabled={saving}>
          {saving ? <LoaderMark /> : null}
          {saving ? "Saving…" : "Save"}
        </button>
        <button type="button" className="models-button" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="models-button models-quiet"
          onClick={() => set(EXAMPLES[draft.kind])}
        >
          Fill in an example
        </button>
      </div>
    </form>
  );
}

type TestState = { running: true } | { running: false; result: TestResult } | { failed: string };

export function ModelsPanel() {
  const [config, setConfig] = useState<ModelsConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Index of the backend being edited, "new" while adding, null when closed. */
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const [heard, setHeard] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoadError(null);
    try {
      const loaded = await getConfig(signal);
      setConfig(normalise(loaded));
    } catch (error) {
      if (!signal?.aborted) setLoadError(messageOf(error));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  // The "Add a speech-to-text backend" command, once there is a list to add to.
  const addAsked = useModelsAsk((state) => state.addAsked);
  useEffect(() => {
    if (!addAsked || !config) return;
    useModelsAsk.setState({ addAsked: false });
    setSaveError(null);
    // A backend being edited is left alone.
    setEditing((current) => current ?? "new");
  }, [addAsked, config]);

  /** Saves a new speech-to-text section. Returns whether the daemon accepted it. */
  const save = async (next: TaskConfig): Promise<boolean> => {
    setSaving(true);
    setSaveError(null);
    try {
      const saved = await saveConfig({ ...config, speech_to_text: next });
      setConfig(normalise(saved));
      setTests({});
      return true;
    } catch (error) {
      setSaveError(messageOf(error));
      return false;
    } finally {
      setSaving(false);
    }
  };

  if (loadError) {
    return (
      <div className="models">
        <h2>Local models</h2>
        <p role="alert" className="models-error">
          Could not load your local models: {loadError}
        </p>
        <button type="button" className="models-button" onClick={() => load()}>
          Try again
        </button>
      </div>
    );
  }
  if (!config) {
    return (
      <div className="models">
        <h2>Local models</h2>
        <p className="models-hint">
          <Loader size="inline" label="Loading…" />
        </p>
      </div>
    );
  }

  const stt = config.speech_to_text;

  const saveBackend = async (backend: Backend) => {
    const backends = [...stt.backends];
    let selected = stt.selected;
    if (editing === "new") {
      backends.push(backend);
      // The first backend added is the one to use.
      selected ??= backend.name;
    } else if (editing !== null) {
      if (selected === backends[editing]?.name) selected = backend.name;
      backends[editing] = backend;
    }
    if (await save({ selected, backends })) setEditing(null);
  };

  const remove = (index: number) => {
    const backends = stt.backends.filter((_, at) => at !== index);
    const selected = stt.selected === stt.backends[index]?.name ? backends[0]?.name : stt.selected;
    if (editing !== null) setEditing(null);
    save({ selected, backends });
  };

  const runTest = async (name: string) => {
    setTests((current) => ({ ...current, [name]: { running: true } }));
    let state: TestState;
    try {
      state = { running: false, result: await testBackend("speech_to_text", name) };
    } catch (error) {
      state = { failed: messageOf(error) };
    }
    setTests((current) => ({ ...current, [name]: state }));
  };

  const edited = typeof editing === "number" ? stt.backends[editing] : undefined;

  const openForm = (target: number | "new") => {
    setSaveError(null);
    setEditing(target);
  };

  return (
    <div className="models">
      <h2>Local models</h2>
      <p className="models-hint">
        Use models that run on your own machine in place of a hosted service. They run on the
        machine the daemon is on.
      </p>

      <section aria-labelledby="models-stt-title">
        <h3 id="models-stt-title">Speech to text</h3>

        {stt.backends.length === 0 ? (
          <p className="models-empty">
            No speech-to-text model yet. Add whisper.cpp, MLX Whisper, or any local server that
            speaks the OpenAI audio API.
          </p>
        ) : (
          <ul className="models-list">
            {stt.backends.map((backend, index) => {
              const test = tests[backend.name];
              return (
                <li key={backend.name}>
                  <label className="models-choice">
                    <input
                      type="radio"
                      name="models-stt-selected"
                      checked={stt.selected === backend.name}
                      disabled={saving}
                      onChange={() => save({ ...stt, selected: backend.name })}
                    />
                    <span className="models-name">{backend.name}</span>
                    <span className="sr-only">: use for speech to text</span>
                  </label>
                  <span className="models-summary" title={summary(backend)}>
                    {summary(backend)}
                  </span>
                  <span className="models-actions">
                    <button
                      type="button"
                      className="models-button"
                      disabled={test !== undefined && "running" in test && test.running}
                      onClick={() => runTest(backend.name)}
                      aria-label={`Test ${backend.name}`}
                    >
                      Test
                    </button>
                    <button
                      type="button"
                      className="models-button"
                      onClick={() => openForm(index)}
                      aria-label={`Edit ${backend.name}`}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="models-button"
                      disabled={saving}
                      onClick={() => remove(index)}
                      aria-label={`Remove ${backend.name}`}
                    >
                      Remove
                    </button>
                  </span>
                  {test === undefined ? null : "failed" in test ? (
                    <p role="status" className="models-result models-error">
                      Could not run the test: {test.failed}
                    </p>
                  ) : test.running ? (
                    <p role="status" className="models-result models-hint">
                      <LoaderMark /> Testing with a short silent recording…
                    </p>
                  ) : (
                    <p
                      role="status"
                      className={`models-result ${test.result.ok ? "models-ok" : "models-error"}`}
                    >
                      {describe(test.result)}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {saveError && editing === null ? (
          <p role="alert" className="models-error">
            {saveError}
          </p>
        ) : null}

        {editing === null ? (
          <button type="button" className="models-button" onClick={() => openForm("new")}>
            Add a backend
          </button>
        ) : (
          <BackendForm
            // A fresh form for each backend opened.
            key={String(editing)}
            initial={edited ? toDraft(edited) : EMPTY_DRAFT}
            editing={edited !== undefined}
            saving={saving}
            error={saveError}
            onSave={saveBackend}
            onCancel={() => setEditing(null)}
          />
        )}
      </section>

      <section aria-labelledby="models-try-title">
        <h3 id="models-try-title">Try it</h3>
        {stt.selected ? (
          <>
            <p className="models-hint">
              Record a sentence and see what <strong>{stt.selected}</strong> makes of it.
            </p>
            <VoiceInput label="Record" onText={setHeard} onError={() => setHeard(null)} />
            {heard === null ? null : (
              <output className="models-heard" aria-label="Transcript">
                {heard || "(The model returned no text.)"}
              </output>
            )}
          </>
        ) : (
          <p className="models-hint">Add a backend and select it to try dictation here.</p>
        )}
      </section>
    </div>
  );
}
