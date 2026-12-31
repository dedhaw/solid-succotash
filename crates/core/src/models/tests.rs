use std::path::Path;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::*;
use crate::EventBus;

fn service(data_dir: &Path) -> Service {
    Service::new(Context {
        events: EventBus::new(),
        data_dir: data_dir.to_path_buf(),
    })
}

/// A backend that runs `body` as a shell script with the audio path as `$1`
/// and the language as `$2`. Going through `/bin/sh <file>` means the file
/// needs no execute bit.
fn script(dir: &Path, name: &str, body: &str) -> Backend {
    let path = dir.join(format!("{name}.sh"));
    std::fs::write(&path, body).unwrap();
    Backend {
        name: name.to_string(),
        timeout_secs: Some(20),
        kind: BackendKind::Command {
            program: "/bin/sh".into(),
            args: vec![
                path.to_string_lossy().into_owned(),
                "{input}".into(),
                "{language}".into(),
            ],
        },
    }
}

fn http_backend(base_url: &str, api_key_env: Option<&str>) -> Backend {
    Backend {
        name: "server".into(),
        timeout_secs: Some(20),
        kind: BackendKind::Http {
            base_url: base_url.to_string(),
            model: "whisper-small".into(),
            api_key_env: api_key_env.map(str::to_string),
        },
    }
}

fn selecting(backend: Backend) -> ModelsConfig {
    ModelsConfig {
        speech_to_text: TaskConfig {
            selected: Some(backend.name.clone()),
            backends: vec![backend],
        },
    }
}

fn leftover_audio(data_dir: &Path) -> Vec<String> {
    match std::fs::read_dir(data_dir.join("models/tmp")) {
        Ok(entries) => entries
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect(),
        Err(_) => Vec::new(),
    }
}

fn message(result: Result<()>) -> String {
    match result {
        Err(Error::Invalid(message)) => message,
        other => panic!("expected an invalid-config error, got {other:?}"),
    }
}

// --- configuration ---------------------------------------------------------

#[tokio::test]
async fn config_is_empty_until_something_is_saved() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    assert_eq!(service.config().await.unwrap(), ModelsConfig::default());
    assert!(!service.config_path().exists());
}

#[tokio::test]
async fn config_round_trips_through_the_toml_file() {
    let tmp = tempfile::tempdir().unwrap();
    let config = ModelsConfig {
        speech_to_text: TaskConfig {
            selected: Some("server".into()),
            backends: vec![
                script(tmp.path(), "whisper", "echo hi"),
                http_backend("http://127.0.0.1:8000/v1", Some("LOCALAI_API_KEY")),
            ],
        },
    };
    let saved = service(tmp.path())
        .set_config(config.clone())
        .await
        .unwrap();
    assert_eq!(saved, config);

    let text = std::fs::read_to_string(tmp.path().join("models/config.toml")).unwrap();
    assert!(text.contains("[speech_to_text]"), "{text}");
    assert!(text.contains("kind = \"command\""), "{text}");
    assert!(text.contains("api_key_env = \"LOCALAI_API_KEY\""), "{text}");

    // A second service, as after a daemon restart, reads the same thing.
    assert_eq!(service(tmp.path()).config().await.unwrap(), config);
}

#[tokio::test]
async fn a_hand_written_config_file_is_read() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(tmp.path().join("models")).unwrap();
    std::fs::write(
        tmp.path().join("models/config.toml"),
        r#"
[speech_to_text]
selected = "whisper.cpp"

[[speech_to_text.backends]]
name = "whisper.cpp"
kind = "command"
program = "/opt/homebrew/bin/whisper-cli"
args = ["-m", "/models/ggml-base.en.bin", "-f", "{input}", "-l", "{language}", "-nt", "-np"]

[[speech_to_text.backends]]
name = "speaches"
kind = "http"
base_url = "http://127.0.0.1:8000/v1"
model = "Systran/faster-whisper-small"
timeout_secs = 60
"#,
    )
    .unwrap();
    let config = service(tmp.path()).config().await.unwrap();
    validate(&config).unwrap();
    let stt = &config.speech_to_text;
    assert_eq!(stt.selected.as_deref(), Some("whisper.cpp"));
    assert_eq!(stt.backends.len(), 2);
    assert_eq!(stt.backend("speaches").unwrap().timeout_secs, Some(60));
    assert!(matches!(
        &stt.backend("whisper.cpp").unwrap().kind,
        BackendKind::Command { args, .. } if args.len() == 8
    ));
}

