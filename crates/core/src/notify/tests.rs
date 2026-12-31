use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::broadcast::Receiver;
use workspace_protocol::notify::{
    HistoryEvent, Level, NewNotification, NotificationEvent, Settings, SettingsPatch, TerminalRule,
};
use workspace_protocol::Event;

use super::*;
use crate::EventBus;

const GRACE: Duration = Duration::from_millis(20);

struct Fixture {
    service: Service,
    ctx: Context,
    events: Receiver<Event>,
    _tmp: tempfile::TempDir,
}

fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let ctx = Context {
        events: EventBus::new(),
        data_dir: tmp.path().to_path_buf(),
    };
    let events = ctx.events.subscribe();
    Fixture {
        service: Service::with_grace(ctx.clone(), GRACE),
        ctx,
        events,
        _tmp: tmp,
    }
}

impl Fixture {
    /// The next `notify` / `notification` on the bus.
    async fn next(&mut self) -> NotificationEvent {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let event = self.events.recv().await.unwrap();
                if event.topic == "notify" && event.kind == "notification" {
                    return serde_json::from_value(event.payload).unwrap();
                }
            }
        })
        .await
        .expect("a notification within 5s")
    }

    /// The `notify` events published so far, as `(kind, payload)`.
    fn drain(&mut self) -> Vec<(String, Value)> {
        let mut seen = Vec::new();
        while let Ok(event) = self.events.try_recv() {
            if event.topic == "notify" {
                seen.push((event.kind, event.payload));
            }
        }
        seen
    }

    /// Asserts that exactly one `notify` event was published since the last
    /// look, a `history` one reporting `unread`.
    fn expect_history_event(&mut self, unread: usize) {
        let expected = serde_json::to_value(HistoryEvent { unread }).unwrap();
        assert_eq!(self.drain(), [("history".to_string(), expected)]);
    }

    /// Lets held-back terminal exits be decided.
    async fn settle(&self) {
        tokio::time::sleep(GRACE * 5).await;
    }

    /// Publishes an agent finishing with a recognisable provider and returns
    /// the next notification. Because events are handled in order, getting
    /// this one back proves nothing earlier produced a notification.
    async fn next_is_marker(&mut self) {
        self.ctx.events.publish(
            "agents",
            "finished",
            json!({ "id": "marker", "provider": "marker", "worktree": "/w", "exit_code": 0 }),
        );
        assert_eq!(self.next().await.title, "marker finished in w");
    }
}

#[tokio::test]
async fn an_agent_that_succeeds_notifies_with_provider_and_worktree() {
    let mut f = fixture();
    f.ctx.events.publish(
        "agents",
        "finished",
        json!({ "id": "a1", "provider": "claude", "provider_name": "Claude Code",
                "worktree": "/repos/app/feat-login", "exit_code": 0 }),
    );

    let event = f.next().await;
    assert_eq!(event.title, "Claude Code finished in feat-login");
    assert_eq!(event.body, "/repos/app/feat-login");
    assert_eq!(event.level, Level::Success);
    assert_eq!(event.source, "agents");

    let history = f.service.history();
    assert_eq!(history.unread, 1);
    let stored = &history.notifications[0];
    assert_eq!(stored.id, event.id);
    assert_eq!(stored.provider.as_deref(), Some("claude"));
    assert!(!stored.read);
    assert!(stored.ts_ms > 0);
}

#[tokio::test]
async fn an_agent_that_fails_notifies_as_an_error_with_the_exit_code() {
    let mut f = fixture();
    f.ctx.events.publish(
        "agents",
        "finished",
        json!({ "id": "a1", "provider": "codex", "worktree": "/repos/app/fix", "exit_code": 2 }),
    );
    let event = f.next().await;
    assert_eq!(event.title, "codex failed in fix");
    assert_eq!(event.body, "Exit code 2\n/repos/app/fix");
    assert_eq!(event.level, Level::Error);
}

