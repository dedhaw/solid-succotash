//! Going on after a usage limit. The agent is a script that says what Claude
//! Code says when a limit refuses a turn (field names and values as in its
//! documentation and in recorded runs of 2.1.352), and keeps count of what it
//! is told. The clock is the `now` that is passed in.

use workspace_protocol::agents::{ChatSettingsPatch, LimitStop};

use super::failure_tests::{like_claude, Bench};
use super::limit::{AFTER_RESET_MS, LIMIT_RESET_MESSAGE, MAX_LATE_MS, MAX_TRIES};
use super::*;

/// Refuses every turn until there is a file `lifted` where it runs. The limit
/// resets an hour from now; with a file `untold` it does not say when.
const LIMITED: &str = r#"
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '%s\n' "$line" >> told
  printf '%s\n' '{"type":"system","subtype":"init","session_id":"s-1","model":"claude-test-1"}'
  if [ -e lifted ]; then
    printf '%s\n' '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1,"rateLimitType":"five_hour"}}'
    printf '%s\n' '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"text","text":"On it"}]}}'
    printf '%s\n' '{"type":"result","subtype":"success","is_error":false,"result":"On it"}'
    continue
  fi
  if [ -e untold ]; then resets=; else resets='"resetsAt":'$(( $(date +%s) + 3600 ))','; fi
  printf '%s\n' '{"type":"rate_limit_event","rate_limit_info":{"status":"rejected",'"$resets"'"rateLimitType":"five_hour","overageStatus":"rejected","isUsingOverage":false}}'
  printf '%s\n' '{"type":"assistant","parent_tool_use_id":null,"error":"rate_limit","message":{"content":[{"type":"text","text":"You have hit your session limit"}]}}'
  printf '%s\n' '{"type":"result","subtype":"success","is_error":true,"result":"You have hit your session limit"}'
done"#;

const HOUR_MS: u64 = 60 * 60 * 1000;

/// A chat whose first turn a limit refused, and that goes on by itself if
/// `on`.
async fn limited(on: bool) -> (Bench, String) {
    let bench = Bench::new(like_claude(LIMITED));
    let id = bench.start(None).await;
    if on {
        let session = bench.chat.set_continue_at_reset(&id, true, now_ms());
        assert!(session.unwrap().continue_at_reset);
    }
    bench.chat.send(&id, "Build it").await.unwrap();
    until_refused(&bench, &id).await;
    (bench, id)
}

async fn until_refused(bench: &Bench, id: &str) -> LimitStop {
    let refused = |it: &ChatTranscript| it.session.limit_stop.is_some();
    let session = bench.until(id, refused).await.session;
    assert_eq!(session.status, ChatStatus::Failed);
    session.limit_stop.unwrap()
}

fn continues_at(bench: &Bench, id: &str) -> Option<u64> {
    bench.session(id).limit_stop?.continues_at_ms
}

fn switch(bench: &Bench, id: &str, on: bool) {
    bench.chat.set_continue_at_reset(id, on, now_ms()).unwrap();
}

/// How often the agent was told to go on.
fn told(bench: &Bench) -> usize {
    let told = std::fs::read_to_string(bench.dir("wt").join("told")).unwrap_or_default();
    told.matches(LIMIT_RESET_MESSAGE).count()
}

fn lift(bench: &Bench) {
    std::fs::write(bench.dir("wt").join("lifted"), "").unwrap();
}

#[tokio::test]
async fn a_chat_goes_on_after_a_limit_only_if_that_was_switched_on() {
    let (bench, id) = limited(false).await;
    let stop = bench.session(&id).limit_stop.unwrap();
    assert!(!bench.session(&id).continue_at_reset);
    let resets = stop.resets_at_ms.unwrap();
    assert!(resets > now_ms() && resets <= now_ms() + HOUR_MS);
    assert_eq!(stop.continues_at_ms, None);
    assert_eq!(bench.chat.continue_after_limits(resets + HOUR_MS), 0);

    // Switched on while the limit holds: for this one too, a moment after it.
    switch(&bench, &id, true);
    assert_eq!(continues_at(&bench, &id), Some(resets + AFTER_RESET_MS));
    // And off again: it waits no longer.
    switch(&bench, &id, false);
    assert_eq!(bench.session(&id).limit_stop, Some(stop));
    assert_eq!(bench.chat.continue_after_limits(resets + HOUR_MS), 0);
    assert_eq!(told(&bench), 0);

    // Switched on after the reset, nothing is sent: a person is there.
    let session = bench.chat.set_continue_at_reset(&id, true, resets);
    assert_eq!(session.unwrap().limit_stop, None);
}