#[tokio::test]
async fn a_broken_config_file_is_reported_with_its_path() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(tmp.path().join("models")).unwrap();
    std::fs::write(tmp.path().join("models/config.toml"), "speech_to_text = 3").unwrap();
    let error = service(tmp.path()).config().await.unwrap_err().to_string();
    assert!(error.contains("config.toml is not valid"), "{error}");
}

#[tokio::test]
async fn an_invalid_config_is_rejected_and_not_saved() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    let mut config = selecting(script(tmp.path(), "whisper", "echo hi"));
    config.speech_to_text.selected = Some("missing".into());
    assert!(matches!(
        service.set_config(config).await,
        Err(Error::Invalid(_))
    ));
    assert!(!service.config_path().exists());
}

#[test]
fn validation_explains_what_is_wrong() {
    let tmp = tempfile::tempdir().unwrap();
    let good = script(tmp.path(), "whisper", "echo hi");
    validate(&selecting(good.clone())).unwrap();
    validate(&ModelsConfig::default()).unwrap();

    // Having backends but none selected is allowed: the task is simply off.
    let mut unselected = selecting(good.clone());
    unselected.speech_to_text.selected = None;
    validate(&unselected).unwrap();

    let mut config = selecting(good.clone());
    config.speech_to_text.selected = Some("other".into());
    assert!(message(validate(&config)).contains("\"other\" does not exist"));

    let mut config = selecting(good.clone());
    config.speech_to_text.backends.push(good.clone());
    assert!(message(validate(&config)).contains("two backends are named \"whisper\""));

    let mut bad = good.clone();
    bad.name = "../etc".into();
    assert!(message(validate(&selecting(bad))).contains("a name is"));

    let mut bad = good.clone();
    bad.timeout_secs = Some(0);
    assert!(message(validate(&selecting(bad))).contains("timeout"));

    let mut bad = good.clone();
    bad.kind = BackendKind::Command {
        program: "whisper-cli".into(),
        args: vec!["-f".into(), "audio.wav".into()],
    };
    assert!(message(validate(&selecting(bad))).contains("{input}"));

    let mut bad = good;
    bad.kind = BackendKind::Command {
        program: "  ".into(),
        args: vec!["{input}".into()],
    };
    assert!(message(validate(&selecting(bad))).contains("the program is missing"));

    for url in ["not a url", "ftp://host/v1", "file:///etc/passwd"] {
        let error = message(validate(&selecting(http_backend(url, None))));
        assert!(error.contains("base URL"), "{url}: {error}");
    }
    let error = message(validate(&selecting(http_backend(
        "http://user:secret@host/v1",
        None,
    ))));
    assert!(error.contains("credentials"), "{error}");
    assert!(!error.contains("secret"), "{error}");

    // Something that looks like a key rather than a variable name.
    for name in ["sk-abc123", "", "1KEY", "MY KEY"] {
        let error = message(validate(&selecting(http_backend(
            "http://127.0.0.1:1/v1",
            Some(name),
        ))));
        assert!(error.contains("NAME of an environment variable"), "{error}");
        assert!(name.is_empty() || !error.contains(name), "{error}");
    }

    let mut bad = http_backend("http://127.0.0.1:1/v1", None);
    if let BackendKind::Http { model, .. } = &mut bad.kind {
        *model = "small\r\nX-Injected: 1".into();
    }
    assert!(message(validate(&selecting(bad))).contains("the model"));
}

// --- command backend -------------------------------------------------------

#[tokio::test]
async fn nothing_selected_is_a_clear_error() {
    let tmp = tempfile::tempdir().unwrap();
    let error = service(tmp.path())
        .transcribe(b"audio", "audio/wav", None)
        .await
        .unwrap_err();
    assert_eq!(error.code(), "not_configured");
    assert!(error.to_string().contains("no speech-to-text backend"));
}

#[tokio::test]
async fn command_backend_returns_stdout_and_substitutes_placeholders() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    // Prints the audio's content, the file's extension and the language, with
    // padding the service should trim.
    let body = r#"printf '  %s|%s|%s\n\n' "$(cat "$1")" "${1##*.}" "$2""#;
    service
        .set_config(selecting(script(tmp.path(), "echo", body)))
        .await
        .unwrap();

    let transcript = service
        .transcribe(b"hello audio", "audio/webm;codecs=opus", Some("de"))
        .await
        .unwrap();
    assert_eq!(transcript.text, "hello audio|webm|de");
    assert_eq!(transcript.backend, "echo");

    let transcript = service.transcribe(b"x", "audio/wav", None).await.unwrap();
    assert_eq!(transcript.text, "x|wav|auto");
    assert!(leftover_audio(tmp.path()).is_empty());
}

