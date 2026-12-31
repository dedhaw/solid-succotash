# Local models

Plug in models you run yourself for specific tasks, in place of a hosted
service. The first task is **speech-to-text**: dictate with whisper.cpp, MLX
Whisper, Parakeet, or a local server, instead of a cloud dictation product.

Models run on the machine the daemon is on. From a phone or another computer,
the audio is sent to that daemon and transcribed there.

## Dictating to an agent

The microphone in an agent's text bar records, and a second press stops and puts
the words into the message where the caret is. Nothing is sent to the agent:
read it, then press Enter. If you are typing somewhere else when the words
arrive, the keyboard stays there. A recording also ends, and is transcribed, when its
tab goes off the screen, and after 10 minutes.

Where the recording goes depends on what you set up:

| Step | Leaves this computer when |
|---|---|
| Window to daemon | the window is connected to a daemon on another machine (a phone always is) |
| Daemon to backend | the backend is a server (`http`) whose address is not that machine itself |

If either does, the app names the machines and asks before it records the first
time, once for each combination. After that the button's tooltip says where the
recording goes. The app cannot know what a backend does with the audio: a program
or server on this computer could still pass it on, and the app does not warn
about that. The app keeps no recording: the
daemon deletes its temporary file when the run ends.

It needs a speech-to-text backend (below) and permission to use the microphone,
which macOS asks for at the first recording.

## Setting one up

Settings, **Local models**, **Add a backend**. Or edit
`<data-dir>/models/config.toml` by hand; it is read on every request, so
changes apply at once.

```toml
[speech_to_text]
selected = "whisper.cpp"          # the backend in use; leave out to turn the task off

[[speech_to_text.backends]]
name = "whisper.cpp"
kind = "command"
program = "/opt/homebrew/bin/whisper-cli"
args = ["-m", "/models/ggml-base.en.bin", "-f", "{input}", "-l", "{language}", "-nt", "-np"]
timeout_secs = 120                # optional; default 120, at most 3600

[[speech_to_text.backends]]
name = "speaches"
kind = "http"
base_url = "http://127.0.0.1:8000/v1"
model = "Systran/faster-whisper-small"
api_key_env = "SPEACHES_API_KEY"  # optional; the NAME of a variable, never the key
```

### `command` backends

The program is started directly with the argument array. No shell is involved,
so nothing in an argument is split or interpreted. For pipes or several steps,
point `program` at a script.

`program` is a full path or a bare name. A bare name is looked up on the
daemon's `PATH` and then in `/opt/homebrew/bin`, `/usr/local/bin` and the usual
bin directories in the home folder (`~/.local/bin`, `~/.cargo/bin`, ...): the
same list agents are found on (`crates/core/src/path.rs`). The desktop app
started from Finder or the Dock has a `PATH` without any of these, so the
daemon's own `PATH` is not enough. The program also runs with that wider
`PATH`, so a wrapper script can call `ffmpeg` by name.

In the panel, the arguments box takes one argument per line. A line such as
`-m model.bin` would reach the program as a single argument, so the form warns
about it and offers to split it.

- `{input}` becomes the path of a temporary file holding the audio. At least
  one argument must contain it. The file is private to the daemon's user and is
  deleted when the run ends, however it ends.
- `{language}` becomes the requested language (`en`, `pt-BR`), or `auto` when
  none was requested. Leave it out to fix the language in the arguments.
- The transcript is whatever the program prints on standard output, trimmed.
  At most 1 MiB is kept. Progress output must go to standard error or be
  switched off (`-np` for whisper.cpp).
- A non-zero exit is an error, reported with the end of standard error.
- On timeout the program is killed. Processes it started itself are not
  tracked.

Audio recorded in the app arrives as 16 kHz mono WAV (see `VoiceInput` below),
which is what whisper.cpp reads. Audio posted by other clients arrives in
whatever format they sent; the temporary file's extension follows the content
type (`.wav`, `.webm`, `.m4a`, `.mp3`, `.ogg`, `.flac`).

### `http` backends

Any server with the OpenAI audio API: LocalAI, Speaches (faster-whisper-server),
LM Studio, and gateways in front of other runtimes. The daemon sends
`POST {base_url}/audio/transcriptions` as multipart form data with the fields
`file`, `model`, `response_format=json` and, when requested, `language`. It
accepts `{ "text": "..." }` or a plain-text answer.

`api_key_env` names an environment variable **of the daemon process**. Its
value is read for each request and sent as `Authorization: Bearer ...`. The key
is never written to the config file, returned by the API, or logged. If the
variable is not set, the request is not sent.

Requests go straight to the server; system proxy settings are ignored.

## API

All under `/api/models`, with the daemon token like every other route.