#[tokio::test]
async fn agents_that_end_with_the_daemon_are_no_news() {
    let mut fx = fixture();
    fx.service.shutdown();
    fx.ctx.events.publish(
        "agents",
        "finished",
        json!({ "id": "1", "provider": "claude", "worktree": "/w", "exit_code": 129 }),
    );
    fx.settle().await;
    assert!(fx.drain().is_empty());
    assert!(fx.service.history().notifications.is_empty());
}

#[tokio::test]
async fn an_agent_the_user_stopped_is_listed_but_not_announced() {
    let mut f = fixture();
    f.ctx.events.publish(
        "agents",
        "finished",
        json!({ "id": "a1", "provider": "gemini", "worktree": "/w/x", "exit_code": null }),
    );
    // The marker is the first thing announced: the stop was not.
    f.next_is_marker().await;

    let history = f.service.history();
    assert_eq!(history.notifications.len(), 2);
    assert_eq!(history.unread, 2);
    let stopped = &history.notifications[1];
    assert_eq!(stopped.title, "gemini stopped in x");
    assert_eq!(stopped.level, Level::Info);
    assert_eq!(stopped.source, "agents");
}

#[tokio::test]
async fn an_agent_that_crashes_is_announced_as_an_error() {
    let mut f = fixture();
    f.ctx.events.publish(
        "agents",
        "finished",
        json!({ "id": "a1", "provider": "codex", "worktree": "/w/x", "exit_code": null, "crashed": true }),
    );
    let event = f.next().await;
    assert_eq!(event.title, "codex ended unexpectedly in x");
    assert!(event.body.ends_with("\n/w/x"), "{}", event.body);
    assert_eq!(event.level, Level::Error);
}

#[tokio::test]
async fn a_stopped_agent_tells_clients_the_history_changed() {
    let mut f = fixture();
    f.ctx.events.publish(
        "agents",
        "finished",
        json!({ "id": "a1", "provider": "gemini", "worktree": "/w/x", "exit_code": null }),
    );
    let event = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let event = f.events.recv().await.unwrap();
            if event.topic == "notify" {
                return event;
            }
        }
    })
    .await
    .expect("a notify event within 5s");
    assert_eq!(event.kind, "history");
    assert_eq!(event.payload, json!({ "unread": 1 }));
}

#[tokio::test]
async fn a_malformed_agent_event_is_recorded_without_panicking() {
    let mut f = fixture();
    f.ctx
        .events
        .publish("agents", "finished", json!("nonsense"));
    f.next_is_marker().await;
    let history = f.service.history();
    let stored = &history.notifications[1];
    assert_eq!(stored.title, "Agent stopped");
    assert_eq!(stored.body, "");
}

#[tokio::test]
async fn agent_notifications_can_be_turned_off() {
    let mut f = fixture();
    f.service
        .update_settings(SettingsPatch {
            agents: Some(false),
            ..Default::default()
        })
        .unwrap();
    f.ctx.events.publish(
        "agents",
        "finished",
        json!({ "id": "a1", "provider": "claude", "worktree": "/w", "exit_code": 0 }),
    );
    // Give the listener time to (not) react, then prove it with a test send.
    f.settle().await;
    f.service.send_test();
    assert_eq!(f.next().await.source, "test");
    assert_eq!(f.service.history().notifications.len(), 1);
}

#[tokio::test]
async fn terminals_do_not_notify_by_default() {
    let mut f = fixture();
    f.ctx
        .events
        .publish("terminal", "exited", json!({ "id": "t1", "exit_code": 1 }));
    f.settle().await;
    f.next_is_marker().await;
    assert_eq!(f.service.history().notifications.len(), 1);
}