#[tokio::test]
async fn arguments_reach_the_program_unsplit_and_uninterpreted() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    let path = tmp.path().join("args.sh");
    std::fs::write(&path, "for a in \"$@\"; do printf '[%s]' \"$a\"; done").unwrap();
    let backend = Backend {
        name: "args".into(),
        timeout_secs: None,
        kind: BackendKind::Command {
            program: "/bin/sh".into(),
            args: vec![
                path.to_string_lossy().into_owned(),
                "two words".into(),
                "$(echo pwned); `id`".into(),
                "--file={input}".into(),
            ],
        },
    };
    service.set_config(selecting(backend)).await.unwrap();
    let text = service
        .transcribe(b"x", "audio/wav", None)
        .await
        .unwrap()
        .text;
    assert!(
        text.starts_with("[two words][$(echo pwned); `id`][--file=/"),
        "{text}"
    );
    assert!(text.ends_with(".wav]"), "{text}");
}

#[tokio::test]
async fn command_failure_reports_the_exit_code_and_stderr() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    let body = "echo partial; echo '  model file not found  ' >&2; exit 3";
    service
        .set_config(selecting(script(tmp.path(), "broken", body)))
        .await
        .unwrap();
    let error = service
        .transcribe(b"x", "audio/wav", None)
        .await
        .unwrap_err();
    assert_eq!(error.code(), "backend_failed");
    assert_eq!(
        error.to_string(),
        "the command ended with exit code 3: model file not found"
    );
    assert!(leftover_audio(tmp.path()).is_empty());
}

#[tokio::test]
async fn long_stderr_is_trimmed_to_its_end() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    let body = "i=0; while [ $i -lt 400 ]; do echo 'noise noise noise' >&2; i=$((i+1)); done; echo 'the real reason' >&2; exit 1";
    service
        .set_config(selecting(script(tmp.path(), "noisy", body)))
        .await
        .unwrap();
    let error = service
        .transcribe(b"x", "audio/wav", None)
        .await
        .unwrap_err()
        .to_string();
    assert!(error.ends_with("the real reason"), "{error}");
    assert!(error.chars().count() < 700, "{}", error.len());
}

#[tokio::test]
#[ignore = "slow"]
async fn command_timeout_kills_the_program_and_cleans_up() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    let mut backend = script(tmp.path(), "slow", "exec sleep 30");
    backend.timeout_secs = Some(1);
    service.set_config(selecting(backend)).await.unwrap();

    let started = std::time::Instant::now();
    let error = service
        .transcribe(b"x", "audio/wav", None)
        .await
        .unwrap_err();
    assert_eq!(error.code(), "timeout");
    assert_eq!(error.to_string(), "timed out after 1 seconds");
    assert!(started.elapsed() < Duration::from_secs(10));
    assert!(leftover_audio(tmp.path()).is_empty());
}

#[tokio::test]
async fn a_missing_program_is_named() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    let backend = Backend {
        name: "ghost".into(),
        timeout_secs: None,
        kind: BackendKind::Command {
            program: "workspace-test-no-such-program".into(),
            args: vec!["{input}".into()],
        },
    };
    service.set_config(selecting(backend)).await.unwrap();
    let error = service
        .transcribe(b"x", "audio/wav", None)
        .await
        .unwrap_err();
    assert_eq!(error.code(), "backend_failed");
    assert!(
        error
            .to_string()
            .starts_with("program not found: workspace-test-no-such-program"),
        "{error}"
    );
    assert!(leftover_audio(tmp.path()).is_empty());
}

