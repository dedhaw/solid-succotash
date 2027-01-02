//! Lines from Claude Code that are cut short, lack a field or say something
//! unusual: each is read for what it does say and never stops the chat.

use std::path::Path;

use serde_json::{json, Value};
use workspace_protocol::agents::{
    ActivityKind, ChatActivity, ChatMode, ContextUsage, NoticeLevel, ToolStatus,
};

use super::claude::ClaudeCodec;
use super::{ChatCodec, Update};

fn codec() -> ClaudeCodec {
    ClaudeCodec::new(Path::new("/repo/wt"))
}

fn decode(codec: &mut ClaudeCodec, value: Value) -> Vec<Update> {
    codec.decode(&value.to_string())
}

/// A line in which the agent calls `name` with `input`.
fn uses(id: &str, name: &str, input: Value) -> Value {
    json!({
        "type": "assistant",
        "message": { "content": [{ "type": "tool_use", "id": id, "name": name, "input": input }] },
    })
}

/// The target and the summary of the row a call of `name` gets.
fn row(codec: &mut ClaudeCodec, name: &str, input: Value) -> (Option<String>, Option<String>) {
    let updates = decode(codec, uses("t1", name, input));
    match updates.as_slice() {
        [Update::Tool { call, .. }] => (call.target.clone(), call.summary.clone()),
        other => panic!("expected one tool call, got {other:?}"),
    }
}

fn stream(event: Value) -> Value {
    json!({ "type": "stream_event", "parent_tool_use_id": null, "event": event })
}

#[test]
fn a_line_without_the_id_it_is_about_changes_nothing() {
    let mut codec = codec();
    for line in [
        json!({ "type": "system", "subtype": "task_started", "is_backgrounded": true }),
        json!({ "type": "system", "subtype": "task_progress", "description": "Busy" }),
        json!({ "type": "system", "subtype": "task_notification", "status": "completed" }),
        json!({ "type": "control_response", "response": { "subtype": "success" } }),
        json!({ "type": "control_cancel_request" }),
        json!({ "type": "user", "message": { "content": [{ "type": "tool_result" }] } }),
        json!({ "type": "user", "message": { "content": [{ "type": "text", "text": "hi" }] } }),
        // News of a call nobody heard of, which is not a sub-agent.
        json!({ "type": "system", "subtype": "task_progress", "tool_use_id": "x", "description": "Busy" }),
        json!({ "type": "system", "subtype": "task_notification", "tool_use_id": "x", "status": "completed" }),
    ] {
        assert_eq!(decode(&mut codec, line.clone()), vec![], "{line}");
    }
}

#[test]
fn a_block_that_lacks_a_field_does_not_cost_the_ones_beside_it() {
    let mut codec = codec();
    let updates = decode(
        &mut codec,
        json!({
            "type": "assistant",
            "message": { "content": [
                { "type": "text" },
                { "type": "tool_use", "name": "Bash", "input": {} },
                { "type": "tool_use", "id": "t0", "input": {} },
                { "type": "from_the_future" },
                { "type": "text", "text": "Still here" },
            ] },
        }),
    );
    assert!(
        matches!(updates.as_slice(), [Update::TextEnd { text: Some(text), .. }] if text == "Still here"),
        "{updates:?}"
    );

    // The same for results: the one that says which call it ends, ends it.
    decode(&mut codec, uses("t1", "Bash", json!({ "command": "ls" })));
    let updates = decode(
        &mut codec,
        json!({
            "type": "user",
            "message": { "content": [
                { "type": "text", "text": "not a result" },
                { "type": "tool_result", "content": "whose?" },
                { "type": "tool_result", "tool_use_id": "t1", "content": "a.txt" },
            ] },
        }),
    );
    assert!(
        matches!(
            updates.as_slice(),
            [Update::ToolEnd { key, status: ToolStatus::Done, output: Some(output), .. }]
                if key == "t1" && output == "a.txt"
        ),
        "{updates:?}"
    );
}