#[tokio::test]
async fn it_goes_on_once_when_the_limit_has_reset_and_not_before() {
    let (bench, id) = limited(true).await;
    let at = continues_at(&bench, &id).unwrap();
    assert_eq!(bench.chat.continue_after_limits(at - 1), 0);
    // The clock was set back meanwhile: it waits for the time it was told.
    assert_eq!(bench.chat.continue_after_limits(1), 0);
    assert_eq!(continues_at(&bench, &id), Some(at));

    lift(&bench);
    assert_eq!(bench.chat.continue_after_limits(at), 1);
    assert_eq!(bench.chat.continue_after_limits(at), 0);
    let done = bench.until_done(&id).await;
    assert_eq!(bench.chat.continue_after_limits(at + HOUR_MS), 0);
    assert_eq!(told(&bench), 1);
    // The person sees what was sent for them, and it stays switched on.
    assert!(done.items.iter().any(
        |item| matches!(&item.body, ChatItemBody::User { text, .. } if text == LIMIT_RESET_MESSAGE)
    ));
    assert_eq!(done.session.limit_stop, None);
    assert!(done.session.continue_at_reset);
}

#[tokio::test]
async fn it_goes_on_in_the_mode_it_was_in_after_its_agent_was_put_to_sleep() {
    let (bench, id) = limited(true).await;
    bench.chat.set_mode(&id, ChatMode::Plan).unwrap();
    let at = continues_at(&bench, &id).unwrap();
    assert_eq!(bench.chat.put_idle_to_sleep(now_ms() + 24 * HOUR_MS), 1);
    bench.until(&id, |it| it.session.asleep).await;
    assert_eq!(continues_at(&bench, &id), Some(at));
    lift(&bench);
    assert_eq!(bench.chat.continue_after_limits(at), 1);
    let session = bench.until_done(&id).await.session;
    assert_eq!(told(&bench), 1);
    assert_eq!(session.mode, Some(ChatMode::Plan));
    assert_eq!(session.requested_model, None);
}

#[tokio::test]
async fn without_a_time_from_the_provider_it_does_not_wait() {
    let bench = Bench::new(like_claude(LIMITED));
    std::fs::write(bench.dir("wt").join("untold"), "").unwrap();
    let id = bench.start(None).await;
    switch(&bench, &id, true);
    bench.chat.send(&id, "Build it").await.unwrap();
    let stop = until_refused(&bench, &id).await;
    assert_eq!((stop.resets_at_ms, stop.continues_at_ms), (None, None));
    let years = now_ms() + 24 * 365 * HOUR_MS;
    assert_eq!(bench.chat.continue_after_limits(years), 0);
    // A time that has passed is no use either.
    let passed = Update::LimitReached {
        resets_at_ms: Some(1000),
    };
    bench.tell(&id, [passed]);
    let stop = bench.session(&id).limit_stop.unwrap();
    assert_eq!((stop.resets_at_ms, stop.continues_at_ms), (None, None));
}

#[tokio::test]
async fn a_restart_keeps_the_wait_and_never_sends_twice() {
    let (bench, id) = limited(true).await;
    let at = continues_at(&bench, &id).unwrap();
    bench.chat.shutdown();
    // Too late for this daemon: the next one does it.
    assert_eq!(bench.chat.continue_after_limits(at), 0);

    let next = bench.restarted(Some(like_claude(LIMITED)));
    let session = next.session(&id);
    assert!(session.continue_at_reset && session.asleep);
    assert_eq!(continues_at(&next, &id), Some(at));
    lift(&next);
    assert_eq!(next.chat.continue_after_limits(at), 1);
    // Already on disk: the wait is over.
    let saved = next.saved(&id);
    assert_eq!(saved["session"].get("limit_stop"), None);
    assert_eq!(saved["limit_tries"], 1);
    next.until_done(&id).await;
    next.chat.shutdown();

    let last = next.restarted(Some(like_claude(LIMITED)));
    assert_eq!(last.chat.continue_after_limits(at + HOUR_MS), 0);
    assert_eq!(told(&last), 1);
}