/// A Mac app started from Finder has a `PATH` without Homebrew or the user's
/// bin directories. A bare program name must still be found there, and the
/// program must be able to find its own helpers (`ffmpeg`) the same way.
#[cfg(unix)]
#[tokio::test]
async fn a_bare_program_name_is_found_on_the_extended_search_path() {
    let tmp = tempfile::tempdir().unwrap();
    // Stands in for /opt/homebrew/bin: searched, but not on the daemon's PATH.
    let bin = tmp.path().join("extra-bin");
    std::fs::create_dir(&bin).unwrap();
    let name = "workspace-test-stt-off-path";
    // A link to the shell rather than a script of our own: nothing we wrote
    // is executed, so no "text file busy" from a parallel test's fork.
    std::os::unix::fs::symlink("/bin/sh", bin.join(name)).unwrap();
    let on_path = std::env::var_os("PATH").unwrap_or_default();
    assert!(!std::env::split_paths(&on_path).any(|dir| dir == bin));
    let print_path = tmp.path().join("print-path.sh");
    std::fs::write(&print_path, "printf %s \"$PATH\"").unwrap();
    let backend = Backend {
        name: "off-path".into(),
        timeout_secs: Some(20),
        kind: BackendKind::Command {
            program: name.into(),
            args: vec![print_path.to_string_lossy().into_owned(), "{input}".into()],
        },
    };

    // With the daemon's own PATH only, the program is missing.
    let plain = Service::with_search_path(
        Context {
            events: EventBus::new(),
            data_dir: tmp.path().join("plain"),
        },
        "/usr/bin:/bin".into(),
    );
    plain.set_config(selecting(backend.clone())).await.unwrap();
    let error = plain.transcribe(b"x", "audio/wav", None).await.unwrap_err();
    assert!(matches!(error, ModelError::ProgramNotFound(_)), "{error}");

    let search_path =
        std::env::join_paths([Path::new("/usr/bin"), Path::new("/bin"), &bin]).unwrap();
    let extended = Service::with_search_path(
        Context {
            events: EventBus::new(),
            data_dir: tmp.path().join("extended"),
        },
        search_path.clone(),
    );
    extended.set_config(selecting(backend)).await.unwrap();
    let transcript = extended.transcribe(b"x", "audio/wav", None).await.unwrap();
    // The child's PATH is the search path, not the one the daemon inherited.
    assert_eq!(transcript.text, search_path.to_string_lossy());
}

#[test]
fn a_program_given_with_a_directory_is_not_searched_for() {
    let nowhere = std::ffi::OsStr::new("/nonexistent-dir");
    assert_eq!(
        command::resolve("/opt/tools/whisper-cli", nowhere).unwrap(),
        Path::new("/opt/tools/whisper-cli")
    );
    assert_eq!(
        command::resolve("./whisper-cli", nowhere).unwrap(),
        Path::new("./whisper-cli")
    );
    assert!(matches!(
        command::resolve("whisper-cli", nowhere),
        Err(ModelError::ProgramNotFound(name)) if name == "whisper-cli"
    ));
}

#[tokio::test]
async fn captured_output_is_capped_without_blocking_the_program() {
    let tmp = tempfile::tempdir().unwrap();
    let script = tmp.path().join("flood.sh");
    // About 400 KB, far more than a pipe buffer holds.
    std::fs::write(
        &script,
        "i=0; while [ $i -lt 20000 ]; do echo 0123456789012345678; i=$((i+1)); done",
    )
    .unwrap();
    let text = command::run(
        "/bin/sh",
        &[script.to_string_lossy().into_owned()],
        Path::new("/unused"),
        None,
        std::ffi::OsStr::new("/usr/bin:/bin"),
        Duration::from_secs(20),
        1000,
    )
    .await
    .unwrap();
    assert!(text.len() <= 1000 && text.len() > 900, "{}", text.len());
}

#[tokio::test]
async fn bad_audio_requests_are_rejected_before_anything_runs() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    let marker = tmp.path().join("ran");
    let body = format!("touch '{}'", marker.display());
    service
        .set_config(selecting(script(tmp.path(), "marker", &body)))
        .await
        .unwrap();

    let empty = service.transcribe(b"", "audio/wav", None).await;
    assert_eq!(empty.unwrap_err().code(), "invalid");

    let huge = vec![0u8; MAX_AUDIO_BYTES + 1];
    let too_large = service.transcribe(&huge, "audio/wav", None).await;
    assert_eq!(too_large.unwrap_err().code(), "too_large");

    for mime in ["", "audio", "audio/wav\r\nX-Injected: 1", "a b/c"] {
        let result = service.transcribe(b"x", mime, None).await;
        assert_eq!(result.unwrap_err().code(), "invalid", "{mime:?}");
    }
    for language in ["--output=/tmp/x", "-l", "en us", "waytoolonglanguagecode"] {
        let result = service.transcribe(b"x", "audio/wav", Some(language)).await;
        assert_eq!(result.unwrap_err().code(), "invalid", "{language:?}");
    }

    assert!(!marker.exists());
    assert!(leftover_audio(tmp.path()).is_empty());
}

