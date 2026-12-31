//! `/monitor-pr` in a chat, against the scripted Claude and a `gh` that says
//! what the test wants. No test starts the real one.

use std::sync::Arc;
use std::time::Duration;

use workspace_protocol::agents::{
    ChatItemBody, ChatSession, ChatStatus, ChatTranscript, PullStep, PullStepChecks, PullStepKind,
    ToolStatus,
};

use super::tests::{texts, Harness};
use crate::agents::testing::FakeWorktrees;

const EVERY: Duration = Duration::from_secs(3600);

impl Harness {
    /// A chat of a CLI that has the command, which was sent `message`.
    async fn with_skill(&self, message: &str) -> ChatSession {
        std::fs::write(self.root().join(".monitor-pr"), "").unwrap();
        let session = self.start(None).await;
        while self.agents.chat.commands("claude", "/").len() < 3 {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
        self.agents.chat.send(&session.id, message).await.unwrap();
        session
    }

    fn step(&self, id: &str) -> Option<PullStep> {
        let transcript = self.agents.chat.transcript(id).unwrap();
        transcript.session.pull_step
    }

    /// One look at GitHub, with none for an hour after it.
    async fn look(&self, gh: &FakeWorktrees) -> Option<Duration> {
        self.agents.chat.keeper.read_checks(gh, EVERY).await
    }
}

fn monitoring(number: Option<u64>, checks: Option<(u32, u32, u32)>) -> Option<PullStep> {
    Some(PullStep {
        kind: PullStepKind::Monitoring,
        number,
        checks: checks.map(|(total, pending, failed)| PullStepChecks {
            total,
            pending,
            failed,
        }),
    })
}

fn said_by_the_person(transcript: &ChatTranscript) -> Vec<&str> {
    let texts = transcript.items.iter().filter_map(|item| match &item.body {
        ChatItemBody::User { text, .. } => Some(text.as_str()),
        _ => None,
    });
    texts.collect()
}

#[tokio::test]
async fn a_cli_that_has_the_command_gets_it_as_typed() {
    let h = Harness::new();
    let session = h.with_skill("/monitor-pr 12 hello").await;
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), ["Hello"]);
    assert_eq!(said_by_the_person(&transcript), ["/monitor-pr 12 hello"]);
}

#[tokio::test]
async fn a_cli_without_the_command_is_told_what_the_skill_says() {
    let h = Harness::new();
    let session = h.start(Some("/monitor-pr 12 hello")).await;
    assert_eq!(session.pull_step, monitoring(Some(12), None));
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), ["Told how to monitor"]);
    // The transcript keeps what the person typed.
    assert_eq!(said_by_the_person(&transcript), ["/monitor-pr 12 hello"]);
    assert_eq!(session.title, "/monitor-pr 12 hello");
}

#[tokio::test]
async fn a_chat_monitors_until_its_turn_ends() {
    let h = Harness::new();
    let session = h.with_skill("/monitor-pr #12 ponder").await;
    assert_eq!(h.step(&session.id), monitoring(Some(12), None));
    h.nudge(&session.id);
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(transcript.session.pull_step, None);

    // An error, an interrupt and a stop end it too.
    let chat = &h.agents.chat;
    chat.send(&session.id, "/monitor-pr fail").await.unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Failed).await;
    assert_eq!(transcript.session.pull_step, None);

    chat.send(&session.id, "/monitor-pr hang").await.unwrap();
    assert_eq!(h.step(&session.id), monitoring(None, None));
    chat.interrupt(&session.id).unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Idle).await;
    assert_eq!(transcript.session.pull_step, None);

    chat.send(&session.id, "/monitor-pr hang").await.unwrap();
    chat.stop(&session.id).await.unwrap();
    assert_eq!(h.step(&session.id), None);

    // What is said next is not monitoring.
    chat.send(&session.id, "hang").await.unwrap();
    assert_eq!(h.step(&session.id), None);
    chat.stop(&session.id).await.unwrap();
}

