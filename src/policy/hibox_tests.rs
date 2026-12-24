//! HiBox's client-limit rules: budgets that survive a gap in the accounting, days that
//! turn in a configured zone, and a spent budget told apart from a rate limit.

use chrono::{DateTime, Duration as Span, LocalResult, NaiveDate, Utc};

use super::*;
use crate::config::{ClientLimits, Config};
use crate::ir::Format;

fn client(id: &str) -> NamedClient {
    NamedClient { id: id.into(), label: id.into(), key: format!("fbx_{id}"), ..Default::default() }
}

fn ms(at: &str) -> i64 {
    DateTime::parse_from_rfc3339(at).unwrap().timestamp_millis()
}

fn day(y: i32, m: u32, d: u32) -> NaiveDate {
    NaiveDate::from_ymd_opt(y, m, d).unwrap()
}

fn lenient() -> ClientLimits {
    ClientLimits::default()
}

#[test]
fn a_request_without_a_price_or_a_count_closes_only_a_strict_budget() {
    let usd = NamedClient { usd_per_month: Some(100.0), ..client("alice") };
    let tokens = NamedClient { tokens_per_day: Some(1000), ..client("alice") };
    let clients = Clients::default();
    clients.seed_client_for_test("alice", 10, 1_000_000_000, 2, 3);

    // As upstream has it, and as `strict: true` keeps it.
    clients.configure(&ClientLimits { strict: true, ..Default::default() });
    assert_eq!(clients.admit(&usd, &HeaderMap::new(), true).unwrap_err().status, 503);
    assert_eq!(clients.admit(&tokens, &HeaderMap::new(), true).unwrap_err().status, 503);
    assert!(matches!(clients.monthly_usage(&usd, 100.0), Err(MonthlyUsageError::Accounting(d)) if d.status == 503));

    // HiBox's default: the key stays open, and its own page still answers.
    clients.configure(&lenient());
    assert_eq!(clients.admit(&usd, &HeaderMap::new(), true), Ok(()));
    assert_eq!(clients.admit(&tokens, &HeaderMap::new(), true), Ok(()));
    let usage = clients.monthly_usage(&usd, 100.0).unwrap();
    assert!(!usage.reached);
    assert_eq!(usage.usage_periods[0].current_usage_amount.amount, "1.00");
    // The gaps are still counted, for the dashboard to show.
    assert_eq!(clients.usage("alice").unpriced_month, 3);
    assert_eq!(clients.usage("alice").unknown_tokens_today, 2);

    // What is known still counts against the limit.
    clients.seed_client_for_test("alice", 1000, 100_000_000_000, 2, 3);
    assert_eq!(clients.admit(&usd, &HeaderMap::new(), true).unwrap_err().status, 429);
    assert_eq!(clients.admit(&tokens, &HeaderMap::new(), true).unwrap_err().status, 429);
    assert!(clients.monthly_usage(&usd, 100.0).unwrap().reached);
}

#[tokio::test]
async fn an_app_reads_the_rule_from_its_config_and_defaults_to_an_open_key() {
    let app = |text: &str| {
        let mut cfg = Config::parse(text).unwrap();
        cfg.auth_dir = "/nonexistent".into();
        crate::state::App::new(cfg, "/nonexistent/config.yaml".into())
    };
    let usd = NamedClient { usd_per_month: Some(100.0), ..client("alice") };
    let open = app("named-clients:\n  - id: alice\n    label: Alice\n    key: fbx_alice\n    usd-per-month: 100\n");
    open.clients.seed_client_for_test("alice", 0, 0, 0, 1);
    assert_eq!(open.clients.admit(&usd, &HeaderMap::new(), true), Ok(()));
    let strict = app("client-limits:\n  strict: true\n");
    strict.clients.seed_client_for_test("alice", 0, 0, 0, 1);
    assert_eq!(strict.clients.admit(&usd, &HeaderMap::new(), true).unwrap_err().status, 503);
}

