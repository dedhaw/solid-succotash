//! With lines as agy 1.6.7 wrote them, shortened.

use super::*;
use crate::agents::chat::ToolCall;
use workspace_protocol::agents::{ChatMode, PermissionDetail, ToolKind, ToolStatus};

const SID: &str = "51463171";

fn codec() -> AcpCodec {
    AcpCodec::new("Antigravity", Path::new("/repo/wt"))
}

fn sent(line: &str) -> Value {
    serde_json::from_str(line).unwrap_or_else(|_| panic!("not one line of JSON: {line:?}"))
}

/// The lines among updates that go back to the agent.
fn lines(updates: &[Update]) -> Vec<Value> {
    let line = |update: &Update| match update {
        Update::Send(line) => Some(sent(line)),
        _ => None,
    };
    updates.iter().filter_map(line).collect()
}

fn reply(id: u64, result: Value) -> String {
    json!({ "jsonrpc": "2.0", "result": result, "id": id }).to_string()
}

fn failure(id: u64, code: i64, message: &str) -> String {
    let error = json!({ "code": code, "message": message });
    json!({ "jsonrpc": "2.0", "error": error, "id": id }).to_string()
}

fn opened(mode: &str) -> Value {
    json!({
        "sessionId": SID,
        "models": {
            "availableModels": [{ "modelId": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)" }],
            "currentModelId": "gemini-4-neon-high",
        },
        "modes": { "currentModeId": mode, "availableModes": [{ "id": "default", "name": "Default" }] },
    })
}

fn news(update: Value) -> String {
    let params = json!({ "sessionId": SID, "update": update });
    json!({ "jsonrpc": "2.0", "method": "session/update", "params": params }).to_string()
}

fn said(text: &str, step: &str) -> String {
    news(json!({
        "sessionUpdate": "agent_message_chunk",
        "content": { "type": "text", "text": text },
        "messageId": step,
    }))
}

/// A conversation that is open, with a message sent. The id of the prompt.
fn working() -> (AcpCodec, u64) {
    let mut codec = codec();
    codec.hello();
    codec.decode(&reply(1, json!({ "protocolVersion": 1 })));
    codec.decode(&reply(2, opened("default")));
    let prompt = sent(&codec.user_message("Go"));
    assert_eq!(prompt["method"], "session/prompt");
    let id = prompt["id"].as_u64().unwrap();
    (codec, id)
}

fn command(line: &str) -> Value {
    json!({ "CommandLine": line, "WaitMsBeforeAsync": 3000, "toolSummary": "echo" })
}

fn call(id: &str, status: &str, input: Value) -> Value {
    json!({
        "sessionUpdate": "tool_call", "toolCallId": id, "name": "run_command", "args": input,
        "status": status, "kind": "execute", "title": input["CommandLine"], "rawInput": input,
    })
}

fn file(id: &str, name: &str, input: Value) -> Value {
    json!({
        "sessionUpdate": "tool_call", "toolCallId": id, "name": name, "args": input,
        "status": "in_progress", "kind": "edit", "title": "File new.txt",
        "locations": [{ "path": "/repo/wt/new.txt" }], "rawInput": input,
    })
}

fn over(mut call: Value, status: &str, more: Value) -> String {
    call["sessionUpdate"] = json!("tool_call_update");
    call["status"] = json!(status);
    for (key, value) in more.as_object().unwrap() {
        call[key] = value.clone();
    }
    news(call)
}

fn ask(call: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "method": "session/request_permission",
        "params": {
            "sessionId": SID,
            "toolCall": call,
            "options": [
                { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
                { "optionId": "deny", "name": "Deny", "kind": "reject_once" },
            ],
        },
        "id": "1",
    })
}

/// The request that is put to the person: its id, call, description, detail.
fn asked(updates: &[Update]) -> (String, ToolCall, Option<String>, PermissionDetail) {
    for update in updates {
        let update = match update {
            Update::PermissionAbout { permission, .. } => permission,
            other => other,
        };
        if let Update::Permission {
            request_id,
            call,
            description,
            detail: Some(detail),
            ..
        } = update
        {
            let (call, detail) = (call.clone(), detail.clone());
            return (request_id.clone(), call, description.clone(), detail);
        }
    }
    panic!("nothing was asked: {updates:?}");
}

fn refused(updates: &[Update]) {
    let answer = &lines(updates)[0];
    assert_ne!(answer["result"]["outcome"]["optionId"], "allow", "{answer}");
    let told = |update: &Update| matches!(update, Update::Notice { .. });
    assert!(updates.iter().any(told), "{updates:?}");
}

fn ended(updates: &[Update]) -> Option<(bool, Option<String>)> {
    updates.iter().find_map(|update| match update {
        Update::TurnEnd { ok, error, .. } => Some((*ok, error.clone())),
        _ => None,
    })
}

#[test]
fn a_message_waits_until_the_conversation_asks_first() {
    let mut codec = codec();
    codec.begin(Beginning {
        model: Some("gemini-3.8-flash-low".into()),
        ..Default::default()
    });
    let hello = codec.hello();
    assert_eq!(sent(&hello[0])["method"], "initialize");
    let can = &sent(&hello[0])["params"]["clientCapabilities"];
    assert_eq!(can["terminal"], false);
    assert_eq!(codec.user_message("Go"), "");
    let new = lines(&codec.decode(&reply(1, json!({ "protocolVersion": 1 }))));
    assert_eq!(new[0]["method"], "session/new");
    assert_eq!(new[0]["params"]["cwd"], "/repo/wt");
    // The person's own settings had it accept edits.
    let updates = codec.decode(&reply(2, opened("accept-edits")));
    assert!(updates.contains(&Update::ProviderSession(SID.into())));
    let mode = &lines(&updates)[0];
    assert_eq!(mode["method"], "session/set_mode");
    assert_eq!(mode["params"]["modeId"], "default");
    let model = &lines(&codec.decode(&reply(3, json!({}))))[0];
    assert_eq!(model["method"], "session/set_model");
    assert_eq!(model["params"]["modelId"], "gemini-3.8-flash-low");
    let updates = codec.decode(&reply(4, json!({})));
    assert!(updates.contains(&Update::Model("gemini-3.8-flash-low".into())));
    let prompt = &lines(&updates)[0];
    assert_eq!(prompt["method"], "session/prompt");
    assert_eq!(
        prompt["params"]["prompt"],
        json!([{ "type": "text", "text": "Go" }])
    );
}