#[test]
fn a_text_block_that_never_stopped_is_closed_by_the_next_one() {
    let mut codec = codec();
    // Less the running count of the turn's tokens.
    let decode = |codec: &mut ClaudeCodec, value: Value| {
        let mut updates = decode(codec, value);
        updates.retain(|update| !matches!(update, Update::TurnTokens(_)));
        updates
    };
    let start = || {
        stream(json!({
            "type": "content_block_start", "content_block": { "type": "text", "text": "" },
        }))
    };
    let delta = |text: &str| {
        stream(json!({
            "type": "content_block_delta", "delta": { "type": "text_delta", "text": text },
        }))
    };
    decode(&mut codec, start());
    let first = decode(&mut codec, delta("One"));
    let [Update::TextDelta { key: first, .. }] = first.as_slice() else {
        panic!("expected a piece of text, got {first:?}");
    };
    assert_eq!(
        decode(&mut codec, start()),
        vec![Update::TextEnd {
            key: first.clone(),
            text: None
        }]
    );
    let second = decode(&mut codec, delta("Two"));
    assert!(
        matches!(second.as_slice(), [Update::TextDelta { key, text }] if key != first && text == "Two"),
        "{second:?}"
    );
}

#[test]
fn a_request_that_cannot_be_answered_is_not_shown_as_one() {
    let mut codec = codec();
    // Without an id there is nothing to answer.
    let nameless = json!({
        "type": "control_request",
        "request": { "subtype": "can_use_tool", "tool_name": "Bash", "input": { "command": "ls" } },
    });
    assert_eq!(decode(&mut codec, nameless), vec![Update::Malformed]);

    // One that does not say what it asks is refused, and the person told.
    let updates = decode(
        &mut codec,
        json!({ "type": "control_request", "request_id": "odd-1", "request": {} }),
    );
    let [Update::Send(line), Update::Notice { text, level, once }] = updates.as_slice() else {
        panic!("expected a refusal and a notice, got {updates:?}");
    };
    let sent: Value = serde_json::from_str(line).unwrap();
    assert_eq!(sent["response"]["subtype"], "error");
    assert_eq!(sent["response"]["request_id"], "odd-1");
    assert_eq!(
        text,
        "The agent asked the app for something it cannot do here. The request was refused."
    );
    assert_eq!((*level, *once), (NoticeLevel::Warning, true));
}

#[test]
fn a_result_that_does_not_say_whether_it_failed_goes_by_its_name() {
    for (subtype, went_well, why) in [
        ("success", true, None),
        ("error_max_turns", false, Some("error_max_turns")),
    ] {
        let updates = decode(
            &mut codec(),
            json!({ "type": "result", "subtype": subtype }),
        );
        assert!(
            updates.iter().any(|update| matches!(
                update,
                Update::TurnEnd { ok, error, .. } if *ok == went_well && error.as_deref() == why
            )),
            "{subtype}: {updates:?}"
        );
    }
}

#[test]
fn a_refused_mode_with_none_known_before_it_claims_nothing() {
    let mut codec = codec();
    let asked: Value = serde_json::from_str(&codec.set_mode(ChatMode::Plan).unwrap()).unwrap();
    let refusal = json!({
        "type": "control_response",
        "response": { "subtype": "error", "request_id": asked["request_id"], "error": "no" },
    });
    assert_eq!(decode(&mut codec, refusal.clone()), vec![]);

    // Once the CLI has named one, a refusal goes back to that.
    decode(
        &mut codec,
        json!({ "type": "system", "subtype": "status", "permissionMode": "acceptEdits" }),
    );
    assert_eq!(
        decode(&mut codec, refusal),
        vec![Update::Mode(ChatMode::AcceptEdits)]
    );
}

