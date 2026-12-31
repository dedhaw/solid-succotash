//! What a chat's agent is doing about a pull request right now, read from
//! the commands it has running.
//!
//! An agent that opened a pull request often waits for its checks before it
//! merges it: it runs `gh pr checks --watch`, or sleeps and looks again, for
//! minutes, sometimes in the background after its turn. From outside that
//! looks like an agent that hangs or has finished. The commands say what it
//! is, so the chat does too ([`ChatSession::pull_step`]).
//!
//! Only GitHub's `gh` is read. An agent that waits without a command
//! running (it ended its turn and is woken later) is not seen.

use workspace_protocol::agents::{
    ChatItem, ChatItemBody, PullStep, PullStepKind, ToolKind, ToolStatus,
};

/// The pull request step of the newest running command that is one.
pub(super) fn of_items(items: &[ChatItem]) -> Option<PullStep> {
    items.iter().rev().find_map(|item| match &item.body {
        ChatItemBody::Tool {
            kind: ToolKind::Command,
            status: ToolStatus::Running,
            target: Some(command),
            ..
        } => of_command(command),
        _ => None,
    })
}

/// The step a shell command is, if it is one:
///
/// - **checks**: it waits for checks. `gh pr checks --watch`, `gh run
///   watch`, or a command that sleeps or loops and looks at a pull request
///   or a run (`sleep 60; gh pr checks 12`). Also when it merges after the
///   wait: the wait is the long part.
/// - **merging**: `gh pr merge`.
///
/// A look that does not wait (`gh pr checks 12`) is neither: it is over at
/// once.
///
/// Quotes are not followed: `sh -c "sleep 60; gh pr checks"` waits like any
/// other, and so a command that only names one of these in a quoted text
/// counts too, for as long as it runs.
pub(super) fn of_command(command: &str) -> Option<PullStep> {
    let words: Vec<&str> = command
        .split(|ch: char| ch.is_whitespace() || ";&|()\"'`".contains(ch))
        .filter(|word| !word.is_empty())
        .collect();
    let has = |word: &str| words.contains(&word);
    // `gh <group> <verb>`, and the words after it.
    let gh = |group: &str, verb: &str| {
        words
            .windows(3)
            .position(|three| three == ["gh", group, verb])
            .map(|at| &words[at + 3..])
    };
    let waits = has("sleep") || has("until") || has("while") || has("watch");
    let looks = gh("pr", "checks")
        .filter(|_| waits || has("--watch"))
        .or_else(|| gh("run", "watch"))
        .or_else(|| gh("pr", "view").filter(|_| waits))
        .or_else(|| gh("pr", "status").filter(|_| waits))
        .or_else(|| gh("run", "view").filter(|_| waits))
        .or_else(|| gh("run", "list").filter(|_| waits));
    let merge = gh("pr", "merge");
    let kind = match (looks, merge) {
        (Some(_), _) => PullStepKind::Checks,
        (None, Some(_)) => PullStepKind::Merging,
        (None, None) => return None,
    };
    // A run has a number too, which is not a pull request's.
    let of_pull = [gh("pr", "checks"), gh("pr", "view"), merge]
        .into_iter()
        .flatten()
        .find_map(|after| after.first().copied().and_then(number));
    Some(PullStep {
        kind,
        number: of_pull.or_else(|| words.iter().copied().find_map(from_url)),
        checks: None,
    })
}

/// The pull request a person named in what they wrote after a command, and how
/// `gh` is asked for it: the first word when it is a number (`12`, `#12`),
/// else the first `#12` or address of a pull request's page anywhere. Never
/// anything but digits or an `http` address, so never an option of `gh`.
pub(super) fn named(arguments: &str) -> Option<(u64, String)> {
    arguments
        .split_whitespace()
        .enumerate()
        .find_map(|(at, word)| {
            let word = word.trim_matches(|ch: char| "<>()[],.;:!?\"'`".contains(ch));
            if word.starts_with("https://") || word.starts_with("http://") {
                let number = from_url(word)?;
                let (page, _) = word.split_once("/pull/")?;
                // As far as the number: what follows is a tab of the page.
                return Some((number, format!("{page}/pull/{number}")));
            }
            let number = number(word).filter(|_| at == 0 || word.starts_with('#'))?;
            Some((number, number.to_string()))
        })
}

/// A pull request's number, written as one (`12`, `#12`) or as its page.
fn number(word: &str) -> Option<u64> {
    let digits = word.strip_prefix('#').unwrap_or(word);
    let plain =
        !digits.is_empty() && digits.len() <= 9 && digits.bytes().all(|b| b.is_ascii_digit());
    match plain {
        true => digits.parse().ok().filter(|number| *number > 0),
        false => from_url(word),
    }
}