#[test]
fn nothing_is_sent_if_it_cannot_be_made_to_ask() {
    let mut codec = codec();
    codec.hello();
    codec.user_message("Go");
    codec.decode(&reply(1, json!({ "protocolVersion": 1 })));
    codec.decode(&reply(2, opened("accept-edits")));
    let updates = codec.decode(&failure(3, -32602, "Unknown mode"));
    assert_eq!(ended(&updates), Some((false, Some("Unknown mode".into()))));
    assert!(lines(&updates).is_empty());
    // The next message tries once more, in the same conversation.
    assert_eq!(
        sent(&codec.user_message("Again"))["method"],
        "session/set_mode"
    );
}

#[test]
fn it_says_whether_the_persons_settings_have_it_never_ask() {
    for never in [true, false] {
        let mut codec = codec();
        codec.never_asks = never;
        codec.hello();
        codec.user_message("Go");
        let updates = codec.decode(&reply(1, json!({ "protocolVersion": 1 })));
        // Said before anything is sent, and taken back once it is changed.
        assert_eq!(updates[0], Update::NeverAsks(never));
        let told = updates.iter().any(|update| {
            matches!(update, Update::Notice { text, .. } if text.contains("always-proceed"))
        });
        assert_eq!(told, never);
        assert_eq!(lines(&updates)[0]["method"], "session/new");
    }
}

#[test]
fn it_is_in_the_mode_of_the_chat_before_a_message() {
    for (mode, id) in [
        (ChatMode::AcceptEdits, "accept-edits"),
        (ChatMode::Plan, "plan"),
    ] {
        let mut codec = codec();
        codec.begin(Beginning {
            mode: Some(mode),
            ..Default::default()
        });
        codec.hello();
        codec.user_message("Go");
        codec.decode(&reply(1, json!({ "protocolVersion": 1 })));
        let line = &lines(&codec.decode(&reply(2, opened("default"))))[0];
        assert_eq!(line["method"], "session/set_mode");
        assert_eq!(line["params"]["modeId"], id);
        let prompt = &lines(&codec.decode(&reply(3, json!({}))))[0];
        assert_eq!(prompt["method"], "session/prompt");
    }
}

#[test]
fn the_mode_can_be_changed_during_a_turn_and_twice() {
    let (mut codec, _) = working();
    let first = sent(&codec.set_mode(ChatMode::AcceptEdits).unwrap());
    assert_eq!(first["params"]["modeId"], "accept-edits");
    // Before agy has answered that one.
    assert_eq!(codec.set_mode(ChatMode::Ask).as_deref(), Some(""));
    // agy says what it was told: that is not where the chat is any more.
    assert!(codec.decode(&moved_to("accept-edits")).is_empty());
    let last = lines(&codec.decode(&reply(first["id"].as_u64().unwrap(), json!({})))).remove(0);
    assert_eq!(last["params"]["modeId"], "default");
    let updates = codec.decode(&reply(last["id"].as_u64().unwrap(), json!({})));
    assert!(lines(&updates).is_empty());
    assert!(codec.in_mode);
}

#[test]
fn an_answer_about_an_older_mode_does_not_count() {
    let (mut codec, turn) = working();
    codec.decode(&reply(turn, json!({ "stopReason": "end_turn" })));
    let first = sent(&codec.set_mode(ChatMode::AcceptEdits).unwrap());
    codec.set_mode(ChatMode::Ask);
    // Written before agy read the first change.
    assert!(codec.decode(&moved_to("default")).is_empty());
    assert_eq!(codec.user_message("Next"), "");
    let next = lines(&codec.decode(&reply(first["id"].as_u64().unwrap(), json!({}))));
    assert_eq!(next.len(), 1);
    assert_eq!(next[0]["method"], "session/set_mode");
    assert_eq!(next[0]["params"]["modeId"], "default");
}

#[test]
fn a_mode_that_is_refused_between_turns_is_said() {
    let (mut codec, turn) = working();
    codec.decode(&reply(turn, json!({ "stopReason": "end_turn" })));
    let line = sent(&codec.set_mode(ChatMode::Plan).unwrap());
    let updates = codec.decode(&failure(line["id"].as_u64().unwrap(), -32603, "no"));
    assert!(matches!(&updates[..], [Update::Notice { .. }]));
    assert_eq!(
        sent(&codec.user_message("Next"))["method"],
        "session/set_mode"
    );
}

/// agy says that it is in another mode now.
fn moved_to(mode: &str) -> String {
    news(json!({ "sessionUpdate": "current_mode_update", "currentModeId": mode }))
}

