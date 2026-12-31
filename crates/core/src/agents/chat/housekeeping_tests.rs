//! Idle agents are shut down and come back with the next message; nothing is
//! lost and nothing looks broken. The clock is the number given to
//! `put_idle_to_sleep`: no test waits for time to pass.

use workspace_protocol::agents::ChatSettingsPatch;

use super::*;

const MINUTE: u64 = 60 * 1000;

/// Milliseconds since the Unix epoch, `minutes` from now.
fn in_minutes(minutes: u64) -> u64 {
    crate::agents::now_ms() + minutes * MINUTE
}

impl Harness {
    fn session(&self, id: &str) -> ChatSession {
        self.agents.chat.transcript(id).unwrap().session
    }

    async fn asleep(&self, id: &str) -> ChatTranscript {
        self.until(id, |transcript| transcript.session.asleep).await
    }

    /// A chat that has said "Hello" and whose agent was then shut down.
    async fn sleeping_chat(&self) -> ChatSession {
        let session = self.start(Some("hello")).await;
        self.until_status(&session.id, ChatStatus::Done).await;
        assert_eq!(self.agents.chat.put_idle_to_sleep(in_minutes(31)), 1);
        self.asleep(&session.id).await.session
    }

    /// Asks the chat how its agent was started, and waits for the answer.
    async fn which(&self, id: &str) -> String {
        self.agents.chat.send(id, "which one").await.unwrap();
        let transcript = self.until_status(id, ChatStatus::Done).await;
        texts(&transcript).last().unwrap().to_string()
    }
}

#[tokio::test]
async fn an_idle_agent_is_shut_down_and_the_next_message_wakes_it() {
    let mut h = Harness::new();
    let session = h.start(Some("hello")).await;
    // How full the context is and the effort are told after the turn.
    let before = h
        .until(&session.id, |transcript| {
            let session = &transcript.session;
            session.context.is_some() && session.effort_in_use.is_some()
        })
        .await;
    assert_eq!(
        h.agents.chat.put_idle_to_sleep(in_minutes(29)),
        0,
        "not before its time"
    );
    h.drain();

    assert_eq!(h.agents.chat.put_idle_to_sleep(in_minutes(31)), 1);
    let after = h.asleep(&session.id).await;
    // Nothing but the process is different.
    let mut expected = before.session.clone();
    expected.running = false;
    expected.resumable = true;
    expected.asleep = true;
    expected.seq = after.session.seq;
    assert_eq!(after.session, expected);
    assert_eq!(after.items, before.items, "nothing is said about it");
    let events = h.drain();
    let kinds: Vec<&str> = events.iter().map(|event| event.kind.as_str()).collect();
    assert_eq!(kinds, ["session"]);
    assert_eq!(events[0].payload["asleep"], true);
    // Asleep already.
    assert_eq!(h.agents.chat.put_idle_to_sleep(in_minutes(62)), 0);

    assert_eq!(h.which(&session.id).await, "resumed fake-session-1");
    let session = h.session(&session.id);
    assert!(session.running && !session.asleep && !session.resumable);
}

#[tokio::test]
async fn a_message_sent_as_the_agent_is_shut_down_is_not_lost() {
    let h = Harness::new();
    let session = h.start(Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(h.agents.chat.put_idle_to_sleep(in_minutes(31)), 1);
    // The process has not gone yet: nothing was awaited in between.
    assert!(h.session(&session.id).running);
    assert_eq!(h.which(&session.id).await, "resumed fake-session-1");
}

#[tokio::test]
async fn a_mode_or_model_picked_as_the_agent_is_shut_down_is_kept() {
    let h = Harness::new();
    let session = h.start(Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(h.agents.chat.put_idle_to_sleep(in_minutes(31)), 1);
    assert!(h.session(&session.id).running);
    let chat = &h.agents.chat;
    chat.set_mode(&session.id, ChatMode::Plan).unwrap();
    chat.set_model(&session.id, Some("opus".into())).unwrap();
    let asleep = h.asleep(&session.id).await.session;
    assert_eq!(asleep.mode, Some(ChatMode::Plan));
    assert_eq!(asleep.requested_model.as_deref(), Some("opus"));

    chat.send(&session.id, "mode").await.unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript).last(), Some(&"mode plan"));
    assert_eq!(transcript.session.model.as_deref(), Some("opus"));
}

#[tokio::test]
async fn an_agent_with_something_to_do_is_left_alone() {
    let h = Harness::new();
    let mut busy = Vec::new();
    // In a turn; waiting for a permission; waiting for an answer.
    for (prompt, status) in [
        ("hang on", ChatStatus::Working),
        ("permission please", ChatStatus::Needs),
        ("choose", ChatStatus::Needs),
        // The turn is over, but a sub-agent, or a command, still runs.
        ("background", ChatStatus::Done),
        ("detach", ChatStatus::Done),
    ] {
        let session = h.start(Some(prompt)).await;
        h.until_status(&session.id, status).await;
        busy.push(session.id);
    }
    assert_eq!(h.agents.chat.put_idle_to_sleep(in_minutes(24 * 60)), 0);

    // Its command ended and woke it; that turn over too, it may sleep.
    let detached = &busy[4];
    h.nudge(detached);
    h.until(detached, |transcript| {
        results(transcript) == 2 && transcript.session.status == ChatStatus::Done
    })
    .await;
    assert_eq!(h.agents.chat.put_idle_to_sleep(in_minutes(24 * 60)), 1);
    h.asleep(detached).await;
}

