//! The effort level of a chat: asked for, changed, refused, and kept.

use super::*;
use crate::agents::chat::claude::ClaudeAdapter;
use crate::agents::chat::ChatAdapter;

fn levels(names: &[&str]) -> Vec<String> {
    names.iter().map(|name| name.to_string()).collect()
}

impl Harness {
    async fn start_at_effort(&self, effort: &str) -> ChatSession {
        let request = StartChat {
            provider: "claude".into(),
            worktree: self.worktree(),
            prompt: None,
            title: None,
            mode: None,
            model: None,
            effort: Some(effort.into()),
            make_worktree: false,
            ..StartChat::default()
        };
        self.agents.chat.start(request).await.unwrap()
    }

    /// Waits until the agent says it works at `level`.
    pub(super) async fn until_effort(&self, id: &str, level: &str) -> ChatTranscript {
        self.until(id, |transcript| {
            transcript.session.effort_in_use.as_deref() == Some(level)
        })
        .await
    }
}

#[test]
fn claude_takes_its_effort_as_a_flag() {
    assert_eq!(ClaudeAdapter.effort_args("low"), ["--effort", "low"]);
    assert!(ClaudeAdapter.effort_levels().contains(&"max"));
}

#[tokio::test]
async fn a_chat_says_at_which_effort_it_works_and_keeps_the_one_asked_for() {
    let h = Harness::new();
    let plain = h.start(Some("hello")).await;
    assert_eq!((&plain.effort, &plain.effort_in_use), (&None, &None));
    // Its default is known once a turn has ended and the agent was asked.
    let transcript = h.until_effort(&plain.id, "medium").await;
    assert_eq!(transcript.session.effort, None);
    h.agents.chat.remove(&plain.id).await.unwrap();

    let session = h.start_at_effort(" High ").await;
    assert_eq!(session.effort.as_deref(), Some("high"));
    h.agents.chat.send(&session.id, "hello").await.unwrap();
    h.until_effort(&session.id, "high").await;
    h.agents.chat.flush();
    // What the agent answered beside that one word is not kept.
    assert!(!h
        .saved(&session.id)
        .to_string()
        .contains("must never be kept"));

    // Carried on after a restart, and started again after a stop: the same.
    // `effort_in_use` is asked for anew by each process.
    h.edit_saved(&session.id, |saved| {
        saved["session"]["effort_in_use"] = "stale".into()
    });
    let again = h.restarted();
    again.agents.chat.send(&session.id, "hello").await.unwrap();
    again.until_effort(&session.id, "high").await;
    again.agents.chat.stop(&session.id).await.unwrap();
    again
        .agents
        .chat
        .set_effort(&session.id, Some("low".into()), None)
        .unwrap();
    assert_eq!(again.only_session().effort_in_use, None, "nothing runs");
    again.agents.chat.send(&session.id, "hello").await.unwrap();
    let transcript = again.until_effort(&session.id, "low").await;
    assert_eq!(transcript.session.effort.as_deref(), Some("low"));
}

#[tokio::test]
async fn the_effort_of_a_running_chat_can_be_changed_and_taken_back() {
    let h = Harness::new();
    let session = h.start(None).await;
    let set = |effort: Option<&str>, levels: Option<&[String]>| {
        h.agents
            .chat
            .set_effort(&session.id, effort.map(str::to_string), levels)
    };
    let changed = set(Some("max"), None).unwrap();
    assert_eq!(changed.effort.as_deref(), Some("max"));
    h.until_effort(&session.id, "max").await;

    // One the model lacks, one no model has, and one that is no name.
    let few = levels(&["low", "high"]);
    for (effort, known) in [
        ("max", Some(few.as_slice())),
        ("low", Some(&[][..])),
        ("huge", None),
        ("--yolo", None),
    ] {
        let refused = set(Some(effort), known);
        assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");
    }
    assert_eq!(h.only_session().effort.as_deref(), Some("max"));

    let cleared = set(None, Some(&[])).unwrap();
    assert_eq!(cleared.effort, None);
    let transcript = h.until_effort(&session.id, "medium").await;
    assert!(transcript.items.is_empty(), "nothing is said about it");
}

#[tokio::test]
async fn a_model_without_the_level_puts_the_effort_back_to_its_default_and_says_so() {
    let h = Harness::new();
    let session = h.start_at_effort("max").await;
    let few = levels(&["low", "high"]);
    let set = |model: &str| {
        h.agents
            .chat
            .set_model_with(&session.id, Some(model.into()), Some(&few))
            .unwrap()
    };

    // The agent refuses the model: it is still on the old one, at its level.
    set("no-such-model");
    let transcript = h
        .until(&session.id, |transcript| {
            transcript.session.requested_model.is_none()
        })
        .await;
    assert_eq!(transcript.session.effort.as_deref(), Some("max"));

    set("small");
    let transcript = h.until_effort(&session.id, "medium").await;
    assert_eq!(transcript.session.effort, None);
    assert_eq!(transcript.session.requested_model.as_deref(), Some("small"));
    let [item] = transcript.items.as_slice() else {
        panic!("one notice: {:?}", transcript.items);
    };
    assert!(
        matches!(&item.body, ChatItemBody::Notice { text, .. } if text.contains("\"max\"")),
        "{item:?}"
    );

    // One the new model has stays as it is.
    h.agents
        .chat
        .set_effort(&session.id, Some("low".into()), Some(&few))
        .unwrap();
    set("other");
    let transcript = h
        .until(&session.id, |transcript| {
            transcript.session.model.as_deref() == Some("full-other")
        })
        .await;
    assert_eq!(transcript.session.effort.as_deref(), Some("low"));
    assert_eq!(transcript.items.len(), 1);

    // In a chat that has ended there is nobody to wait for.
    h.agents.chat.send(&session.id, "hello").await.unwrap();
    h.until_status(&session.id, ChatStatus::Done).await;
    h.agents.chat.stop(&session.id).await.unwrap();
    let ended = h
        .agents
        .chat
        .set_model_with(&session.id, None, Some(&[]))
        .unwrap();
    assert_eq!(ended.effort, None);
}