#[test]
fn a_spent_budget_names_its_reset_and_is_not_a_rate_limit() {
    let clients = Clients::default();
    clients.configure(&ClientLimits { timezone: Some("Asia/Ho_Chi_Minh".into()), strict: false, ..Default::default() });
    let zone = Clock(Some(Zone::parse("Asia/Ho_Chi_Minh").unwrap()));
    let today = zone.today();
    let now = Utc::now();

    clients.seed_client_for_test("alice", 1000, 0, 0, 0);
    let tokens = NamedClient { tokens_per_day: Some(1000), ..client("alice") };
    let spent = clients.admit(&tokens, &HeaderMap::new(), true).unwrap_err();
    assert_eq!((spent.status, spent.retry_after), (429, None), "{spent:?}");
    let tomorrow = today.succ_opt().unwrap();
    assert_eq!(
        spent.message,
        format!("this key used its 1000 tokens for today; it resets at midnight ({tomorrow} 00:00, Asia/Ho_Chi_Minh)")
    );
    let at = spent.resets_at.unwrap();
    assert_eq!(at.timestamp_millis(), ms(&format!("{tomorrow}T00:00:00+07:00")));
    assert!(at > now && at <= now + Span::hours(24) + Span::seconds(5), "{at}");

    clients.seed_client_for_test("alice", 0, 5_000_000_000, 0, 0);
    let usd = NamedClient { usd_per_month: Some(5.0), ..client("alice") };
    let spent = clients.admit(&usd, &HeaderMap::new(), true).unwrap_err();
    assert_eq!((spent.status, spent.retry_after), (429, None), "{spent:?}");
    let next = next_month_first(today.with_day(1).unwrap()).unwrap();
    assert_eq!(
        spent.message,
        format!("this key reached its $5 estimated budget for this month; it resets on {next} (Asia/Ho_Chi_Minh)")
    );
    assert_eq!(spent.resets_at.unwrap().timestamp_millis(), ms(&format!("{next}T00:00:00+07:00")));

    // Too fast is a wait of at most a minute, and nothing resets.
    let fast = NamedClient { requests_per_minute: Some(1), ..client("bob") };
    assert_eq!(clients.admit(&fast, &HeaderMap::new(), true), Ok(()));
    let limited = clients.admit(&fast, &HeaderMap::new(), true).unwrap_err();
    assert_eq!((limited.status, limited.resets_at), (429, None));
    assert!(limited.retry_after.is_some_and(|wait| (1..=60).contains(&wait)), "{limited:?}");
}

#[test]
fn a_spent_budget_reads_in_each_dialect() {
    let at = Utc::now() + Span::hours(3);
    for format in [Format::Chat, Format::Responses] {
        let body = budget_body(format, "spent", at);
        assert_eq!(body["error"]["type"], "usage_limit_reached");
        assert_eq!(body["error"]["code"], "usage_limit_reached");
        assert_eq!(body["error"]["message"], "spent");
        assert_eq!(body["error"]["resets_at"], at.timestamp());
        let wait = body["error"]["resets_in_seconds"].as_i64().unwrap();
        assert!((3 * 3600 - 5..=3 * 3600).contains(&wait), "{wait}");
    }
    let claude = budget_body(Format::Claude, "spent", at);
    assert_eq!(claude["type"], "error");
    assert_eq!(claude["error"]["type"], "rate_limit_error");
    assert_eq!(claude["error"]["message"], "spent");
    let gemini = budget_body(Format::Gemini, "spent", at);
    assert_eq!(gemini["error"]["code"], 429);
    assert_eq!(gemini["error"]["status"], "RESOURCE_EXHAUSTED");
    // A reset already past is no negative wait.
    assert_eq!(budget_body(Format::Chat, "spent", Utc::now() - Span::hours(1))["error"]["resets_in_seconds"], 0);
}