| Route | Body | Answer |
|---|---|---|
| `GET /config` | | `ModelsConfig` |
| `PUT /config` | `ModelsConfig` | the saved `ModelsConfig`, or `400 invalid` with the reason |
| `POST /transcribe[?language=en]` | the raw audio, with its `Content-Type`; at most 25 MiB | `{ text, backend, duration_ms }` |
| `POST /test` | `{ task: "speech_to_text", backend?: string }` | `{ ok, backend, duration_ms, output?, error? }` |

`ModelsConfig` is `{ speech_to_text: { selected?: string, backends: Backend[] } }`.
A `Backend` is `{ name, kind: "command", program, args, timeout_secs? }` or
`{ name, kind: "http", base_url, model, api_key_env?, timeout_secs? }`. The Rust
types are in `crates/protocol/src/models.rs`; the TypeScript mirror is
`apps/desktop/src/features/models/types.ts`.

`POST /test` runs half a second of silence (a WAV generated in code) through
the named backend, or the selected one. A backend that fails is still a `200`,
with `ok: false` and the reason in `error`; expect an empty `output` on
success, since the sample is silent.

Errors use the usual `{ code, message }` body:

| Status | `code` | When |
|---|---|---|
| 400 | `invalid` | empty audio, missing or malformed content type, bad language, invalid config, a `PUT /config` or `POST /test` body that is not the expected JSON |
| 404 | `not_found` | `POST /test` names a backend that does not exist |
| 409 | `not_configured` | no backend is selected for the task |
| 413 | `too_large` | audio over 25 MiB |
| 502 | `backend_failed` | program not found, non-zero exit, HTTP error, server unreachable, key variable not set |
| 504 | `timeout` | the backend took longer than its timeout |

This feature publishes no events.

## For other features

Rust, inside the daemon:

```rust
let transcript = core.models.transcribe(&audio_bytes, "audio/wav", Some("en")).await?;
```

UI, from `features/models`:

```tsx
import { transcribe, VoiceInput } from "../models";

// A dictation button: click to record, click to stop, text arrives in onText.
<VoiceInput onText={(text) => insert(text)} language="en" />

// Or bring your own recording.
const text = await transcribe(blob);
```

In a text bar use `<Dictation onText onError shown />` (`Dictation.tsx`): the same
button as an icon, which checks that a model is set up, says where the audio
goes and asks before it leaves the computer (`audioRoute`, `route.ts`).

`VoiceInput` shows its own short error text and also passes it to an optional
`onError`. Each cause has its own wording: microphone access denied, no
microphone found, microphone in use by another app, a page that is not a secure
context (plain `http` on anything but localhost, where browsers do not offer
the microphone at all: the phone UI reached by IP address, for one), no model
set up, and the model's own error.
`transcribe` throws `DaemonError` with the codes above. Before sending, it
converts the recording to 16 kHz mono WAV in the browser when it can, and sends
the original otherwise; pass `{ raw: true }` to skip the conversion.

## Adding a task

Text-to-speech, completion and embeddings fit the same shape:

1. Protocol: add a `Task` variant and a `TaskConfig` field on `ModelsConfig`.
   Config storage, validation, both backend kinds and `POST /test` pick it up.
2. Core: add a method on `models::Service` that takes the task's input, picks
   the selected backend and runs it, and a sample for `test`.
3. Daemon: one route. UI: one more section in the panel.

## Security notes

- Anyone holding the daemon token can change this configuration, which means
  choosing a program for the daemon to run and a URL for it to call. That is
  the same trust the terminal and agent routes already require.
- Arguments are never passed through a shell. The language hint is restricted
  to a short code so it cannot be mistaken for an option.
- The base URL may not contain credentials; keys come only from the
  environment.

## Not done yet

- The desktop app declares microphone use (`NSMicrophoneUsageDescription` in
  `apps/desktop/src-tauri/Info.plist`, which Tauri merges into the bundle and
  embeds in the `tauri dev` binary), so macOS can ask instead of refusing.
  Not yet confirmed on a real Mac: under `make run-local` macOS may attribute
  the request to the terminal that launched the app, in which case that
  terminal needs microphone access.
- The iPhone app declares the microphone too
  (`apps/mobile/src-tauri/Info.ios.plist`), but dictation has not been tried on a phone.
- A build signed with the hardened runtime, which notarizing needs, also has to
  carry the `com.apple.security.device.audio-input` entitlement, or macOS
  refuses the microphone. It comes from
  `apps/desktop/src-tauri/Entitlements.plist`. Builds made with `make build` are
  not signed that way, and dictation in one that is has not been tried.
- No streaming or live partial transcripts: one recording in, one text out.
- No model downloads or management; you install and run the model yourself.
