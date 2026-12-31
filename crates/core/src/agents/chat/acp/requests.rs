//! What the agent asks the person. A request is shown with all that its call
//! is given, or refused.

use serde_json::{json, Map, Value};

use super::super::claude::{
    bounded_hunks, bounded_target, head, MAX_COMMAND_BYTES, MAX_JSON_BYTES, MAX_TARGET_CHARS,
    MAX_WHOLE_BYTES, MAX_WRITE_BYTES,
};
use super::super::{line_diff, NoticeLevel, ToolCall, Update};
use super::rows::borrowed;
use super::AcpCodec;
use workspace_protocol::agents::{PermissionDetail, ToolKind};

/// How many requests can wait for the person at once.
const MAX_REQUESTS: usize = 50;
/// The error for a request that is not known.
const METHOD_NOT_FOUND: i64 = -32601;
const ABOUT_A_REQUEST: [&str; 3] = ["sessionId", "toolCall", "options"];
/// `content` is the change once more, in other words than `rawInput`.
const ABOUT_A_CALL: [&str; 10] = [
    "sessionUpdate",
    "toolCallId",
    "name",
    "args",
    "status",
    "kind",
    "title",
    "locations",
    "rawInput",
    "content",
];
const ABOUT_A_COMMAND: [&str; 5] = [
    "CommandLine",
    "IsDaemon",
    "NotificationTimeoutSeconds",
    "WaitMsBeforeAsync",
    "toolSummary",
];

/// A permission request that waits for the person.
pub(super) struct Waiting {
    /// The agent's id for it, given back with the answer.
    id: Value,
    allow: String,
    deny: String,
    /// The call it is about.
    pub(super) call: String,
    shown: Shown,
}

impl Waiting {
    pub(super) fn allowed(&self) -> String {
        chosen(&self.id, Some(&self.allow))
    }

    pub(super) fn denied(&self) -> String {
        chosen(&self.id, Some(&self.deny))
    }

    /// Nobody answers it any more.
    pub(super) fn cancelled(&self) -> String {
        chosen(&self.id, None)
    }

    /// All that is asked for, as far as it can be shown at all.
    pub(super) fn whole(&self) -> PermissionDetail {
        detail(&self.shown.what, true)
    }
}

/// What a request asks for, in the words of the chat.
struct Shown {
    call: ToolCall,
    /// Ours, for what the call does not make plain.
    note: Option<String>,
    what: What,
}

enum What {
    Command(String),
    Content {
        path: String,
        text: String,
    },
    /// The text each edit replaces, and what it puts there.
    Edits {
        path: String,
        edits: Vec<(String, String)>,
    },
    /// All of it, as it came.
    Raw(Value),
}

impl AcpCodec {
    /// Something the agent asks. What can be shown is put to the person, and
    /// anything else is refused.
    pub(super) fn asked_of_person(
        &mut self,
        id: &Value,
        method: &str,
        params: &Value,
    ) -> Vec<Update> {
        if method != "session/request_permission" {
            let error = json!({ "code": METHOD_NOT_FOUND, "message": "not supported" });
            let line = json!({ "jsonrpc": "2.0", "id": id, "error": error });
            return vec![Update::Send(line.to_string())];
        }
        let option = |kind: &str| {
            let all = params["options"].as_array()?;
            let one = all.iter().find(|option| option["kind"] == kind)?;
            Some(one["optionId"].as_str()?.to_string())
        };
        let (allow, deny) = (option("allow_once"), option("reject_once"));
        let refused = |text: String| {
            vec![
                Update::Send(chosen(id, deny.as_deref())),
                Update::Notice {
                    text,
                    level: NoticeLevel::Warning,
                    once: false,
                },
            ]
        };
        let ours =
            self.session.is_some() && params["sessionId"].as_str() == self.session.as_deref();
        let call = params["toolCall"]["toolCallId"].as_str();
        let (Some(shown), Some(call), Some(allow), Some(deny), true) =
            (self.shown(params), call, &allow, &deny, ours && self.busy)
        else {
            return refused(format!(
                "{} asked for something that this chat cannot show, so it was refused. Run it \
                 in a terminal to answer it there.",
                self.name
            ));
        };
        if self.requests.len() >= MAX_REQUESTS {
            return refused(format!(
                "{} asked for more than {MAX_REQUESTS} things at once. What came after them was \
                 refused.",
                self.name
            ));
        }
        let request_id = uuid::Uuid::new_v4().to_string();
        let mut note = Vec::new();
        if call.contains(':') {
            note.push("A sub-agent asks.".to_string());
        }
        note.extend(shown.note.clone());
        let permission = Update::Permission {
            request_id: request_id.clone(),
            call: shown.call.clone(),
            description: (!note.is_empty()).then(|| note.join(" ")),
            detail: Some(detail(&shown.what, false)),
            // agy offers none.
            suggestions: Vec::new(),
        };
        let has_row = self.calls.contains_key(call);
        let waiting = Waiting {
            id: id.clone(),
            allow: allow.clone(),
            deny: deny.clone(),
            call: call.into(),
            shown,
        };
        self.requests.insert(request_id, waiting);
        if !has_row {
            return vec![permission];
        }
        vec![Update::PermissionAbout {
            about: vec![call.into()],
            permission: Box::new(permission),
        }]
    }