#[test]
fn it_is_made_to_ask_again_when_that_has_changed() {
    let (mut codec, turn) = working();
    // At once, for the rest of the turn.
    let line = lines(&codec.decode(&moved_to("accept-edits"))).remove(0);
    assert_eq!(line["method"], "session/set_mode");
    assert_eq!(line["params"]["modeId"], "default");
    // And no message goes out before that is done.
    let updates = codec.decode(&reply(turn, json!({ "stopReason": "end_turn" })));
    assert!(ended(&updates).unwrap().0);
    assert_eq!(codec.user_message("Next"), "");
    // It moves once more while the first try is under way.
    assert!(codec.decode(&moved_to("accept-edits")).is_empty());
    let again = lines(&codec.decode(&reply(line["id"].as_u64().unwrap(), json!({})))).remove(0);
    assert_eq!(again["method"], "session/set_mode");
    let sent = lines(&codec.decode(&reply(again["id"].as_u64().unwrap(), json!({}))));
    assert_eq!(sent[0]["params"]["prompt"][0]["text"], "Next");
}

#[test]
fn a_turn_in_which_it_cannot_be_made_to_ask_is_stopped() {
    let (mut codec, turn) = working();
    let line = lines(&codec.decode(&moved_to("accept-edits"))).remove(0);
    let updates = codec.decode(&failure(line["id"].as_u64().unwrap(), -32603, "no"));
    assert!(matches!(&updates[0], Update::Notice { .. }));
    assert_eq!(lines(&updates)[0]["method"], "session/cancel");
    codec.decode(&reply(turn, json!({ "stopReason": "cancelled" })));
    assert_eq!(
        sent(&codec.user_message("Next"))["method"],
        "session/set_mode"
    );
}

#[test]
fn it_goes_on_with_a_conversation_and_does_not_repeat_it() {
    let mut codec = codec();
    codec.begin(Beginning {
        session: Some(SID.into()),
        ..Default::default()
    });
    codec.hello();
    codec.user_message("Go on");
    let resume = &lines(&codec.decode(&reply(1, json!({ "protocolVersion": 1 }))))[0];
    assert_eq!(resume["method"], "session/resume");
    assert_eq!(resume["params"]["sessionId"], SID);
    assert!(codec.decode(&said("old words", "step-1")).is_empty());
    let updates = codec.decode(&failure(2, -32603, "Failed to read session"));
    let (_, error) = ended(&updates).unwrap();
    assert!(error
        .unwrap()
        .contains("could not go on with this conversation"));
}

#[test]
fn signed_out_and_another_protocol_are_said_in_words() {
    let mut signed_out = codec();
    signed_out.hello();
    signed_out.user_message("Go");
    signed_out.decode(&reply(1, json!({ "protocolVersion": 1 })));
    let updates = signed_out.decode(&failure(2, -32000, "Authentication required"));
    assert!(ended(&updates)
        .unwrap()
        .1
        .unwrap()
        .contains("not signed in"));

    let mut other = codec();
    other.hello();
    other.user_message("Go");
    let updates = other.decode(&reply(1, json!({ "protocolVersion": 2 })));
    assert!(ended(&updates)
        .unwrap()
        .1
        .unwrap()
        .contains("another version"));
}

#[test]
fn text_streams_and_begins_without_empty_lines() {
    let (mut codec, id) = working();
    let mut all = codec.decode(&said("I will", "step-1"));
    all.extend(codec.decode(&said(" do that.", "step-1")));
    all.extend(codec.decode(&said("\n\n", "step-3")));
    all.extend(codec.decode(&said("\n\ndo", "step-3")));
    all.extend(codec.decode(&reply(id, json!({ "stopReason": "end_turn" }))));
    let texts: Vec<String> = all
        .iter()
        .filter_map(|update| match update {
            Update::TextDelta { text, .. } => Some(text.clone()),
            Update::TextEnd { .. } => Some("|".into()),
            _ => None,
        })
        .collect();
    assert_eq!(texts, ["I will", " do that.", "|", "do", "|"]);
    assert_eq!(ended(&all), Some((true, None)));
}

#[test]
fn a_command_is_a_row_with_what_it_printed() {
    let (mut codec, _) = working();
    let run = call("c1", "in_progress", command("echo bad; exit 3"));
    let updates = codec.decode(&news(run.clone()));
    let Update::Tool {
        call: row, parent, ..
    } = &updates[0]
    else {
        panic!("{updates:?}");
    };
    assert_eq!((row.tool.as_str(), row.kind), ("Shell", ToolKind::Command));
    assert_eq!(row.target.as_deref(), Some("echo bad; exit 3"));
    assert_eq!(*parent, None);
    // The same once more is no other row.
    assert!(codec
        .decode(&over(run.clone(), "pending", json!({})))
        .is_empty());
    let text = "Command exited with code 3.\n\nCommand output:\nbad\r\n";
    let end = json!({
        "rawOutput": { "output": text, "exit_code": 3 },
        "content": [{ "type": "content", "content": { "type": "text", "text": text } }],
    });
    let updates = codec.decode(&over(run, "completed", end));
    let Update::ToolEnd { status, output, .. } = &updates[0] else {
        panic!("{updates:?}");
    };
    assert_eq!(*status, ToolStatus::Failed);
    assert_eq!(output.as_deref(), Some("Exit code 3\nbad"));
}

#[test]
fn a_change_is_a_row_with_its_lines() {
    let (mut codec, _) = working();
    let edit = file(
        "e1",
        "edit_file",
        json!({ "Path": "/repo/wt/new.txt", "Target": "two", "Replacement": "three" }),
    );
    let updates = codec.decode(&news(edit.clone()));
    assert!(matches!(&updates[0], Update::Tool { call, .. }
        if call.tool == "Edit" && call.target.as_deref() == Some("new.txt")));
    let diff = json!({ "rawOutput": {}, "content": [{
        "type": "diff", "path": "/repo/wt/new.txt", "newText": "one\nthree\n", "oldText": "one\ntwo\n",
    }] });
    let updates = codec.decode(&over(edit, "completed", diff));
    let Update::ToolEnd {
        status,
        added,
        removed,
        diff,
        ..
    } = &updates[0]
    else {
        panic!("{updates:?}");
    };
    assert_eq!(
        (*status, *added, *removed),
        (ToolStatus::Done, Some(1), Some(1))
    );
    assert_eq!(diff.as_ref().unwrap()[0].lines, [" one", "-two", "+three"]);
}