#[tokio::test]
async fn it_sends_nothing_when_it_cannot_write_down_that_it_does() {
    let (bench, id) = limited(true).await;
    let at = continues_at(&bench, &id).unwrap();
    bench.chat.flush();
    let (dir, aside) = (bench.chats_dir(), bench.dir("aside").join("chats"));
    std::fs::rename(&dir, &aside).unwrap();
    std::fs::write(&dir, "in the way").unwrap();
    assert_eq!(bench.chat.continue_after_limits(at), 0);
    assert_eq!(continues_at(&bench, &id), Some(at));
    // It is tried again.
    std::fs::remove_file(&dir).unwrap();
    std::fs::rename(&aside, &dir).unwrap();
    lift(&bench);
    assert_eq!(bench.chat.continue_after_limits(at), 1);
    bench.until_done(&id).await;
    assert_eq!(told(&bench), 1);
}

#[tokio::test]
async fn whatever_a_person_does_with_the_chat_ends_the_wait() {
    let (bench, id) = limited(true).await;
    let late = continues_at(&bench, &id).unwrap() + HOUR_MS;
    // Presses Escape, though nothing runs.
    bench.chat.interrupt(&id).unwrap();
    assert_eq!(continues_at(&bench, &id), None);
    assert_eq!(bench.chat.continue_after_limits(late), 0);
    // Stops the agent.
    switch(&bench, &id, true);
    assert!(continues_at(&bench, &id).is_some());
    bench.chat.stop(&id).await.unwrap();
    assert_eq!(continues_at(&bench, &id), None);
    assert_eq!(bench.chat.continue_after_limits(late), 0);
    // Writes to it.
    lift(&bench);
    switch(&bench, &id, true);
    bench.chat.send(&id, "Never mind").await.unwrap();
    assert_eq!(bench.session(&id).limit_stop, None);
    bench.until_done(&id).await;
    assert_eq!(bench.chat.continue_after_limits(late), 0);
    // Removes it.
    bench.chat.remove(&id).await.unwrap();
    assert_eq!(bench.chat.continue_after_limits(late), 0);
    assert_eq!(told(&bench), 0);
}

#[tokio::test]
async fn a_request_that_waits_for_a_person_holds_it_back() {
    let (bench, id) = limited(true).await;
    let at = continues_at(&bench, &id).unwrap();
    let request_id = || "r1".to_string();
    let asks = Update::Permission {
        request_id: request_id(),
        call: ToolCall {
            tool: "Bash".into(),
            kind: ToolKind::Command,
            target: Some("make".into()),
            description: None,
            summary: None,
        },
        description: None,
        detail: None,
        suggestions: Vec::new(),
    };
    bench.tell(&id, [asks]);
    assert_eq!(bench.chat.continue_after_limits(at), 0);
    assert_eq!(bench.session(&id).pending.len(), 1);
    assert_eq!(told(&bench), 0);
    let withdrawn = Update::PermissionCancelled {
        request_id: request_id(),
    };
    bench.tell(&id, [withdrawn]);
    assert_eq!(bench.chat.continue_after_limits(at), 1);
}

#[tokio::test]
async fn it_gives_up_after_a_few_limits_until_a_person_writes() {
    let (bench, id) = limited(true).await;
    for tries in 1..=MAX_TRIES {
        let at = continues_at(&bench, &id).unwrap();
        assert_eq!(bench.chat.continue_after_limits(at), 1);
        until_refused(&bench, &id).await;
        assert_eq!(told(&bench), tries as usize);
    }
    assert_eq!(continues_at(&bench, &id), None);
    assert!(bench.transcript(&id).items.iter().any(|item| matches!(
        &item.body,
        ChatItemBody::Notice { text, .. } if text.contains("until you write to it")
    )));
    bench.chat.send(&id, "Go on").await.unwrap();
    until_refused(&bench, &id).await;
    assert!(continues_at(&bench, &id).is_some());
}

