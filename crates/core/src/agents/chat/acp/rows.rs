//! The rows of calls: what they are named, what they printed and what they
//! changed.

use std::path::Path;

use serde_json::Value;

use super::super::claude::{
    adds_worktree, bounded_hunks, bounded_output, bounded_target, one_line, MAX_SUMMARY_CHARS,
};
use super::super::{line_diff, plan, NoticeLevel, ToolCall, Update};
use super::{ended_as, AcpCodec};
use workspace_protocol::agents::{ToolKind, ToolStatus};

impl AcpCodec {
    /// A call begins, goes on or ends. agy says all about it each time.
    pub(super) fn called(&mut self, tool: &Value) -> Vec<Update> {
        let Some(id) = tool["toolCallId"].as_str() else {
            return Vec::new();
        };
        let mut updates = Vec::new();
        let ended = matches!(tool["status"].as_str(), Some("completed" | "failed"));
        if ended {
            // Nobody can answer any more what was asked about it.
            updates.extend(self.withdraw(|waiting| waiting.call == id));
        } else if !tool["rawInput"].is_null() {
            // It is not what the person was asked about any more.
            let input = &tool["rawInput"];
            let gone = self.withdraw(|one| one.call == id && one.input != *input);
            if !gone.is_empty() {
                updates.push(Update::Notice {
                    text: format!(
                        "{} changed what it asked for before it had an answer, so the request \
                         was refused.",
                        self.name
                    ),
                    level: NoticeLevel::Warning,
                    once: false,
                });
            }
            updates.extend(gone);
        }
        if !self.calls.contains_key(id) {
            // One of an earlier turn, which has its end already.
            if tool["sessionUpdate"] != "tool_call" {
                return updates;
            }
            updates.extend(self.end_text());
            updates.extend(self.call_begins(id, tool));
        }
        if ended {
            updates.extend(self.call_ends(id, tool));
        }
        updates
    }

    pub(super) fn call_begins(&mut self, id: &str, tool: &Value) -> Vec<Update> {
        let mut updates = Vec::new();
        let parent = id.split_once(':').map(|(subagent, _)| subagent.to_string());
        if let Some(key) = &parent {
            if self.subagents.insert(key.clone()) {
                // Which call started it is not said.
                let role = self.roles.pop_front().filter(|_| self.roles.is_empty());
                updates.push(Update::Subagent {
                    key: key.clone(),
                    name: role.unwrap_or_else(|| "Sub-agent".into()),
                    description: None,
                    prompt: None,
                    parent: None,
                    background: false,
                });
            }
        }
        let input = &tool["rawInput"];
        if tool["name"] == "invoke_subagent" {
            let role = input["Role"].as_str().unwrap_or("Sub-agent");
            self.roles.push_back(one_line(role, 60));
        }
        let call = self.row(tool);
        if call.kind == ToolKind::Command {
            let line = command_of(input).unwrap_or_default();
            if adds_worktree(line) {
                updates.push(Update::MakesWorktree {
                    key: id.into(),
                    names: Some(bounded_target(line)),
                    for_subagent: parent.is_some(),
                });
            }
        }
        self.calls.insert(id.into(), call.kind);
        updates.push(Update::Tool {
            key: id.into(),
            call,
            parent,
        });
        updates
    }

    pub(super) fn call_ends(&mut self, id: &str, tool: &Value) -> Vec<Update> {
        let Some(kind) = self.calls.remove(id) else {
            return Vec::new();
        };
        let code = tool["rawOutput"]["exit_code"].as_i64().unwrap_or(0);
        let status = if self.denied.remove(id) {
            ToolStatus::Denied
        } else if self.interrupted && tool["status"] == "failed" {
            ToolStatus::Stopped
        } else if tool["status"] == "failed" || code != 0 {
            ToolStatus::Failed
        } else {
            ToolStatus::Done
        };
        let mut end = ended_as(id.into(), status);
        if let Update::ToolEnd {
            added,
            removed,
            output,
            diff,
            diff_truncated,
            ..
        } = &mut end
        {
            let files = matches!(kind, ToolKind::Edit | ToolKind::Write | ToolKind::Read);
            match status {
                // What it says then is for the model.
                ToolStatus::Denied => {}
                ToolStatus::Done if files => {
                    if let Some((hunks, more, fewer)) = changed(tool) {
                        let (hunks, cut) = bounded_hunks(hunks.iter().map(borrowed), false);
                        (*added, *removed) = (Some(more), fewer);
                        *diff = (!hunks.is_empty()).then_some(hunks);
                        *diff_truncated = cut;
                    }
                }
                ToolStatus::Done if steps_of(tool).is_some() => {
                    *output =
                        steps_of(tool).and_then(|it| bounded_output(&plan::listed(it, "title")));
                }
                _ => *output = printed(tool),
            }
        }
        vec![end]
    }

