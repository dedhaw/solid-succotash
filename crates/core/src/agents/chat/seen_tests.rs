//! A chat that finished is unseen until a person looked at it.

use super::*;

impl Harness {
    fn unseen(&self, id: &str) -> bool {
        self.agents.chat.transcript(id).unwrap().session.unseen
    }
}

#[tokio::test]
async fn a_finished_chat_is_unseen_until_it_is_looked_at_or_asked_again() {
    let mut h = Harness::new();
    let session = h.start(None).await;
    assert!(!session.unseen, "nothing was asked yet");
    h.agents.chat.send(&session.id, "hello").await.unwrap();
    assert!(!h.unseen(&session.id), "it works");
    let done = h.until_status(&session.id, ChatStatus::Done).await;
    assert!(done.session.unseen);

    h.drain_quiet().await;
    let before = h.agents.chat.transcript(&session.id).unwrap().session;
    h.agents.chat.seen(&session.id).unwrap();
    let after = h.agents.chat.transcript(&session.id).unwrap().session;
    assert!(!after.unseen);
    assert_eq!(after.updated_at_ms, before.updated_at_ms);
    // Every window hears of it, once.
    h.agents.chat.seen(&session.id).unwrap();
    let told = h.drain();
    assert_eq!(told.len(), 1);
    assert!(told[0].payload.get("unseen").is_none());

    h.agents.chat.send(&session.id, "hello").await.unwrap();
    h.until(&session.id, |transcript| transcript.session.unseen)
        .await;
    h.agents.chat.send(&session.id, "hang on").await.unwrap();
    assert!(!h.unseen(&session.id));
    assert!(h.agents.chat.seen("nope").is_err());
}

#[tokio::test]
async fn a_failure_is_news_and_what_a_person_ended_is_not() {
    let h = Harness::new();
    let crashed = h.start(Some("crash")).await;
    let failed = h.until_status(&crashed.id, ChatStatus::Failed).await;
    assert!(failed.session.unseen);

    let interrupted = h.start(Some("hang on")).await;
    h.until_status(&interrupted.id, ChatStatus::Working).await;
    h.agents.chat.interrupt(&interrupted.id).unwrap();
    h.until_status(&interrupted.id, ChatStatus::Idle).await;
    assert!(!h.unseen(&interrupted.id));

    let stopped = h.start(Some("hello")).await;
    h.until_status(&stopped.id, ChatStatus::Done).await;
    h.agents.chat.stop(&stopped.id).await.unwrap();
    assert!(!h.unseen(&stopped.id));
}

#[tokio::test]
async fn it_stays_unseen_through_a_restart() {
    let h = Harness::new();
    let unseen = h.start(Some("hello")).await;
    let seen = h.start(Some("hello")).await;
    h.until_status(&unseen.id, ChatStatus::Done).await;
    h.until_status(&seen.id, ChatStatus::Done).await;
    h.agents.chat.seen(&seen.id).unwrap();
    h.agents.chat.shutdown();
    let again = h.restarted();
    assert!(again.unseen(&unseen.id));
    assert!(!again.unseen(&seen.id));
}

#[tokio::test]
async fn a_chat_has_not_finished_while_a_sub_agent_goes_on() {
    let h = Harness::new();
    let session = h.with_background_agent().await;
    let now = h.agents.chat.transcript(&session.id).unwrap().session;
    assert_eq!(now.status, ChatStatus::Done);
    assert!(!now.unseen, "its sub-agent still works");
    // The person looks at the answer meanwhile. Its end is news all the same.
    h.agents.chat.seen(&session.id).unwrap();
    // It wakes the agent, which reports.
    h.nudge(&session.id);
    h.until_status(&session.id, ChatStatus::Working).await;
    assert!(!h.unseen(&session.id));
    h.nudge(&session.id);
    h.until(&session.id, |now| now.session.unseen).await;
}

#[tokio::test]
async fn a_sub_agent_that_a_restart_ended_leaves_a_finished_chat() {
    let h = Harness::new();
    let session = h.with_background_agent().await;
    h.agents.chat.shutdown();
    assert!(h.restarted().unseen(&session.id));
}