#[tokio::test]
async fn that_a_limit_stopped_it_is_known_until_a_person_writes() {
    let (bench, id) = limited(true).await;
    let stops = |bench: &Bench| bench.session(&id).limit_stops;
    assert_eq!(stops(&bench), 1);
    let at = continues_at(&bench, &id).unwrap();
    assert_eq!(bench.chat.continue_after_limits(at), 1);
    until_refused(&bench, &id).await;
    assert_eq!(stops(&bench), 2);
    // It went well by itself: nobody has written, and no try is given back.
    lift(&bench);
    let at = continues_at(&bench, &id).unwrap();
    assert_eq!(bench.chat.continue_after_limits(at), 1);
    let session = bench.until_done(&id).await.session;
    assert_eq!((session.limit_stop, session.limit_stops), (None, 2));
    bench.chat.shutdown();
    let next = bench.restarted(Some(like_claude(LIMITED)));
    assert_eq!(stops(&next), 2);
    assert_eq!(next.saved(&id)["limit_tries"], 2);
    next.chat.send(&id, "Go on").await.unwrap();
    assert_eq!(stops(&next), 0);
    next.until_done(&id).await;
    next.chat.flush();
    assert_eq!(next.saved(&id)["limit_tries"], 0);
}

#[tokio::test]
async fn a_time_told_after_stop_does_not_start_a_wait() {
    let bench = Bench::new(like_claude(LIMITED));
    std::fs::write(bench.dir("wt").join("untold"), "").unwrap();
    let id = bench.start(None).await;
    switch(&bench, &id, true);
    bench.chat.send(&id, "Build it").await.unwrap();
    until_refused(&bench, &id).await;
    let resets = now_ms() + HOUR_MS;
    let told_late = || Update::LimitReached {
        resets_at_ms: Some(resets),
    };
    bench.chat.interrupt(&id).unwrap();
    bench.tell(&id, [told_late()]);
    let session = bench.session(&id);
    let stop = session.limit_stop.unwrap();
    assert_eq!(
        (stop.resets_at_ms, stop.continues_at_ms),
        (Some(resets), None)
    );
    assert_eq!(session.limit_stops, 1, "one limit, told in two steps");
    assert_eq!(bench.chat.continue_after_limits(resets + HOUR_MS), 0);
    // A person can still ask for it.
    switch(&bench, &id, true);
    assert_eq!(continues_at(&bench, &id), Some(resets + AFTER_RESET_MS));

    // Without a Stop such a time does start one, and so does the next limit.
    bench.chat.interrupt(&id).unwrap();
    bench.chat.send(&id, "Again").await.unwrap();
    bench.until(&id, |it| it.session.limit_stops == 1).await;
    bench.tell(&id, [told_late()]);
    assert_eq!(continues_at(&bench, &id), Some(resets + AFTER_RESET_MS));
}

#[tokio::test]
async fn long_after_the_reset_it_says_so_and_sends_nothing() {
    let (bench, id) = limited(true).await;
    let at = continues_at(&bench, &id).unwrap();
    assert_eq!(bench.chat.continue_after_limits(at + MAX_LATE_MS + 1), 0);
    let transcript = bench.transcript(&id);
    assert_eq!(transcript.session.limit_stop, None);
    assert!(matches!(
        &transcript.items.last().unwrap().body,
        ChatItemBody::Notice { text, .. } if text.contains("did not go on by itself")
    ));
    assert_eq!(told(&bench), 0);
}

#[tokio::test]
async fn a_computer_that_slept_through_the_reset_goes_on_when_it_wakes() {
    let (bench, id) = limited(true).await;
    let at = continues_at(&bench, &id).unwrap();
    lift(&bench);
    assert_eq!(bench.chat.continue_after_limits(at + 8 * HOUR_MS), 1);
    bench.until_done(&id).await;
    assert_eq!(told(&bench), 1);
}