    /// What a request asks for. `None`: it does not say what the call is
    /// given, so nobody can know what they allow.
    fn shown(&self, params: &Value) -> Option<Shown> {
        let tool = &params["toolCall"];
        let input = &tool["rawInput"];
        input.as_object().filter(|input| !input.is_empty())?;
        let row = self.row(tool);
        let raw = |what: Value| Shown {
            call: ToolCall {
                tool: tool["name"]
                    .as_str()
                    .map_or(row.tool.clone(), bounded_target),
                kind: ToolKind::Other,
                target: None,
                description: None,
                summary: None,
            },
            note: None,
            what: What::Raw(what),
        };
        // Something this file does not know: it can matter.
        let mut more = unknown(params, &ABOUT_A_REQUEST);
        more.extend(unknown(tool, &ABOUT_A_CALL));
        if !tool["args"].is_null() && tool["args"] != *input {
            more.insert("args".into(), tool["args"].clone());
        }
        if !more.is_empty() {
            return Some(raw(json!({ "input": input, "more": more })));
        }
        // What does not have the form expected here is shown as it came.
        let (target, what, note) = match self.plain(row.kind, tool) {
            Some(plain) => plain,
            None => return Some(raw(input.clone())),
        };
        let mut note: Vec<String> = note.iter().map(|note| note.to_string()).collect();
        // Not where the call names it: a link leads somewhere else.
        let file = tool["locations"][0]["path"].as_str();
        let file = file.map(|path| self.relative(path));
        if let Some(file) = file.filter(|file| row.kind != ToolKind::Command && *file != target) {
            note.push(format!("The file is {file}."));
        }
        let note = (!note.is_empty()).then(|| note.join(" "));
        let call = ToolCall {
            target: Some(target),
            ..row
        };
        Some(Shown { call, note, what })
    }

    /// The input of a call that this file knows all of: what it is about, what
    /// it would do, and what is not plain to see from that.
    fn plain(&self, kind: ToolKind, tool: &Value) -> Option<(String, What, Option<&'static str>)> {
        let input = &tool["rawInput"];
        let text = |key: &str| input[key].as_str().map(str::to_string);
        let flag = |key: &str| input[key] == true;
        // Said, but not with yes or no; or a path that would be cut.
        let odd = |key: &str| !(input[key].is_null() || input[key].is_boolean());
        let long = |path: &str| path.chars().count() > MAX_TARGET_CHARS;
        let paths = [&input["Path"], &tool["locations"][0]["path"]];
        if ["IsDaemon", "Append", "Overwrite"].into_iter().any(odd)
            || paths.into_iter().filter_map(Value::as_str).any(long)
        {
            return None;
        }
        match kind {
            ToolKind::Command if only(input, &ABOUT_A_COMMAND) => {
                let command = text("CommandLine")?;
                let note = flag("IsDaemon").then_some("It keeps running after the answer.");
                Some((bounded_target(&command), What::Command(command), note))
            }
            ToolKind::Write if only(input, &["Path", "Content", "Overwrite", "Append"]) => {
                let (path, text) = (self.relative(&text("Path")?), text("Content")?);
                let note = match (flag("Append"), flag("Overwrite")) {
                    (true, _) => Some("Added to the end of the file."),
                    (_, true) => Some("Replaces the whole file if there is one."),
                    _ => None,
                };
                Some((path.clone(), What::Content { path, text }, note))
            }
            ToolKind::Edit if only(input, &["Path", "Target", "Replacement", "Edits"]) => {
                let (path, edits) = (self.relative(&text("Path")?), edits(input)?);
                Some((path.clone(), What::Edits { path, edits }, None))
            }
            _ => None,
        }
    }
}