#[tokio::test]
async fn audio_left_by_a_killed_daemon_is_removed_at_start() {
    let tmp = tempfile::tempdir().unwrap();
    let stale = tmp.path().join("models/tmp");
    std::fs::create_dir_all(&stale).unwrap();
    std::fs::write(stale.join("old.wav"), b"private").unwrap();
    let _service = service(tmp.path());
    assert!(leftover_audio(tmp.path()).is_empty());
}

// --- test operation --------------------------------------------------------

#[tokio::test]
async fn test_runs_a_wav_sample_through_the_named_backend() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    // Reports the first four bytes and the size of what it was given.
    let good = script(
        tmp.path(),
        "good",
        r#"printf '%s %s' "$(head -c 4 "$1")" "$(wc -c < "$1" | tr -d ' ')""#,
    );
    let bad = script(tmp.path(), "bad", "echo 'no model' >&2; exit 2");
    service
        .set_config(ModelsConfig {
            speech_to_text: TaskConfig {
                selected: Some("good".into()),
                backends: vec![good, bad],
            },
        })
        .await
        .unwrap();

    let request = |backend: Option<&str>| TestRequest {
        task: Task::SpeechToText,
        backend: backend.map(str::to_string),
    };

    // No name: the selected backend.
    let result = service.test(request(None)).await.unwrap();
    assert!(result.ok);
    assert_eq!(result.backend, "good");
    assert_eq!(result.output.as_deref(), Some("RIFF 16044"));
    assert_eq!(result.error, None);

    let result = service.test(request(Some("bad"))).await.unwrap();
    assert!(!result.ok);
    assert_eq!(result.output, None);
    assert_eq!(
        result.error.as_deref(),
        Some("the command ended with exit code 2: no model")
    );

    let missing = service.test(request(Some("nope"))).await.unwrap_err();
    assert_eq!(missing.code(), "not_found");
    assert!(leftover_audio(tmp.path()).is_empty());
}

// --- http backend ----------------------------------------------------------

struct Received {
    head: String,
    body: Vec<u8>,
}

/// A one-request HTTP server on a random loopback port. Answers with `status`
/// and `body`, and hands back what it was sent.
async fn serve_once(
    status: &'static str,
    content_type: &'static str,
    body: &'static str,
) -> (String, tokio::task::JoinHandle<Received>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let handle = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut data = Vec::new();
        let mut buffer = [0u8; 4096];
        let (head, body_start) = loop {
            let read = socket.read(&mut buffer).await.unwrap();
            assert!(read > 0, "connection closed before the headers ended");
            data.extend_from_slice(&buffer[..read]);
            if let Some(at) = data.windows(4).position(|window| window == b"\r\n\r\n") {
                break (String::from_utf8_lossy(&data[..at]).into_owned(), at + 4);
            }
        };
        let length: usize = head
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse().unwrap())
            })
            .expect("a content-length header");
        while data.len() < body_start + length {
            let read = socket.read(&mut buffer).await.unwrap();
            assert!(read > 0, "connection closed before the body ended");
            data.extend_from_slice(&buffer[..read]);
        }
        let response = format!(
            "HTTP/1.1 {status}\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        socket.write_all(response.as_bytes()).await.unwrap();
        socket.shutdown().await.ok();
        Received {
            head,
            body: data[body_start..].to_vec(),
        }
    });
    (base_url, handle)
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.eq_ignore_ascii_case(name).then(|| value.trim())
    })
}

