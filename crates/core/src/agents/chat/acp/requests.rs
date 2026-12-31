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
    /// What that call was given.
    pub(super) input: Value,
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
        if self.interrupted {
            // It was on its way when the person stopped the turn.
            return vec![Update::Send(chosen(id, None))];
        }
        let allow = only_option(&params["options"], "allow_once");
        let deny = only_option(&params["options"], "reject_once");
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
            (self.shown(params), call, allow, &deny, ours && self.busy)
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
            allow,
            deny: deny.clone(),
            call: call.into(),
            input: params["toolCall"]["rawInput"].clone(),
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

    /// Takes requests back: no for the agent, and off the screen.
    pub(super) fn withdraw(&mut self, which: impl Fn(&Waiting) -> bool) -> Vec<Update> {
        let over = self.requests.iter().filter(|(_, waiting)| which(waiting));
        let over: Vec<String> = over.map(|(id, _)| id.clone()).collect();
        let mut updates = Vec::new();
        for request_id in over {
            if let Some(waiting) = self.requests.remove(&request_id) {
                updates.push(Update::Send(waiting.cancelled()));
            }
            updates.push(Update::PermissionCancelled { request_id });
        }
        updates
    }

    /// What a request asks for. `None`: it does not say what the call is
    /// given, so nobody can know what they allow.
    fn shown(&self, params: &Value) -> Option<Shown> {
        let tool = &params["toolCall"];
        let input = &tool["rawInput"];
        input.as_object().filter(|input| !input.is_empty())?;
        let row = self.row(tool);
        let raw = || {
            let mut call = tool.clone();
            if tool["args"] == *input {
                // The same once more.
                call.as_object_mut()?.remove("args");
            }
            let more = unknown(params, &ABOUT_A_REQUEST);
            if !more.is_empty() {
                call = json!({ "toolCall": call, "more": more });
            }
            Some(Shown {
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
                what: What::Raw(call),
            })
        };
        // Something this file does not know can matter. What does not have the
        // form expected here, or says two things, is shown as it came.
        let known = only(params, &ABOUT_A_REQUEST)
            && only(tool, &ABOUT_A_CALL)
            && (tool["args"].is_null() || tool["args"] == *input);
        let plain = self.plain(row.kind, tool).filter(|_| known);
        let Some((target, what, note)) = plain else {
            return raw();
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
        let long = |path: &str| path.chars().count() > MAX_TARGET_CHARS;
        let places: &[Value] = match &tool["locations"] {
            Value::Null => &[],
            places => places.as_array()?,
        };
        let place = |place: &Value| only(place, &["path"]) && place["path"].is_string();
        let paths = [&input["Path"], &tool["locations"][0]["path"]];
        if !has_known_forms(input)
            || places.len() > usize::from(kind != ToolKind::Command)
            || !places.iter().all(place)
            || (flag("Append") && flag("Overwrite"))
            || paths.into_iter().filter_map(Value::as_str).any(long)
        {
            return None;
        }
        match kind {
            ToolKind::Command
                if tool["name"] == "run_command"
                    && nothing(&tool["content"])
                    && only(input, &ABOUT_A_COMMAND) =>
            {
                let command = text("CommandLine")?;
                let note = flag("IsDaemon").then_some("It keeps running after the answer.");
                Some((bounded_target(&command), What::Command(command), note))
            }
            ToolKind::Write if only(input, &["Path", "Content", "Overwrite", "Append"]) => {
                let (path, text) = (self.relative(&text("Path")?), text("Content")?);
                if !shows_the_same(tool, &[(None, &text)]) {
                    return None;
                }
                let note = match (flag("Append"), flag("Overwrite")) {
                    (true, _) => Some("Added to the end of the file."),
                    (_, true) => Some("Replaces the whole file if there is one."),
                    _ => None,
                };
                Some((path.clone(), What::Content { path, text }, note))
            }
            ToolKind::Edit if only(input, &["Path", "Target", "Replacement", "Edits"]) => {
                let (path, edits) = (self.relative(&text("Path")?), edits(input)?);
                let changes = edits
                    .iter()
                    .map(|(old, new)| (Some(old.as_str()), new.as_str()));
                if tool["name"] != "edit_file"
                    || !shows_the_same(tool, &changes.collect::<Vec<_>>())
                {
                    return None;
                }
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

fn nothing(value: &Value) -> bool {
    value.is_null() || value.as_array().is_some_and(Vec::is_empty)
}

/// Whether the fields that are not shown as they are have the form that their
/// name says.
fn has_known_forms(input: &Value) -> bool {
    let each = |keys: &[&str], form: fn(&Value) -> bool| {
        let mut said = keys.iter().filter_map(|key| input.get(key));
        said.all(|value| value.is_null() || form(value))
    };
    each(&["IsDaemon", "Append", "Overwrite"], Value::is_boolean)
        && each(
            &["WaitMsBeforeAsync", "NotificationTimeoutSeconds"],
            Value::is_number,
        )
        && each(&["toolSummary"], Value::is_string)
}

/// Whether `content` has just these changes, each the text before (if there is
/// one) and after, in the file that the call names. It can also be left out.
fn shows_the_same(tool: &Value, changes: &[(Option<&str>, &str)]) -> bool {
    if nothing(&tool["content"]) {
        return true;
    }
    let Some(parts) = tool["content"].as_array() else {
        return false;
    };
    // Where a link leads is told in the card.
    let files = [&tool["rawInput"]["Path"], &tool["locations"][0]["path"]];
    parts.len() == changes.len()
        && parts.iter().zip(changes).all(|(part, (old, new))| {
            only(part, &["type", "path", "oldText", "newText"])
                && part["type"] == "diff"
                && part["path"].is_string()
                && files.contains(&&part["path"])
                && part["oldText"].as_str() == *old
                && (old.is_some() || part["oldText"].is_null())
                && part["newText"] == **new
        })
}

/// The id of the option of this kind. `None` unless there is exactly one, and
/// its id stands for nothing else.
fn only_option(options: &Value, kind: &str) -> Option<String> {
    let all = options.as_array()?;
    let mut of_kind = all.iter().filter(|option| option["kind"] == kind);
    let one = of_kind.next().filter(|_| of_kind.next().is_none())?;
    let same_id = |option: &&Value| option["optionId"] == one["optionId"];
    if all.iter().filter(same_id).count() != 1 || !only(one, &["optionId", "name", "kind"]) {
        return None;
    }
    one["optionId"].as_str().map(str::to_string)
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