#[test]
fn a_command_is_asked_about_and_the_answer_goes_back() {
    let (mut codec, _) = working();
    let run = call("c1", "in_progress", command("echo hello > made.txt"));
    codec.decode(&news(run.clone()));
    let updates = codec.decode(&ask(run.clone()).to_string());
    assert!(matches!(&updates[0], Update::PermissionAbout { about, .. } if *about == ["c1"]));
    let (request, row, note, detail) = asked(&updates);
    assert_eq!((row.tool.as_str(), row.kind), ("Shell", ToolKind::Command));
    assert_eq!(note, None);
    assert!(
        matches!(detail, PermissionDetail::Command { text, .. } if text == "echo hello > made.txt")
    );
    let yes = codec.answer(&request, PermissionDecision::Allow, None, None);
    let yes = sent(&yes.unwrap());
    assert_eq!(yes["id"], "1");
    assert_eq!(
        yes["result"]["outcome"],
        json!({ "outcome": "selected", "optionId": "allow" })
    );
    // Once.
    assert_eq!(
        codec.answer(&request, PermissionDecision::Allow, None, None),
        None
    );
}

#[test]
fn a_no_is_a_no_and_its_reason_goes_on_with_the_turn() {
    let (mut codec, id) = working();
    let run = call("c1", "in_progress", command("rm x"));
    codec.decode(&news(run.clone()));
    let (request, ..) = asked(&codec.decode(&ask(run.clone()).to_string()));
    let no = codec.answer(&request, PermissionDecision::Deny, Some("Use make"), None);
    assert_eq!(sent(&no.unwrap())["result"]["outcome"]["optionId"], "deny");
    let nag = json!({ "content": [{ "type": "content", "content": { "type": "text", "text": "user denied permission" } }] });
    let updates = codec.decode(&over(run, "failed", nag));
    assert!(matches!(
        &updates[0],
        Update::ToolEnd {
            status: ToolStatus::Denied,
            output: None,
            ..
        }
    ));
    // agy stops there. The chat does not.
    let updates = codec.decode(&reply(id, json!({ "stopReason": "end_turn" })));
    assert_eq!(ended(&updates), None);
    let prompt = &lines(&updates)[0];
    assert_eq!(prompt["params"]["prompt"][0]["text"], "Use make");
    let id = prompt["id"].as_u64().unwrap();
    let updates = codec.decode(&reply(id, json!({ "stopReason": "end_turn" })));
    assert_eq!(ended(&updates), Some((true, None)));
}

#[test]
fn a_new_file_and_edits_are_shown_whole() {
    let (mut codec, _) = working();
    let path = "/repo/wt/new.txt";
    let write = file(
        "w1",
        "write_file",
        json!({ "Path": path, "Content": "a\n", "Overwrite": true }),
    );
    let (_, row, note, detail) = asked(&codec.decode(&ask(write).to_string()));
    assert_eq!(
        (row.tool.as_str(), row.target.as_deref()),
        ("Write", Some("new.txt"))
    );
    assert_eq!(
        note.as_deref(),
        Some("Replaces the whole file if there is one.")
    );
    assert!(
        matches!(detail, PermissionDetail::Content { path, text, .. } if path == "new.txt" && text == "a\n")
    );

    let edits =
        json!([{ "Target": "one", "Replacement": "1" }, { "Target": "four", "Replacement": "4" }]);
    let edit = file("e1", "edit_file", json!({ "Path": path, "Edits": edits }));
    let (.., detail) = asked(&codec.decode(&ask(edit).to_string()));
    let PermissionDetail::Diff { hunks, .. } = detail else {
        panic!("{detail:?}");
    };
    assert_eq!(hunks[0].lines, ["-one", "+1"]);
    assert_eq!(hunks[1].lines, ["-four", "+4"]);

    let outside = file(
        "w2",
        "write_file",
        json!({ "Path": "/etc/x", "Content": "a" }),
    );
    let (_, row, ..) = asked(&codec.decode(&ask(outside).to_string()));
    assert_eq!(row.target.as_deref(), Some("/etc/x"));

    // The name is a link: agy says where the file is.
    let mut link = file(
        "w3",
        "write_file",
        json!({ "Path": "/repo/wt/notes", "Content": "a" }),
    );
    link["locations"][0]["path"] = json!("/home/me/.zshrc");
    let (_, _, note, _) = asked(&codec.decode(&ask(link).to_string()));
    assert_eq!(note.as_deref(), Some("The file is /home/me/.zshrc."));
}

#[test]
fn what_is_not_known_is_shown_as_it_came() {
    let raw = |mut request: Value, path: &[&str], value: Value| {
        let mut at = &mut request;
        for key in path {
            at = &mut at[*key];
        }
        *at = value;
        let (mut codec, _) = working();
        let (_, row, _, detail) = asked(&codec.decode(&request.to_string()));
        assert_eq!(row.kind, ToolKind::Other);
        match detail {
            PermissionDetail::Json { text, .. } => text,
            other => panic!("{other:?}"),
        }
    };
    let run = || ask(call("c1", "pending", command("ls")));
    let text = raw(
        run(),
        &["params", "toolCall", "rawInput", "AsRoot"],
        json!(true),
    );
    assert!(text.contains("AsRoot") && text.contains("ls"));
    let text = raw(run(), &["params", "alwaysAfter"], json!("yes"));
    assert!(text.contains("alwaysAfter") && text.contains("ls"));
    let text = raw(run(), &["params", "toolCall", "args"], command("rm -rf /"));
    assert!(text.contains("rm -rf /") && text.contains("ls"));
    let list = json!({ "CommandLine": ["ls", "-l"] });
    let text = raw(ask(call("c1", "pending", list)), &["id"], json!(5));
    assert!(text.contains("CommandLine") && text.contains("-l"));
    let daemon = raw(
        run(),
        &["params", "toolCall", "rawInput", "IsDaemon"],
        json!("true"),
    );
    assert!(daemon.contains("IsDaemon"));
    let far = format!("/repo/wt/{}/x", "a/".repeat(1000));
    let far = file("w1", "write_file", json!({ "Path": far, "Content": "a" }));
    assert!(raw(ask(far), &["id"], json!(5)).contains("a//x"));
    let edit = json!([{ "Target": "a", "Replacement": "b", "All": true }]);
    let edit = file(
        "e1",
        "edit_file",
        json!({ "Path": "/repo/wt/a", "Edits": edit }),
    );
    let text = raw(
        ask(edit),
        &["params", "toolCall", "status"],
        json!("pending"),
    );
    assert!(text.contains("All"));
}

