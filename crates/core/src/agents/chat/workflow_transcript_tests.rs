//! Files with lines of the shape Claude Code 2.1.352 wrote, cut down to the
//! fields that say something; the words are made up.

use std::fs;

use serde_json::json;

use super::*;

/// A projects folder with a workflow's folder in it, and something outside.
struct Files {
    tmp: tempfile::TempDir,
    projects: PathBuf,
    dir: PathBuf,
}

const ID: &str = "ae1ce35f2257a8c2c";

impl Files {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let projects = tmp.path().join("projects");
        let dir = projects.join("-repo/session/subagents/workflows/wf_1");
        fs::create_dir_all(&dir).unwrap();
        Self { tmp, projects, dir }
    }

    fn write(&self, text: &str) {
        fs::write(self.dir.join(format!("agent-{ID}.jsonl")), text).unwrap();
    }

    fn read(&self, running: bool) -> WorkflowTranscript {
        self.read_id(&self.dir, ID, running)
    }

    fn read_id(&self, dir: &Path, id: &str, running: bool) -> WorkflowTranscript {
        read(&self.projects, dir, id, Path::new("/repo/wt"), running)
    }
}

fn line(kind: &str, content: Value) -> String {
    let line = json!({ "type": kind, "isSidechain": true, "agentId": ID, "uuid": "u",
        "parentUuid": null, "timestamp": "2026-12-31T09:00:00.000Z",
        "message": { "role": kind, "content": content } });
    format!("{line}\n")
}

fn call(id: &str, name: &str, input: Value) -> String {
    line(
        "assistant",
        json!([{ "type": "tool_use", "id": id, "name": name, "input": input, "caller": {} }]),
    )
}

fn answer(id: &str, text: &str) -> String {
    line(
        "user",
        json!([{ "type": "tool_result", "tool_use_id": id, "content": text }]),
    )
}

fn whole() -> String {
    [
        line("user", json!("Count the files")),
        // What the CLI keeps for itself.
        json!({ "type": "attachment", "attachment": { "type": "x" } }).to_string() + "\n",
        json!({ "type": "api-request-blob", "message": { "role": "user", "content": "again" } })
            .to_string()
            + "\n",
        json!({ "type": "user", "isMeta": true, "message": { "content": "<system-reminder>" } })
            .to_string()
            + "\n",
        line(
            "assistant",
            json!([{ "type": "thinking", "thinking": "hm", "signature": "s" }]),
        ),
        line(
            "assistant",
            json!([{ "type": "text", "text": "I look first." }]),
        ),
        call("t1", "Bash", json!({ "command": "ls | wc -l" })),
        answer("t1", "3"),
        call("t2", "StructuredOutput", json!({ "files": 3 })),
        answer("t2", "ok"),
        call(
            "t3",
            "SubagentHandback",
            json!({ "message": "Three files." }),
        ),
    ]
    .concat()
}

fn texts(transcript: &WorkflowTranscript) -> Vec<String> {
    let said = transcript.items.iter().map(|item| match &item.body {
        ChatItemBody::User { text, .. } => format!("user: {text}"),
        ChatItemBody::Assistant { text, .. } => format!("said: {text}"),
        ChatItemBody::Notice { text, .. } => format!("notice: {text}"),
        ChatItemBody::Tool {
            tool,
            status,
            output,
            ..
        } => format!("{tool} {status:?} {}", output.as_deref().unwrap_or("-")),
        other => format!("{other:?}"),
    });
    said.collect()
}

#[test]
fn an_agents_task_words_calls_and_answers_are_read() {
    let files = Files::new();
    files.write(&whole());
    let transcript = files.read(false);
    assert_eq!(
        texts(&transcript),
        [
            "user: Count the files",
            "said: I look first.",
            "Bash Done 3",
            "said: ```json\n{\n  \"files\": 3\n}\n```",
            "said: Three files.",
        ]
    );
    assert_eq!((transcript.truncated, transcript.missing), (false, None));
}

#[test]
fn what_is_not_understood_is_skipped_and_half_a_line_waits() {
    let files = Files::new();
    let odd = "not json\n[1]\n{\"type\":7}\n{\"type\":\"user\"}\n{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"new\"}]}}\n";
    let half = call("t9", "Bash", json!({ "command": "pwd" }));
    let task = line("user", json!([{ "type": "text", "text": "Go" }]));
    files.write(&format!("{odd}{task}{}", &half[..half.len() / 2]));
    assert_eq!(texts(&files.read(true)), ["user: Go"]);
}