#[tokio::test]
async fn the_agents_own_wait_for_the_checks_is_monitoring_and_its_merge_is_merging() {
    let h = Harness::new();
    let gh = FakeWorktrees::default();
    gh.has_checks(12, Some((7, 3, 0)));
    let session = h.with_skill("/monitor-pr 12 lookout").await;
    let runs = |now: &ChatTranscript, wanted: &str| {
        now.items.iter().any(|item| match &item.body {
            ChatItemBody::Tool {
                target: Some(target),
                status: ToolStatus::Running,
                ..
            } => target.starts_with(wanted),
            _ => false,
        })
    };
    h.until(&session.id, |now| runs(now, "gh pr checks")).await;
    // Not `checks`, with which the counts would be lost.
    assert_eq!(h.step(&session.id), monitoring(Some(12), None));
    h.look(&gh).await;
    assert_eq!(h.step(&session.id), monitoring(Some(12), Some((7, 3, 0))));

    h.nudge(&session.id);
    h.until(&session.id, |now| runs(now, "gh pr merge")).await;
    let step = h.step(&session.id).unwrap();
    assert_eq!((step.kind, step.number), (PullStepKind::Merging, Some(12)));

    h.nudge(&session.id);
    h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(h.step(&session.id), None);
}

#[tokio::test]
async fn a_watch_left_in_the_background_goes_on_monitoring() {
    let mut h = Harness::new();
    let session = h.with_skill("/monitor-pr greenlight").await;
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    // The agent's command says which pull request it is.
    assert_eq!(transcript.session.pull_step, monitoring(Some(12), None));
    h.drain();
    // It ends and wakes the agent, whose turn is still about the checks.
    h.nudge(&session.id);
    h.until(&session.id, |now| texts(now).contains(&"Merged"))
        .await;
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(transcript.session.pull_step, None);
    let woken = h.drain().into_iter().any(|event| {
        event.kind == "session"
            && event.payload["status"] == "working"
            && event.payload["pull_step"]["kind"] == "monitoring"
    });
    assert!(woken, "the turn it was woken for monitors");
}

#[tokio::test]
async fn an_interrupt_of_a_watch_in_the_background_ends_monitoring() {
    let h = Harness::new();
    let session = h.with_skill("/monitor-pr greenlight").await;
    h.until_status(&session.id, ChatStatus::Done).await;
    h.agents.chat.interrupt(&session.id).unwrap();
    let step = h.step(&session.id);
    assert!(step.is_none_or(|step| step.kind == PullStepKind::Checks));
    h.agents.chat.stop(&session.id).await.unwrap();
}

#[tokio::test]
async fn a_restart_goes_on_monitoring_with_the_turn_it_cut_short() {
    let h = Harness::new();
    let session = h.with_skill("/monitor-pr 12 hang").await;
    // By then there is a conversation to go on with.
    h.until(&session.id, |now| !texts(now).is_empty()).await;
    h.agents.chat.shutdown();
    let mut again = Harness::at(h.tmp.clone(), true);
    assert_eq!(again.step(&session.id), monitoring(Some(12), None));
    let transcript = again.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript).last(), Some(&"Carrying on"));
    assert_eq!(transcript.session.pull_step, None);
    // It never stopped saying so while it went on.
    let working = again
        .drain()
        .into_iter()
        .filter(|event| event.kind == "session" && event.payload["status"] == "working");
    for event in working {
        assert_eq!(event.payload["pull_step"]["kind"], "monitoring");
    }
}