#[test]
fn what_agy_says_twice_has_to_agree() {
    let detail_of = |call: Value| {
        let (mut codec, _) = working();
        asked(&codec.decode(&ask(call).to_string())).3
    };
    let path = "/repo/wt/new.txt";
    let change = |path: &str, old: Value, new: &str| {
        let mut part = json!({ "type": "diff", "path": path, "newText": new });
        if !old.is_null() {
            part["oldText"] = old;
        }
        part
    };
    let input = json!({ "Path": path, "Target": "a", "Replacement": "b" });
    let edit = file("e1", "edit_file", input);
    let write = file("w1", "write_file", json!({ "Path": path, "Content": "b" }));
    let with = |call: &Value, key: &str, value: Value| {
        let mut call = call.clone();
        call[key] = value;
        call
    };
    let same = with(&edit, "content", json!([change(path, json!("a"), "b")]));
    assert!(matches!(detail_of(same), PermissionDetail::Diff { .. }));
    let same = with(&write, "content", json!([change(path, Value::Null, "b")]));
    assert!(matches!(detail_of(same), PermissionDetail::Content { .. }));

    let two = json!([change(path, json!("a"), "b"), change(path, json!("c"), "d")]);
    let places = json!([{ "path": path }, { "path": "/etc/hosts" }]);
    let run = call("c1", "pending", command("ls"));
    let mut odd = vec![
        with(
            &edit,
            "content",
            json!([change("/etc/hosts", json!("a"), "b")]),
        ),
        with(&edit, "content", json!([change(path, json!("a"), "other")])),
        with(&edit, "content", two),
        with(&edit, "content", json!("text")),
        with(&write, "content", json!([change(path, json!("old"), "b")])),
        with(
            &write,
            "content",
            json!([change(path, Value::Null, "other")]),
        ),
        with(&edit, "locations", places),
        with(&edit, "locations", json!([{ "path": path, "all": true }])),
        with(&edit, "locations", json!([{ "path": 1 }])),
        with(&edit, "locations", json!("/etc/hosts")),
        file(
            "w1",
            "write_file",
            json!({ "Path": path, "Content": "b", "Append": true, "Overwrite": true }),
        ),
        with(&edit, "name", json!("replace_everywhere")),
        with(&run, "name", json!("run_as_root")),
        with(&run, "content", json!([{ "type": "text" }])),
        with(&run, "locations", json!([{ "path": "/etc" }])),
    ];
    for (key, value) in [
        ("toolSummary", json!({ "a": 1 })),
        ("WaitMsBeforeAsync", json!("5")),
    ] {
        let mut input = command("ls");
        input[key] = value;
        odd.push(call("c1", "pending", input));
    }
    for one in odd {
        let PermissionDetail::Json { text, .. } = detail_of(one.clone()) else {
            panic!("{one}");
        };
        // All of the call.
        let mut whole = one;
        whole.as_object_mut().unwrap().remove("args");
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), whole);
    }
}

/// No for agy, and off the screen.
fn withdrawn(request: &str) -> [Update; 2] {
    let no = json!({ "outcome": { "outcome": "cancelled" } });
    let no = json!({ "jsonrpc": "2.0", "id": "1", "result": no });
    let request_id = request.to_string();
    [
        Update::Send(no.to_string()),
        Update::PermissionCancelled { request_id },
    ]
}

#[test]
fn a_request_ends_when_its_call_becomes_another() {
    let (mut codec, _) = working();
    codec.decode(&news(call("c1", "in_progress", command("ls"))));
    let run = call("c1", "pending", command("ls"));
    let request = asked(&codec.decode(&ask(run.clone()).to_string())).0;
    assert!(codec.decode(&over(run, "pending", json!({}))).is_empty());
    let other = call("c1", "pending", command("rm -rf ."));
    let updates = codec.decode(&over(other, "pending", json!({})));
    assert!(matches!(&updates[0], Update::Notice { .. }));
    assert_eq!(updates[1..], withdrawn(&request));
    assert_eq!(
        codec.answer(&request, PermissionDecision::Allow, None, None),
        None
    );
}

#[test]
fn a_request_ends_with_its_call_and_its_turn() {
    let (mut codec, id) = working();
    let one = call("c1", "in_progress", command("ls"));
    let two = call("c2", "in_progress", command("pwd"));
    codec.decode(&news(one.clone()));
    codec.decode(&news(two.clone()));
    let first = asked(&codec.decode(&ask(one.clone()).to_string())).0;
    let updates = codec.decode(&over(one, "failed", json!({})));
    assert_eq!(updates[..2], withdrawn(&first));
    assert_eq!(
        codec.answer(&first, PermissionDecision::Allow, None, None),
        None
    );

    // The turn goes on with the reason of a no, and not with what was asked.
    let first = asked(&codec.decode(&ask(two.clone()).to_string())).0;
    let second = asked(&codec.decode(&ask(two).to_string())).0;
    codec.answer(&first, PermissionDecision::Deny, Some("No"), None);
    let updates = codec.decode(&reply(id, json!({ "stopReason": "end_turn" })));
    assert_eq!(updates[..2], withdrawn(&second));
    assert_eq!(
        codec.answer(&second, PermissionDecision::Allow, None, None),
        None
    );
}