#[test]
fn a_context_window_of_no_size_is_not_divided_by() {
    let usage = |numbers: Value| {
        let mut updates = decode(
            &mut codec(),
            json!({
                "type": "control_response",
                "response": { "subtype": "success", "request_id": "context-1", "response": numbers },
            }),
        );
        // The first answer also brings the question of the effort level.
        assert!(matches!(updates.pop(), Some(Update::Send(_))));
        updates
    };
    let context = |used_tokens, max_tokens, percent| {
        vec![Update::Context(ContextUsage {
            used_tokens,
            max_tokens,
            percent,
        })]
    };
    assert_eq!(
        usage(json!({ "totalTokens": 10, "maxTokens": 0 })),
        context(10, 0, 0)
    );
    // Without the CLI's own figure it is worked out, and never over 100.
    assert_eq!(
        usage(json!({ "totalTokens": 50, "maxTokens": 200 })),
        context(50, 200, 25)
    );
    assert_eq!(
        usage(json!({ "totalTokens": 900, "maxTokens": 200 })),
        context(900, 200, 100)
    );
    assert_eq!(usage(json!({ "totalTokens": 50 })), vec![]);
}

#[test]
fn rows_say_what_was_read_and_how_many_tasks_there_are() {
    let mut codec = codec();
    let read = json!({ "file_path": "/repo/wt/a.rs", "limit": 40 });
    assert_eq!(
        row(&mut codec, "Read", read),
        (Some("a.rs".into()), Some("lines 1-40".into()))
    );
    // The worktree itself has no shorter name.
    let all = json!({ "file_path": "/repo/wt" });
    assert_eq!(
        row(&mut codec, "Read", all),
        (Some("/repo/wt".into()), None)
    );
    let tasks = |count: usize| json!({ "todos": vec![json!({ "content": "x" }); count] });
    assert_eq!(
        row(&mut codec, "TodoWrite", tasks(1)).1.as_deref(),
        Some("1 task")
    );
    assert_eq!(
        row(&mut codec, "TodoWrite", tasks(3)).1.as_deref(),
        Some("3 tasks")
    );
    let todos = json!({ "todos": [
        { "content": "Read", "status": "completed", "activeForm": "Reading" },
        { "content": "Write the test", "status": "in_progress", "activeForm": "Writing" },
        { "content": "Run it", "status": "pending", "activeForm": "Running" },
    ] });
    assert_eq!(
        row(&mut codec, "TodoWrite", todos).1.as_deref(),
        Some("1 of 3 done: Write the test")
    );
}

/// The CLI names files the way the file system does, whatever path the chat
/// was started with.
#[test]
fn files_of_a_worktree_reached_through_a_link_are_named_from_its_root() {
    let tmp = tempfile::tempdir().unwrap();
    let real = tmp.path().canonicalize().unwrap().join("real");
    let link = tmp.path().join("link");
    std::fs::create_dir(&real).unwrap();
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let mut codec = ClaudeCodec::new(&link);
    for root in [&real, &link] {
        let input = json!({ "file_path": root.join("src/a.rs") });
        assert_eq!(
            row(&mut codec, "Read", input).0.as_deref(),
            Some("src/a.rs"),
            "{root:?}"
        );
    }
}

#[test]
fn a_suggestion_too_big_to_send_back_is_not_offered() {
    let set_mode =
        |mode: &str| json!({ "type": "setMode", "mode": mode, "destination": "session" });
    let huge = json!({
        "type": "addRules",
        "behavior": "allow",
        "rules": [{ "toolName": "Bash", "ruleContent": "x".repeat(10_000) }],
    });
    let updates = decode(
        &mut codec(),
        json!({
            "type": "control_request",
            "request_id": "req-1",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "Bash",
                "input": { "command": "ls" },
                "permission_suggestions": [huge, set_mode("auto"), set_mode("plan")],
            },
        }),
    );
    let [Update::Permission { suggestions, .. }] = updates.as_slice() else {
        panic!("expected a permission request, got {updates:?}");
    };
    let offers: Vec<(&str, &str)> = suggestions
        .iter()
        .map(|one| (one.id.as_str(), one.label.as_str()))
        .collect();
    assert_eq!(offers, vec![("s1", "Switch this chat to auto mode")]);
}

