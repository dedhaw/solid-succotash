//! Pictures in messages, through the service. What is checked about a file
//! is tested in `images.rs`.

use std::path::Path;

use workspace_protocol::agents::{ChatImage, ChatImageRef, ChatSettingsPatch};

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
        matches!(&item.body, ChatItemBody::User { text, images, .. } if text == "and this?" && images.len() == 1)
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

#[tokio::test]
async fn a_chat_deleted_for_its_age_takes_only_the_pictures_nobody_else_shows() {
    let h = Harness::new();
    let mut chats = Vec::new();
    let mut copies: Vec<String> = Vec::new();
    // The second shows the picture of the first again, and one of its own.
    for own in ["one.png", "two.png"] {
        let mut asked = named(&h.picture(own));
        if let Some(copy) = copies.first() {
            asked.extend(named(copy));
        }
        let request = h.first_message(Some("look"), asked);
        let session = h.agents.chat.start(request).await.unwrap();
        h.until_status(&session.id, ChatStatus::Done).await;
        h.agents.chat.stop(&session.id).await.unwrap();
        let transcript = h.agents.chat.transcript(&session.id).unwrap();
        copies.push(shown(&transcript)[0][0].path.clone());
        chats.push(session.id);
    }
    let exist = || -> Vec<bool> { copies.iter().map(|copy| Path::new(copy).exists()).collect() };
    let chat = &h.agents.chat;
    chat.update_settings(ChatSettingsPatch {
        delete_unused_days: Some(30),
        ..ChatSettingsPatch::default()
    })
    .unwrap();
    let day = 24 * 60 * 60 * 1000;
    let start = crate::agents::now_ms();
    // Only the second is open in a window.
    for minute in [0, 10] {
        chat.chats_open(&chats[1..], start + 31 * day + minute * 60 * 1000);
    }
    assert_eq!(chat.delete_unused(start + 31 * day + 10 * 60 * 1000), 1);
    assert_eq!(exist(), [true, true]);
    for minute in [0, 10] {
        chat.chats_open(&[], start + 70 * day + minute * 60 * 1000);
    }
    assert_eq!(chat.delete_unused(start + 70 * day + 10 * 60 * 1000), 1);
    assert_eq!(exist(), [false, false]);
}

#[tokio::test]
async fn copies_that_no_chat_shows_go_at_the_next_start() {
    let h = Harness::new();
    let request = h.first_message(Some("look"), named(&h.picture("shot.png")));
    let session = h.agents.chat.start(request).await.unwrap();
    h.until_status(&session.id, ChatStatus::Done).await;
    let used = shown(&h.agents.chat.transcript(&session.id).unwrap())[0][0]
        .path
        .clone();
    let folder = h.root().join("data/agents/images");
    let (left, recent) = (folder.join("left.png"), folder.join("recent.png"));
    for path in [&left, &recent] {
        std::fs::write(path, png()).unwrap();
    }
    let long_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(48 * 60 * 60);
    for path in [Path::new(&used), &left] {
        let file = std::fs::File::options().write(true).open(path).unwrap();
        file.set_modified(long_ago).unwrap();
    }
    h.agents.chat.shutdown();

    // A chat that cannot be read may show it: nothing goes.
    let broken = h.root().join("data/agents/chats/broken.json");
    std::fs::write(&broken, "{").unwrap();
    drop(h.restarted());
    assert!(left.exists());

    std::fs::remove_file(broken).unwrap();
    let _again = h.restarted();
    assert!(!left.exists());
    assert!(recent.exists());
    assert!(Path::new(&used).exists());
}
