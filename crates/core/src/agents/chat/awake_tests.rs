//! The machine is kept awake while an agent works, if that is set. What keeps
//! it awake is a stand-in here (`awake::keeper_of`).

use workspace_protocol::agents::ChatSettingsPatch;

use super::*;

impl Harness {
    fn keep_awake(&self, on: bool) -> Option<bool> {
        let patch = ChatSettingsPatch {
            keep_awake: Some(on),
            ..ChatSettingsPatch::default()
        };
        self.agents.chat.update_settings(patch).unwrap().awake_now
    }

    fn awake(&self) -> bool {
        self.agents.chat.settings().awake_now.unwrap()
    }

    async fn until_awake(&self, wanted: bool) {
        for _ in 0..2000 {
            if self.awake() == wanted {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("awake: {}, expected {wanted}", self.awake());
    }

    /// What the next `settings` event says about it.
    async fn told(&mut self) -> bool {
        let settings = async {
            loop {
                let event = self.events.recv().await.unwrap();
                if event.topic == TOPIC && event.kind == "settings" {
                    return event.payload["awake_now"].as_bool().unwrap();
                }
            }
        };
        let limit = Duration::from_secs(20);
        tokio::time::timeout(limit, settings).await.expect("told")
    }

    /// The service has had time to look at what the chats do now.
    async fn looked(&self) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn the_machine_may_sleep_unless_it_was_asked_not_to() {
    let h = Harness::new();
    assert_eq!(h.agents.chat.settings().keep_awake, Some(false));
    let session = h.start(Some("hang on")).await;
    h.until_status(&session.id, ChatStatus::Working).await;
    h.looked().await;
    assert!(!h.awake());
    // Turned on in the middle of a turn, it counts at once; so does off.
    assert_eq!(h.keep_awake(true), Some(true));
    assert_eq!(h.keep_awake(false), Some(false));
}

#[tokio::test]
async fn it_is_kept_awake_for_a_turn_and_no_longer() {
    let mut h = Harness::new();
    assert_eq!(h.keep_awake(true), Some(false), "no agent works yet");
    let session = h.start(None).await;
    h.looked().await;
    assert!(
        !h.awake(),
        "an agent that waits for a message does not work"
    );
    h.drain();

    h.agents.chat.send(&session.id, "hang on").await.unwrap();
    h.until_awake(true).await;
    assert!(h.told().await);
    h.agents.chat.interrupt(&session.id).unwrap();
    h.until_awake(false).await;
    assert!(!h.told().await);
}

#[tokio::test]
async fn one_agent_that_works_is_enough_and_stopping_the_last_lets_go() {
    let h = Harness::new();
    h.keep_awake(true);
    let first = h.start(Some("hang on")).await;
    // Waits for a person in the middle of its turn.
    let second = h.start(Some("permission please")).await;
    h.until_status(&second.id, ChatStatus::Needs).await;
    h.until_awake(true).await;
    h.agents.chat.stop(&first.id).await.unwrap();
    h.looked().await;
    assert!(h.awake());
    h.agents.chat.remove(&second.id).await.unwrap();
    h.until_awake(false).await;
}

#[tokio::test]
async fn a_sub_agent_that_outlives_the_turn_counts_and_a_command_does_not() {
    let h = Harness::new();
    h.keep_awake(true);
    let command = h.start(Some("detach")).await;
    h.until_status(&command.id, ChatStatus::Done).await;
    h.until_awake(false).await;
    let subagent = h.start(Some("background")).await;
    h.until_status(&subagent.id, ChatStatus::Done).await;
    h.until_awake(true).await;
    h.looked().await;
    assert!(h.awake());
}

#[tokio::test]
async fn the_end_of_the_daemon_lets_go_and_the_next_one_goes_on() {
    let h = Harness::new();
    h.keep_awake(true);
    let session = h.start(Some("hang on")).await;
    h.until_awake(true).await;
    h.agents.chat.shutdown();
    assert!(!h.awake());
    h.looked().await;
    assert!(!h.awake(), "nothing takes hold again on the way out");

    // The turn is carried on, and the setting was kept.
    let again = h.restarted();
    assert_eq!(again.agents.chat.settings().keep_awake, Some(true));
    let file = h.tmp.path().join("data/agents/chat-settings.json");
    let kept = std::fs::read_to_string(file).unwrap();
    assert!(!kept.contains("awake_now"), "{kept}");
    drop(session);
}

#[tokio::test]
async fn what_ended_by_itself_is_replaced() {
    let h = Harness::new();
    h.keep_awake(true);
    h.start(Some("hang on")).await;
    h.until_awake(true).await;
    let pid = h.agents.chat.keeper.awake.pid().unwrap();
    let killed = std::process::Command::new("/bin/kill")
        .arg(pid.to_string())
        .status()
        .unwrap();
    assert!(killed.success());
    // Each time the service looks, until it finds it gone and starts another.
    for _ in 0..2000 {
        h.bus.publish(TOPIC, "settings", ());
        tokio::time::sleep(Duration::from_millis(5)).await;
        let now = h.agents.chat.keeper.awake.pid();
        if h.awake() && now.is_some_and(|now| now != pid) {
            return;
        }
    }
    panic!("nothing took its place");
}