/// The number in the address of a pull request's page.
fn from_url(word: &str) -> Option<u64> {
    let (_, after) = word.split_once("/pull/")?;
    let digits: String = after.chars().take_while(char::is_ascii_digit).collect();
    (digits.len() <= 9)
        .then(|| digits.parse().ok())
        .flatten()
        .filter(|number| *number > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(command: &str) -> Option<(PullStepKind, Option<u64>)> {
        of_command(command).map(|step| (step.kind, step.number))
    }

    #[test]
    fn a_command_that_waits_for_checks_says_so() {
        use PullStepKind::Checks;
        for (command, number) in [
            ("gh pr checks 532 --watch", Some(532)),
            ("gh pr checks --watch --interval 30", None),
            ("cd /repo && gh pr checks '#7' --watch --fail-fast", Some(7)),
            ("gh run watch 9911223344 --exit-status", None),
            ("sleep 120; gh pr checks 532", Some(532)),
            ("until gh pr checks 12 >/dev/null; do sleep 30; done", Some(12)),
            (
                "while true; do gh pr view https://github.com/o/r/pull/45 --json statusCheckRollup; sleep 60; done",
                Some(45),
            ),
            ("sleep 300 && gh run list --branch fix --limit 1", None),
            ("sleep 60; gh pr status", None),
            // It merges after the wait: the wait is what takes long.
            ("gh pr checks 532 --watch && gh pr merge 532 --merge", Some(532)),
            ("gh run watch 99 && gh pr merge https://github.com/o/r/pull/8 --squash", Some(8)),
        ] {
            assert_eq!(step(command), Some((Checks, number)), "{command}");
        }
    }

    #[test]
    fn a_command_that_merges_says_so() {
        use PullStepKind::Merging;
        assert_eq!(step("gh pr merge 532 --merge"), Some((Merging, Some(532))));
        assert_eq!(
            step("gh pr merge --squash --delete-branch"),
            Some((Merging, None))
        );
        assert_eq!(
            step("(gh pr merge https://github.com/o/r/pull/31 --auto)"),
            Some((Merging, Some(31)))
        );
    }

    #[test]
    fn other_commands_are_no_step() {
        for command in [
            "",
            "cargo test",
            // A look that does not wait is over at once.
            "gh pr checks 532",
            "gh pr view 532 --json state",
            "gh pr create --title 'Merge'",
            "sleep 5; cargo test",
            "git merge origin/main",
            "echo gh pr",
            "mygh pr merge 1",
        ] {
            assert_eq!(step(command), None, "{command}");
        }
        // Not a pull request's number.
        assert_eq!(number("0"), None);
        assert_eq!(number("12345678901"), None);
        assert_eq!(number("--merge"), None);
    }

    #[test]
    fn a_person_names_a_pull_request_by_number_or_address() {
        for (arguments, number, pull) in [
            ("12", 12, "12"),
            ("#12", 12, "12"),
            (" #7, and merge it", 7, "7"),
            ("the one of 3 days ago, #8.", 8, "8"),
            (
                "https://github.com/o/r/pull/45/files?w=1#diff",
                45,
                "https://github.com/o/r/pull/45",
            ),
            (
                "watch <https://github.com/o/r/pull/45>",
                45,
                "https://github.com/o/r/pull/45",
            ),
        ] {
            assert_eq!(named(arguments), Some((number, pull.into())), "{arguments}");
        }
        for arguments in [
            "",
            "and merge",
            "mine, with 3 failures",
            "--repo o/r",
            "-12",
            "$(touch x)",
            "https://github.com/o/r",
        ] {
            assert_eq!(named(arguments), None, "{arguments}");
        }
    }

    #[test]
    fn the_newest_running_command_that_is_a_step_counts() {
        let tool = |n: u64, command: &str, status: ToolStatus, kind: ToolKind| ChatItem {
            id: format!("i{n}"),
            at_ms: n,
            body: ChatItemBody::Tool {
                tool: "Bash".into(),
                kind,
                target: Some(command.into()),
                description: None,
                status,
                added: None,
                removed: None,
                subagent: None,
                summary: None,
                output: None,
                diff: None,
                diff_truncated: false,
                background: false,
            },
        };
        use ToolKind::{Command, Search};
        use ToolStatus::{Done, Running};
        assert_eq!(of_items(&[]), None);
        let items = [
            tool(1, "gh pr checks 1 --watch", Done, Command),
            tool(2, "gh pr merge 2", Running, Command),
            tool(3, "gh pr checks 3 --watch", Running, Command),
            tool(4, "cargo test", Running, Command),
            tool(5, "gh pr merge 5", Running, Search),
        ];
        assert_eq!(of_items(&items).unwrap().number, Some(3));
        assert_eq!(of_items(&items[..2]).unwrap().kind, PullStepKind::Merging);
        assert_eq!(of_items(&items[..1]), None);
    }
}