#[tokio::test]
async fn http_backend_posts_multipart_with_the_key_from_the_environment() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    let (base_url, server) =
        serve_once("200 OK", "application/json", r#"{"text":" hello world "}"#).await;
    // A variable name no other test or tool uses, holding a made-up key.
    let variable = "WORKSPACE_TEST_MODELS_KEY_OK";
    std::env::set_var(variable, "test-key-123");
    service
        .set_config(selecting(http_backend(&base_url, Some(variable))))
        .await
        .unwrap();

    let audio = b"RIFF\x00\x01binary\xff\xfe audio";
    let transcript = service
        .transcribe(audio, "audio/wav", Some("en"))
        .await
        .unwrap();
    assert_eq!(transcript.text, "hello world");
    assert_eq!(transcript.backend, "server");

    let received = server.await.unwrap();
    assert!(
        received
            .head
            .starts_with("POST /v1/audio/transcriptions HTTP/1.1"),
        "{}",
        received.head
    );
    assert_eq!(
        header(&received.head, "authorization"),
        Some("Bearer test-key-123")
    );
    let content_type = header(&received.head, "content-type").unwrap();
    let boundary = content_type
        .strip_prefix("multipart/form-data; boundary=")
        .expect("a multipart content type");

    // Split the body into parts and check each field.
    let delimiter = format!("--{boundary}");
    let text = String::from_utf8_lossy(&received.body);
    assert!(text.trim_end().ends_with(&format!("{delimiter}--")));
    let parts: Vec<&str> = text
        .split(delimiter.as_str())
        .filter(|part| part.contains("Content-Disposition"))
        .collect();
    let field = |name: &str| {
        parts
            .iter()
            .find(|part| part.contains(&format!("name=\"{name}\"")))
            .and_then(|part| part.split_once("\r\n\r\n"))
            .map(|(_, value)| value.trim_end_matches("\r\n"))
    };
    assert_eq!(field("model"), Some("whisper-small"));
    assert_eq!(field("language"), Some("en"));
    assert_eq!(field("response_format"), Some("json"));
    let file = parts
        .iter()
        .find(|part| part.contains("name=\"file\""))
        .unwrap();
    assert!(file.contains("filename=\"audio.wav\""), "{file}");
    assert!(file.contains("Content-Type: audio/wav"), "{file}");
    // The audio bytes arrive exactly as sent.
    assert!(received
        .body
        .windows(audio.len())
        .any(|window| window == audio));

    // The key is in the request and nowhere else.
    let config = std::fs::read_to_string(service.config_path()).unwrap();
    assert!(!config.contains("test-key-123"));
    assert!(config.contains(variable));
    std::env::remove_var(variable);
}

#[tokio::test]
async fn http_backend_without_a_key_sends_no_authorization_and_accepts_plain_text() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    let (base_url, server) = serve_once("200 OK", "text/plain", "plain transcript\n").await;
    // A trailing slash on the base URL must not double up.
    service
        .set_config(selecting(http_backend(&format!("{base_url}/"), None)))
        .await
        .unwrap();
    let transcript = service.transcribe(b"x", "audio/webm", None).await.unwrap();
    assert_eq!(transcript.text, "plain transcript");

    let received = server.await.unwrap();
    assert!(received
        .head
        .starts_with("POST /v1/audio/transcriptions HTTP/1.1"));
    assert_eq!(header(&received.head, "authorization"), None);
    let body = String::from_utf8_lossy(&received.body);
    assert!(!body.contains("name=\"language\""));
    assert!(body.contains("filename=\"audio.webm\""));
}

#[tokio::test]
async fn http_errors_carry_the_status_and_a_trimmed_body() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    let (base_url, server) = serve_once(
        "404 Not Found",
        "application/json",
        r#"{"error":"model 'whisper-small' is not loaded"}"#,
    )
    .await;
    service
        .set_config(selecting(http_backend(&base_url, None)))
        .await
        .unwrap();
    let error = service
        .transcribe(b"x", "audio/wav", None)
        .await
        .unwrap_err();
    server.await.unwrap();
    assert_eq!(error.code(), "backend_failed");
    let text = error.to_string();
    assert!(text.starts_with("the server answered HTTP 404: "), "{text}");
    assert!(text.contains("is not loaded"), "{text}");
}

#[tokio::test]
async fn a_missing_key_variable_stops_before_any_request() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let variable = "WORKSPACE_TEST_MODELS_KEY_UNSET";
    std::env::remove_var(variable);
    service
        .set_config(selecting(http_backend(&base_url, Some(variable))))
        .await
        .unwrap();

    let error = service
        .transcribe(b"x", "audio/wav", None)
        .await
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        format!("the environment variable {variable} is not set for the daemon")
    );
    // Nothing connected.
    let accepted = tokio::time::timeout(Duration::from_millis(100), listener.accept()).await;
    assert!(accepted.is_err());
}

#[tokio::test]
async fn an_unreachable_server_is_reported_with_its_url() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    // Bind to learn a free port, then close it so nothing is listening.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    drop(listener);
    service
        .set_config(selecting(http_backend(&base_url, None)))
        .await
        .unwrap();

    let result = service
        .test(TestRequest {
            task: Task::SpeechToText,
            backend: None,
        })
        .await
        .unwrap();
    assert!(!result.ok);
    let error = result.error.unwrap();
    assert!(
        error.starts_with(&format!(
            "could not reach {base_url}/audio/transcriptions: "
        )),
        "{error}"
    );
}

// --- what else goes wrong --------------------------------------------------

