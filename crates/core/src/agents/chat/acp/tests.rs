//! With lines as agy 1.6.7 wrote them, shortened.

use super::*;
use workspace_protocol::agents::{ToolKind, ToolStatus};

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
fn nothing_is_sent_if_the_persons_settings_have_it_never_ask() {
    let mut codec = codec();
    codec.never_asks = true;
    codec.hello();
    codec.user_message("Go");
    let updates = codec.decode(&reply(1, json!({ "protocolVersion": 1 })));
    let (ok, error) = ended(&updates).unwrap();
    assert!(!ok && error.unwrap().contains("always-proceed"));
    assert!(lines(&updates).is_empty());
    let again = sent(&codec.user_message("Again"));
    assert_eq!(again["method"], "initialize");
    let updates = codec.decode(&reply(
        again["id"].as_u64().unwrap(),
        json!({ "protocolVersion": 1 }),
    ));
    assert!(lines(&updates).is_empty() && ended(&updates).is_some());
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
fn every_request_is_refused_for_now() {
    let (mut codec, _) = working();
    let ask = |method: &str| json!({ "jsonrpc": "2.0", "id": "1", "method": method, "params": {} });
    let answer = &lines(&codec.decode(&ask("session/request_permission").to_string()))[0];
    assert_eq!(answer["result"]["outcome"]["outcome"], "cancelled");
    let answer = &lines(&codec.decode(&ask("fs/read_text_file").to_string()))[0];
    assert_eq!(answer["error"]["code"], -32601);
}

#[test]
fn an_interrupt_is_for_the_turn_that_runs() {
    let (mut codec, id) = working();
    assert_eq!(
        sent(&codec.interrupt().unwrap())["method"],
        "session/cancel"
    );
    let updates = codec.decode(&reply(id, json!({ "stopReason": "cancelled" })));
    assert_eq!(ended(&updates), Some((false, None)));
    // Nothing runs: nothing is kept for the next turn.
    assert_eq!(codec.interrupt().as_deref(), Some(""));
    assert!(!codec.interrupted);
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
    codec.decode(&over(run, "completed", json!({})));
    let updates = codec.decode(&reply(id, json!({ "stopReason": "end_turn" })));
    assert!(updates.contains(&ended_as("571e".into(), ToolStatus::Done)));
}

#[test]
fn a_command_that_stays_is_work() {
    let (mut codec, id) = working();
    let mut input = command("npm start");
    input["IsDaemon"] = json!(true);
    let run = call("c1", "in_progress", input);
    codec.decode(&news(run.clone()));
    let updates = codec.decode(&reply(id, json!({ "stopReason": "end_turn" })));
    assert!(updates.contains(&Update::ToolBackground { key: "c1".into() }));
    assert!(codec.has_work());
    codec.decode(&over(run, "failed", json!({})));
    assert!(!codec.has_work());
}
