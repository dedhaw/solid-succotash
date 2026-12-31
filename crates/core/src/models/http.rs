//! The `http` backend: an OpenAI-compatible server.

use std::time::Duration;

use super::{command::tail, ModelError};

/// Most response body we read.
const BODY_CAP: usize = 1024 * 1024;
const ERROR_SHOWN: usize = 600;

pub(super) struct Audio<'a> {
    pub bytes: &'a [u8],
    pub mime: &'a str,
    pub extension: &'a str,
    pub language: Option<&'a str>,
}

/// `POST {base_url}/audio/transcriptions` as multipart form data.
pub(super) async fn transcribe(
    base_url: &str,
    model: &str,
    api_key_env: Option<&str>,
    audio: Audio<'_>,
    timeout: Duration,
) -> Result<String, ModelError> {
    // Read the key when it is needed, so it lives nowhere but the daemon's
    // environment and this one request.
    let api_key = match api_key_env {
        Some(name) => match std::env::var(name) {
            Ok(value) if !value.is_empty() => Some(value),
            _ => return Err(ModelError::ApiKeyMissing(name.to_string())),
        },
        None => None,
    };

    let url = format!("{}/audio/transcriptions", base_url.trim_end_matches('/'));
    let boundary = format!("workspace-{}", uuid::Uuid::new_v4().simple());
    let body = multipart(&boundary, model, &audio);

    // Local model servers are reached directly, never through a system proxy.
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(timeout)
        .build()
        .map_err(|error| ModelError::Backend(format!("could not set up HTTP: {error}")))?;
    let mut request = client
        .post(&url)
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body);
    if let Some(key) = api_key {
        request = request.bearer_auth(key);
    }

    let fail = |error: reqwest::Error| {
        if error.is_timeout() {
            ModelError::Timeout {
                secs: timeout.as_secs(),
            }
        } else {
            ModelError::Unreachable {
                url: url.clone(),
                reason: root_cause(&error),
            }
        }
    };

    let mut response = request.send().await.map_err(fail)?;
    let status = response.status();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(fail)? {
        let room = BODY_CAP.saturating_sub(bytes.len());
        bytes.extend_from_slice(&chunk[..chunk.len().min(room)]);
        if bytes.len() >= BODY_CAP {
            break;
        }
    }
    let text = String::from_utf8_lossy(&bytes);

    if !status.is_success() {
        return Err(ModelError::Http {
            status: status.as_u16(),
            body: tail(&text, ERROR_SHOWN),
        });
    }

    // `response_format=json` gives `{ "text": "..." }`. Some servers answer
    // with plain text whatever they are asked.
    match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(serde_json::Value::Object(object)) => match object.get("text") {
            Some(serde_json::Value::String(text)) => Ok(text.trim().to_string()),
            _ => Err(ModelError::Backend(
                "the server's answer has no \"text\" field".to_string(),
            )),
        },
        Ok(serde_json::Value::String(text)) => Ok(text.trim().to_string()),
        // JSON cut at the cap no longer parses. It is not a transcript.
        Err(_) if bytes.len() >= BODY_CAP && text.trim_start().starts_with(['{', '"']) => Err(
            ModelError::Backend("the server's answer is too long".to_string()),
        ),
        _ => Ok(text.trim().to_string()),
    }
}

fn multipart(boundary: &str, model: &str, audio: &Audio<'_>) -> Vec<u8> {
    let mut body = Vec::with_capacity(audio.bytes.len() + 1024);
    let mut field = |name: &str, value: &str| {
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n")
                .as_bytes(),
        );
    };
    field("model", model);
    field("response_format", "json");
    if let Some(language) = audio.language {
        field("language", language);
    }
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"audio.{}\"\r\nContent-Type: {}\r\n\r\n",
            audio.extension, audio.mime
        )
        .as_bytes(),
    );
    body.extend_from_slice(audio.bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

/// The innermost error ("connection refused"), which is the useful part.
fn root_cause(error: &reqwest::Error) -> String {
    let mut source: &dyn std::error::Error = error;
    while let Some(next) = source.source() {
        source = next;
    }
    source.to_string()
}
