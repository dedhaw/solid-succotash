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
            ..ChatSettingsPatch::default()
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

// ---- Chats nobody uses ----

const DAY: u64 = 24 * 60;

impl Harness {
    fn delete_after(&self, days: u32) {
        let patch = ChatSettingsPatch {
            delete_unused_days: Some(days),
            ..ChatSettingsPatch::default()
        };
        self.agents.chat.update_settings(patch).unwrap();
    }

    /// A window has been open for a quarter of an hour, `minutes` from now,
    /// with these chats in its tabs.
    fn window_open(&self, open: &[&str], minutes: u64) {
        let open: Vec<String> = open.iter().map(|id| id.to_string()).collect();
        for minute in [0, 5, 10, 15] {
            self.agents
                .chat
                .chats_open(&open, in_minutes(minutes + minute));
        }
    }

    fn ids(&self) -> Vec<String> {
        let sessions = self.agents.chat.sessions();
        sessions.into_iter().map(|session| session.id).collect()
    }
}

#[tokio::test]
async fn no_chat_is_ever_deleted_unless_that_was_asked_for() {
    let h = Harness::new();
    let gone = h.start_in("gone", Some("hello")).await;
    h.until_status(&gone.id, ChatStatus::Done).await;
    h.agents.chat.stop(&gone.id).await.unwrap();
    std::fs::remove_dir(h.dir("gone")).unwrap();
    assert_eq!(h.agents.chat.settings().delete_unused_days, 0);
    let years = 20 * 366 * DAY;
    h.window_open(&[], years);
    assert_eq!(h.agents.chat.delete_unused(in_minutes(years + 15)), 0);
    assert_eq!(h.ids(), std::slice::from_ref(&gone.id));
    // Nor by a restart, nor by settings that cannot be read.
    h.agents.chat.shutdown();
    let file = h.tmp.path().join("data/agents/chat-settings.json");
    std::fs::write(file, "{\"delete_unused_days\": -3}").unwrap();
    let again = h.restarted();
    again.window_open(&[], years);
    assert_eq!(again.agents.chat.delete_unused(in_minutes(years + 15)), 0);
    assert_eq!(again.ids(), [gone.id]);
}