#[tokio::test]
async fn a_config_file_that_cannot_be_read_or_written_is_an_internal_error() {
    let tmp = tempfile::tempdir().unwrap();
    // A directory where the file should be.
    std::fs::create_dir_all(tmp.path().join("models/config.toml")).unwrap();
    let service = service(tmp.path());
    assert!(matches!(service.config().await, Err(Error::Io(_))));
    let error = service.transcribe(b"x", "audio/wav", None).await;
    assert_eq!(error.unwrap_err().code(), "internal");
    let request = TestRequest {
        task: Task::SpeechToText,
        backend: None,
    };
    assert_eq!(service.test(request).await.unwrap_err().code(), "internal");
    let config = selecting(script(tmp.path(), "whisper", "echo hi"));
    assert!(matches!(
        service.set_config(config).await,
        Err(Error::Io(_))
    ));
}

#[tokio::test]
async fn audio_that_cannot_be_stored_is_an_internal_error_and_runs_nothing() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    let marker = tmp.path().join("ran");
    let body = format!("touch '{}'", marker.display());
    service
        .set_config(selecting(script(tmp.path(), "marker", &body)))
        .await
        .unwrap();
    std::fs::write(tmp.path().join("models/tmp"), "in the way").unwrap();

    let error = service.transcribe(b"x", "audio/wav", None).await;
    assert_eq!(error.unwrap_err().code(), "internal");
    assert!(!marker.exists());
}

#[test]
fn validation_limits_sizes_and_what_a_base_url_may_hold() {
    let backend = |args: Vec<String>| Backend {
        name: "whisper".into(),
        timeout_secs: None,
        kind: BackendKind::Command {
            program: "whisper-cli".into(),
            args,
        },
    };
    let mut args = vec!["{input}".to_string(); MAX_ARGS];
    validate(&selecting(backend(args.clone()))).unwrap();
    args.push("one more".into());
    assert!(message(validate(&selecting(backend(args)))).contains("at most 64 arguments"));

    for bad in ["x".repeat(MAX_FIELD_CHARS + 1), "a\0b".to_string()] {
        let config = selecting(backend(vec!["{input}".into(), bad]));
        assert!(message(validate(&config)).contains("too long or contains a NUL"));
    }

    let mut config = ModelsConfig::default();
    for number in 0..=MAX_BACKENDS {
        let mut one = backend(vec!["{input}".into()]);
        one.name = format!("whisper-{number}");
        config.speech_to_text.backends.push(one);
    }
    assert!(message(validate(&config)).contains("at most 32 backends"));
    config.speech_to_text.backends.pop();
    validate(&config).unwrap();

    // `/audio/transcriptions` is added to its end.
    for url in ["http://127.0.0.1:1/v1?key=abc", "http://127.0.0.1:1/v1#x"] {
        let error = message(validate(&selecting(http_backend(url, None))));
        assert!(error.contains("must not contain ? or #"), "{error}");
    }
}

/// Programs pick a decoder by the name of the file they are given.
#[tokio::test]
async fn the_audio_file_is_named_after_its_type() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    service
        .set_config(selecting(script(
            tmp.path(),
            "extension",
            "printf '%s' \"${1##*.}\"",
        )))
        .await
        .unwrap();
    for (mime, extension) in [
        ("audio/x-wav", "wav"),
        ("audio/webm;codecs=opus", "webm"),
        ("audio/ogg", "ogg"),
        ("audio/mpeg", "mp3"),
        ("audio/mp4", "m4a"),
        ("video/mp4", "mp4"),
        ("audio/flac", "flac"),
        ("audio/aac", "aac"),
        ("audio/something-new", "bin"),
    ] {
        let transcript = service.transcribe(b"x", mime, None).await.unwrap();
        assert_eq!(transcript.text, extension, "{mime}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn a_program_that_cannot_be_started_says_why() {
    let tmp = tempfile::tempdir().unwrap();
    let plain = tmp.path().join("whisper-cli");
    std::fs::write(&plain, "not executable").unwrap();
    let run = |program: PathBuf| async move {
        command::run(
            program.to_str().unwrap(),
            &[],
            Path::new("/unused"),
            None,
            std::ffi::OsStr::new("/usr/bin:/bin"),
            Duration::from_secs(20),
            1000,
        )
        .await
        .unwrap_err()
    };
    let error = run(plain.clone()).await.to_string();
    assert!(error.contains("permission denied"), "{error}");
    let missing = tmp.path().join("missing");
    assert!(matches!(
        run(missing.clone()).await,
        ModelError::ProgramNotFound(name) if name == missing.to_str().unwrap()
    ));
    // A path that leads through a file.
    let error = run(plain.join("inner")).await;
    assert_eq!(error.code(), "backend_failed");
    assert!(
        error.to_string().contains("could not be started"),
        "{error}"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_program_that_is_killed_is_reported_as_ended_by_a_signal() {
    let tmp = tempfile::tempdir().unwrap();
    let service = service(tmp.path());
    service
        .set_config(selecting(script(
            tmp.path(),
            "crash",
            "echo half a transcript; kill -9 $$",
        )))
        .await
        .unwrap();
    let error = service.transcribe(b"x", "audio/wav", None).await;
    assert_eq!(
        error.unwrap_err().to_string(),
        "the command ended with a signal"
    );
    assert!(leftover_audio(tmp.path()).is_empty());
}

/// Accepts one connection on loopback, sends `response` once the request has
/// begun, and then either hangs up or keeps the connection open and silent.
async fn serve_raw(response: Vec<u8>, hang_up: bool) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let handle = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut data = Vec::new();
        let mut buffer = [0u8; 4096];
        // The end of the multipart body: the whole request is in.
        while !data.ends_with(b"--\r\n") {
            let read = socket.read(&mut buffer).await.unwrap();
            assert!(read > 0, "connection closed before the request ended");
            data.extend_from_slice(&buffer[..read]);
        }
        // The client may stop reading before all of it is sent.
        let _ = socket.write_all(&response).await;
        if hang_up {
            let _ = socket.shutdown().await;
        } else {
            std::future::pending::<()>().await;
        }
    });
    (base_url, handle)
}