#[test]
fn a_suggestion_is_only_offered_when_its_button_says_all_it_allows() {
    let labels = |suggestion: Value| -> Vec<String> {
        let updates = decode(
            &mut codec(),
            json!({
                "type": "control_request",
                "request_id": "req-1",
                "request": {
                    "subtype": "can_use_tool",
                    "tool_name": "Bash",
                    "input": { "command": "ls" },
                    "permission_suggestions": [suggestion],
                },
            }),
        );
        let [Update::Permission { suggestions, .. }] = updates.as_slice() else {
            panic!("expected a permission request, got {updates:?}");
        };
        suggestions.iter().map(|one| one.label.clone()).collect()
    };
    let rules = |rules: Value| json!({ "type": "addRules", "behavior": "allow", "rules": rules });
    let bash = |what: &str| rules(json!([{ "toolName": "Bash", "ruleContent": what }]));

    // The second rule allows every command: it was cut off, and allowed.
    let long = format!("git -C {} status", "a".repeat(180));
    let both = json!([{ "toolName": "Bash", "ruleContent": long }, { "toolName": "Bash" }]);
    assert_eq!(
        labels(rules(both)),
        [format!("Always allow `{long}`, Bash in this chat")]
    );
    assert_eq!(
        labels(bash("ls # list\nrm x")),
        ["Always allow `ls # list\nrm x` in this chat"]
    );

    for unsaid in [
        "x".repeat(1000),
        "x\n".repeat(11),
        "ls\n\n\nrm x".into(),
        "ls\n \t\nrm x".into(),
        "echo \u{202e}x".into(),
        "echo \u{3164}".into(),
    ] {
        assert!(labels(bash(&unsaid)).is_empty(), "{unsaid:?}");
    }
    let folders = json!({ "type": "addDirectories", "directories": ["/a", { "path": "/" }] });
    assert!(labels(folders).is_empty());
}

#[test]
fn a_sub_agents_report_is_read_as_plain_text_too() {
    let mut codec = codec();
    decode(
        &mut codec,
        uses("a1", "Agent", json!({ "subagent_type": "Explore" })),
    );
    let ends = |content: Value| {
        json!({
            "type": "user",
            "message": { "content": [
                { "type": "tool_result", "tool_use_id": "a1", "content": content },
            ] },
        })
    };
    let report = |updates: &[Update]| match updates {
        [Update::SubagentProgress { progress, .. }, Update::ToolEnd {
            status: ToolStatus::Done,
            ..
        }] => progress.result.clone(),
        other => panic!("expected a report and an end, got {other:?}"),
    };
    let updates = decode(&mut codec, ends(json!("  Two files.  ")));
    assert_eq!(report(&updates).as_deref(), Some("Two files."));
    // No report is no reason not to end.
    let updates = decode(&mut codec, ends(Value::Null));
    assert_eq!(report(&updates), None);
}

#[test]
fn more_questions_than_fit_are_cut_not_refused() {
    let many: Vec<Value> = (0..30)
        .map(|number| json!({ "question": format!("Question {number}?"), "options": [] }))
        .collect();
    let updates = decode(
        &mut codec(),
        json!({
            "type": "control_request",
            "request_id": "ask-1",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": "AskUserQuestion",
                "input": { "questions": many },
            },
        }),
    );
    let [Update::Question { questions, .. }] = updates.as_slice() else {
        panic!("expected a question, got {updates:?}");
    };
    assert_eq!(questions.len(), 8);
    assert_eq!(questions[0].question, "Question 0?");
}

/// Cutting in the middle of a letter would panic. The odd and the even
/// offsets put every cut inside one in one of the two rounds.
#[test]
fn long_text_is_cut_between_letters() {
    let mut codec = codec();
    for (before, after) in [("", ""), ("a", ""), ("", "a"), ("a", "a")] {
        let long = format!("{before}{}{after}", "é".repeat(20_000));

        decode(&mut codec, uses("t1", "Bash", json!({ "command": "ls" })));
        let updates = decode(
            &mut codec,
            json!({
                "type": "user",
                "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1" }] },
                "tool_use_result": { "stdout": long, "stderr": "" },
            }),
        );
        let [Update::ToolEnd {
            output: Some(output),
            ..
        }] = updates.as_slice()
        else {
            panic!("expected what it printed, got {updates:?}");
        };
        let (start, rest) = output.split_once("\n[… ").unwrap();
        let (gap, end) = rest.split_once(" bytes not shown …]\n").unwrap();
        assert!(long.starts_with(start) && long.ends_with(end));
        let left_out: usize = gap.parse().unwrap();
        assert_eq!(start.len() + left_out + end.len(), long.len());

        // A file to be written, asked permission for.
        let updates = decode(
            &mut codec,
            json!({
                "type": "control_request",
                "request_id": "req-1",
                "request": {
                    "subtype": "can_use_tool",
                    "tool_name": "Write",
                    "input": { "file_path": "/repo/wt/a.txt", "content": long },
                },
            }),
        );
        let [Update::Permission {
            detail:
                Some(super::PermissionDetail::Content {
                    text, truncated, ..
                }),
            ..
        }] = updates.as_slice()
        else {
            panic!("expected the file's text, got {updates:?}");
        };
        assert!(*truncated && !text.is_empty() && long.starts_with(text.as_str()));
    }
}

