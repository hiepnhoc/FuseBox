//! The headers that tell a key what is left of its limits, name by name.

use chrono::Duration;

use super::*;

fn window(unit: Unit, every: &str, limit: f64, used: f64, resets_in: Option<i64>, now: DateTime<Utc>) -> Window {
    Window {
        unit,
        every: every.parse().unwrap(),
        models: Vec::new(),
        limit,
        used,
        percent: (used * 100.0 / limit) as u32,
        reached: used >= limit,
        warn: None,
        boost: 0.0,
        resets_at: resets_in.map(|seconds| now + Duration::seconds(seconds)),
        unpriced: 0,
        default: false,
    }
}

fn four(now: DateTime<Utc>) -> Vec<Window> {
    vec![
        window(Unit::Usd, "5h", 2.0, 1.31, Some(3600), now),
        window(Unit::Tokens, "day", 1000.0, 250.0, Some(360), now),
        Window { warn: Some(95), ..window(Unit::Requests, "week", 500.0, 499.0, Some(90_000), now) },
        window(Unit::Requests, "1h", 100.0, 10.0, Some(61), now),
    ]
}

fn value<'a>(pairs: &'a [(String, String)], name: &str) -> Option<&'a str> {
    pairs.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
}

#[test]
fn an_openai_client_reads_its_fullest_limits_in_openais_own_headers() {
    let now = Utc::now();
    let ts = now.timestamp();
    let pairs = limit_pairs(Format::Chat, &four(now), now, false);
    assert_eq!(
        value(&pairs, "x-hibox-quota").unwrap(),
        format!(
            "usd;w=5h;limit=2.00;used=1.31;reset={}, tokens;w=day;limit=1000;used=250;reset={}, \
             requests;w=week;limit=500;used=499;reset={}, requests;w=1h;limit=100;used=10;reset={}",
            ts + 3600,
            ts + 360,
            ts + 90_000,
            ts + 61
        )
    );
    assert_eq!(value(&pairs, "x-ratelimit-limit-tokens"), Some("1000"));
    assert_eq!(value(&pairs, "x-ratelimit-remaining-tokens"), Some("750"));
    assert_eq!(value(&pairs, "x-ratelimit-reset-tokens"), Some("6m0s"));
    // Of two limits on requests, the one nearer its end is the one to plan with.
    assert_eq!(value(&pairs, "x-ratelimit-limit-requests"), Some("500"));
    assert_eq!(value(&pairs, "x-ratelimit-remaining-requests"), Some("1"));
    assert_eq!(value(&pairs, "x-ratelimit-reset-requests"), Some("25h0m0s"));
    assert!(pairs.iter().all(|(name, _)| !name.starts_with("anthropic-")), "{pairs:?}");
    assert_eq!(limit_pairs(Format::Responses, &four(now), now, false), pairs);
}

#[test]
fn claude_code_reads_them_as_its_session_and_weekly_limits() {
    let now = Utc::now();
    let ts = now.timestamp();
    let pairs = limit_pairs(Format::Claude, &four(now), now, true);
    assert_eq!(value(&pairs, "anthropic-ratelimit-requests-limit"), Some("500"));
    assert_eq!(value(&pairs, "anthropic-ratelimit-requests-remaining"), Some("1"));
    let reset = value(&pairs, "anthropic-ratelimit-requests-reset").unwrap();
    assert_eq!(DateTime::parse_from_rfc3339(reset).unwrap().timestamp(), ts + 90_000, "{reset}");
    assert!(reset.ends_with('Z'), "{reset}");
    assert_eq!(value(&pairs, "anthropic-ratelimit-tokens-remaining"), Some("750"));
    // A day or less: the fullest is the $2 in 5 hours. Longer: the 500 requests a week.
    assert_eq!(value(&pairs, "anthropic-ratelimit-unified-5h-utilization"), Some("0.6550"));
    assert_eq!(value(&pairs, "anthropic-ratelimit-unified-5h-reset"), Some((ts + 3600).to_string().as_str()));
    assert_eq!(value(&pairs, "anthropic-ratelimit-unified-5h-status"), Some("allowed"));
    assert_eq!(value(&pairs, "anthropic-ratelimit-unified-7d-utilization"), Some("0.9980"));
    assert_eq!(value(&pairs, "anthropic-ratelimit-unified-7d-status"), Some("allowed_warning"));
    assert_eq!(value(&pairs, "anthropic-ratelimit-unified-status"), Some("allowed_warning"));
    assert_eq!(value(&pairs, "anthropic-ratelimit-unified-representative-claim"), Some("seven_day"));
    assert_eq!(value(&pairs, "anthropic-ratelimit-unified-reset"), Some((ts + 90_000).to_string().as_str()));
    assert!(pairs.iter().all(|(name, _)| !name.starts_with("x-ratelimit-")), "{pairs:?}");

    // An answer that names a spent limit itself keeps the say on these.
    let plain = limit_pairs(Format::Claude, &four(now), now, false);
    assert!(plain.iter().all(|(name, _)| !name.contains("-unified-")), "{plain:?}");
    assert_eq!(value(&plain, "anthropic-ratelimit-requests-limit"), Some("500"));
    // Gemini's clients have no such headers; HiBox's own is still there.
    let gemini = limit_pairs(Format::Gemini, &four(now), now, false);
    assert_eq!(gemini.len(), 1);
    assert_eq!(gemini[0].0, "x-hibox-quota");
}

