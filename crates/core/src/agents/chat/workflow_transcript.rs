//! What an agent inside a workflow said and did.
//!
//! Claude Code does not put it in its output. It writes it to files, and
//! documents only the folder (`transcriptDir`). The files' names
//! (`agent-<agentId>.jsonl`) and their lines were found in what 2.1.352
//! wrote, and its documentation says that such lines change between versions.
//! So nothing here may be relied on (ADR-018): what is not understood is
//! skipped, and with nothing left the caller learns why. Nothing is written,
//! and nothing outside the CLI's own folder is read.
//!
//! A `user` or `assistant` line has the `message` that the output has for a
//! sub-agent, so it is read as one. `isMeta` marks what the CLI adds for the
//! model; every other type of line is the CLI's own.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::Value;
use workspace_protocol::agents::{
    ChatItem, ChatItemBody, NoticeLevel, ToolStatus, TranscriptMissing, WorkflowTranscript,
};

use super::claude::{bounded_text, ClaudeCodec};
use super::{plain_id, ChatCodec, Update};

/// Read from the end of a file; the largest seen had under 2 MiB.
const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
/// What is answered, from the end: items, and bytes of them.
const MAX_ITEMS: usize = 500;
const MAX_ITEM_BYTES: usize = 2 * 1024 * 1024;
/// Stands for the agent, as the call that starts a sub-agent does.
const AGENT: &str = "agent";
/// The tool an agent answers with when the script asks for a certain shape.
const ANSWER_TOOL: &str = "StructuredOutput";

pub fn nothing(missing: TranscriptMissing) -> WorkflowTranscript {
    WorkflowTranscript {
        missing: Some(missing),
        ..WorkflowTranscript::default()
    }
}

/// The transcript of the agent `id`, whose workflow writes to `dir`.
pub fn read(
    projects: &Path,
    dir: &Path,
    id: &str,
    worktree: &Path,
    running: bool,
) -> WorkflowTranscript {
    let Some(path) = find(projects, dir, id) else {
        return nothing(TranscriptMissing::NoFile);
    };
    match tail(&path, MAX_FILE_BYTES) {
        Ok((text, cut)) => decode(&text, cut, worktree, running),
        Err(error) => {
            tracing::warn!(%error, path = %path.display(), "could not read an agent's transcript");
            nothing(TranscriptMissing::NoFile)
        }
    }
}

/// The agent's file, if it is a plain file in `dir` and that is inside
/// `projects`, with every link followed.
fn find(projects: &Path, dir: &Path, id: &str) -> Option<PathBuf> {
    if !plain_id(id) || !dir.is_absolute() {
        return None;
    }
    let dir = dir.canonicalize().ok()?;
    if !dir.starts_with(projects.canonicalize().ok()?) {
        return None;
    }
    let path = dir.join(format!("agent-{id}.jsonl")).canonicalize().ok()?;
    (path.parent() == Some(&dir) && path.is_file()).then_some(path)
}

/// The last `limit` bytes of a file, from the start of a line, and whether
/// there was more.
fn tail(path: &Path, limit: u64) -> std::io::Result<(String, bool)> {
    let mut file = File::open(path)?;
    let start = file.metadata()?.len().saturating_sub(limit);
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(limit).read_to_end(&mut bytes)?;
    let mut text = String::from_utf8_lossy(&bytes).into_owned();
    if start > 0 {
        let line = text.find('\n').map_or(text.len(), |end| end + 1);
        text.drain(..line);
    }
    Ok((text, start > 0))
}

fn decode(text: &str, cut: bool, worktree: &Path, running: bool) -> WorkflowTranscript {
    let mut reader = Reader {
        codec: ClaudeCodec::of_agent(worktree, AGENT),
        items: Vec::new(),
        calls: HashMap::new(),
    };
    // One that is being written has no end yet, and is no JSON.
    for line in text.lines() {
        if let Ok(line) = serde_json::from_str(line) {
            reader.line(line);
        }
    }
    if reader.items.is_empty() {
        return nothing(match text.trim().is_empty() {
            true => TranscriptMissing::NoFile,
            false => TranscriptMissing::NotUnderstood,
        });
    }
    if !running {
        for item in &mut reader.items {
            if let ChatItemBody::Tool { status, .. } | ChatItemBody::Subagent { status, .. } =
                &mut item.body
            {
                if *status == ToolStatus::Running {
                    *status = ToolStatus::Stopped;
                }
            }
        }
    }
    let kept = keep(&reader.items);
    let items = reader.items.split_off(reader.items.len() - kept);
    WorkflowTranscript {
        truncated: cut || !reader.items.is_empty(),
        items,
        missing: None,
    }
}