#[tokio::test]
async fn the_checks_are_counted_and_told_when_they_change() {
    let mut h = Harness::new();
    let gh = FakeWorktrees::default();
    assert_eq!(
        h.look(&gh).await,
        None,
        "no chat monitors: gh is left alone"
    );
    gh.has_checks(12, Some((7, 3, 1)));
    let session = h.with_skill("/monitor-pr hang").await;
    // The scripted CLI may still say what it thinks of.
    h.until(&session.id, |now| !texts(now).is_empty()).await;
    h.drain();

    // No number given: that of the branch in the chat's home.
    assert!(h.look(&gh).await.is_some());
    assert_eq!(h.step(&session.id), monitoring(Some(12), Some((7, 3, 1))));
    assert_eq!(gh.checks_asked(), [(h.root(), None)]);
    let told = |h: &mut Harness| {
        let events = h.drain();
        events
            .iter()
            .filter(|event| event.kind == "session")
            .count()
    };
    assert_eq!(told(&mut h), 1);

    // Not again before its time.
    assert!(h.look(&gh).await.is_some());
    assert_eq!(gh.checks_asked().len(), 1);

    // The same answer is no news.
    let keeper = h.agents.chat.keeper.clone();
    keeper.read_checks(&gh, Duration::ZERO).await;
    assert_eq!(gh.checks_asked().len(), 2);
    assert_eq!(told(&mut h), 0);

    // Without gh there are no counts, and the chat goes on.
    gh.has_no_gh();
    keeper.read_checks(&gh, Duration::ZERO).await;
    assert_eq!(h.step(&session.id), monitoring(Some(12), None));
    let transcript = h.agents.chat.transcript(&session.id).unwrap();
    assert_eq!(transcript.session.status, ChatStatus::Working);

    // Pushed anew, it has no checks yet.
    gh.has_checks(12, None);
    keeper.read_checks(&gh, Duration::ZERO).await;
    assert_eq!(h.step(&session.id), monitoring(Some(12), None));

    h.agents.chat.stop(&session.id).await.unwrap();
    let asked = gh.checks_asked().len();
    assert_eq!(keeper.read_checks(&gh, Duration::ZERO).await, None);
    assert_eq!(gh.checks_asked().len(), asked);
}

#[tokio::test]
async fn gh_is_asked_for_the_pull_request_the_person_named() {
    let h = Harness::new();
    let gh = FakeWorktrees::default();
    let page = "https://github.com/o/r/pull/45";
    let session = h
        .with_skill(&format!("/monitor-pr {page}/files hang"))
        .await;
    assert_eq!(h.step(&session.id), monitoring(Some(45), None));
    h.look(&gh).await;
    assert_eq!(gh.checks_asked(), [(h.root(), Some(page.to_string()))]);
    h.agents.chat.stop(&session.id).await.unwrap();
}

#[tokio::test]
async fn a_gh_that_does_not_answer_holds_nothing_up() {
    let h = Harness::new();
    let gh = Arc::new(FakeWorktrees::default());
    gh.has_checks(12, Some((7, 3, 1)));
    let session = h.with_skill("/monitor-pr 12 hang").await;
    let stuck = gh.gh.lock().await;
    let (keeper, asked) = (h.agents.chat.keeper.clone(), gh.clone());
    let looking = tokio::spawn(async move { keeper.read_checks(asked.as_ref(), EVERY).await });
    while gh.checks_asked().is_empty() {
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    h.agents.chat.interrupt(&session.id).unwrap();
    h.until_status(&session.id, ChatStatus::Idle).await;
    // By now the chat monitors another one: the late answer is not its.
    let chat = &h.agents.chat;
    chat.send(&session.id, "/monitor-pr 13 hang").await.unwrap();
    drop(stuck);
    looking.await.unwrap();
    assert_eq!(h.step(&session.id), monitoring(Some(13), None));
    h.agents.chat.stop(&session.id).await.unwrap();
}

#[tokio::test]
async fn the_service_reads_the_checks_by_itself_once_a_chat_monitors() {
    let h = Harness::new();
    let gh = Arc::new(FakeWorktrees::default());
    gh.has_checks(12, Some((2, 1, 0)));
    h.agents.attach_worktrees(gh.clone());
    let session = h.with_skill("/monitor-pr hang").await;
    h.until(&session.id, |now| {
        now.session.pull_step == monitoring(Some(12), Some((2, 1, 0)))
    })
    .await;
    h.agents.chat.stop(&session.id).await.unwrap();
}