#[test]
fn an_edit_that_changed_nothing_counts_no_lines() {
    let mut codec = codec();
    let updates = decode(
        &mut codec,
        json!({
            "type": "user",
            "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": "ok" }] },
            "tool_use_result": { "type": "update", "structuredPatch": [] },
        }),
    );
    assert!(
        matches!(
            updates.as_slice(),
            [Update::ToolEnd {
                status: ToolStatus::Done,
                added: None,
                removed: None,
                diff: None,
                ..
            }]
        ),
        "{updates:?}"
    );
}

#[test]
fn a_turn_that_ends_while_the_agent_thinks_ends_the_thinking() {
    let mut codec = codec();
    let thinking = Some(ChatActivity {
        kind: ActivityKind::Thinking,
        tokens: None,
    });
    let start = stream(json!({
        "type": "content_block_start", "content_block": { "type": "thinking", "thinking": "" },
    }));
    assert_eq!(decode(&mut codec, start), vec![Update::Activity(thinking)]);
    // The block never stopped: the turn was cut short.
    let updates = decode(
        &mut codec,
        json!({ "type": "result", "subtype": "error_during_execution", "is_error": true }),
    );
    assert_eq!(updates.first(), Some(&Update::Activity(None)));
}

#[test]
fn a_line_cut_short_ends_the_turn_only_if_it_was_its_end() {
    let ends = |start: &str| !codec().decode_cut(start).is_empty();
    assert!(ends(
        r#"{"total_cost_usd":0.1,"is_error":false,"result":"xxx"#
    ));
    // Cut in the denials already, or with the type first.
    assert!(ends(
        r#"{"total_cost_usd":0.1,"permission_denials":[{"tool_input":{"a":"x"#
    ));
    assert!(ends(r#"{"type":"result","result":"xxx"#));
    // Another kind of line, whatever it quotes or holds.
    for other in [
        r#"{"type":"user","message":{"content":[{"type":"result","total_cost_usd":1},"x"#,
        r#"{"type":"assistant","text":"{\"type\":\"result\",\"total_cost_usd\":1","x":"x"#,
        r#"xxxxxx"#,
        "",
    ] {
        assert!(!ends(other), "{other}");
    }
}

#[test]
fn work_that_would_end_with_the_process_is_known() {
    let mut codec = codec();
    assert!(!codec.has_work());
    // Whatever kind of task it is, and whether or not a row shows it.
    let tasks = |tasks: Value| json!({ "type": "system", "subtype": "background_tasks_changed", "tasks": tasks });
    decode(
        &mut codec,
        tasks(json!([{ "task_id": "m1", "task_type": "monitor" }])),
    );
    assert!(codec.has_work());
    decode(&mut codec, tasks(json!([])));
    assert!(!codec.has_work());
    // A line that says nothing about the tasks is read as none.
    decode(
        &mut codec,
        json!({ "type": "system", "subtype": "background_tasks_changed" }),
    );
    assert!(!codec.has_work());

    decode(&mut codec, uses("t1", "Read", json!({ "file_path": "/a" })));
    assert!(!codec.has_work());
    // It will wake itself later: nothing says when that is over.
    decode(
        &mut codec,
        uses("t2", "CronCreate", json!({ "cron": "0 9 * * *" })),
    );
    assert!(codec.has_work());
}

/// The request for a call, with the CLI's offer to always allow `npm test *`.
fn asked_for(codec: &mut ClaudeCodec, tool: &str, input: Value) -> Update {
    let mut updates = decode(
        codec,
        json!({
            "type": "control_request",
            "request_id": "req-1",
            "request": {
                "subtype": "can_use_tool",
                "tool_name": tool,
                "input": input,
                "permission_suggestions": [{
                    "type": "addRules", "behavior": "allow", "destination": "localSettings",
                    "rules": [{ "toolName": "Bash", "ruleContent": "npm test *" }],
                }],
            },
        }),
    );
    updates.pop().expect("a request")
}

/// Its notes ("!" before a warning), and whether it can be allowed for good.
fn notes_of(tool: &str, input: Value) -> (Vec<String>, bool) {
    let Update::Permission {
        detail,
        suggestions,
        ..
    } = asked_for(&mut codec(), tool, input)
    else {
        panic!("expected a permission request");
    };
    let notes = detail.iter().flat_map(|detail| detail.notes());
    let notes = notes.map(|note| format!("{}{}", if note.warning { "!" } else { "" }, note.text));
    (notes.collect(), !suggestions.is_empty())
}

const SANDBOX: &str =
    "!Runs outside the sandbox: its limits on files and the network do not apply.";

#[test]
fn a_command_outside_the_sandbox_says_so_and_is_never_allowed_for_good() {
    let command =
        |value: Value| json!({ "command": "npm test", "dangerouslyDisableSandbox": value });
    // Not only `true`: we cannot know what else the CLI takes for a yes.
    for yes in [json!(true), json!("true"), json!(1)] {
        assert_eq!(
            notes_of("Bash", command(yes)),
            (vec![SANDBOX.to_string()], false)
        );
    }
    for no in [json!(false), Value::Null] {
        assert_eq!(notes_of("Bash", command(no)), (vec![], true));
    }
    // A tool of another name with the same field.
    assert_eq!(
        notes_of("Monitor", command(json!(true))),
        (vec![SANDBOX.to_string()], false)
    );

    // The lists offer Allow only for a command without a detail.
    let Update::Permission { detail, .. } = asked_for(&mut codec(), "Bash", command(json!(true)))
    else {
        panic!("expected a permission request");
    };
    assert!(matches!(
        detail,
        Some(super::PermissionDetail::Command { text, truncated: false, .. }) if text == "npm test"
    ));
}

#[test]
fn a_cli_that_does_not_take_the_rule_to_ask_is_no_secret() {
    let mut codec = codec();
    let [_, rule] = codec.hello().try_into().unwrap();
    let rule: Value = serde_json::from_str(&rule).unwrap();
    assert_eq!(
        rule["request"]["settings"],
        json!({ "permissions": { "ask": ["Bash(dangerouslyDisableSandbox:true)"] } })
    );
    let mut answer = |subtype: &str| {
        let response = json!({ "subtype": subtype, "request_id": rule["request_id"] });
        decode(
            &mut codec,
            json!({ "type": "control_response", "response": response }),
        )
    };
    assert_eq!(answer("success"), vec![]);
    let updates = answer("error");
    assert!(
        matches!(updates.as_slice(), [Update::Notice { text, level: super::NoticeLevel::Warning, .. }]
            if text.contains("may run without a request")),
        "{updates:?}"
    );
}

#[test]
fn a_cli_that_says_nothing_about_the_rule_to_ask_is_no_secret_either() {
    let hi = json!({ "type": "assistant", "message": {
        "content": [{ "type": "text", "text": "Hi" }] } });
    let warned = |updates: &[Update]| {
        let about = |update: &&Update| matches!(update, Update::Notice { text, .. } if text.contains("may run without a request"));
        updates.iter().filter(about).count()
    };
    // Its first message comes before an answer: there will be none.
    let mut silent = codec();
    silent.hello();
    assert_eq!(warned(&decode(&mut silent, hi.clone())), 1);
    assert_eq!(warned(&decode(&mut silent, hi.clone())), 0, "said once");

    let mut answers = codec();
    let [_, rule] = answers.hello().try_into().unwrap();
    let rule: Value = serde_json::from_str(&rule).unwrap();
    let taken = json!({ "type": "control_response",
        "response": { "subtype": "success", "request_id": rule["request_id"] } });
    assert_eq!(decode(&mut answers, taken), vec![]);
    assert_eq!(warned(&decode(&mut answers, hi)), 0);
}

#[test]
fn a_request_names_every_field_that_is_not_shown() {
    let all = |tool: &str, input: Value| notes_of(tool, input);
    let none: Vec<String> = vec![];
    // What is shown anyway, and what changes nothing.
    assert_eq!(
        all(
            "Bash",
            json!({ "command": "ls", "description": "List", "run_in_background": false })
        ),
        (none.clone(), true)
    );
    let read = json!({ "file_path": "/etc/hosts", "offset": 3, "limit": 9 });
    assert_eq!(all("Read", read), (none, true));
    // What does, the warnings first.
    assert_eq!(
        all(
            "Bash",
            json!({ "command": "ls", "timeout": 600000, "run_in_background": true, "cwd": "/" })
        ),
        (
            vec![
                "!`cwd`: \"/\"".to_string(),
                "Runs in the background, while the agent goes on.".into(),
                "May run for 600 seconds.".into(),
            ],
            false
        )
    );
    let every = "Changes every place in the file that has this text.";
    let edit =
        json!({ "file_path": "a", "old_string": "x", "new_string": "y", "replace_all": true });
    assert_eq!(all("Edit", edit), (vec![format!("!{every}")], true));
    let edits = json!({ "file_path": "a", "edits": [
        { "old_string": "x", "new_string": "y", "replace_all": false },
        { "old_string": "x", "new_string": "y", "replace_all": true, "regex": 1 },
    ] });
    assert_eq!(
        all("MultiEdit", edits),
        (
            vec![
                "!Change 2: `regex`: 1".to_string(),
                format!("!Change 2: {every}")
            ],
            false
        )
    );
    for (tool, mut input) in [
        ("Write", json!({ "file_path": "a", "content": "x" })),
        ("ExitPlanMode", json!({ "plan": "# Plan" })),
    ] {
        input["mode"] = json!({ "x": [1] });
        assert_eq!(
            all(tool, input),
            (vec!["!`mode`: {\"x\":[1]}".to_string()], false),
            "{tool}"
        );
    }
}

#[test]
fn a_call_that_is_not_as_we_know_it_is_shown_as_it_is() {
    for (tool, input) in [
        ("Bash", json!({ "command": ["rm", "x"] })),
        ("Write", json!({ "file_path": "a", "content": 1 })),
        ("Edit", json!({ "file_path": "a", "old_string": "x" })),
        (
            "MultiEdit",
            json!({ "file_path": "a", "edits": [
                { "old_string": "x", "new_string": "y" }, { "old_string": "z" }] }),
        ),
        ("Read", json!({ "path": "a" })),
        ("Read", json!({ "file_path": "a", "mode": 1 })),
    ] {
        let Update::Permission { detail, .. } = asked_for(&mut codec(), tool, input.clone()) else {
            panic!("expected a permission request");
        };
        let Some(super::PermissionDetail::Json { text, .. }) = detail else {
            panic!("{tool}: expected its input, got {detail:?}");
        };
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), input);
    }
}

#[test]
fn a_note_that_was_cut_keeps_the_request_from_being_allowed_unseen() {
    let mut codec = codec();
    let long = "n".repeat(5000);
    let input = json!({ "command": "ls", "note": long, "dangerouslyDisableSandbox": true });
    let Update::Permission {
        detail: Some(detail),
        ..
    } = asked_for(&mut codec, "Bash", input)
    else {
        panic!("expected a permission request with a detail");
    };
    assert!(detail.truncated());
    assert_eq!(format!("!{}", detail.notes()[0].text), SANDBOX);
    let whole = codec.whole_request("req-1", "Bash").unwrap();
    assert!(!whole.truncated());
    assert!(whole.notes()[1].text.contains(&long));
}
