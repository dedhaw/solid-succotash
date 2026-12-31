//! The steps an agent has set itself, and how far it is: Claude Code's
//! `TodoWrite`, Codex's plan and agy's `update_steps`, in the same words. Only information: a plan
//! asks for nothing and allows nothing.

use serde_json::Value;

#[derive(Clone, Copy, PartialEq, Eq)]
enum How {
    Open,
    Now,
    Done,
    Skipped,
    Failed,
}

/// The steps in `list`, whose text is in the field `text`.
fn steps<'a>(list: &'a [Value], text: &'a str) -> impl Iterator<Item = (How, &'a str)> + 'a {
    list.iter().map(move |step| {
        let how = match step["status"].as_str() {
            Some("completed" | "done") => How::Done,
            Some("skipped") => How::Skipped,
            Some("failed") => How::Failed,
            Some("in_progress" | "inProgress") => How::Now,
            _ => How::Open,
        };
        (how, step[text].as_str().unwrap_or_default())
    })
}

/// "1 of 3 done: Write the test", with the step the agent is at. "3 tasks" if
/// the list does not say how far they are.
pub(super) fn progress(list: &[Value], text: &str) -> String {
    let count = list.len();
    if !list.iter().any(|step| step["status"].is_string()) {
        return format!("{count} {}", if count == 1 { "task" } else { "tasks" });
    }
    let done = steps(list, text).filter(|(how, _)| *how == How::Done);
    let said = format!("{} of {count} done", done.count());
    match steps(list, text).find(|(how, text)| *how == How::Now && !text.is_empty()) {
        Some((_, now)) => format!("{said}: {now}"),
        None => said,
    }
}

/// All of the steps, one on a line.
pub(super) fn listed(list: &[Value], text: &str) -> String {
    let line = |(how, text): (How, &str)| {
        let mark = match how {
            How::Done => "[x]",
            How::Now => "[>]",
            How::Open => "[ ]",
            How::Skipped => "[-] Skipped:",
            How::Failed => "[!] Failed:",
        };
        let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
        format!("{mark} {text}")
    };
    steps(list, text).map(line).collect::<Vec<_>>().join("\n")
}