#[tokio::test]
async fn with_the_failures_rule_only_non_zero_exits_notify() {
    let mut f = fixture();
    f.service
        .update_settings(SettingsPatch {
            terminals: Some(TerminalRule::Failures),
            ..Default::default()
        })
        .unwrap();
    f.ctx.events.publish(
        "terminal",
        "created",
        json!({ "id": "t2", "title": "npm test", "cwd": "/w" }),
    );
    f.ctx
        .events
        .publish("terminal", "exited", json!({ "id": "t1", "exit_code": 0 }));
    f.ctx
        .events
        .publish("terminal", "exited", json!({ "id": "t2", "exit_code": 1 }));
    // Killed by the user: no exit code, never a notification.
    f.ctx.events.publish(
        "terminal",
        "exited",
        json!({ "id": "t3", "exit_code": null }),
    );

    let event = f.next().await;
    assert_eq!(event.title, "npm test exited with code 1");
    assert_eq!(event.level, Level::Error);
    assert_eq!(event.source, "terminal");

    f.settle().await;
    f.next_is_marker().await;
    assert_eq!(f.service.history().notifications.len(), 2);
}

#[tokio::test]
async fn with_the_all_rule_a_clean_exit_notifies_as_success() {
    let mut f = fixture();
    f.service
        .update_settings(SettingsPatch {
            terminals: Some(TerminalRule::All),
            ..Default::default()
        })
        .unwrap();
    f.ctx
        .events
        .publish("terminal", "exited", json!({ "id": "t1", "exit_code": 0 }));
    let event = f.next().await;
    assert_eq!(event.title, "Terminal finished");
    assert_eq!(event.level, Level::Success);
}

#[tokio::test]
async fn an_agents_terminal_does_not_notify_a_second_time() {
    let mut f = fixture();
    f.service
        .update_settings(SettingsPatch {
            terminals: Some(TerminalRule::All),
            ..Default::default()
        })
        .unwrap();
    f.ctx.events.publish(
        "agents",
        "started",
        json!({ "id": "a1", "provider": "claude", "worktree": "/w/feat", "terminal_id": "t-agent" }),
    );
    f.ctx.events.publish(
        "terminal",
        "exited",
        json!({ "id": "t-agent", "exit_code": 1 }),
    );
    f.ctx.events.publish(
        "agents",
        "finished",
        json!({ "id": "a1", "provider": "claude", "worktree": "/w/feat", "exit_code": 1 }),
    );

    assert_eq!(f.next().await.source, "agents");
    f.settle().await;
    f.next_is_marker().await;
    let sources: Vec<String> = f
        .service
        .history()
        .notifications
        .into_iter()
        .map(|n| n.source)
        .collect();
    assert_eq!(sources, ["agents", "agents"]);
}

#[tokio::test]
async fn an_agent_that_dies_before_its_started_event_is_still_not_doubled() {
    let mut f = fixture();
    f.service
        .update_settings(SettingsPatch {
            terminals: Some(TerminalRule::All),
            ..Default::default()
        })
        .unwrap();
    // The process ended so fast that the terminal reported it first.
    f.ctx.events.publish(
        "terminal",
        "exited",
        json!({ "id": "t-agent", "exit_code": 127 }),
    );
    f.ctx.events.publish(
        "agents",
        "started",
        json!({ "id": "a1", "provider": "claude", "worktree": "/w/feat", "terminal_id": "t-agent" }),
    );
    f.settle().await;
    f.next_is_marker().await;
    assert_eq!(f.service.history().notifications.len(), 1);
}

#[tokio::test]
async fn unrelated_events_are_ignored() {
    let mut f = fixture();
    f.ctx
        .events
        .publish("worktrees", "changed", json!({ "repo": "/r" }));
    f.ctx.events.publish("agents", "something-else", json!({}));
    f.next_is_marker().await;
    assert_eq!(f.service.history().notifications.len(), 1);
}

#[tokio::test]
#[ignore = "slow"]
async fn history_is_bounded_and_newest_first() {
    let f = fixture();
    for n in 0..HISTORY_LIMIT + 25 {
        f.service
            .create(NewNotification {
                title: format!("n{n}"),
                body: String::new(),
                level: Level::Info,
            })
            .unwrap();
    }
    let history = f.service.history();
    assert_eq!(history.notifications.len(), HISTORY_LIMIT);
    assert_eq!(
        history.notifications[0].title,
        format!("n{}", HISTORY_LIMIT + 24)
    );
    assert_eq!(history.notifications.last().unwrap().title, "n25");
}