#[test]
fn a_call_without_an_answer_runs_only_while_the_agent_does() {
    let files = Files::new();
    files.write(&call("t1", "Bash", json!({ "command": "sleep 9" })));
    assert_eq!(texts(&files.read(true)), ["Bash Running -"]);
    assert_eq!(texts(&files.read(false)), ["Bash Stopped -"]);
}

#[test]
fn a_task_is_shown_without_the_clis_note_to_the_model() {
    let files = Files::new();
    let note = "[Workflow harness — computed task] It was not typed by a person.";
    let task = format!("{note} The computed task text follows:\n  Read:\n    a.txt\n");
    let other = format!("{note} In another way:\n  Read");
    files.write(&(line("user", json!(task)) + &line("user", json!(other))));
    let shown = texts(&files.read(false));
    assert_eq!(shown[0], "user: Read:\n  a.txt");
    assert_eq!(shown[1], format!("user: {other}"));
}

#[test]
fn an_interruption_is_not_shown_as_something_said_to_it() {
    let files = Files::new();
    files.write(&line("user", json!("[Request interrupted by user]")));
    assert_eq!(
        texts(&files.read(false)),
        ["notice: [Request interrupted by user]"]
    );
}

#[test]
fn it_says_why_there_is_nothing() {
    let files = Files::new();
    assert_eq!(files.read(true).missing, Some(TranscriptMissing::NoFile));
    files.write("");
    assert_eq!(files.read(true).missing, Some(TranscriptMissing::NoFile));
    files.write("{\"kind\":\"v2\",\"said\":\"hello\"}\n");
    let transcript = files.read(false);
    assert_eq!(transcript.missing, Some(TranscriptMissing::NotUnderstood));
    assert!(transcript.items.is_empty());
    fs::remove_dir_all(&files.projects).unwrap();
    assert_eq!(files.read(false).missing, Some(TranscriptMissing::NoFile));
}

#[test]
fn nothing_outside_the_projects_folder_is_read() {
    let files = Files::new();
    let outside = files.tmp.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    let secret = outside.join(format!("agent-{ID}.jsonl"));
    fs::write(&secret, whole()).unwrap();
    let refused = |dir: &Path, id: &str| {
        let transcript = files.read_id(dir, id, false);
        assert_eq!(
            transcript.missing,
            Some(TranscriptMissing::NoFile),
            "{dir:?} {id}"
        );
    };
    refused(&outside, ID);
    refused(&files.projects.join("../outside"), ID);
    refused(Path::new("outside"), ID);
    // By a link: to the folder, and to the file.
    std::os::unix::fs::symlink(&outside, files.projects.join("link")).unwrap();
    refused(&files.projects.join("link"), ID);
    std::os::unix::fs::symlink(&secret, files.dir.join(format!("agent-{ID}.jsonl"))).unwrap();
    refused(&files.dir, ID);
    // By the id.
    files.write_as("x/agent-up", &whole());
    refused(&files.dir, "x/../x/agent-up");
    refused(&files.dir, "");
    // A folder with the name of a file.
    fs::create_dir(files.dir.join("agent-folder.jsonl")).unwrap();
    refused(&files.dir, "folder");
}

impl Files {
    /// A file that only a `/` in an id could reach.
    fn write_as(&self, name: &str, text: &str) {
        let path = self.dir.join(format!("agent-{name}.jsonl"));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
}

#[test]
fn of_a_long_one_the_end_is_kept() {
    let files = Files::new();
    let many: String = (0..MAX_ITEMS + 5)
        .map(|n| {
            line(
                "assistant",
                json!([{ "type": "text", "text": format!("{n}") }]),
            )
        })
        .collect();
    files.write(&many);
    let transcript = files.read(false);
    assert_eq!(transcript.items.len(), MAX_ITEMS);
    assert!(transcript.truncated);
    assert_eq!(
        texts(&transcript).last().unwrap(),
        &format!("said: {}", MAX_ITEMS + 4)
    );

    let long = "x".repeat(20_000);
    let big = line("assistant", json!([{ "type": "text", "text": long }])).repeat(200);
    files.write(&big);
    let transcript = files.read(false);
    assert!(transcript.truncated);
    assert!(serde_json::to_vec(&transcript).unwrap().len() <= MAX_ITEM_BYTES + 1024);
}

#[test]
fn only_the_end_of_a_huge_file_is_read_from_the_start_of_a_line() {
    let files = Files::new();
    files.write("first\nsecond é\nthird\n");
    let path = files.dir.join(format!("agent-{ID}.jsonl"));
    assert_eq!(tail(&path, 9).unwrap(), ("third\n".to_string(), true));
    assert!(!tail(&path, 100).unwrap().1);
}