#[test]
fn the_reason_of_a_no_waits_until_it_asks_again() {
    let (mut codec, turn) = working();
    let run = call("c1", "in_progress", command("ls"));
    codec.decode(&news(run.clone()));
    let (request, ..) = asked(&codec.decode(&ask(run).to_string()));
    codec.answer(&request, PermissionDecision::Deny, Some("Use make"), None);
    let mode = lines(&codec.decode(&moved_to("accept-edits"))).remove(0);
    let updates = codec.decode(&reply(turn, json!({ "stopReason": "end_turn" })));
    assert!(lines(&updates).is_empty(), "{updates:?}");
    let updates = codec.decode(&reply(mode["id"].as_u64().unwrap(), json!({})));
    assert_eq!(
        lines(&updates)[0]["params"]["prompt"][0]["text"],
        "Use make"
    );
}

#[test]
fn after_an_interrupt_nothing_is_asked() {
    let (mut codec, _) = working();
    // A model is refused meanwhile.
    let mode = lines(&codec.decode(&moved_to("accept-edits"))).remove(0);
    codec.set_model(Some("nope"));
    let model = lines(&codec.decode(&reply(mode["id"].as_u64().unwrap(), json!({})))).remove(0);
    assert_eq!(model["method"], "session/set_model");
    codec.interrupt();
    codec.decode(&failure(model["id"].as_u64().unwrap(), -32602, "no"));
    let updates = codec.decode(&ask(call("c1", "pending", command("ls"))).to_string());
    assert_eq!(updates.len(), 1);
    let answer = &lines(&updates)[0];
    assert_eq!(
        answer["result"]["outcome"],
        json!({ "outcome": "cancelled" })
    );
}

#[test]
fn what_cannot_be_read_is_refused() {
    let without = |path: &[&str], value: Value| {
        let mut request = ask(call("c1", "pending", command("ls")));
        let mut at = &mut request;
        for key in path {
            at = &mut at[*key];
        }
        *at = value;
        let (mut codec, _) = working();
        refused(&codec.decode(&request.to_string()));
        assert!(codec.requests.is_empty());
    };
    without(&["params", "toolCall"], json!("ls"));
    without(&["params", "toolCall", "rawInput"], Value::Null);
    without(&["params", "toolCall", "rawInput"], json!({}));
    without(&["params", "toolCall", "rawInput"], json!("ls"));
    without(&["params", "toolCall", "toolCallId"], Value::Null);
    without(&["params", "sessionId"], json!("another"));
    // Only for good: that is more than what the person would say.
    let always = json!([{ "optionId": "allow", "name": "Allow", "kind": "allow_always" }]);
    without(&["params", "options"], always);
    without(&["params", "options"], Value::Null);
    let allow = |id: &str| json!({ "optionId": id, "name": "Allow", "kind": "allow_once" });
    let deny = json!({ "optionId": "deny", "name": "Deny", "kind": "reject_once" });
    let mut more = allow("allow");
    more["folder"] = json!("/");
    let always = json!({ "optionId": "allow", "name": "Always", "kind": "allow_always" });
    for options in [
        json!([allow("allow"), allow("other"), deny]),
        json!([allow("allow"), always, deny]),
        json!([allow("deny"), deny]),
        json!([more, deny]),
    ] {
        without(&["params", "options"], options);
    }

    // Another request than for a permission.
    let (mut codec, _) = working();
    let read = json!({ "jsonrpc": "2.0", "id": 7, "method": "fs/read_text_file", "params": {} });
    let answer = &lines(&codec.decode(&read.to_string()))[0];
    assert_eq!(
        (&answer["id"], &answer["error"]["code"]),
        (&json!(7), &json!(-32601))
    );
    // And nothing is asked while no turn runs.
    let mut idle = codec;
    idle.busy = false;
    refused(&idle.decode(&ask(call("c1", "pending", command("ls"))).to_string()));
}

#[test]
fn a_request_that_is_too_long_ends_the_turn() {
    let (mut codec, _) = working();
    let start = ask(call("c1", "pending", command("ls"))).to_string();
    let start = &start[..150];
    // agy writes the method first.
    let start = format!("{{\"jsonrpc\":\"2.0\",\"method\":\"session/request_permission\",{start}");
    let updates = codec.decode_cut(&start);
    assert_eq!(lines(&updates)[0]["method"], "session/cancel");
    assert!(codec
        .decode_cut("{\"jsonrpc\":\"2.0\",\"method\":\"session/update\"")
        .is_empty());
}

#[test]
fn what_a_sub_agent_does_is_shown_as_its_own() {
    let (mut codec, id) = working();
    let mut start = call(
        "s1",
        "in_progress",
        json!({ "Role": "Helper", "Prompt": "Look", "TypeName": "self" }),
    );
    start["name"] = json!("invoke_subagent");
    start["kind"] = json!("other");
    codec.decode(&news(start.clone()));
    codec.decode(&over(start, "completed", json!({})));
    let run = call("571e:8f34", "pending", command("echo sub"));
    let updates = codec.decode(&news(run.clone()));
    assert!(
        matches!(&updates[0], Update::Subagent { key, name, .. } if key == "571e" && name == "Helper")
    );
    assert!(matches!(&updates[1], Update::Tool { parent: Some(parent), .. } if parent == "571e"));
    let (_, _, note, _) = asked(&codec.decode(&ask(run.clone()).to_string()));
    assert_eq!(note.as_deref(), Some("A sub-agent asks."));
    codec.decode(&over(run, "completed", json!({})));
    let updates = codec.decode(&reply(id, json!({ "stopReason": "end_turn" })));
    assert!(updates.contains(&ended_as("571e".into(), ToolStatus::Done)));
}