#[tokio::test]
async fn external_notifications_are_validated_and_cleaned() {
    let mut f = fixture();
    let created = f
        .service
        .create(NewNotification {
            title: "  Deploy\u{7} done\n ".into(),
            body: "line one\nline two\u{1b}[31m".into(),
            level: Level::Success,
        })
        .unwrap();
    assert_eq!(created.title, "Deploy done");
    assert_eq!(created.body, "line one\nline two[31m");
    assert_eq!(created.source, "external");
    assert_eq!(f.next().await.id, created.id);

    let invalid = |title: String, body: String| {
        let result = f.service.create(NewNotification {
            title,
            body,
            level: Level::Info,
        });
        assert!(matches!(result, Err(Error::Invalid(_))), "{result:?}");
    };
    invalid("   ".into(), String::new());
    invalid("\u{0}\u{1}".into(), String::new());
    invalid("x".repeat(TITLE_MAX + 1), String::new());
    invalid("ok".into(), "y".repeat(BODY_MAX + 1));
    // Limits count characters, not bytes.
    f.service
        .create(NewNotification {
            title: "é".repeat(TITLE_MAX),
            body: "é".repeat(BODY_MAX),
            level: Level::Info,
        })
        .unwrap();
    assert_eq!(f.service.history().notifications.len(), 2);
}

#[tokio::test]
async fn long_names_from_events_are_truncated_not_rejected() {
    let mut f = fixture();
    f.ctx.events.publish(
        "agents",
        "finished",
        json!({ "id": "a", "provider": "p".repeat(500), "worktree": "/w", "exit_code": 0 }),
    );
    let event = f.next().await;
    assert_eq!(event.title.chars().count(), TITLE_MAX);
    assert!(event.title.ends_with('…'));
}

#[tokio::test]
async fn marking_read_and_clearing() {
    let f = fixture();
    let first = f.service.send_test();
    f.service.send_test();
    assert_eq!(f.service.history().unread, 2);

    assert!(f.service.mark_read(&first.id).unwrap().read);
    assert_eq!(f.service.history().unread, 1);
    assert!(matches!(
        f.service.mark_read("no-such-id"),
        Err(Error::NotFound(_))
    ));

    assert_eq!(f.service.mark_all_read(), 1);
    assert_eq!(f.service.mark_all_read(), 0);
    assert_eq!(f.service.history().unread, 0);

    f.service.clear();
    assert!(f.service.history().notifications.is_empty());
}

#[tokio::test]
async fn marking_one_read_publishes_a_history_event_only_when_it_changes() {
    let mut f = fixture();
    let first = f.service.send_test();
    f.service.send_test();
    f.drain();

    f.service.mark_read(&first.id).unwrap();
    f.expect_history_event(1);

    // Already read, and an unknown id: nothing changed, nothing is said.
    f.service.mark_read(&first.id).unwrap();
    assert!(f.service.mark_read("no-such-id").is_err());
    assert_eq!(f.drain(), []);
}

#[tokio::test]
async fn marking_all_read_publishes_a_history_event_only_when_it_changes() {
    let mut f = fixture();
    f.service.mark_all_read();
    assert_eq!(f.drain(), []);

    f.service.send_test();
    f.service.send_test();
    f.drain();

    assert_eq!(f.service.mark_all_read(), 2);
    f.expect_history_event(0);

    assert_eq!(f.service.mark_all_read(), 0);
    assert_eq!(f.drain(), []);
}

#[tokio::test]
async fn clearing_publishes_a_history_event_only_when_it_changes() {
    let mut f = fixture();
    f.service.clear();
    assert_eq!(f.drain(), []);

    f.service.send_test();
    f.drain();

    f.service.clear();
    f.expect_history_event(0);

    f.service.clear();
    assert_eq!(f.drain(), []);
}