#[tokio::test]
async fn unused_chats_are_deleted_once_a_person_set_it() {
    let mut h = Harness::new();
    let ended = h.stopped_chat().await;
    let asleep = h.sleeping_chat().await;
    let open = h.stopped_chat().await;
    let alive = h.start(Some("hello")).await;
    let working = h.start(Some("hang on")).await;
    h.until_status(&alive.id, ChatStatus::Done).await;
    h.until_status(&working.id, ChatStatus::Working).await;
    h.delete_after(30);
    h.drain();
    let chat = &h.agents.chat;

    // Used a moment ago.
    h.window_open(&[], 0);
    assert_eq!(chat.delete_unused(in_minutes(15)), 0);
    assert!(chat.cleanup(30, in_minutes(29 * DAY)).unused.is_empty());

    // A month later: what would go is told first, and is what goes.
    let month = 30 * DAY;
    h.window_open(&[&open.id, "no chat of ours"], month);
    let told = chat.cleanup(30, in_minutes(month + 15)).unused;
    assert_eq!(told, [ended.id.clone(), asleep.id.clone()]);
    assert_eq!(chat.delete_unused(in_minutes(month + 15)), 2);
    assert_eq!(h.ids(), [open.id, alive.id, working.id]);
    for id in &told {
        assert!(!h.saved_path(id).exists());
        assert!(matches!(
            h.agents.chat.send(id, "hello").await,
            Err(Error::NotFound(_))
        ));
    }
    let removed: Vec<_> = h
        .drain()
        .into_iter()
        .filter(|event| event.kind == "removed")
        .map(|event| event.payload["id"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(removed, told);
}

#[tokio::test]
async fn nothing_is_deleted_before_the_windows_said_what_is_open() {
    let h = Harness::new();
    let chat = &h.agents.chat;
    let session = h.stopped_chat().await;
    h.delete_after(1);
    let day = 2 * DAY;
    // No window at all: a daemon that has just started, say.
    assert_eq!(chat.delete_unused(in_minutes(day)), 0);
    // One that has only just opened: another may still say more.
    chat.chats_open(&[], in_minutes(day));
    assert_eq!(chat.delete_unused(in_minutes(day + 5)), 0);
    // The machine slept: what was said before is no longer what is so.
    chat.chats_open(&[], in_minutes(day + 11));
    assert_eq!(chat.delete_unused(in_minutes(day + 200)), 0);
    chat.chats_open(&[], in_minutes(day + 201));
    assert_eq!(chat.delete_unused(in_minutes(day + 202)), 0);
    chat.chats_open(&[], in_minutes(day + 211));
    assert_eq!(chat.delete_unused(in_minutes(day + 211)), 1);
    assert!(h.ids().is_empty(), "{} is gone", session.id);
}

#[tokio::test]
async fn unused_chats_are_looked_for_once_a_day_and_after_a_change_of_the_setting() {
    let h = Harness::new();
    h.delete_after(30);
    h.window_open(&[], 0);
    assert_eq!(h.agents.chat.delete_unused(in_minutes(15)), 0);
    h.stopped_chat().await;
    let entry = h.agents.chat.sessions.lock().unwrap()[0].clone();
    {
        let mut state = entry.state.lock().unwrap();
        state.session.updated_at_ms = 1;
        state.opened_ms = 1;
    }
    assert_eq!(h.agents.chat.delete_unused(in_minutes(16)), 0, "not today");
    h.delete_after(90);
    assert_eq!(h.agents.chat.delete_unused(in_minutes(16)), 1);

    let too_long = ChatSettingsPatch {
        delete_unused_days: Some(u32::MAX),
        ..ChatSettingsPatch::default()
    };
    assert!(h.agents.chat.update_settings(too_long).is_err());
}

#[tokio::test]
async fn when_a_chat_was_last_open_is_remembered() {
    let h = Harness::new();
    let session = h.stopped_chat().await;
    h.window_open(&[&session.id], 20 * DAY);
    h.agents.chat.flush();
    let again = h.restarted();
    let unused = |days: u64| again.agents.chat.cleanup(30, in_minutes(days * DAY)).unused;
    assert!(unused(49).is_empty());
    assert_eq!(unused(51), [session.id]);
}

#[tokio::test]
async fn chats_whose_worktree_is_gone_are_named_and_stay() {
    let h = Harness::new();
    let here = h.stopped_chat().await;
    let gone = h.start_in("gone", Some("hello")).await;
    h.until_status(&gone.id, ChatStatus::Done).await;
    h.agents.chat.stop(&gone.id).await.unwrap();
    let found = || h.agents.chat.cleanup(0, in_minutes(0));
    assert_eq!(found(), Default::default());
    std::fs::remove_dir(h.dir("gone")).unwrap();
    assert_eq!(found().worktree_gone, std::slice::from_ref(&gone.id));
    assert!(found().unused.is_empty());
    let entry = h.agents.chat.entry(&gone.id).unwrap();
    let settle = |home: String, spawned: &[String]| {
        let mut state = entry.state.lock().unwrap();
        state.session.home = home;
        state.session.spawned = spawned.to_vec();
    };
    // Listed with the main worktree since: still a chat of a removed one.
    settle(h.worktree(), &[]);
    assert_eq!(found().worktree_gone, std::slice::from_ref(&gone.id));
    // Its work had moved into another worktree, which is there.
    let moved = h.dir("moved");
    settle(moved.clone(), &[moved]);
    assert!(found().worktree_gone.is_empty());
    assert_eq!(h.ids(), [here.id, gone.id]);
}