/// The fields of an object that are not among `known`.
fn unknown(of: &Value, known: &[&str]) -> Map<String, Value> {
    let fields = of.as_object().into_iter().flatten();
    fields
        .filter(|(name, _)| !known.contains(&name.as_str()))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect()
}

fn only(of: &Value, known: &[&str]) -> bool {
    unknown(of, known).is_empty()
}

/// The edits of an `edit_file`: one, or a list. `None` if any of them says
/// more than which text it replaces with which.
fn edits(input: &Value) -> Option<Vec<(String, String)>> {
    let one = |edit: &Value| {
        let text = |key: &str| edit[key].as_str().map(str::to_string);
        Some((text("Target")?, text("Replacement")?))
    };
    match input.get("Edits") {
        Some(list) => {
            if !only(input, &["Path", "Edits"]) {
                return None;
            }
            let list = list.as_array().filter(|list| !list.is_empty())?;
            let plain = |edit: &Value| only(edit, &["Target", "Replacement"]);
            list.iter()
                .map(|edit| one(edit).filter(|_| plain(edit)))
                .collect()
        }
        None => Some(vec![one(input)?]),
    }
}

/// All that is asked for, cut to fit (with `whole` only at
/// [`MAX_WHOLE_BYTES`]) and then marked so.
fn detail(what: &What, whole: bool) -> PermissionDetail {
    let cut = |text: &str, limit: usize| head(text, if whole { MAX_WHOLE_BYTES } else { limit });
    let notes = Vec::new();
    match what {
        What::Command(command) => {
            let (text, truncated) = cut(command, MAX_COMMAND_BYTES);
            PermissionDetail::Command {
                text,
                truncated,
                notes,
            }
        }
        What::Content { path, text } => {
            let (text, truncated) = cut(text, MAX_WRITE_BYTES);
            PermissionDetail::Content {
                path: path.clone(),
                text,
                truncated,
                notes,
            }
        }
        What::Edits { path, edits } => {
            let hunks: Vec<line_diff::Hunk> = edits
                .iter()
                .map(|(old, new)| {
                    let old = old.split('\n').map(|line| format!("-{line}"));
                    let new = new.split('\n').map(|line| format!("+{line}"));
                    (0, 0, old.chain(new).collect())
                })
                .collect();
            let (hunks, truncated) = bounded_hunks(hunks.iter().map(borrowed), whole);
            PermissionDetail::Diff {
                path: path.clone(),
                hunks,
                truncated,
                notes,
            }
        }
        What::Raw(input) => {
            let text = serde_json::to_string_pretty(input).unwrap_or_default();
            let (text, truncated) = cut(&text, MAX_JSON_BYTES);
            PermissionDetail::Json {
                text,
                truncated,
                notes,
            }
        }
    }
}

/// The answer to a permission request. Without an option: it is cancelled,
/// which allows nothing.
fn chosen(id: &Value, option: Option<&str>) -> String {
    let outcome = match option {
        Some(option) => json!({ "outcome": "selected", "optionId": option }),
        None => json!({ "outcome": "cancelled" }),
    };
    json!({ "jsonrpc": "2.0", "id": id, "result": { "outcome": outcome } }).to_string()
}