#[test]
fn a_limit_that_was_given_an_answer_is_never_told_as_rejected() {
    let now = Utc::now();
    let spent = [window(Unit::Requests, "day", 3.0, 3.0, Some(600), now)];
    let pairs = limit_pairs(Format::Claude, &spent, now, true);
    assert_eq!(value(&pairs, "anthropic-ratelimit-unified-status"), Some("allowed_warning"));
    assert_eq!(value(&pairs, "anthropic-ratelimit-unified-5h-utilization"), Some("1.0000"));
    assert_eq!(value(&pairs, "anthropic-ratelimit-requests-remaining"), Some("0"));
    assert!(value(&pairs, "anthropic-ratelimit-unified-7d-status").is_none(), "no limit longer than a day");
}

#[test]
fn an_unused_limit_has_no_reset_to_tell() {
    let now = Utc::now();
    let fresh = [window(Unit::Tokens, "5h", 1000.0, 0.0, None, now)];
    let pairs = limit_pairs(Format::Chat, &fresh, now, false);
    assert_eq!(value(&pairs, "x-hibox-quota"), Some("tokens;w=5h;limit=1000;used=0"));
    assert_eq!(value(&pairs, "x-ratelimit-remaining-tokens"), Some("1000"));
    assert!(value(&pairs, "x-ratelimit-reset-tokens").is_none());
    // Claude Code keeps a limit only with a reset: the limit's length from now.
    let pairs = limit_pairs(Format::Claude, &fresh, now, true);
    assert_eq!(
        value(&pairs, "anthropic-ratelimit-unified-5h-reset"),
        Some((now.timestamp() + 5 * 3600).to_string().as_str())
    );
    assert!(limit_pairs(Format::Chat, &[], now, false).is_empty());
}

#[test]
fn waits_are_written_as_openai_writes_them() {
    for (seconds, text) in [(0, "0s"), (1, "1s"), (59, "59s"), (360, "6m0s"), (3723, "1h2m3s"), (90_000, "25h0m0s")] {
        assert_eq!(go_duration(seconds), text);
    }
}

#[test]
fn a_spent_limit_goes_by_the_name_claude_code_has_for_its_length() {
    let soon = crate::policy::limits::claude_rejected(Utc::now() + Duration::hours(3));
    assert_eq!(soon[0], ("anthropic-ratelimit-unified-status", "rejected".to_string()));
    assert_eq!(soon[1].1, "five_hour");
    let later = Utc::now() + Duration::days(3);
    let far = crate::policy::limits::claude_rejected(later);
    assert_eq!(far[1].1, "seven_day");
    assert_eq!(far[2], ("anthropic-ratelimit-unified-reset", later.timestamp().to_string()));
}

#[test]
fn a_models_price_is_the_one_the_usage_pages_count_with() {
    let catalogue = crate::usage::pricing::Catalogue::load(None).unwrap();
    let rate = catalogue.rate_now("openai", "gpt-5.4-mini").expect("a model the built-in price list has");
    assert!(rate.input_nanos_per_token > 0 && rate.output_nanos_per_token > rate.input_nanos_per_token);
    assert!(catalogue.rate_now("openai", "no-such-model").is_none());
    assert!(catalogue.rate_now("no-such-provider", "gpt-5.4-mini").is_none());
}