#[tokio::test]
async fn an_agent_someone_writes_to_is_left_alone() {
    let h = Harness::new();
    let session = h.start(Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    let entry = h.agents.chat.entry(&session.id).unwrap();
    entry.state.lock().unwrap().active_ms = 0;
    h.agents.chat.typing(&session.id).unwrap();
    assert_eq!(h.agents.chat.put_idle_to_sleep(in_minutes(29)), 0);
    assert!(matches!(
        h.agents.chat.typing("nope"),
        Err(Error::NotFound(_))
    ));
}

#[tokio::test]
async fn a_chat_nobody_spoke_in_sleeps_too_and_starts_afresh() {
    let h = Harness::new();
    let session = h.start(None).await;
    assert_eq!(h.agents.chat.put_idle_to_sleep(in_minutes(31)), 1);
    let asleep = h.asleep(&session.id).await.session;
    assert_eq!(asleep.status, ChatStatus::Idle);
    assert!(asleep.resumable);
    assert_eq!(h.which(&session.id).await, "fresh");
}

#[tokio::test]
async fn stopping_a_chat_that_is_asleep_or_falls_asleep_ends_it() {
    let h = Harness::new();
    let session = h.sleeping_chat().await;
    h.agents.chat.stop(&session.id).await.unwrap();
    let ended = h.session(&session.id);
    assert!(!ended.running && !ended.asleep && ended.resumable);

    assert_eq!(h.which(&session.id).await, "resumed fake-session-1");
    assert_eq!(h.agents.chat.put_idle_to_sleep(in_minutes(31)), 1);
    h.agents.chat.stop(&session.id).await.unwrap();
    let ended = h.session(&session.id);
    assert!(!ended.running && !ended.asleep && ended.resumable);
}

#[tokio::test]
async fn a_chat_asleep_whose_worktree_goes_has_ended() {
    let h = Harness::new();
    let session = h.start_in("gone", Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    h.agents.chat.put_idle_to_sleep(in_minutes(31));
    h.asleep(&session.id).await;
    std::fs::remove_dir(h.dir("gone")).unwrap();
    let ended = h.session(&session.id);
    assert!(!ended.running && !ended.asleep && !ended.resumable);
}

#[tokio::test]
async fn a_removed_chat_takes_no_message_that_was_on_its_way() {
    let h = Harness::new();
    let session = h.sleeping_chat().await;
    let entry = h.agents.chat.entry(&session.id).unwrap();
    entry.state.lock().unwrap().removed = true;
    let late = h.agents.chat.send(&session.id, "hello").await;
    assert!(matches!(late, Err(Error::NotFound(_))), "{late:?}");
}

#[tokio::test]
async fn a_restart_starts_no_idle_agent_and_one_that_sleeps_sleeps_on() {
    let h = Harness::new();
    let asleep = h.sleeping_chat().await;
    let idle = h.start(Some("hello")).await;
    h.until_status(&idle.id, ChatStatus::Done).await;
    h.agents.chat.shutdown();

    let again = h.restarted();
    for id in [&asleep.id, &idle.id] {
        let session = again.session(id);
        assert!(!session.running && session.asleep && session.resumable);
        let entry = again.agents.chat.entry(id).unwrap();
        assert!(entry.state.lock().unwrap().stdin.is_none());
        assert_eq!(again.which(id).await, "resumed fake-session-1");
    }
}

#[tokio::test]
async fn the_slash_commands_are_known_after_a_restart_before_any_agent_runs() {
    let h = Harness::new();
    let session = h.start(None).await;
    while h
        .agents
        .chat
        .commands("claude", &session.worktree)
        .is_empty()
    {
        tokio::task::yield_now().await;
    }
    h.agents.chat.shutdown();

    let again = h.restarted();
    let commands = again.agents.chat.commands("claude", &session.worktree);
    let names: Vec<&str> = commands.iter().map(|it| it.name.as_str()).collect();
    assert_eq!(names, ["compact", "usage"]);

    // A file that is damaged is no list, and no reason to fail.
    let file = h.tmp.path().join("damaged.json");
    std::fs::write(&file, "{").unwrap();
    let none = crate::agents::chat::commands::CommandLists::load(file);
    assert!(none.get("claude", "/").is_empty());
}

#[tokio::test]
async fn how_long_an_agent_may_sit_idle_is_a_setting_that_is_kept() {
    let mut h = Harness::new();
    let set = |h: &Harness, after| {
        h.agents.chat.update_settings(ChatSettingsPatch {
            sleep_after_secs: Some(after),
        })
    };
    assert_eq!(h.agents.chat.settings().sleep_after_secs, 30 * 60);
    let session = h.start(Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    h.drain();

    assert_eq!(set(&h, 0).unwrap().sleep_after_secs, 0);
    let told = h.drain();
    assert_eq!(told[0].kind, "settings");
    assert_eq!(told[0].payload["sleep_after_secs"], 0);
    assert_eq!(h.agents.chat.put_idle_to_sleep(u64::MAX), 0, "never");
    assert!(set(&h, u64::MAX).is_err());
    // Nothing given, nothing changed.
    let same = h.agents.chat.update_settings(ChatSettingsPatch::default());
    assert_eq!(same.unwrap().sleep_after_secs, 0);
    assert_eq!(h.restarted().agents.chat.settings().sleep_after_secs, 0);

    set(&h, 60 * 60).unwrap();
    assert_eq!(h.agents.chat.put_idle_to_sleep(in_minutes(59)), 0);
    assert_eq!(h.agents.chat.put_idle_to_sleep(in_minutes(61)), 1);

    // Settings that cannot be read are the usual ones.
    let file = h.tmp.path().join("data/agents/chat-settings.json");
    std::fs::write(file, "nonsense").unwrap();
    assert_eq!(
        h.restarted().agents.chat.settings().sleep_after_secs,
        30 * 60
    );
}
