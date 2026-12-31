//! Pictures in messages, through the service. What is checked about a file
//! is tested in `images.rs`.

use std::path::Path;

use workspace_protocol::agents::{ChatImage, ChatImageRef};

use super::*;

/// The start of a PNG, which is all the daemon looks at.
fn png() -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
    bytes.extend([0, 0, 0, 4, 0, 0, 0, 3, 8, 2, 0, 0, 0]);
    bytes
}

fn named(path: &str) -> Vec<ChatImageRef> {
    vec![ChatImageRef {
        path: path.into(),
        name: None,
    }]
}

/// Every picture in the transcript, message by message.
fn shown(transcript: &ChatTranscript) -> Vec<Vec<ChatImage>> {
    bodies(transcript)
        .into_iter()
        .filter_map(|body| match body {
            ChatItemBody::User { images, .. } => Some(images.clone()),
            _ => None,
        })
        .collect()
}

fn answers(transcript: &ChatTranscript) -> usize {
    bodies(transcript)
        .into_iter()
        .filter(
            |body| matches!(body, ChatItemBody::Assistant { text, .. } if text == "Saw a picture"),
        )
        .count()
}

impl Harness {
    fn picture(&self, name: &str) -> String {
        let path = self.root().join(name);
        std::fs::write(&path, png()).unwrap();
        path.to_str().unwrap().to_string()
    }

    fn first_message(&self, prompt: Option<&str>, images: Vec<ChatImageRef>) -> StartChat {
        StartChat {
            provider: "claude".into(),
            worktree: self.worktree(),
            prompt: prompt.map(str::to_string),
            images,
            ..StartChat::default()
        }
    }

    fn copies(&self) -> usize {
        let folder = self.root().join("data/agents/images");
        std::fs::read_dir(folder).map_or(0, Iterator::count)
    }
}

#[tokio::test]
async fn pictures_reach_the_agent_and_stay_in_the_transcript() {
    let h = Harness::new();
    let file = h.picture("shot.png");
    // Alone, as the first message.
    let request = h.first_message(None, named(&file));
    let session = h.agents.chat.start(request).await.unwrap();
    assert_eq!(session.title, "shot.png");
    h.until_status(&session.id, ChatStatus::Done).await;
    // With words, as a later one.
    let item = h
        .agents
        .chat
        .send_with(&session.id, " and this? ", &named(&file))
        .await
        .unwrap();
    assert!(
        matches!(&item.body, ChatItemBody::User { text, images } if text == "and this?" && images.len() == 1)
    );
    let done = h
        .until(&session.id, |transcript| {
            transcript.session.status == ChatStatus::Done && answers(transcript) == 2
        })
        .await;
    let images = shown(&done);
    assert_eq!(images[0][0].name, "shot.png");
    assert_eq!((images[0][0].width, images[0][0].height), (4, 3));

    // The picture is copied, so it is there when the file has gone, and
    // after a restart. The saved chat has the path and not the picture.
    std::fs::remove_file(&file).unwrap();
    h.agents.chat.flush();
    let Harness { agents, tmp, .. } = h;
    agents.chat.shutdown();
    drop(agents);
    let again = Harness::at(tmp, true);
    let kept = shown(&again.agents.chat.transcript(&session.id).unwrap());
    assert_eq!(kept[..2], images[..]);
    assert_eq!(std::fs::read(&kept[0][0].path).unwrap(), png());

    // Sent again, it is the same copy.
    let copy = &kept[0][0].path;
    again
        .agents
        .chat
        .send_with(&session.id, "", &named(copy))
        .await
        .unwrap();
    assert_eq!(again.copies(), 2);
    let now = again.agents.chat.transcript(&session.id).unwrap();
    assert_eq!(&shown(&now).last().unwrap()[0].path, copy);
}

#[tokio::test]
async fn a_message_that_is_not_sent_leaves_no_picture_behind() {
    let h = Harness::new();
    let file = h.picture("shot.png");
    // A provider that cannot chat, and one bad picture among good ones.
    let mut request = h.first_message(Some("look"), named(&file));
    request.provider = "codex".into();
    assert!(h.agents.chat.start(request).await.is_err());
    let words = h.root().join("notes.png");
    std::fs::write(&words, "not a picture").unwrap();
    let mut both = named(&file);
    both.extend(named(words.to_str().unwrap()));
    let refused = h
        .agents
        .chat
        .start(h.first_message(Some("look"), both.clone()))
        .await
        .unwrap_err();
    assert!(refused.to_string().contains("notes.png is not a picture"));
    assert!(h.agents.chat.sessions().is_empty());

    let session = h.start(None).await;
    let chat = &h.agents.chat;
    assert!(chat.send_with(&session.id, "look", &both).await.is_err());
    assert!(chat.send_with("nope", "look", &named(&file)).await.is_err());
    // Nothing at all is still no message.
    assert!(chat.send_with(&session.id, " ", &[]).await.is_err());
    // While a turn runs, a message waits its turn and so do its pictures.
    chat.send(&session.id, "hang on").await.unwrap();
    assert!(chat
        .send_with(&session.id, "look", &named(&file))
        .await
        .is_err());
    assert_eq!(h.copies(), 0);
    assert!(shown(&chat.transcript(&session.id).unwrap())
        .iter()
        .all(Vec::is_empty));
}

#[tokio::test]
async fn a_picture_is_removed_with_the_last_chat_that_shows_it() {
    let h = Harness::new();
    let file = h.picture("shot.png");
    let request = h.first_message(Some("look"), named(&file));
    let one = h.agents.chat.start(request).await.unwrap();
    let copy = shown(&h.agents.chat.transcript(&one.id).unwrap())[0][0]
        .path
        .clone();
    let request = h.first_message(Some("look"), named(&copy));
    let two = h.agents.chat.start(request).await.unwrap();
    h.agents.chat.remove(&one.id).await.unwrap();
    assert!(Path::new(&copy).exists());
    h.agents.chat.remove(&two.id).await.unwrap();
    assert!(!Path::new(&copy).exists());
}