#[tokio::test]
async fn a_chat_that_waits_is_not_deleted_as_unused() {
    let (bench, id) = limited(true).await;
    bench.chat.put_idle_to_sleep(now_ms() + 24 * HOUR_MS);
    bench.until(&id, |it| it.session.asleep).await;
    let later = now_ms() + 400 * 24 * HOUR_MS;
    assert!(bench.chat.cleanup(1, later).unused.is_empty());
    switch(&bench, &id, false);
    assert_eq!(bench.chat.cleanup(1, later).unused, [id]);
}

#[tokio::test]
async fn nobody_has_to_ask_for_it() {
    let (bench, id) = limited(true).await;
    lift(&bench);
    {
        let entry = bench.chat.entry(&id).unwrap();
        let mut state = entry.state.lock().unwrap();
        let stop = state.session.limit_stop.as_mut().unwrap();
        stop.continues_at_ms = Some(now_ms());
    }
    // Has the service look at once, and every few seconds from then on.
    let often = ChatSettingsPatch {
        sleep_after_secs: Some(10),
        ..ChatSettingsPatch::default()
    };
    bench.chat.update_settings(often).unwrap();
    bench.until_done(&id).await;
    assert_eq!(told(&bench), 1);
}

/// What the codec makes of `lines`, less what is not about a limit.
fn reached(lines: &[&serde_json::Value]) -> Vec<Option<u64>> {
    let mut codec = claude::ClaudeAdapter.codec(Path::new("/w"));
    lines
        .iter()
        .flat_map(|line| codec.decode(&line.to_string()))
        .filter_map(|update| match update {
            Update::LimitReached { resets_at_ms } => Some(resets_at_ms),
            _ => None,
        })
        .collect()
}

#[test]
fn the_time_is_that_of_the_limit_that_refused_the_turn() {
    use serde_json::{json, Value};
    let info = |info: Value| json!({ "type": "rate_limit_event", "rate_limit_info": info });
    let refused = &info(json!({
        "status": "rejected", "resetsAt": 1798740000,
        "rateLimitType": "seven_day_overage_included",
        "unifiedWindows": {
            "five_hour": { "utilization": 0.2, "resetsAt": 1798700000, "status": "allowed" },
            "seven_day_overage_included":
                { "utilization": 1, "resetsAt": 1798740000, "status": "rejected" } } }));
    let says = |parent: Value| {
        json!({ "type": "assistant", "parent_tool_use_id": parent, "error": "rate_limit",
                "message": { "content": [{ "type": "text", "text": "You've hit your limit" }] } })
    };
    let ends = |is_error: bool| json!({ "type": "result", "subtype": "success", "is_error": is_error, "result": "x" });
    let (limit, of_subagent) = (&says(json!(null)), &says(json!("a1")));
    let (failed, went_well) = (&ends(true), &ends(false));
    let time = Some(1798740000000);

    assert_eq!(reached(&[refused, limit, failed]), [time]);
    // The CLI need not say it again for the next turn, or says it afterwards.
    assert_eq!(
        reached(&[refused, limit, failed, limit, failed]),
        [time, time]
    );
    assert_eq!(reached(&[limit, failed, refused]), [None, time]);
    // Another failure, a sub-agent's limit, and a turn that went well.
    assert!(reached(&[refused, failed]).is_empty());
    assert!(reached(&[refused, of_subagent, failed]).is_empty());
    assert!(reached(&[refused, limit, went_well]).is_empty());
    // Too many requests, though no limit of the account: no time.
    let allowed = &info(json!({ "status": "allowed", "resetsAt": 1798740000 }));
    assert_eq!(reached(&[refused, allowed, limit, failed]), [None]);
    // Only paying helps.
    let credits = &info(json!({ "status": "rejected", "resetsAt": 1798740000,
                                "errorCode": "credits_required" }));
    assert_eq!(reached(&[credits, limit, failed]), [None]);
}