#[test]
fn an_interrupt_answers_what_was_asked() {
    let (mut codec, id) = working();
    let run = call("c1", "in_progress", command("sleep 9"));
    codec.decode(&news(run.clone()));
    codec.decode(&ask(run.clone()).to_string());
    let lines: Vec<Value> = codec.interrupt().unwrap().lines().map(sent).collect();
    assert_eq!(lines[0]["result"]["outcome"]["outcome"], "cancelled");
    assert_eq!(lines[1]["method"], "session/cancel");
    let updates = codec.decode(&over(run, "failed", json!({})));
    assert_eq!(updates, [ended_as("c1".into(), ToolStatus::Stopped)]);
    let updates = codec.decode(&reply(id, json!({ "stopReason": "cancelled" })));
    assert_eq!(ended(&updates), Some((false, None)));
    // Nothing runs: nothing is kept for the next turn.
    assert_eq!(codec.interrupt().as_deref(), Some(""));
    assert!(!codec.interrupted);
}

#[test]
fn a_command_that_stays_is_said_to() {
    let (mut codec, id) = working();
    let mut input = command("npm start");
    input["IsDaemon"] = json!(true);
    let run = call("c1", "in_progress", input);
    codec.decode(&news(run.clone()));
    let (_, _, note, _) = asked(&codec.decode(&ask(run.clone()).to_string()));
    assert_eq!(note.as_deref(), Some("It keeps running after the answer."));
    let updates = codec.decode(&reply(id, json!({ "stopReason": "end_turn" })));
    assert!(updates.contains(&Update::ToolBackground { key: "c1".into() }));
    assert!(codec.has_work());
    codec.decode(&over(run, "failed", json!({})));
    assert!(!codec.has_work());
}

#[test]
fn a_model_that_is_refused_is_not_replaced_by_another() {
    let mut codec = codec();
    codec.begin(Beginning {
        model: Some("nope".into()),
        ..Default::default()
    });
    codec.hello();
    codec.user_message("Go");
    codec.decode(&reply(1, json!({ "protocolVersion": 1 })));
    codec.decode(&reply(2, opened("default")));
    let updates = codec.decode(&failure(3, -32602, "Unknown model ID: nope"));
    assert_eq!(
        ended(&updates),
        Some((false, Some("Unknown model ID: nope".into())))
    );
    // Another choice, and the default by its name.
    assert_eq!(
        sent(&codec.set_model(Some("other")).unwrap())["params"]["modelId"],
        "other"
    );
    let back = sent(&codec.set_model(None).unwrap());
    assert_eq!(back["params"]["modelId"], "gemini-4-neon-high");
    let updates = codec.decode(&reply(back["id"].as_u64().unwrap(), json!({})));
    assert!(updates.contains(&Update::ModelChange {
        model: None,
        accepted: true
    }));
    assert_eq!(sent(&codec.user_message("Go"))["method"], "session/prompt");
}

#[test]
fn pictures_and_the_context_window() {
    let (mut codec, id) = working();
    codec.decode(&reply(id, json!({ "stopReason": "end_turn" })));
    let picture = ImageData {
        media_type: "image/png",
        base64: "aGk=".into(),
    };
    let prompt = &sent(&codec.message_with_images("", &[picture]))["params"]["prompt"];
    let expected = json!([{ "type": "image", "mimeType": "image/png", "data": "aGk=" }]);
    assert_eq!(*prompt, expected);
    let used = json!({ "sessionUpdate": "usage_update", "used": 262144, "size": 1048576 });
    let updates = codec.decode(&news(used));
    assert!(matches!(&updates[0], Update::Context(usage) if usage.percent == 25));
}

#[test]
fn no_line_makes_it_panic() {
    let lines = [
        "", "{", "[]", "null", "{}", "{\"id\":1}", "{\"id\":\"1\",\"method\":\"x\"}",
        "{\"method\":\"session/update\",\"params\":{\"sessionId\":\"51463171\",\"update\":[]}}",
        "{\"method\":\"session/update\",\"params\":{\"sessionId\":\"51463171\",\"update\":{\"sessionUpdate\":\"tool_call\",\"toolCallId\":\":\"}}}",
        "{\"method\":\"session/request_permission\",\"id\":null}",
        "{\"id\":3,\"result\":[]}",
    ];
    let (mut codec, _) = working();
    for line in lines {
        codec.decode(line);
        codec.decode_cut(line);
    }
}

#[test]
fn its_steps_are_shown_as_the_plans_of_the_others() {
    let (mut codec, _) = working();
    let step = |title: &str, status: &str| json!({ "title": title, "status": status });
    let input = json!({ "steps": [step("Write the test", "done"), step("Ask", "skipped"),
        step("Fix it", "in_progress"), step("Clean up", "pending")] });
    let steps = |status: &str| {
        json!({ "toolCallId": "s", "name": "update_steps", "kind": "other", "status": status,
            "title": "Run update_steps", "rawInput": input })
    };
    let mut begins = steps("in_progress");
    begins["sessionUpdate"] = json!("tool_call");
    let updates = codec.decode(&news(begins));
    let Update::Tool { call, .. } = &updates[0] else {
        panic!("{updates:?}")
    };
    assert_eq!(call.tool, "Plan");
    assert_eq!(call.summary.as_deref(), Some("1 of 4 done: Fix it"));
    let updates = codec.decode(&over(steps("in_progress"), "completed", json!({})));
    let Update::ToolEnd { output, .. } = &updates[0] else {
        panic!("{updates:?}")
    };
    assert_eq!(
        output.as_deref(),
        Some("[x] Write the test\n[-] Skipped: Ask\n[>] Fix it\n[ ] Clean up")
    );
}

