//! A client's `limits` list: windows, models, defaults, boosts, the fallback price,
//! the cap on running requests, and how use gets here from the usage database.

use axum::http::HeaderMap;
use chrono::Duration as Span;

use super::*;
use crate::config::{ClientLimits, Config};
use crate::usage::types::Tokens;
use crate::zone::Zone;

const USD: u64 = 1_000_000_000;

fn client(id: &str, limits: &str) -> NamedClient {
    let text = format!("named-clients:\n  - id: {id}\n    label: {id}\n    key: fbx_{id}\n{limits}");
    Config::parse(&text).unwrap().named_clients.remove(0)
}

fn refused(text: &str) -> String {
    // The whole chain, as the log shows it when a config is refused.
    format!("{:#}", Config::parse(text).unwrap_err())
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn hours_ago(hours: i64) -> i64 {
    now_ms() - hours * HOUR_MS
}

/// A clients book whose ledger is ready and empty.
fn ready() -> Clients {
    let clients = Clients::default();
    clients.configure(&ClientLimits::default());
    clients.seed_window_for_test("nobody", "none", now_ms(), (0, 0, 0));
    clients
}

fn observation(id: &str, model: &str, input: u64) -> Observation {
    let mut o = Observation::new("proxy", uuid::Uuid::new_v4().to_string(), "openai", now_ms());
    o.client_id = Some(id.into());
    o.actual_model = Some(model.into());
    o.status = Some(200);
    o.completeness = "complete".into();
    o.tokens =
        Tokens { input: Some(input), cache_read: Some(0), cache_write: Some(0), output: Some(0), ..Default::default() };
    o
}

#[test]
fn a_window_is_some_hours_or_a_calendar_day_week_or_month() {
    for (text, every) in [
        ("5h", Every::Hours(5)),
        ("1h", Every::Hours(1)),
        ("168h", Every::Hours(168)),
        ("day", Every::Day),
        ("week", Every::Week),
        ("month", Every::Month),
    ] {
        assert_eq!(text.parse::<Every>(), Ok(every));
        assert_eq!(every.to_string(), text);
    }
    for wrong in ["0h", "169h", "5m", "hour", "", "5", "-1h", "Day"] {
        assert!(wrong.parse::<Every>().is_err(), "{wrong}");
    }
}

#[test]
fn the_config_reads_limits_and_says_what_is_wrong_with_one() {
    let c = client(
        "bao",
        "    limits:\n      - { usd: 2, every: 5h }\n      - { usd: 20, every: week }\n      - { tokens: 5000000, every: day }\n      - { requests: 500, every: day }\n      - { usd: 5, every: day, models: [\"claude-opus-*\"] }\n    max-parallel: 2\n    boost: { usd: 10, until: 2026-12-31 }\n",
    );
    let limits = c.limits.as_ref().unwrap();
    assert_eq!(limits.len(), 5);
    assert_eq!(limits[0].amount(), Ok((Unit::Usd, 2 * u128::from(USD))));
    assert_eq!(limits[2].amount(), Ok((Unit::Tokens, 5_000_000)));
    assert_eq!(limits[3].amount(), Ok((Unit::Requests, 500)));
    assert_eq!(limits[4].models, ["claude-opus-*"]);
    assert_eq!(c.max_parallel, Some(2));
    assert_eq!(c.boost.as_ref().unwrap().until, NaiveDate::from_ymd_opt(2026, 12, 31).unwrap());
    // It is written back as it was read, for the dashboard to save a client whole.
    let saved = serde_json::to_value(&c).unwrap();
    assert_eq!(saved["limits"][0], serde_json::json!({ "usd": 2.0, "every": "5h" }));
    assert_eq!(saved["limits"][4]["models"], serde_json::json!(["claude-opus-*"]));
    assert_eq!(serde_json::from_value::<NamedClient>(saved).unwrap(), c);
    // No list is not an empty list: the first takes the defaults, the second none.
    assert_eq!(client("a", "").limits, None);
    assert_eq!(client("a", "    limits: []\n").limits, Some(Vec::new()));

    let base = "named-clients:\n  - id: a\n    label: A\n    key: fbx_a\n";
    for (lines, says) in [
        ("    limits: [{ usd: 2, tokens: 5, every: day }]\n", "one of usd, tokens or requests"),
        ("    limits: [{ every: day }]\n", "one of usd, tokens or requests"),
        ("    limits: [{ tokens: 0, every: day }]\n", "a limit of 0 blocks every request"),
        ("    limits: [{ usd: -1, every: day }]\n", "must be more than 0"),
        ("    limits: [{ usd: 2, every: 5m }]\n", "is not a window"),
        ("    limits: [{ usd: 2, every: day, models: [\"\"] }]\n", "an empty model pattern"),
        ("    boost: { until: 2026-12-31 }\n", "boost names usd, tokens or requests"),
        ("    boost: { tokens: 0, until: 2026-12-31 }\n", "0 adds nothing"),
    ] {
        let error = refused(&format!("{base}{lines}"));
        assert!(error.contains(says), "{lines}: {error}");
    }
    for (lines, says) in [
        ("client-limits:\n  defaults:\n    limits: [{ requests: 0, every: day }]\n", "client-limits: defaults"),
        ("client-limits:\n  warn-at: [100]\n", "warn-at takes percentages from 1 to 99"),
        ("client-limits:\n  unpriced-usd-per-million: 0\n", "unpriced-usd-per-million must be more than 0"),
    ] {
        let error = refused(lines);
        assert!(error.contains(says), "{lines}: {error}");
    }
}

#[test]
fn every_limit_applies_and_a_spent_one_is_no_rate_limit() {
    let c = client(
        "bao",
        "    limits:\n      - { usd: 2, every: 5h }\n      - { usd: 20, every: week }\n      - { tokens: 1000, every: day }\n",
    );
    let clients = ready();
    assert_eq!(clients.admit(&c, &HeaderMap::new(), true), Ok(()));

    // Under each limit.
    clients.seed_window_for_test("bao", "gpt-6-astra", now_ms(), (999, USD, 1));
    assert_eq!(clients.admit(&c, &HeaderMap::new(), true), Ok(()));
    let windows = clients.windows(&c);
    assert_eq!(
        windows.iter().map(|w| (w.used, w.limit, w.percent, w.reached)).collect::<Vec<_>>(),
        [(1.0, 2.0, 50, false), (1.0, 20.0, 5, false), (999.0, 1000.0, 99, false)]
    );
    assert_eq!(windows.iter().map(|w| w.warn).collect::<Vec<_>>(), [None, None, Some(80)]);

    // The five hours are spent; the week is not.
    clients.seed_window_for_test("bao", "gpt-6-astra", now_ms(), (0, USD + 310_000_000, 1));
    let denied = clients.admit(&c, &HeaderMap::new(), true).unwrap_err();
    assert_eq!((denied.status, denied.retry_after), (429, None));
    assert!(
        denied.message.starts_with("this key used $2.31 of its $2.00 in 5 hours; it resets at "),
        "{}",
        denied.message
    );
    let resets = denied.resets_at.unwrap();
    assert!(resets > Utc::now() && resets <= Utc::now() + Span::minutes(5 * 60 + 15), "{resets}");
    // Another key has its own use.
    assert_eq!(clients.admit(&NamedClient { id: "other".into(), ..c.clone() }, &HeaderMap::new(), true), Ok(()));

    // Tokens too. Of several spent limits, the one that comes back last is told.
    clients.seed_window_for_test("bao", "gpt-6-astra", now_ms(), (1, 0, 1));
    let denied = clients.admit(&c, &HeaderMap::new(), true).unwrap_err();
    let spent: Vec<Window> = clients.windows(&c).into_iter().filter(|w| w.reached).collect();
    assert_eq!(spent.iter().map(|w| w.unit).collect::<Vec<_>>(), [Unit::Usd, Unit::Tokens]);
    assert_eq!(denied.resets_at, spent.iter().filter_map(|w| w.resets_at).max());
    let tokens = "this key used 1000 of its 1000 tokens today; it resets at ";
    assert!(denied.message.contains("in 5 hours") || denied.message.starts_with(tokens), "{}", denied.message);
}

#[test]
fn a_rolling_window_forgets_old_use_and_says_when_enough_has_left() {
    let c = client("bao", "    limits:\n      - { usd: 2, every: 5h }\n");
    let clients = ready();
    clients.seed_window_for_test("bao", "m", hours_ago(6), (0, 5 * USD, 1));
    let recent = hours_ago(1);
    clients.seed_window_for_test("bao", "m", recent, (0, USD + USD / 2, 1));
    assert_eq!(clients.admit(&c, &HeaderMap::new(), true), Ok(()));
    let window = &clients.windows(&c)[0];
    assert_eq!(window.used, 1.5);
    // Under the limit it tells when the oldest use in the window leaves it.
    let leaves = |at: i64| DateTime::from_timestamp_millis((at.div_euclid(BUCKET_MS) + 1) * BUCKET_MS + 5 * HOUR_MS);
    assert_eq!(window.resets_at, leaves(recent));

    let earlier = hours_ago(3);
    clients.seed_window_for_test("bao", "m", earlier, (0, USD, 1));
    let denied = clients.admit(&c, &HeaderMap::new(), true).unwrap_err();
    assert!(denied.message.starts_with("this key used $2.50 of its $2.00 in 5 hours"), "{}", denied.message);
    // Once the dollar of three hours ago has left, $1.50 remains: under the limit again.
    assert_eq!(denied.resets_at, leaves(earlier));
    assert!(clients.windows(&c)[0].reached);
}

#[test]
fn calendar_windows_start_where_the_limits_zone_says() {
    let clock = Clock(Some(Zone::parse("Asia/Ho_Chi_Minh").unwrap()));
    let ms = |at: &str| DateTime::parse_from_rfc3339(at).unwrap().timestamp_millis();
    // 24 December 2026 is a Thursday.
    let today = NaiveDate::from_ymd_opt(2026, 12, 24).unwrap();
    let window = |every| clock.window(every, today).unwrap();
    assert_eq!(window(Every::Day), (ms("2026-12-24T00:00:00+07:00"), ms("2026-12-25T00:00:00+07:00")));
    assert_eq!(window(Every::Week), (ms("2026-12-21T00:00:00+07:00"), ms("2026-12-28T00:00:00+07:00")));
    assert_eq!(window(Every::Month), (ms("2026-12-01T00:00:00+07:00"), ms("2027-01-01T00:00:00+07:00")));
    assert_eq!(clock.window(Every::Hours(5), today), None);
    assert_eq!(clock.wall(ms("2026-12-24T17:30:00Z")).unwrap().to_string(), "2026-12-25 00:30:00");
    // A Monday starts its own week; a zone a quarter hour off still falls on a bucket.
    assert_eq!(clock.window(Every::Week, NaiveDate::from_ymd_opt(2026, 12, 21).unwrap()), Some(window(Every::Week)));
    let nepal = Clock(Some(Zone::parse("Asia/Kathmandu").unwrap()));
    assert_eq!(nepal.window(Every::Day, today).unwrap().0.rem_euclid(BUCKET_MS), 0);

    // Use before today's start in the zone is yesterday's; from the start on it is today's.
    let clients = ready();
    clients.configure(&ClientLimits { timezone: Some("Asia/Ho_Chi_Minh".into()), ..Default::default() });
    clients.seed_window_for_test("nobody", "none", now_ms(), (0, 0, 0));
    let c = client(
        "bao",
        "    limits:\n      - { requests: 10, every: day }\n      - { requests: 100, every: week }\n      - { requests: 1000, every: month }\n",
    );
    let at = clients.at();
    let starts: Vec<i64> =
        [Every::Day, Every::Week, Every::Month].map(|every| at.clock.window(every, at.today).unwrap().0).into();
    for start in &starts {
        clients.seed_window_for_test("bao", "m", start - 1, (0, 0, 1));
        clients.seed_window_for_test("bao", "m", *start, (0, 0, 1));
    }
    let used: Vec<f64> = clients.windows(&c).iter().map(|w| w.used).collect();
    // Each window holds the use at its own start, and that of every later start in it.
    let inside = |start: i64| starts.iter().flat_map(|s| [s - 1, *s]).filter(|at| *at >= start).count() as f64;
    assert_eq!(used, [inside(starts[0]), inside(starts[1]), inside(starts[2])]);
    let ends = clients.windows(&c).iter().map(|w| w.resets_at.unwrap().timestamp_millis()).collect::<Vec<_>>();
    assert_eq!(ends[0], at.clock.window(Every::Day, at.today).unwrap().1);
    let denied = Clients::clone(&clients);
    denied.seed_window_for_test("bao", "m", now_ms(), (0, 0, 10));
    let message = denied.admit(&c, &HeaderMap::new(), true).unwrap_err().message;
    assert!(message.ends_with("(Asia/Ho_Chi_Minh)") && message.contains("requests today; it resets at "), "{message}");
}

#[test]
fn a_limit_for_some_models_counts_and_blocks_only_those() {
    let c = client(
        "bao",
        "    limits:\n      - { usd: 5, every: day, models: [\"claude-opus-*\"] }\n      - { usd: 50, every: month }\n",
    );
    let clients = ready();
    clients.seed_window_for_test("bao", "claude-opus-4-8", now_ms(), (0, 6 * USD, 1));
    clients.seed_window_for_test("bao", "claude-sonnet-5-5", now_ms(), (0, USD, 1));
    // Before the body is read nobody knows the model: only the limit for all applies.
    assert_eq!(clients.admit(&c, &HeaderMap::new(), true), Ok(()));
    assert_eq!(clients.admit_windows(&c, Some("claude-sonnet-5-5")), Ok(()));
    let denied = clients.admit_windows(&c, Some("Claude-Opus-4-8")).unwrap_err();
    assert_eq!(denied.status, 429);
    assert!(
        denied.message.starts_with("this key used $6.00 of its $5.00 today on claude-opus-*; it resets at "),
        "{}",
        denied.message
    );
    assert!(denied.resets_at.is_some() && denied.retry_after.is_none());
    let windows = clients.windows(&c);
    assert_eq!((windows[0].used, windows[0].models.clone()), (6.0, vec!["claude-opus-*".to_string()]));
    assert_eq!(windows[1].used, 7.0);
}

#[test]
fn a_client_without_a_list_gets_the_defaults() {
    let clients = ready();
    let rules = Config::parse(
        "client-limits:\n  defaults:\n    limits: [{ usd: 1, every: day }]\n    max-parallel: 1\n  warn-at: [50, 90]\n",
    )
    .unwrap()
    .client_limits;
    clients.configure(&rules);
    let (plain, own, none) = (
        client("bao", ""),
        client("bao", "    limits: [{ usd: 3, every: day }]\n    max-parallel: 0\n"),
        client("bao", "    limits: []\n"),
    );
    clients.seed_window_for_test("bao", "m", now_ms(), (0, USD + USD / 2, 1));
    assert_eq!(clients.admit(&plain, &HeaderMap::new(), true).unwrap_err().status, 429);
    assert_eq!(clients.admit(&own, &HeaderMap::new(), true), Ok(()));
    assert_eq!(clients.admit(&none, &HeaderMap::new(), true), Ok(()));
    assert!(clients.windows(&plain)[0].default && !clients.windows(&own)[0].default);
    assert!(clients.windows(&none).is_empty());
    assert!(clients.has_windows(&plain) && clients.has_windows(&own) && !clients.has_windows(&none));
    // $1.50 of $3 is past the 50 mark, not the 90 one.
    assert_eq!((clients.windows(&own)[0].percent, clients.windows(&own)[0].warn), (50, Some(50)));
    // The cap on running requests follows the same rule.
    let first = clients.enter(&plain).unwrap();
    assert!(first.is_some() && clients.enter(&plain).is_err());
    assert!(clients.enter(&own).unwrap().is_none(), "0 opts a client out");
}

#[test]
fn a_boost_raises_the_longest_limit_of_its_unit_through_its_last_day() {
    let clients = ready();
    let today = clients.today();
    let limits = "    limits:\n      - { usd: 2, every: 5h }\n      - { usd: 20, every: week }\n      - { tokens: 100, every: day }\n      - { usd: 1, every: month, models: [\"gpt-*\"] }\n";
    let boosted = |until: NaiveDate| client("bao", &format!("{limits}    boost: {{ usd: 10, until: {until} }}\n"));
    let caps = |c: &NamedClient| clients.windows(c).iter().map(|w| (w.limit, w.boost)).collect::<Vec<_>>();
    // The week is the longest limit in USD for every model: the pace limit stays.
    assert_eq!(caps(&boosted(today)), [(2.0, 0.0), (30.0, 10.0), (100.0, 0.0), (1.0, 0.0)]);
    assert_eq!(caps(&boosted(today.pred_opt().unwrap())), [(2.0, 0.0), (20.0, 0.0), (100.0, 0.0), (1.0, 0.0)]);
    // With $25 used of $20 a week, the boost is what keeps the key open, and only for now.
    let week = |until: NaiveDate| {
        client("bao", &format!("    limits: [{{ usd: 20, every: week }}]\n    boost: {{ usd: 10, until: {until} }}\n"))
    };
    clients.seed_window_for_test("bao", "m", now_ms(), (0, 25 * USD, 1));
    assert_eq!(clients.admit(&week(today), &HeaderMap::new(), true), Ok(()));
    assert_eq!(clients.admit(&week(today.pred_opt().unwrap()), &HeaderMap::new(), true).unwrap_err().status, 429);
}

#[test]
fn a_request_without_a_price_counts_at_the_fallback_price() {
    let c = client("bao", "    limits:\n      - { usd: 4, every: day }\n      - { tokens: 2000000, every: day }\n");
    let clients = ready();
    // No database prices it here, as when the model is not in the price list.
    clients.record(&observation("bao", "some-new-model", 1_000_000), None);
    let windows = clients.windows(&c);
    assert_eq!((windows[0].used, windows[0].unpriced), (0.0, 1), "counted as nothing, and told so");
    assert_eq!((windows[1].used, windows[1].unpriced), (1_000_000.0, 0));
    assert_eq!(clients.admit(&c, &HeaderMap::new(), true), Ok(()));

    clients.configure(&ClientLimits { unpriced_usd_per_million: Some(5.0), ..Default::default() });
    assert_eq!(clients.windows(&c)[0].used, 5.0);
    assert_eq!(clients.admit(&c, &HeaderMap::new(), true).unwrap_err().status, 429);
}

#[test]
fn only_so_many_requests_of_a_client_run_at_once() {
    let c = client("bao", "    max-parallel: 2\n");
    let clients = ready();
    let (first, second) = (clients.enter(&c).unwrap(), clients.enter(&c).unwrap());
    assert!(first.is_some() && second.is_some());
    assert_eq!(clients.running("bao"), 2);
    let denied = clients.enter(&c).err().unwrap();
    // A place frees within moments: this one is worth trying again.
    assert_eq!((denied.status, denied.retry_after, denied.resets_at), (429, Some(1), None));
    assert!(clients.enter(&NamedClient { id: "other".into(), ..c.clone() }).unwrap().is_some(), "each client its own");
    drop(first);
    assert_eq!(clients.running("bao"), 1);
    let third = clients.enter(&c).unwrap();
    assert!(third.is_some());
    drop((second, third));
    assert_eq!(clients.running("bao"), 0);
    assert!(clients.enter(&client("free", "")).unwrap().is_none(), "no cap, no place to hold");
}

#[test]
fn limits_wait_for_the_use_to_be_read_and_a_key_without_them_does_not() {
    let c = client("bao", "    limits:\n      - { usd: 2, every: 5h }\n");
    let clients = Clients::default();
    let denied = clients.admit(&c, &HeaderMap::new(), true).unwrap_err();
    assert_eq!((denied.status, denied.retry_after.is_some()), (503, true), "{}", denied.message);
    assert_eq!(clients.admit(&client("free", ""), &HeaderMap::new(), true), Ok(()));
    assert_eq!(clients.admit(&client("open", "    limits: []\n"), &HeaderMap::new(), true), Ok(()));
    clients.set_disabled_for_test();
    assert!(clients.admit(&c, &HeaderMap::new(), true).unwrap_err().message.contains("usage tracking is disabled"));
}

#[tokio::test]
async fn use_is_read_from_the_database_once_and_kept_until_it_is_stored() {
    let dir = std::env::temp_dir().join(format!("hibox-limits-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("usage.sqlite3"), 64, 90, None).unwrap();
    let clients = Clients::new(Some(store.clone()));
    clients.configure(&ClientLimits::default());
    let c = client(
        "bao",
        "    limits:\n      - { tokens: 250, every: 5h }\n      - { requests: 10, every: day, models: [\"gpt-*\"] }\n",
    );
    let read = || {
        let clients = clients.clone();
        store.call(move |conn| clients.read_ledger(conn, Instant::now() + Duration::from_secs(10)))
    };
    let used = || clients.windows(&c).iter().map(|w| w.used).collect::<Vec<_>>();

    // Nothing is kept or read while no client has limits.
    assert_eq!(clients.windows_state(), AccountingState::Refreshing);
    clients.record(&observation("bao", "gpt-6-astra", 50), Some(&store));
    assert_eq!(used(), [0.0, 0.0]);
    assert!(read().await.is_err());
    assert!(clients.activate(true));
    assert_eq!(read().await.unwrap(), 0);
    assert_eq!(clients.windows_state(), AccountingState::Ready);

    let (a, b) = (observation("bao", "gpt-6-astra", 100), observation("bao", "claude-sonnet-5-5", 200));
    clients.record(&a, Some(&store));
    assert_eq!(used(), [100.0, 1.0]);
    assert_eq!(read().await.unwrap(), 0); // Not in the database yet: still counted here.
    assert_eq!(used(), [100.0, 1.0]);
    assert!(store.enqueue(a));
    store.flush().await.unwrap();
    clients.record(&b, Some(&store));
    assert_eq!(read().await.unwrap(), 1); // One row read, one request waiting.
    assert_eq!(used(), [300.0, 1.0]);
    assert_eq!(clients.admit(&c, &HeaderMap::new(), true).unwrap_err().status, 429);
    assert!(store.enqueue(b));
    store.flush().await.unwrap();
    assert_eq!(read().await.unwrap(), 1);
    for _ in 0..3 {
        assert_eq!(read().await.unwrap(), 0, "a row is read once");
        assert_eq!(used(), [300.0, 1.0]);
    }
    assert!(clients.ledger.lock().pending.is_empty());

    // Reading everything again finds the same.
    clients.ledger.lock().full_at = None;
    assert_eq!(read().await.unwrap(), 2);
    assert_eq!(used(), [300.0, 1.0]);
    // A new price list may have priced older rows: everything is read again, once.
    store.replace_catalogue((*store.catalogue()).clone()).await.unwrap();
    assert_eq!(read().await.unwrap(), 2);
    assert_eq!(read().await.unwrap(), 0);
    assert_eq!(used(), [300.0, 1.0]);
    // A restart starts from the database alone.
    let restarted = Clients::new(Some(store.clone()));
    restarted.configure(&ClientLimits::default());
    restarted.activate(true);
    let again = restarted.clone();
    store.call(move |conn| again.read_ledger(conn, Instant::now() + Duration::from_secs(10))).await.unwrap();
    assert_eq!(restarted.windows(&c).iter().map(|w| w.used).collect::<Vec<_>>(), [300.0, 1.0]);

    // Limits removed: the ledger empties.
    assert!(!clients.activate(false));
    assert!(clients.ledger.lock().base.is_empty());
    store.shutdown().await.unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn new_rows_are_found_by_id_and_a_month_of_rows_by_time() {
    let dir = std::env::temp_dir().join(format!("hibox-limits-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("usage.sqlite3"), 64, 90, None).unwrap();
    let plan = |only_new: bool| {
        store.call(move |conn| {
            let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {}", load_sql(only_new)))?;
            let rows = if only_new {
                stmt.query_map([0i64, 0], |r| r.get::<_, String>(3))?.collect::<Result<Vec<_>, _>>()?
            } else {
                stmt.query_map([0i64], |r| r.get::<_, String>(3))?.collect::<Result<Vec<_>, _>>()?
            };
            Ok(rows.join("\n"))
        })
    };
    let (new, all) = (plan(true).await.unwrap(), plan(false).await.unwrap());
    assert!(new.contains("USING INTEGER PRIMARY KEY (rowid>?)"), "{new}");
    assert!(all.contains("usage_event_time (event_at_ms>?)"), "{all}");
    store.shutdown().await.unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

/// What the dashboard's Limits form writes is what the config takes, and what the form
/// refuses to write the config refuses to read. Both sides read the same examples:
/// `tests/ui-named-clients.test.cjs` is the form's half.
#[test]
fn the_config_takes_what_the_limits_form_writes_and_refuses_what_it_refuses() {
    let cases: serde_json::Value =
        serde_json::from_str(include_str!("../../tests/fixtures/hibox-limits-form.json")).unwrap();
    let list = |value: &serde_json::Value| value.as_array().expect("a list of examples").clone();

    let mut read = 0;
    for case in list(&cases["lines"]).into_iter().chain(list(&cases["also_read"])) {
        let text = case["text"].as_str().unwrap();
        let limit: Limit = serde_json::from_value(case["value"].clone()).unwrap_or_else(|e| panic!("{text}: {e}"));
        validate(std::slice::from_ref(&limit), None).unwrap_or_else(|e| panic!("{text}: {e}"));
        assert_eq!(limit.every.to_string(), case["value"]["every"].as_str().unwrap(), "{text}");
        // Saved and read again it is the same limit, so the form shows what was saved.
        let again: Limit = serde_json::from_value(serde_json::to_value(&limit).unwrap()).unwrap();
        assert_eq!(again, limit, "{text}");
        read += 1;
    }
    assert!(read >= 15, "the examples were read: {read}");

    for case in list(&cases["boosts"]) {
        let text = case["text"].as_str().unwrap();
        let boost: Boost = serde_json::from_value(case["value"].clone()).unwrap_or_else(|e| panic!("{text}: {e}"));
        validate(&[], Some(&boost)).unwrap_or_else(|e| panic!("{text}: {e}"));
        let again: Boost = serde_json::from_value(serde_json::to_value(&boost).unwrap()).unwrap();
        assert_eq!(again, boost, "{text}");
    }

    let refused = &cases["refused"];
    assert!(list(&refused["limits"]).len() >= 10 && list(&refused["boosts"]).len() >= 8);
    for case in list(&refused["limits"]) {
        let taken = serde_json::from_value::<Limit>(case.clone())
            .map_err(|e| e.to_string())
            .and_then(|limit| validate(std::slice::from_ref(&limit), None));
        assert!(taken.is_err(), "the config took {case}");
    }
    for case in list(&refused["boosts"]) {
        let taken = serde_json::from_value::<Boost>(case.clone())
            .map_err(|e| e.to_string())
            .and_then(|boost| validate(&[], Some(&boost)));
        assert!(taken.is_err(), "the config took {case}");
    }
}

#[test]
fn a_window_is_written_as_it_is_read_and_its_length_orders_the_limits() {
    for text in ["1h", "5h", "24h", "168h", "day", "week", "month"] {
        let every: Every = text.parse().unwrap();
        assert_eq!(every.to_string(), text);
        assert_eq!(String::from(every), text);
        assert_eq!(serde_json::to_value(every).unwrap(), serde_json::json!(text));
        assert_eq!(serde_json::from_value::<Every>(serde_json::json!(text)).unwrap(), every);
    }
    assert_eq!(" 5h ".parse::<Every>(), Ok(Every::Hours(5)), "space around it is no part of it");
    for text in ["", "h", "0h", "169h", "-5h", "5.5h", "5H", "5 h", "5hours", "Day", "daily", "2day", "5m", "1w"] {
        let error = text.parse::<Every>().unwrap_err();
        assert!(error.contains("is not a window"), "{text}: {error}");
        assert!(serde_json::from_value::<Every>(serde_json::json!(text)).is_err(), "{text}");
    }
    // The longest of a client's limits is the one a boost is added to.
    let hours = |text: &str| text.parse::<Every>().unwrap().hours();
    assert_eq!([hours("1h"), hours("5h"), hours("day"), hours("week"), hours("month")], [1, 5, 24, 168, 744]);
    assert_eq!(hours("168h"), hours("week"));
    assert!(hours("month") > hours("168h"));
    assert_eq!(
        [Every::Hours(1).words(), Every::Hours(5).words(), Every::Day.words()],
        ["in 1 hour", "in 5 hours", "today"]
    );
    assert_eq!([Every::Week.words(), Every::Month.words()], ["this week", "this month"]);
}

#[test]
fn a_boost_adds_only_to_its_own_unit() {
    let boost: Boost =
        serde_json::from_value(serde_json::json!({ "usd": 10, "tokens": 2_000_000, "until": "2026-12-31" })).unwrap();
    assert_eq!(boost.extra(Unit::Usd), 10 * u128::from(USD));
    assert_eq!(boost.extra(Unit::Tokens), 2_000_000);
    assert_eq!(boost.extra(Unit::Requests), 0, "a unit it does not name gets nothing");
    let written = serde_json::to_value(&boost).unwrap();
    assert!(written.get("requests").is_none(), "what was not set is not written: {written}");
    assert_eq!(written["until"], "2026-12-31");
    // A name the config does not know is a mistake, not something to ignore.
    assert!(serde_json::from_value::<Boost>(serde_json::json!({ "usd": 10, "till": "2026-12-31" })).is_err());
    assert!(serde_json::from_value::<Limit>(serde_json::json!({ "usd": 2, "every": "day", "model": ["a"] })).is_err());
}