/// How many of the last items fit in an answer: at least the last.
fn keep(items: &[ChatItem]) -> usize {
    let mut bytes = 0;
    let fit = items.iter().rev().take(MAX_ITEMS).take_while(|item| {
        bytes += serde_json::to_vec(item).map_or(0, |json| json.len());
        bytes <= MAX_ITEM_BYTES
    });
    fit.count().max(1)
}

struct Reader {
    codec: ClaudeCodec,
    items: Vec<ChatItem>,
    /// Where the item of each call is, by the call's id.
    calls: HashMap<String, usize>,
}

impl Reader {
    fn line(&mut self, mut line: Value) {
        let kind = line["type"].as_str().unwrap_or_default();
        if !matches!(kind, "user" | "assistant") || line["isMeta"] == true {
            return;
        }
        let said = if kind == "user" {
            words(&line["message"]["content"])
        } else {
            None
        };
        if let Some(text) = said {
            self.push(if text.starts_with("[Request interrupted") {
                ChatItemBody::Notice {
                    text,
                    level: NoticeLevel::Info,
                }
            } else {
                ChatItemBody::User {
                    text,
                    images: Vec::new(),
                    queue_id: None,
                }
            });
        }
        for block in line["message"]["content"].as_array().into_iter().flatten() {
            if kind == "assistant" && block["type"] == "tool_use" && block["name"] == ANSWER_TOOL {
                if let Ok(answer) = serde_json::to_string_pretty(&block["input"]) {
                    self.said(bounded_text(&format!("```json\n{answer}\n```")));
                }
            }
        }
        line["parent_tool_use_id"] = AGENT.into();
        for update in self.codec.decode(&line.to_string()) {
            self.apply(update);
        }
    }

    fn apply(&mut self, update: Update) {
        match update {
            Update::SubagentText { text, .. } => self.said(text),
            Update::Tool { key, call, .. } if call.tool != ANSWER_TOOL => {
                self.calls.insert(key, self.items.len());
                self.push(ChatItemBody::Tool {
                    tool: call.tool,
                    kind: call.kind,
                    target: call.target,
                    description: call.description,
                    status: ToolStatus::Running,
                    added: None,
                    removed: None,
                    subagent: None,
                    summary: call.summary,
                    output: None,
                    diff: None,
                    diff_truncated: false,
                    background: false,
                });
            }
            Update::Subagent {
                key,
                name,
                description,
                prompt,
                background,
                ..
            } => {
                self.calls.insert(key, self.items.len());
                self.push(ChatItemBody::Subagent {
                    name,
                    description,
                    prompt,
                    status: ToolStatus::Running,
                    background,
                    activity: None,
                    tool_uses: None,
                    tokens: None,
                    duration_ms: None,
                    result: None,
                    subagent: None,
                    started_at_ms: None,
                });
            }
            Update::ToolEnd {
                key,
                status: ended,
                added: more,
                removed: less,
                output: printed,
                diff: changed,
                diff_truncated: cut,
            } => {
                let Some(&at) = self.calls.get(&key) else {
                    return;
                };
                match &mut self.items[at].body {
                    ChatItemBody::Tool {
                        status,
                        added,
                        removed,
                        output,
                        diff,
                        diff_truncated,
                        ..
                    } => {
                        (*status, *added, *removed) = (ended, more, less);
                        (*output, *diff, *diff_truncated) = (printed, changed, cut);
                    }
                    ChatItemBody::Subagent { status, .. } => *status = ended,
                    _ => {}
                }
            }
            _ => {}
        }
    }

    fn said(&mut self, text: String) {
        self.push(ChatItemBody::Assistant {
            text,
            streaming: false,
            subagent: None,
        });
    }

    fn push(&mut self, body: ChatItemBody) {
        self.items.push(ChatItem {
            id: format!("w{}", self.items.len()),
            at_ms: 0,
            body,
        });
    }
}

/// The text of a `user` line: its task, or what was said to it since.
fn words(content: &Value) -> Option<String> {
    let text = match content.as_array() {
        Some(blocks) => {
            let texts = blocks.iter().filter(|block| block["type"] == "text");
            let texts: Vec<_> = texts.filter_map(|block| block["text"].as_str()).collect();
            texts.join("\n\n")
        }
        None => content.as_str()?.to_string(),
    };
    let text = task(text.trim());
    (!text.is_empty()).then(|| bounded_text(&text))
}

/// The task a script gave, without the note to the model that the CLI puts
/// before it and the indent it gives each line. Another text stays as it is.
fn task(text: &str) -> String {
    let given = text
        .strip_prefix("[Workflow harness")
        .and_then(|note| note.split_once("task text follows:\n"));
    match given {
        Some((_, task)) => {
            let lines = task.lines();
            let lines: Vec<_> = lines
                .map(|it| it.strip_prefix("  ").unwrap_or(it))
                .collect();
            lines.join("\n").trim().to_string()
        }
        None => text.to_string(),
    }
}

#[cfg(test)]
#[path = "workflow_transcript_tests.rs"]
mod tests;
