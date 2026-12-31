//! What `agy usage --json` says of the account's limits (1.6.7): groups of
//! models, each with a limit for five hours and one for the week.

use serde_json::Value;
use workspace_protocol::agents::RateLimit;

const MAX_LIMITS: usize = 8;
const MAX_NAME_CHARS: usize = 40;
/// How much of a limit is used, from which on the chat warns. agy has no word
/// of its own for "nearly".
const WARNS_FROM: f64 = 0.8;

/// The limits that `model` counts against, named as Claude Code's are. None
/// for a model that is not known: it is not said which group it is in.
pub(super) fn limits(output: &[u8], model: Option<&str>) -> Vec<RateLimit> {
    let (Some(model), Ok(answer)) = (model, serde_json::from_slice::<Value>(output)) else {
        return Vec::new();
    };
    let gemini = |id: &str| id.starts_with("gemini-");
    let groups = answer["command"]["data"]["groups"].as_array();
    let buckets = groups
        .into_iter()
        .flatten()
        .filter_map(|group| group["buckets"].as_array())
        .flatten()
        .filter(|bucket| {
            let id = bucket["id"].as_str();
            id.is_some_and(|id| gemini(id) == gemini(model))
        });
    buckets.filter_map(limit).take(MAX_LIMITS).collect()
}

fn limit(bucket: &Value) -> Option<RateLimit> {
    let left = bucket["remaining_fraction"].as_f64()?;
    let used = (1.0 - left).clamp(0.0, 1.0);
    let status = if left <= 0.0 {
        "rejected"
    } else if used >= WARNS_FROM {
        "allowed_warning"
    } else {
        "allowed"
    };
    Some(RateLimit {
        window: match bucket["window"].as_str()? {
            "5h" => "five_hour".into(),
            "weekly" => "seven_day".into(),
            other => other.chars().take(MAX_NAME_CHARS).collect(),
        },
        utilization: Some(used),
        resets_at_ms: bucket["reset_time"].as_str().and_then(utc_ms),
        status: status.into(),
    })
}

/// `2026-12-31T17:20:00Z` as milliseconds since the Unix epoch. `None` for
/// any other form.
fn utc_ms(time: &str) -> Option<u64> {
    let (date, clock) = time.strip_suffix('Z')?.split_once('T')?;
    let numbers = |text: &str, by: char| -> Option<[u64; 3]> {
        let parts: Option<Vec<u64>> = text.split(by).map(|part| part.parse().ok()).collect();
        parts?.try_into().ok()
    };
    let [year, month, day] = numbers(date, '-')?;
    let [hour, minute, second] = numbers(clock.split('.').next()?, ':')?;
    let fits = (1970..=9999).contains(&year) && (1..=12).contains(&month);
    if !fits || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    // Years that begin in March, so that a leap day is the last of one.
    let (year, month) = if month > 2 {
        (year, month - 3)
    } else {
        (year - 1, month + 9)
    };
    let days = year * 365 + year / 4 - year / 100 + year / 400 + (month * 153 + 2) / 5 + day - 1;
    // From 1 March of the year 0 to 1 January 1970.
    let days = days.checked_sub(719_468)?;
    Some((((days * 24 + hour) * 60 + minute) * 60 + second) * 1000)
}

/// In the form agy 1.6.7 printed it, with made-up numbers.
#[cfg(test)]
pub(super) const USAGE: &str = r#"{
  "conversation_id": "", "status": "SUCCESS", "response": "text", "num_turns": 0,
  "command": { "name": "usage", "data": { "description": "d", "groups": [
    { "name": "Gemini Models", "description": "d", "buckets": [
      { "id": "gemini-weekly", "name": "Weekly Limit Remaining", "description": "d",
        "window": "weekly", "remaining_fraction": 0.75, "reset_time": "2027-01-03T09:30:00Z" },
      { "id": "gemini-5h", "name": "Five Hour Limit Remaining", "description": "d",
        "window": "5h", "remaining_fraction": 0.125, "reset_time": "2026-12-31T17:20:00Z" }] },
    { "name": "Claude and GPT models", "description": "d", "buckets": [
      { "id": "3p-weekly", "name": "n", "window": "weekly", "remaining_fraction": 0.0 },
      { "id": "3p-5h", "name": "n", "window": "5h", "remaining_fraction": 1.0 }] }
  ] } } }"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_limits_are_those_of_the_models_group() {
        let limit = |window: &str, used, resets_at_ms, status: &str| RateLimit {
            window: window.into(),
            utilization: Some(used),
            resets_at_ms,
            status: status.into(),
        };
        let of = |model| limits(USAGE.as_bytes(), model);
        assert_eq!(
            of(Some("gemini-low")),
            [
                limit("seven_day", 0.25, Some(1_798_968_600_000), "allowed"),
                limit(
                    "five_hour",
                    0.875,
                    Some(1_798_737_600_000),
                    "allowed_warning"
                ),
            ]
        );
        assert_eq!(
            of(Some("claude-low")),
            [
                limit("seven_day", 1.0, None, "rejected"),
                limit("five_hour", 0.0, None, "allowed"),
            ]
        );
        assert!(of(None).is_empty());
        assert!(limits(b"Sign in to see your usage", Some("gemini-low")).is_empty());
    }

    #[test]
    fn a_time_is_read_in_one_form_only() {
        assert_eq!(utc_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(utc_ms("2000-02-29T12:00:01.5Z"), Some(951_825_601_000));
        for other in [
            "",
            "2026-12-31",
            "2026-13-01T00:00:00Z",
            "2026-12-31T17:20:00+01:00",
        ] {
            assert_eq!(utc_ms(other), None, "{other}");
        }
    }
}