#[tokio::test]
async fn an_announced_notification_does_not_also_publish_a_history_event() {
    let mut f = fixture();
    f.service.send_test();
    let kinds: Vec<String> = f.drain().into_iter().map(|(kind, _)| kind).collect();
    assert_eq!(kinds, ["notification"]);
}

#[tokio::test]
async fn settings_and_history_survive_a_restart() {
    let tmp = tempfile::tempdir().unwrap();
    let ctx = || Context {
        events: EventBus::new(),
        data_dir: tmp.path().to_path_buf(),
    };

    let first = Service::with_grace(ctx(), GRACE);
    assert_eq!(first.settings(), Settings::default());
    let changed = first
        .update_settings(SettingsPatch {
            agents: Some(false),
            terminals: Some(TerminalRule::Failures),
            sound: None,
        })
        .unwrap();
    let sent = first.send_test();
    first.mark_read(&sent.id).unwrap();
    drop(first);

    assert!(tmp.path().join("notify/settings.json").is_file());
    let second = Service::with_grace(ctx(), GRACE);
    assert_eq!(second.settings(), changed);
    assert_eq!(
        second.settings(),
        Settings {
            agents: false,
            terminals: TerminalRule::Failures,
            sound: true,
        }
    );
    let history = second.history();
    assert_eq!(history.notifications.len(), 1);
    assert_eq!(history.notifications[0].id, sent.id);
    assert!(history.notifications[0].read);
}

#[tokio::test]
async fn unreadable_saved_files_fall_back_to_defaults() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("notify");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("settings.json"), "{ not json").unwrap();
    std::fs::write(dir.join("history.json"), "[1, 2, 3]").unwrap();

    let service = Service::with_grace(
        Context {
            events: EventBus::new(),
            data_dir: tmp.path().to_path_buf(),
        },
        GRACE,
    );
    assert_eq!(service.settings(), Settings::default());
    assert!(service.history().notifications.is_empty());
    // And it can save over them.
    service.send_test();
    assert_eq!(service.history().notifications.len(), 1);
}

#[tokio::test]
async fn changing_settings_publishes_them_and_fails_cleanly_when_unsaveable() {
    let mut f = fixture();
    let patch = SettingsPatch {
        sound: Some(false),
        ..Default::default()
    };
    f.service.update_settings(patch).unwrap();
    let event = loop {
        let event = f.events.recv().await.unwrap();
        if event.kind == "settings" {
            break event;
        }
    };
    assert_eq!(event.topic, "notify");
    assert_eq!(event.payload["sound"], false);

    // A file where the directory should be makes saving impossible.
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("notify"), "in the way").unwrap();
    let service = Service::with_grace(
        Context {
            events: EventBus::new(),
            data_dir: tmp.path().to_path_buf(),
        },
        GRACE,
    );
    assert!(matches!(service.update_settings(patch), Err(Error::Io(_))));
    assert_eq!(service.settings(), Settings::default());
}

#[test]
fn building_without_a_runtime_does_not_panic() {
    let tmp = tempfile::tempdir().unwrap();
    let service = Service::new(Context {
        events: EventBus::new(),
        data_dir: tmp.path().to_path_buf(),
    });
    assert_eq!(service.send_test().source, "test");
}

#[tokio::test]
async fn a_lagging_listener_recovers() {
    let mut f = fixture();
    // More events than the bus holds, published before the listener can run.
    for n in 0..1500 {
        f.ctx
            .events
            .publish("worktrees", "changed", json!({ "repo": n }));
    }
    // Our own receiver lagged too; start from a fresh one.
    f.events = f.ctx.events.subscribe();
    f.next_is_marker().await;
}