    /// The row of a call.
    pub(super) fn row(&self, tool: &Value) -> ToolCall {
        let name = tool["name"].as_str();
        let title = tool["title"].as_str().map(bounded_target);
        let file = tool["locations"][0]["path"].as_str();
        let file = file.map(|path| self.relative(path));
        let input = &tool["rawInput"];
        if let Some(steps) = steps_of(tool) {
            let now = plan::progress(steps, "title");
            return ToolCall {
                tool: "Plan".into(),
                kind: ToolKind::Other,
                target: None,
                description: None,
                summary: Some(one_line(&now, MAX_SUMMARY_CHARS)),
            };
        }
        let (word, kind, target) = match tool["kind"].as_str() {
            Some("execute") => {
                let command = command_of(input).map(bounded_target);
                ("Shell", ToolKind::Command, command.or(title))
            }
            Some("edit") if name == Some("write_file") => ("Write", ToolKind::Write, file),
            Some("edit") => ("Edit", ToolKind::Edit, file),
            Some("delete") => ("Delete", ToolKind::Edit, file),
            Some("read") => ("Read", ToolKind::Read, file.or(title)),
            Some("search") => ("Search", ToolKind::Search, title),
            Some("fetch") => ("WebFetch", ToolKind::Fetch, title),
            _ => {
                let word = name.map(bounded_target).or(title);
                return ToolCall {
                    tool: word.unwrap_or_else(|| "Tool".into()),
                    kind: ToolKind::Other,
                    target: None,
                    description: input["Role"].as_str().map(|role| one_line(role, 60)),
                    summary: None,
                };
            }
        };
        ToolCall {
            tool: word.into(),
            kind,
            target,
            description: None,
            summary: None,
        }
    }

    /// A path as seen from the worktree.
    pub(super) fn relative(&self, path: &str) -> String {
        let inside = self
            .roots
            .iter()
            .find_map(|root| Path::new(path).strip_prefix(root).ok())
            .filter(|inside| !inside.as_os_str().is_empty());
        bounded_target(&inside.map_or(path.into(), |inside| inside.to_string_lossy()))
    }
}

/// The steps the agent has set itself. Each call says all of them.
fn steps_of(tool: &Value) -> Option<&Vec<Value>> {
    let steps = tool["rawInput"]["steps"].as_array();
    steps.filter(|steps| tool["name"] == "update_steps" && !steps.is_empty())
}

fn command_of(input: &Value) -> Option<&str> {
    input["CommandLine"].as_str()
}

pub(super) fn borrowed((old, new, lines): &line_diff::Hunk) -> (u32, u32, Vec<&str>) {
    (*old, *new, lines.iter().map(String::as_str).collect())
}

/// What a finished call changed in a file, with how many lines it added and
/// removed. A new file does not say how long the old one was.
fn changed(tool: &Value) -> Option<(Vec<line_diff::Hunk>, u32, Option<u32>)> {
    let content = tool["content"].as_array()?;
    let diff = content.iter().find(|part| part["type"] == "diff")?;
    let new = diff["newText"].as_str()?;
    let old = diff["oldText"].as_str();
    let (hunks, added, removed) = line_diff::hunks(old.unwrap_or_default(), new);
    Some((hunks, added, old.map(|_| removed)))
}

/// What a finished call printed or answered.
fn printed(tool: &Value) -> Option<String> {
    let parts = tool["content"].as_array()?;
    let texts: Vec<&str> = parts
        .iter()
        .filter_map(|part| part["content"]["text"].as_str())
        .collect();
    let text = texts.join("\n").replace("\r\n", "\n");
    // agy puts its own words around what a command printed.
    let text = text
        .strip_prefix("Command was terminated by signal or canceled.\n\n")
        .map(|rest| rest.strip_prefix("Command output:\n").unwrap_or_default())
        .map_or(text.clone(), str::to_string);
    if let Some(rest) = text.strip_prefix("Command exited with code ") {
        if let Some((code, rest)) = rest.split_once(".\n\n") {
            let said = rest.strip_prefix("Command output:\n").unwrap_or_default();
            if code == "0" {
                return bounded_output(said);
            }
            return bounded_output(&format!("Exit code {code}\n{said}"));
        }
    }
    bounded_output(&text)
}