async fn ask_server(base_url: &str, timeout: Duration) -> Result<String, ModelError> {
    let audio = http::Audio {
        bytes: b"x",
        mime: "audio/wav",
        extension: "wav",
        language: None,
    };
    http::transcribe(base_url, "whisper-small", None, audio, timeout).await
}

#[tokio::test]
async fn a_server_that_goes_silent_times_out_before_and_inside_its_answer() {
    let begun = b"HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{\"text\":".to_vec();
    for response in [Vec::new(), begun] {
        let (base_url, server) = serve_raw(response, false).await;
        let error = ask_server(&base_url, Duration::from_millis(200)).await;
        assert_eq!(error.unwrap_err().code(), "timeout");
        server.abort();
    }
}

#[tokio::test]
async fn an_answer_cut_short_is_an_error_not_half_a_transcript() {
    let cut = b"HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\nhalf a tran".to_vec();
    let (base_url, server) = serve_raw(cut, true).await;
    let error = ask_server(&base_url, Duration::from_secs(20)).await;
    server.await.unwrap();
    assert!(
        matches!(&error, Err(ModelError::Unreachable { url, .. }) if url.starts_with(&base_url)),
        "{error:?}"
    );
}

#[tokio::test]
async fn an_endless_answer_is_read_only_up_to_a_limit() {
    let mut endless = b"HTTP/1.1 200 OK\r\ncontent-length: 1000000000\r\n\r\n".to_vec();
    endless.resize(endless.len() + 3 * 1024 * 1024, b'a');
    let (base_url, server) = serve_raw(endless, false).await;
    // It never finishes sending, so an answer means reading stopped by itself.
    let text = ask_server(&base_url, Duration::from_secs(20))
        .await
        .unwrap();
    server.abort();
    assert_eq!(text.len(), 1024 * 1024);
}

#[tokio::test]
async fn the_transcript_is_taken_from_the_json_shapes_servers_send() {
    let (base_url, server) = serve_once("200 OK", "application/json", "\" just a string \"").await;
    let text = ask_server(&base_url, Duration::from_secs(20))
        .await
        .unwrap();
    server.await.unwrap();
    assert_eq!(text, "just a string");

    for body in [r#"{"segments":[]}"#, r#"{"text":null}"#] {
        let (base_url, server) = serve_once("200 OK", "application/json", body).await;
        let error = ask_server(&base_url, Duration::from_secs(20)).await;
        server.await.unwrap();
        assert_eq!(
            error.unwrap_err().to_string(),
            "the server's answer has no \"text\" field"
        );
    }
}

#[tokio::test]
async fn a_json_answer_past_the_limit_is_an_error_not_raw_json() {
    let body = format!("{{\"text\":\"{}\"}}", "a".repeat(2 * 1024 * 1024));
    let head = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n", body.len());
    let (base_url, server) = serve_raw([head, body].concat().into_bytes(), true).await;
    let error = ask_server(&base_url, Duration::from_secs(20)).await;
    server.abort();
    assert_eq!(
        error.map(|text| text.len()).unwrap_err().to_string(),
        "the server's answer is too long"
    );
}