#[tokio::test]
async fn a_saved_history_that_is_too_long_keeps_only_the_newest() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("notify");
    std::fs::create_dir_all(&dir).unwrap();
    // Oldest first, as the file has it.
    let saved: Vec<Value> = (0..HISTORY_LIMIT + 5)
        .map(|n| {
            json!({
                "id": format!("id{n}"), "title": format!("n{n}"), "body": "",
                "level": "info", "source": "external", "ts_ms": n, "read": false,
            })
        })
        .collect();
    std::fs::write(
        dir.join("history.json"),
        serde_json::to_vec(&saved).unwrap(),
    )
    .unwrap();

    let service = Service::with_grace(
        Context {
            events: EventBus::new(),
            data_dir: tmp.path().to_path_buf(),
        },
        GRACE,
    );
    let history = service.history();
    assert_eq!(history.notifications.len(), HISTORY_LIMIT);
    assert_eq!(history.unread, HISTORY_LIMIT);
    assert_eq!(
        history.notifications[0].title,
        format!("n{}", HISTORY_LIMIT + 4)
    );
    assert_eq!(history.notifications.last().unwrap().title, "n5");
}

#[tokio::test]
async fn a_history_that_cannot_be_saved_still_notifies() {
    let mut f = fixture();
    std::fs::write(f.ctx.data_dir.join("notify"), "in the way").unwrap();
    let sent = f.service.send_test();
    assert_eq!(f.next().await.id, sent.id);
    assert!(f.service.mark_read(&sent.id).unwrap().read);
    assert_eq!(f.service.history().unread, 0);
}

#[tokio::test]
async fn a_failure_without_a_worktree_says_only_the_exit_code() {
    let mut f = fixture();
    f.ctx.events.publish(
        "agents",
        "finished",
        json!({ "id": "a1", "provider": "codex", "exit_code": 2 }),
    );
    let event = f.next().await;
    assert_eq!(event.title, "codex failed");
    assert_eq!(event.body, "Exit code 2");
}

#[tokio::test]
async fn terminal_events_without_an_id_are_skipped() {
    let mut f = fixture();
    f.service
        .update_settings(SettingsPatch {
            terminals: Some(TerminalRule::All),
            ..Default::default()
        })
        .unwrap();
    for (topic, kind) in [
        ("terminal", "created"),
        ("terminal", "exited"),
        ("agents", "started"),
    ] {
        f.ctx.events.publish(topic, kind, json!({ "exit_code": 1 }));
    }
    f.next_is_marker().await;
    f.settle().await;
    assert_eq!(f.service.history().notifications.len(), 1);
}

/// Terminals whose exit is never reported must not pile up, and forgetting
/// them must not lose the one that just started.
#[tokio::test]
async fn remembered_terminals_are_bounded() {
    let mut f = fixture();
    f.service
        .update_settings(SettingsPatch {
            terminals: Some(TerminalRule::All),
            ..Default::default()
        })
        .unwrap();
    let event = |topic: &str, kind: &str, payload: Value| Event {
        topic: topic.into(),
        kind: kind.into(),
        payload,
        ts_ms: 1,
    };
    for n in 0..=TRACKED_TERMINALS_MAX {
        f.service.inner.handle(event(
            "terminal",
            "created",
            json!({ "id": format!("t{n}"), "title": format!("job {n}") }),
        ));
        f.service.inner.handle(event(
            "agents",
            "started",
            json!({ "terminal_id": format!("a{n}") }),
        ));
    }
    {
        let state = f.service.inner.lock();
        assert!(state.terminal_titles.len() <= TRACKED_TERMINALS_MAX);
        assert!(state.agent_terminals.len() <= TRACKED_TERMINALS_MAX);
    }
    for id in [
        format!("a{TRACKED_TERMINALS_MAX}"),
        format!("t{TRACKED_TERMINALS_MAX}"),
    ] {
        f.ctx
            .events
            .publish("terminal", "exited", json!({ "id": id, "exit_code": 0 }));
    }
    assert_eq!(
        f.next().await.title,
        format!("job {TRACKED_TERMINALS_MAX} finished")
    );
    f.settle().await;
    assert_eq!(f.service.history().notifications.len(), 1);
}
