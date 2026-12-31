//! The MCP servers of a chat: told, connected to again, and gone with the agent.

use super::*;

fn told(transcript: &ChatTranscript) -> Vec<(&str, &str, Option<u32>)> {
    let servers = &transcript.session.mcp_servers;
    servers
        .iter()
        .map(|server| (server.name.as_str(), server.status.as_str(), server.tools))
        .collect()
}

#[tokio::test]
async fn a_chat_tells_its_mcp_servers_and_connects_to_one_again() {
    let h = Harness::new();
    std::fs::write(h.tmp.path().join(".mcp"), "").unwrap();
    let session = h.start(Some("hello")).await;
    let transcript = h
        .until(&session.id, |transcript| told(transcript).len() == 2)
        .await;
    assert_eq!(
        told(&transcript),
        [("good", "connected", Some(1)), ("broken", "failed", None)]
    );
    let error = transcript.session.mcp_servers[1].error.as_deref();
    assert_eq!(error, Some("Connection closed by …"));
    h.until_status(&session.id, ChatStatus::Done).await;

    // Nothing of a server's configuration is sent or saved.
    h.agents.chat.flush();
    let sent = serde_json::to_string(&transcript).unwrap();
    for text in [sent, h.saved(&session.id).to_string()] {
        assert!(!text.contains("must never be kept"), "{text}");
        assert!(!text.contains("hush"), "{text}");
    }

    let unknown = h.agents.chat.mcp(&session.id, Some("nope"));
    assert!(matches!(unknown, Err(Error::Invalid(_))), "{unknown:?}");
    let trying = h.agents.chat.mcp(&session.id, Some("broken")).unwrap();
    assert_eq!(trying.mcp_servers[1].status, "connecting");
    assert_eq!(trying.mcp_servers[1].error, None);
    let transcript = h
        .until(&session.id, |transcript| {
            told(transcript)[1].1 == "connected"
        })
        .await;
    assert_eq!(told(&transcript)[1], ("broken", "connected", Some(0)));

    // Its servers go with the agent.
    h.agents.chat.stop(&session.id).await.unwrap();
    assert!(h.only_session().mcp_servers.is_empty());
    let ended = h.agents.chat.mcp(&session.id, None);
    assert!(matches!(ended, Err(Error::Invalid(_))), "{ended:?}");
}

#[tokio::test]
async fn a_chat_without_mcp_servers_says_nothing_about_them() {
    let h = Harness::new();
    let session = h.start(Some("hello")).await;
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert!(transcript.session.mcp_servers.is_empty());
    let sent = serde_json::to_value(&transcript.session).unwrap();
    assert!(sent.get("mcp_servers").is_none());
}
