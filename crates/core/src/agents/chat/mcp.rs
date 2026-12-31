//! The MCP servers of a Claude Code chat, as the CLI's `mcp_status` answer
//! lists them.
//!
//! The answer carries each server's whole configuration: its command and
//! arguments, its URL and its headers, any of which can hold a credential.
//! None of that leaves this file. Read are the name, the state, the scope and
//! how many tools there are; and the error, with everything taken out of it
//! that repeats the configuration or looks like a URL or a key.

use serde_json::Value;
use workspace_protocol::agents::McpServer;

use super::claude::plain_name;

const MAX_SERVERS: usize = 200;
const MAX_NAME_CHARS: usize = 200;
const MAX_ERROR_CHARS: usize = 200;
/// Shorter pieces of a configuration say nothing, and are parts of words.
const MIN_SECRET_CHARS: usize = 4;
/// A word this long with digits in it is taken for a key.
const KEY_CHARS: usize = 20;

/// The servers of an answer. `None` if it has no list.
pub(super) fn servers(answer: &Value) -> Option<Vec<McpServer>> {
    let list = answer["mcpServers"].as_array()?;
    Some(
        list.iter()
            .filter_map(server)
            .take(MAX_SERVERS)
            .collect::<Vec<_>>(),
    )
}

fn server(entry: &Value) -> Option<McpServer> {
    let name = entry["name"].as_str()?;
    if !nameable(name) {
        return None;
    }
    let status = match entry["status"].as_str()? {
        "pending" => "connecting".to_string(),
        "needs-auth" => "needs_sign_in".to_string(),
        "disabled" => "off".to_string(),
        other => plain_name(other),
    };
    let error = entry["error"]
        .as_str()
        .filter(|_| status == "failed")
        .and_then(|error| error_text(error, &entry["config"]));
    Some(McpServer {
        name: name.to_string(),
        status,
        scope: entry["scope"]
            .as_str()
            .map(plain_name)
            .filter(|scope| !scope.is_empty()),
        tools: entry["tools"]
            .as_array()
            .map(|tools| u32::try_from(tools.len()).unwrap_or(u32::MAX)),
        error,
    })
}

/// A name that can be shown as it is, and sent back as it is.
fn nameable(name: &str) -> bool {
    !name.trim().is_empty()
        && name.chars().count() <= MAX_NAME_CHARS
        && !name.chars().any(char::is_control)
}

/// Why a server failed, without what its configuration says.
fn error_text(error: &str, config: &Value) -> Option<String> {
    if error.contains("ENOENT") {
        return Some("Its program was not found".to_string());
    }
    let mut secrets = Vec::new();
    collect(config, &mut secrets);
    // The longest first: a whole URL before a part of it.
    secrets.sort_by_key(|secret| std::cmp::Reverse(secret.len()));
    let mut text = error.to_string();
    for secret in secrets {
        text = text.replace(&secret, "…");
    }
    let words: Vec<&str> = text
        .split(|ch: char| ch.is_whitespace() || ch.is_control())
        .filter(|word| !word.is_empty())
        .map(|word| {
            let key =
                word.chars().count() >= KEY_CHARS && word.contains(|ch: char| ch.is_numeric());
            if key || word.contains("://") {
                "…"
            } else {
                word
            }
        })
        .collect();
    let text: String = words.join(" ").chars().take(MAX_ERROR_CHARS).collect();
    (!text.is_empty()).then_some(text)
}

/// Every text in a configuration, whole and in its parts.
fn collect(config: &Value, into: &mut Vec<String>) {
    match config {
        Value::String(text) => {
            let parts = text.split(|ch: char| !ch.is_alphanumeric() && ch != '-' && ch != '_');
            for part in parts.chain([text.as_str()]) {
                if part.chars().count() >= MIN_SECRET_CHARS {
                    into.push(part.to_string());
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|item| collect(item, into)),
        Value::Object(fields) => fields
            .iter()
            // "stdio", "http": the kind of server, not a secret.
            .filter(|(key, _)| *key != "type")
            .for_each(|(_, value)| collect(value, into)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn only_what_a_person_needs_is_read_of_a_server() {
        // Shortened copies of what Claude Code 2.1.352 answered.
        let answer = json!({ "mcpServers": [
            { "name": "notes", "status": "connected", "serverInfo": { "name": "x", "version": "1" },
              "config": { "type": "stdio", "command": "python3", "args": ["--key", "hush-arg"] },
              "scope": "project", "source": "project",
              "tools": [{ "name": "ping" }, { "name": "pong" }] },
            { "name": "gone", "status": "failed", "scope": "local",
              "error": "ENOENT: no such file or directory, posix_spawn '/opt/hush-program'",
              "config": { "type": "stdio", "command": "/opt/hush-program", "args": [] } },
            { "name": "far", "status": "failed", "scope": "user", "error_code": "NETWORK_UNREACHABLE",
              "error": "TypeError dialing http://me:hush-pass@example.com/mcp?key=hush-query \
                        with Bearer hush-head and hush-query sk1234567890123456789 (ECONNREFUSED)",
              "config": { "type": "http", "url": "http://me:hush-pass@example.com/mcp?key=hush-query",
                          "headers": { "Authorization": "Bearer hush-head" } } },
            { "name": "door", "status": "needs-auth", "config": { "url": "http://hush-host" } },
            { "name": "slow", "status": "pending" },
            { "name": "quiet", "status": "disabled", "error": "old hush" },
            { "name": "new", "status": "Something New!" },
            { "name": "bad\nname", "status": "failed" },
            { "status": "failed" },
            7,
        ] });
        let servers = servers(&answer).unwrap();
        let told: Vec<_> = servers
            .iter()
            .map(|server| (server.name.as_str(), server.status.as_str()))
            .collect();
        assert_eq!(
            told[..6],
            [
                ("notes", "connected"),
                ("gone", "failed"),
                ("far", "failed"),
                ("door", "needs_sign_in"),
                ("slow", "connecting"),
                ("quiet", "off"),
            ]
        );
        assert_eq!(told.len(), 7);
        assert_eq!(servers[0].tools, Some(2));
        assert_eq!(servers[0].scope.as_deref(), Some("project"));
        assert_eq!(
            servers[1].error.as_deref(),
            Some("Its program was not found")
        );
        let far = servers[2].error.as_deref().unwrap();
        assert!(far.starts_with("TypeError dialing …"), "{far}");
        assert!(far.ends_with("(ECONNREFUSED)"), "{far}");
        let kept = serde_json::to_string(&servers).unwrap();
        for secret in ["hush", "sk1234", "example.com", "python3", "Bearer"] {
            assert!(!kept.contains(secret), "{secret} was kept: {kept}");
        }
    }

    #[test]
    fn an_answer_without_a_list_is_none_and_a_long_error_is_cut() {
        assert_eq!(servers(&json!({})), None);
        assert_eq!(servers(&json!({ "mcpServers": [] })), Some(Vec::new()));
        let long = "so it goes ".repeat(100);
        let text = error_text(&long, &Value::Null).unwrap();
        assert_eq!(text.chars().count(), MAX_ERROR_CHARS);
    }
}