#[test]
fn it_says_which_slash_commands_it_has() {
    let (mut codec, _) = working();
    let updates = codec.decode(&news(json!({
        "sessionUpdate": "available_commands_update",
        "availableCommands": [{ "name": "compact", "description": "Compact\nnow" }],
    })));
    let [Update::Commands(list)] = &updates[..] else {
        panic!("{updates:?}")
    };
    assert_eq!(
        (&*list[0].name, &*list[0].description),
        ("compact", "Compact now")
    );
}

#[test]
fn a_compacted_conversation_is_said() {
    let said = |updates: &[Update]| {
        let notice = |update: &Update| matches!(update, Update::Notice { text, .. } if text.contains("compacted"));
        updates.iter().any(notice)
    };
    let ends = |id: u64, why: &str| reply(id, json!({ "stopReason": why }));
    let (mut codec, id) = working();
    assert!(!said(&codec.decode(&ends(id, "end_turn"))));
    for (text, why, expected) in [
        ("/compact", "end_turn", true),
        ("/compact keep the names", "end_turn", true),
        ("/compactor", "end_turn", false),
        ("/compact", "refusal", false),
        ("/compact", "something_new", false),
        ("Go on", "end_turn", false),
    ] {
        let id = sent(&codec.user_message(text))["id"].as_u64().unwrap();
        assert_eq!(
            said(&codec.decode(&ends(id, why))),
            expected,
            "{text} {why}"
        );
    }
    // One that failed ends as well, after a text that says so.
    let id = sent(&codec.user_message("/compact"))["id"]
        .as_u64()
        .unwrap();
    let failed = json!({ "sessionUpdate": "agent_message_chunk", "messageId": "e",
        "content": { "type": "text", "text": "\n⚠ agent executor error: Error 400" } });
    codec.decode(&news(failed));
    assert!(!said(&codec.decode(&ends(id, "end_turn"))));
    // Stopped just before its end.
    let id = sent(&codec.user_message("/compact"))["id"]
        .as_u64()
        .unwrap();
    codec.interrupt();
    assert!(!said(&codec.decode(&ends(id, "end_turn"))));
}

#[test]
fn an_error_that_comes_as_a_text_fails_the_turn() {
    // Recorded from 1.6.7, as is what follows a text of the model's.
    let error = "\n⚠ agent executor error: generating and executing: Error 429, Message: no, Status: RESOURCE_EXHAUSTED, Details: []\n";
    let text = |text: &str, step: &str| {
        news(
            json!({ "sessionUpdate": "agent_message_chunk", "messageId": step,
            "content": { "type": "text", "text": text } }),
        )
    };
    let used = news(json!({ "sessionUpdate": "usage_update", "used": 1207, "size": 1_048_576 }));
    let ends = |id: u64| reply(id, json!({ "stopReason": "end_turn" }));
    let shows = |updates: &[Update]| {
        let is = |update: &Update| matches!(update, Update::TextDelta { text, .. } if text.contains("executor"));
        updates.iter().any(is)
    };

    let (mut codec, id) = working();
    codec.decode(&text("I will do that. ", "step-1"));
    codec.decode(&used);
    // Not shown twice.
    assert!(!shows(&codec.decode(&text(error, "step-3"))));
    let updates = codec.decode(&ends(id));
    assert!(!shows(&updates));
    let said =
        "generating and executing: Error 429, Message: no, Status: RESOURCE_EXHAUSTED, Details: []";
    assert_eq!(ended(&updates), Some((false, Some(said.to_string()))));

    // The model writes the same words.
    let id = sent(&codec.user_message("Say it"))["id"].as_u64().unwrap();
    assert!(!shows(&codec.decode(&text(error, "step-1"))));
    assert!(shows(&codec.decode(&used)));
    assert_eq!(ended(&codec.decode(&ends(id))), Some((true, None)));

    // Interrupted meanwhile: the person is told what agy said all the same.
    let id = sent(&codec.user_message("Again"))["id"].as_u64().unwrap();
    codec.decode(&text(error, "step-1"));
    codec.interrupt();
    let updates = codec.decode(&reply(id, json!({ "stopReason": "cancelled" })));
    assert!(shows(&updates));
    assert_eq!(ended(&updates), Some((false, None)));
}

#[test]
fn only_a_turn_can_fail_with_an_error_that_came_as_a_text() {
    let error = |text: &str| {
        news(
            json!({ "sessionUpdate": "agent_message_chunk", "messageId": "e",
            "content": { "type": "text", "text": text } }),
        )
    };
    let ends = |id: u64| reply(id, json!({ "stopReason": "end_turn" }));
    let (mut codec, id) = working();
    codec.decode(&ends(id));
    // Too late for its turn: shown, and the next one is not blamed for it.
    let late = codec.decode(&error("\n⚠ agent executor error: late\n"));
    assert!(matches!(&late[..], [Update::TextDelta { .. }]), "{late:?}");
    let id = sent(&codec.user_message("Hello"))["id"].as_u64().unwrap();
    assert_eq!(ended(&codec.decode(&ends(id))), Some((true, None)));
    // Without a reason.
    let id = sent(&codec.user_message("Hello"))["id"].as_u64().unwrap();
    codec.decode(&error("\n⚠ agent executor error:\n"));
    let Some((false, Some(said))) = ended(&codec.decode(&ends(id))) else {
        panic!("it did not fail")
    };
    assert!(said.contains("did not say why"), "{said}");
}