#[test]
fn days_and_months_start_in_the_configured_zone() {
    let saigon = Clock(Some(Zone::parse("Asia/Ho_Chi_Minh").unwrap()));
    assert_eq!(saigon.day_start_ms(day(2026, 12, 25)), Some(ms("2026-12-25T00:00:00+07:00")));
    assert_eq!(
        saigon.month_bounds(day(2026, 12, 15)),
        Some((ms("2026-12-01T00:00:00+07:00") / 1000, ms("2027-01-01T00:00:00+07:00") / 1000))
    );
    assert_eq!(saigon.name(), "Asia/Ho_Chi_Minh");
    assert_eq!(Clock(None).name(), "server time");

    // A zone with summer time: March has an hour less, October an hour more.
    let amsterdam = Clock(Some(Zone::parse("Europe/Amsterdam").unwrap()));
    let (start, end) = amsterdam.month_bounds(day(2026, 3, 15)).unwrap();
    assert_eq!(end - start, 31 * 86_400 - 3_600);
    let (start, end) = amsterdam.month_bounds(day(2026, 10, 15)).unwrap();
    assert_eq!(end - start, 31 * 86_400 + 3_600);

    // Fourteen hours ahead of UTC and twelve behind are never on the same date.
    let first = Clock(Some(Zone::parse("Pacific/Kiritimati").unwrap()));
    let last = Clock(Some(Zone::parse("Etc/GMT+12").unwrap()));
    assert!(first.today() > last.today());
    let moment = first.moment();
    assert_eq!(Some(moment.day_ms), first.day_start_ms(moment.today));
    assert_eq!(Some(moment.month_ms), first.day_start_ms(moment.today.with_day(1).unwrap()));
    assert!(moment.month_ms <= moment.day_ms && moment.day_ms <= Utc::now().timestamp_millis());
}

#[test]
fn a_wall_clock_time_resolves_through_gaps_and_folds() {
    let amsterdam = Zone::parse("Europe/Amsterdam").unwrap();
    let at = |d: NaiveDate, h, m| amsterdam.instant(d.and_hms_opt(h, m, 0).unwrap());
    assert_eq!(at(day(2026, 6, 1), 12, 0), LocalResult::Single(ms("2026-06-01T12:00:00+02:00")));
    assert_eq!(at(day(2026, 1, 1), 0, 0), amsterdam.midnight(day(2026, 1, 1)));
    // 29 March 2026: 02:00 to 03:00 does not exist. 25 October: it happens twice.
    assert_eq!(at(day(2026, 3, 29), 2, 30), LocalResult::None);
    assert_eq!(
        at(day(2026, 10, 25), 2, 30),
        LocalResult::Ambiguous(ms("2026-10-25T02:30:00+02:00"), ms("2026-10-25T02:30:00+01:00"))
    );
}

#[test]
fn a_new_zone_waits_for_totals_counted_from_its_own_midnight() {
    let clients = Clients::default();
    clients.seed_client_for_test("alice", 10, 0, 0, 0);
    assert_eq!(clients.usage("alice").accounting, AccountingState::Ready);
    // The same rules again change nothing.
    clients.configure(&lenient());
    assert_eq!(clients.usage("alice").accounting, AccountingState::Ready);
    clients.configure(&ClientLimits {
        timezone: Some("Pacific/Kiritimati".into()),
        strict: false,
        ..Default::default()
    });
    assert_eq!(clients.usage("alice").accounting, AccountingState::Refreshing);
    assert_eq!(clients.today(), Clock(Some(Zone::parse("Pacific/Kiritimati").unwrap())).today());
    // A key's last day ends in that zone too.
    let expired = NamedClient { expires: clients.today().pred_opt(), ..client("old") };
    assert_eq!(clients.admit(&expired, &HeaderMap::new(), true).unwrap_err().status, 401);
    let last_day = NamedClient { expires: Some(clients.today()), ..client("new") };
    assert_eq!(clients.admit(&last_day, &HeaderMap::new(), true), Ok(()));
}

#[test]
fn the_config_takes_the_rules_and_refuses_a_zone_it_does_not_know() {
    let cfg = Config::parse("client-limits:\n  timezone: Asia/Ho_Chi_Minh\n  strict: true\nallow-query-key: false\n")
        .unwrap();
    assert_eq!(
        cfg.client_limits,
        ClientLimits { timezone: Some("Asia/Ho_Chi_Minh".into()), strict: true, ..Default::default() }
    );
    assert!(!cfg.allow_query_key);
    let plain = Config::parse("port: 8317\n").unwrap();
    assert_eq!(plain.client_limits, ClientLimits::default());
    assert!(plain.allow_query_key, "Gemini's older clients keep working unless the owner says otherwise");
    let error = Config::parse("client-limits:\n  timezone: Saigon\n").unwrap_err();
    assert!(format!("{error:#}").contains("is not an IANA time zone"), "{error:#}");
    assert!(Config::parse("client-limits:\n  time-zone: UTC\n").is_err(), "an unknown key is a typo");
}
