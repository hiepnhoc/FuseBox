//! A named client's `limits` list (HiBox): any number of limits at once, each in USD,
//! tokens or requests, over a rolling number of hours or a calendar day, week or month,
//! for every model or for some. Beside them: a cap on requests running at once, and a
//! `boost` that raises a limit until a date.
//!
//! Use is kept here per client, model and quarter hour for the last 32 days. It comes
//! from the usage database, every row once by its id, plus the requests that finished
//! since the last read. The older `tokens-per-day` and `usd-per-month` keep their own
//! totals in `policy.rs`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Datelike, Days, Local, NaiveDate, NaiveDateTime, Utc};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use super::{
    AccountingState, Clients, Clock, Denied, MAX_AGE, accounting_denied, next_month_first, usd_limit_to_nanos,
};
use crate::accounts::wildcard;
use crate::config::NamedClient;
use crate::state::App;
use crate::usage::{store::Store, types::Observation};

/// Use is kept per quarter hour: every time zone's midnight falls on one.
const BUCKET_MS: i64 = 15 * 60_000;
const HOUR_MS: i64 = 3_600_000;
/// How far back use is kept. The longest window is a month.
const KEEP_MS: i64 = 32 * 86_400_000;
/// The longest rolling window: a week.
const MAX_HOURS: u32 = 168;
/// Everything is read again this often, should a row ever have changed unseen. A month
/// of rows is a lot to read, so the price list changing is what normally asks for it.
const FULL_EVERY: Duration = Duration::from_secs(6 * 3600);
/// The mark a limit's use is reported past when `warn-at` names none.
const WARN_AT: u8 = 80;

const CHARGEABLE: &str = "(COALESCE(input,0)+COALESCE(cache_read,0)+COALESCE(cache_write,0)+COALESCE(output,0)>0 \
     OR json_extract(usage_document(payload),'$.status') < 400)";
const COUNTED: &str = "COALESCE(input,0)+COALESCE(cache_write,0)+COALESCE(output,0)";

/// One quarter hour of one client's use of one model. `?1` is the oldest instant kept.
fn load_sql(only_new: bool) -> String {
    // Naming the time index avoids the planner picking the source index for a month of
    // rows; new rows are read by their id alone.
    let from = if only_new {
        "usage_observations NOT INDEXED WHERE id > ?2 AND"
    } else {
        "usage_observations INDEXED BY usage_event_time WHERE"
    };
    format!(
        "SELECT client_id,COALESCE(model,''),event_at_ms/{BUCKET_MS},
            SUM({COUNTED}),SUM(COALESCE(cost_nanos,0)),
            SUM(CASE WHEN {CHARGEABLE} THEN 1 ELSE 0 END),
            SUM(CASE WHEN cost_nanos IS NULL THEN {COUNTED} ELSE 0 END),
            SUM(CASE WHEN cost_nanos IS NULL AND {CHARGEABLE} THEN 1 ELSE 0 END)
         FROM {from} source='proxy' AND client_id IS NOT NULL AND event_at_ms >= ?1
         GROUP BY 1,2,3"
    )
}

/// How long a limit's window is: `5h` rolls, the others follow the calendar of
/// `client-limits.timezone` (a week starts on Monday).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub enum Every {
    Hours(u32),
    Day,
    Week,
    Month,
}

impl std::str::FromStr for Every {
    type Err = String;

    fn from_str(text: &str) -> Result<Self, String> {
        match text.trim() {
            "day" => Ok(Self::Day),
            "week" => Ok(Self::Week),
            "month" => Ok(Self::Month),
            other => other
                .strip_suffix('h')
                .and_then(|n| n.parse::<u32>().ok())
                .filter(|n| (1..=MAX_HOURS).contains(n))
                .map(Self::Hours)
                .ok_or_else(|| format!("\"{other}\" is not a window; use 5h (1h to {MAX_HOURS}h), day, week or month")),
        }
    }
}

impl TryFrom<String> for Every {
    type Error = String;

    fn try_from(text: String) -> Result<Self, String> {
        text.parse()
    }
}

impl From<Every> for String {
    fn from(every: Every) -> Self {
        every.to_string()
    }
}

impl std::fmt::Display for Every {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Hours(n) => write!(f, "{n}h"),
            Self::Day => f.write_str("day"),
            Self::Week => f.write_str("week"),
            Self::Month => f.write_str("month"),
        }
    }
}

impl Every {
    /// Its length in hours, to tell the longest of a client's limits.
    pub fn hours(self) -> u32 {
        match self {
            Self::Hours(n) => n,
            Self::Day => 24,
            Self::Week => 168,
            Self::Month => 744,
        }
    }

    /// As an error names it: "in 5 hours", "today".
    fn words(self) -> String {
        match self {
            Self::Hours(1) => "in 1 hour".into(),
            Self::Hours(n) => format!("in {n} hours"),
            Self::Day => "today".into(),
            Self::Week => "this week".into(),
            Self::Month => "this month".into(),
        }
    }
}

/// What a limit counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Unit {
    /// Estimated spend at API list prices.
    Usd,
    /// Input, cache-write and output tokens (cache reads are not counted).
    Tokens,
    /// Requests that were answered or used tokens.
    Requests,
}

/// One line of `limits`: `{ usd: 2, every: 5h }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "kebab-case")]
pub struct Limit {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requests: Option<u64>,
    pub every: Every,
    /// Model patterns (`*` wildcards) the limit is for; empty counts every model.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
}

impl Limit {
    /// What it counts and how much of it (USD in nano-dollars), or why the line is wrong.
    pub fn amount(&self) -> Result<(Unit, u128), String> {
        match (self.usd, self.tokens, self.requests) {
            (Some(usd), None, None) => usd_limit_to_nanos(usd)
                .map(|nanos| (Unit::Usd, nanos))
                .ok_or_else(|| format!("usd: {usd} must be more than 0, with at most 9 decimals")),
            (None, Some(n), None) | (None, None, Some(n)) if n == 0 => {
                Err("a limit of 0 blocks every request; remove the line or raise it".into())
            }
            (None, Some(n), None) => Ok((Unit::Tokens, n.into())),
            (None, None, Some(n)) => Ok((Unit::Requests, n.into())),
            _ => Err("a limit names one of usd, tokens or requests".into()),
        }
    }
}

/// `boost`: more of a unit until a day, on top of the client's longest limit in it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "kebab-case")]
pub struct Boost {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requests: Option<u64>,
    /// The last day it counts, in the limits' time zone.
    pub until: NaiveDate,
}

impl Boost {
    fn extra(&self, unit: Unit) -> u128 {
        match unit {
            Unit::Usd => self.usd.and_then(usd_limit_to_nanos).unwrap_or(0),
            Unit::Tokens => self.tokens.unwrap_or(0).into(),
            Unit::Requests => self.requests.unwrap_or(0).into(),
        }
    }
}

/// `client-limits.defaults`: what a named client gets when it names no `limits`
/// (`limits: []` opts a client out) or no `max-parallel` (`0` opts out).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "kebab-case", default)]
pub struct Defaults {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub limits: Vec<Limit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_parallel: Option<u32>,
}

impl Defaults {
    pub fn is_empty(&self) -> bool {
        self.limits.is_empty() && self.max_parallel.is_none()
    }
}

/// Checks a `limits` list and a `boost` as the config loads.
pub fn validate(limits: &[Limit], boost: Option<&Boost>) -> Result<(), String> {
    for (i, limit) in limits.iter().enumerate() {
        limit.amount().map_err(|e| format!("limits, line {}: {e}", i + 1))?;
        if limit.models.iter().any(|p| p.trim().is_empty()) {
            return Err(format!("limits, line {}: an empty model pattern", i + 1));
        }
    }
    if let Some(boost) = boost {
        if boost.usd.is_none() && boost.tokens.is_none() && boost.requests.is_none() {
            return Err("boost names usd, tokens or requests".into());
        }
        if boost.usd.is_some_and(|usd| usd_limit_to_nanos(usd).is_none()) {
            return Err("boost: usd must be more than 0, with at most 9 decimals".into());
        }
        if boost.tokens == Some(0) || boost.requests == Some(0) {
            return Err("boost: 0 adds nothing; remove it or raise it".into());
        }
    }
    Ok(())
}

/// Use of one model by one client in one quarter hour.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
struct Use {
    tokens: u64,
    cost_nanos: u64,
    requests: u64,
    /// Tokens of the requests without a price, for the fallback price.
    unpriced_tokens: u64,
    unpriced: u64,
}

impl Use {
    fn add(&mut self, other: Self) {
        self.tokens = self.tokens.saturating_add(other.tokens);
        self.cost_nanos = self.cost_nanos.saturating_add(other.cost_nanos);
        self.requests = self.requests.saturating_add(other.requests);
        self.unpriced_tokens = self.unpriced_tokens.saturating_add(other.unpriced_tokens);
        self.unpriced = self.unpriced.saturating_add(other.unpriced);
    }

    /// In a limit's unit. `rate` is nano-dollars for a token nobody could price.
    fn amount(&self, unit: Unit, rate: u128) -> u128 {
        match unit {
            Unit::Usd => u128::from(self.cost_nanos) + u128::from(self.unpriced_tokens) * rate,
            Unit::Tokens => self.tokens.into(),
            Unit::Requests => self.requests.into(),
        }
    }
}

/// A finished request the database has not shown yet.
struct Entry {
    origin: String,
    client: String,
    at_ms: i64,
    model: Arc<str>,
    used: Use,
}

/// The models used in one quarter hour, each with its use.
type Cells = Vec<(Arc<str>, Use)>;

#[derive(Default)]
pub(super) struct Ledger {
    /// Whether any client has limits; without one nothing is kept or read.
    active: bool,
    /// From the database: client, quarter hour (its number since 1970), model.
    base: HashMap<String, BTreeMap<i64, Cells>>,
    pending: HashMap<String, Entry>,
    /// The highest row id counted in `base`.
    watermark: i64,
    refreshed: Option<Instant>,
    full_at: Option<Instant>,
    /// The price list `base` was read under: a new one may have priced older rows.
    priced_by: Option<Arc<crate::usage::pricing::Catalogue>>,
    failed: bool,
    models: HashSet<Arc<str>>,
    /// The highest mark each client's limit was last seen past, to log a crossing once.
    marks: HashMap<(String, usize), u8>,
}

/// One limit as it applies now: a boost is in `cap`.
struct Cap {
    limit: Limit,
    unit: Unit,
    cap: u128,
    boost: u128,
    default: bool,
}

/// The moment a limit is read at.
struct At {
    now_ms: i64,
    today: NaiveDate,
    clock: Clock,
    rate: u128,
}

struct Reading {
    used: u128,
    /// When a calendar window ends; for a rolling one, when the use is below the limit
    /// again, or starts to leave the window.
    resets_ms: Option<i64>,
    unpriced: u64,
}

impl Ledger {
    fn intern(&mut self, model: &str) -> Arc<str> {
        if let Some(known) = self.models.get(model) {
            return known.clone();
        }
        let model: Arc<str> = model.into();
        self.models.insert(model.clone());
        model
    }

    fn add(&mut self, client: &str, bucket: i64, model: &str, used: Use) {
        let model = self.intern(model);
        if !self.base.contains_key(client) {
            self.base.insert(client.to_string(), BTreeMap::new());
        }
        let cells = self.base.get_mut(client).unwrap().entry(bucket).or_default();
        match cells.iter_mut().find(|(m, _)| *m == model) {
            Some((_, cell)) => cell.add(used),
            None => cells.push((model, used)),
        }
    }

    fn clear(&mut self) {
        *self = Self::default();
    }

    fn read(&self, client: &str, cap: &Cap, at: &At) -> Option<Reading> {
        let (from, rolling, end) = match cap.limit.every {
            Every::Hours(n) => {
                let span = i64::from(n) * HOUR_MS;
                ((at.now_ms - span).div_euclid(BUCKET_MS), Some(span), None)
            }
            every => {
                let (start, end) = at.clock.window(every, at.today)?;
                (start.div_euclid(BUCKET_MS), None, Some(end))
            }
        };
        let models = &cap.limit.models;
        let counts = |model: &str| models.is_empty() || models.iter().any(|p| wildcard(p, model));
        let mut series: BTreeMap<i64, u128> = BTreeMap::new();
        let mut unpriced = 0u64;
        let mut count = |bucket: i64, used: &Use| {
            *series.entry(bucket).or_default() += used.amount(cap.unit, at.rate);
            unpriced = unpriced.saturating_add(used.unpriced);
        };
        if let Some(buckets) = self.base.get(client) {
            for (bucket, cells) in buckets.range(from..) {
                for (model, used) in cells {
                    if counts(model) {
                        count(*bucket, used);
                    }
                }
            }
        }
        for entry in self.pending.values() {
            let bucket = entry.at_ms.div_euclid(BUCKET_MS);
            if entry.client == client && bucket >= from && counts(&entry.model) {
                count(bucket, &entry.used);
            }
        }
        let used: u128 = series.values().sum();
        let resets_ms = match rolling {
            None => end,
            // A quarter hour counts until all of it is older than the window.
            Some(span) => {
                let leaves = |bucket: i64| (bucket + 1) * BUCKET_MS + span;
                let mut left = used;
                let mut below = None;
                for (bucket, amount) in series.iter().filter(|(_, amount)| **amount > 0) {
                    left -= amount;
                    below = Some(leaves(*bucket));
                    if used < cap.cap || left < cap.cap {
                        break;
                    }
                }
                below
            }
        };
        Some(Reading { used, resets_ms, unpriced })
    }
}

impl Clock {
    /// The wall clock at an instant, as a limit's reset is told.
    fn wall(&self, ms: i64) -> Option<NaiveDateTime> {
        let at = DateTime::from_timestamp_millis(ms)?;
        match &self.0 {
            Some(zone) => zone.local(at),
            None => Some(at.with_timezone(&Local).naive_local()),
        }
    }

    /// Where the calendar window holding `today` starts and ends, UTC milliseconds.
    fn window(&self, every: Every, today: NaiveDate) -> Option<(i64, i64)> {
        let (first, next) = match every {
            Every::Day => (today, today.succ_opt()?),
            Every::Week => {
                let monday = today.checked_sub_days(Days::new(today.weekday().num_days_from_monday().into()))?;
                (monday, monday.checked_add_days(Days::new(7))?)
            }
            Every::Month => {
                let first = today.with_day(1)?;
                (first, next_month_first(first)?)
            }
            Every::Hours(_) => return None,
        };
        Some((self.day_start_ms(first)?, self.day_start_ms(next)?))
    }
}

/// One limit and its use, for the dashboard, the MCP tool and the key's own reading.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Window {
    pub unit: Unit,
    pub every: Every,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<String>,
    /// In the unit (USD, tokens, requests); a boost is in it.
    pub limit: f64,
    pub used: f64,
    pub percent: u32,
    pub reached: bool,
    /// The highest `warn-at` mark passed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warn: Option<u8>,
    /// What a `boost` adds to the limit right now.
    #[serde(skip_serializing_if = "is_zero")]
    pub boost: f64,
    /// A calendar window's end. For a rolling one: when the use is below the limit
    /// again, or, under the limit, when the oldest use leaves the window.
    pub resets_at: Option<DateTime<Utc>>,
    /// Requests in the window without a price. A USD limit counts their tokens at
    /// `unpriced-usd-per-million`, or as nothing when that is unset.
    #[serde(skip_serializing_if = "no_count")]
    pub unpriced: u64,
    /// True when `client-limits.defaults` set it, not the client.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub default: bool,
}

fn is_zero(n: &f64) -> bool {
    *n == 0.0
}

fn no_count(n: &u64) -> bool {
    *n == 0
}

fn in_unit(unit: Unit, amount: u128) -> f64 {
    match unit {
        Unit::Usd => amount as f64 / 1e9,
        Unit::Tokens | Unit::Requests => amount as f64,
    }
}

/// "$2.31", "5100000 tokens": the unit is told once, by `plain` for the second amount.
fn told(unit: Unit, amount: u128, plain: bool) -> String {
    match unit {
        Unit::Usd => format!("${:.2}", amount as f64 / 1e9),
        Unit::Tokens if !plain => format!("{amount} tokens"),
        Unit::Requests if !plain => format!("{amount} requests"),
        Unit::Tokens | Unit::Requests => amount.to_string(),
    }
}

fn spent(cap: &Cap, reading: &Reading, clock: &Clock) -> Denied {
    let on = if cap.limit.models.is_empty() { String::new() } else { format!(" on {}", cap.limit.models.join(", ")) };
    let resets_at = reading.resets_ms.and_then(DateTime::from_timestamp_millis);
    let when = reading
        .resets_ms
        .and_then(|ms| clock.wall(ms))
        .map(|wall| format!("; it resets at {} ({})", wall.format("%Y-%m-%d %H:%M"), clock.name()))
        .unwrap_or_default();
    Denied {
        status: 429,
        message: format!(
            "this key used {} of its {} {}{on}{when}",
            told(cap.unit, reading.used, true),
            told(cap.unit, cap.cap, false),
            cap.limit.every.words(),
        ),
        retry_after: None,
        // Without a reset time it still must not read as a rate limit to wait out.
        resets_at: resets_at.or_else(|| Some(Utc::now() + chrono::Duration::minutes(15))),
    }
}

/// What Claude Code needs on a 429 to take it for a spent usage limit and not a server
/// fault: it then says "You've hit your session limit · resets 3pm", stops trying, and
/// tells the reset to whatever drives it. It knows two names for a limit; the short one
/// stands here for a limit that is whole again within a day, the weekly one for the
/// rest. The reset time is the true one either way.
pub fn claude_rejected(resets_at: DateTime<Utc>) -> [(&'static str, String); 3] {
    let claim = if resets_at - Utc::now() <= chrono::Duration::hours(24) { "five_hour" } else { "seven_day" };
    [
        ("anthropic-ratelimit-unified-status", "rejected".into()),
        ("anthropic-ratelimit-unified-representative-claim", claim.into()),
        ("anthropic-ratelimit-unified-reset", resets_at.timestamp().to_string()),
    ]
}

/// A request running under a client's `max-parallel`; dropping it frees the place.
pub struct Slot {
    counts: Arc<Mutex<HashMap<String, u32>>>,
    id: String,
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut counts = self.counts.lock();
        if let Some(n) = counts.get_mut(&self.id) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                counts.remove(&self.id);
            }
        }
    }
}

impl Clients {
    /// The limits that apply to a client now: its own list, else the defaults, with a
    /// boost that still counts added to the longest limit of its unit.
    fn caps(&self, client: &NamedClient, today: NaiveDate) -> Vec<Cap> {
        let (limits, default) = match &client.limits {
            Some(own) => (own.clone(), false),
            None => (self.rules.lock().defaults.limits.clone(), true),
        };
        let mut caps: Vec<Cap> = limits
            .into_iter()
            .filter_map(|limit| {
                let (unit, cap) = limit.amount().ok()?;
                Some(Cap { limit, unit, cap, boost: 0, default })
            })
            .collect();
        if let Some(boost) = client.boost.as_ref().filter(|b| today <= b.until) {
            for unit in [Unit::Usd, Unit::Tokens, Unit::Requests] {
                let extra = boost.extra(unit);
                let longest = caps
                    .iter_mut()
                    .filter(|c| c.unit == unit && c.limit.models.is_empty())
                    .max_by_key(|c| c.limit.every.hours());
                if let (Some(cap), true) = (longest, extra > 0) {
                    cap.cap += extra;
                    cap.boost = extra;
                }
            }
        }
        caps
    }

    fn has_windows(&self, client: &NamedClient) -> bool {
        match &client.limits {
            Some(own) => !own.is_empty(),
            None => !self.rules.lock().defaults.limits.is_empty(),
        }
    }

    fn at(&self) -> At {
        let clock = self.clock();
        At { now_ms: Utc::now().timestamp_millis(), today: clock.today(), rate: self.rules.lock().unpriced_rate, clock }
    }

    /// Whether the `limits` lists can be checked right now.
    pub fn windows_state(&self) -> AccountingState {
        {
            let s = self.spend.lock();
            if s.disabled {
                return AccountingState::Disabled;
            }
            if s.failed && self.store.is_none() {
                return AccountingState::Unavailable;
            }
        }
        if self.store.as_ref().is_some_and(|store| !store.accounting_available()) {
            return AccountingState::Unavailable;
        }
        let ledger = self.ledger.lock();
        match ledger.refreshed {
            _ if ledger.failed => AccountingState::Unavailable,
            None => AccountingState::Refreshing,
            Some(at) if at.elapsed() >= MAX_AGE => AccountingState::Stale,
            Some(_) => AccountingState::Ready,
        }
    }

    /// Checks the client's `limits`. Before the body is read (`model` unknown) the
    /// limits for every model are checked; once the model is known, those that name it.
    pub fn admit_windows(&self, client: &NamedClient, model: Option<&str>) -> Result<(), Denied> {
        let at = self.at();
        let caps: Vec<Cap> = self
            .caps(client, at.today)
            .into_iter()
            .filter(|cap| match model {
                None => cap.limit.models.is_empty(),
                Some(model) => cap.limit.models.iter().any(|p| wildcard(p, model)),
            })
            .collect();
        if caps.is_empty() {
            return Ok(());
        }
        let state = self.windows_state();
        if state != AccountingState::Ready {
            return Err(accounting_denied(state));
        }
        let ledger = self.ledger.lock();
        // Of several spent limits, tell the one that takes longest to come back.
        caps.iter()
            .filter_map(|cap| Some((cap, ledger.read(&client.id, cap, &at)?)))
            .filter(|(cap, reading)| reading.used >= cap.cap)
            .max_by_key(|(_, reading)| reading.resets_ms.unwrap_or(i64::MAX))
            .map_or(Ok(()), |(cap, reading)| Err(spent(cap, &reading, &at.clock)))
    }

    /// Every limit of a client with its use, in the order the config lists them.
    pub fn windows(&self, client: &NamedClient) -> Vec<Window> {
        let at = self.at();
        let caps = self.caps(client, at.today);
        if caps.is_empty() {
            return Vec::new();
        }
        let mut marks = self.rules.lock().warn_at.clone();
        if marks.is_empty() {
            marks.push(WARN_AT);
        }
        let ledger = self.ledger.lock();
        caps.into_iter()
            .map(|cap| {
                let reading =
                    ledger.read(&client.id, &cap, &at).unwrap_or(Reading { used: 0, resets_ms: None, unpriced: 0 });
                let percent = u32::try_from(reading.used.saturating_mul(100) / cap.cap.max(1)).unwrap_or(u32::MAX);
                Window {
                    unit: cap.unit,
                    every: cap.limit.every,
                    limit: in_unit(cap.unit, cap.cap),
                    used: in_unit(cap.unit, reading.used),
                    percent,
                    reached: reading.used >= cap.cap,
                    warn: marks.iter().copied().filter(|mark| percent >= u32::from(*mark)).max(),
                    boost: in_unit(cap.unit, cap.boost),
                    resets_at: reading.resets_ms.and_then(DateTime::from_timestamp_millis),
                    unpriced: if cap.unit == Unit::Usd { reading.unpriced } else { 0 },
                    default: cap.default,
                    models: cap.limit.models,
                }
            })
            .collect()
    }

    /// The limits a client's answers tell it about in their headers: those for every
    /// model, and only while their use is known.
    pub fn headline(&self, client: &NamedClient) -> Vec<Window> {
        let windows: Vec<Window> = self.windows(client).into_iter().filter(|w| w.models.is_empty()).collect();
        if windows.is_empty() || self.windows_state() != AccountingState::Ready {
            return Vec::new();
        }
        windows
    }

    /// A client's limits as one line of text, for a status line:
    /// `$1.31/$2.00 5h 65% resets 12-25 15:30 · 12000/5000000 tokens day 0%`.
    pub fn windows_line(&self, client: &NamedClient) -> String {
        let clock = self.clock();
        let parts: Vec<String> = self
            .windows(client)
            .iter()
            .map(|w| {
                let amount = match w.unit {
                    Unit::Usd => format!("${:.2}/${:.2}", w.used, w.limit),
                    Unit::Tokens => format!("{}/{} tokens", w.used as u64, w.limit as u64),
                    Unit::Requests => format!("{}/{} requests", w.used as u64, w.limit as u64),
                };
                let on = if w.models.is_empty() { String::new() } else { format!(" {}", w.models.join(",")) };
                let resets = w
                    .resets_at
                    .and_then(|at| clock.wall(at.timestamp_millis()))
                    .map(|wall| format!(" resets {}", wall.format("%m-%d %H:%M")))
                    .unwrap_or_default();
                format!("{amount} {}{on} {}%{resets}", w.every, w.percent)
            })
            .collect();
        parts.join(" \u{b7} ")
    }

    /// Takes a place under the client's `max-parallel`, or refuses when all are taken.
    pub fn enter(&self, client: &NamedClient) -> Result<Option<Slot>, Denied> {
        let cap = client.max_parallel.or_else(|| self.rules.lock().defaults.max_parallel).filter(|n| *n > 0);
        let Some(cap) = cap else { return Ok(None) };
        let mut counts = self.parallel.lock();
        let running = counts.entry(client.id.clone()).or_insert(0);
        if *running >= cap {
            return Err(Denied {
                status: 429,
                message: format!(
                    "this key runs {cap} {} at once and {} busy; try again in a moment",
                    if cap == 1 { "request" } else { "requests" },
                    if cap == 1 { "it is" } else { "all are" }
                ),
                retry_after: Some(1),
                resets_at: None,
            });
        }
        *running += 1;
        Ok(Some(Slot { counts: self.parallel.clone(), id: client.id.clone() }))
    }

    /// Requests of a client running under its `max-parallel` right now.
    pub fn running(&self, id: &str) -> u32 {
        self.parallel.lock().get(id).copied().unwrap_or(0)
    }

    /// Counts a finished attempt for the `limits` lists, beside `record`'s own totals.
    pub(super) fn note(
        &self,
        o: &Observation,
        id: &str,
        tokens: u64,
        chargeable: bool,
        price: Option<u64>,
        stored: bool,
    ) {
        let used = Use {
            tokens,
            cost_nanos: price.unwrap_or(0),
            requests: u64::from(chargeable),
            unpriced_tokens: if price.is_none() { tokens } else { 0 },
            unpriced: u64::from(chargeable && price.is_none()),
        };
        let mut ledger = self.ledger.lock();
        if !ledger.active {
            return;
        }
        let model = o.actual_model.as_deref().unwrap_or("");
        if stored {
            let model = ledger.intern(model);
            let entry =
                Entry { origin: o.origin_id.clone(), client: id.to_string(), at_ms: o.event_at_ms, model, used };
            ledger.pending.insert(o.source_event_id.clone(), entry);
        } else {
            // No database to read it back from: it stays counted here.
            ledger.add(id, o.event_at_ms.div_euclid(BUCKET_MS), model, used);
        }
    }

    /// Turns the ledger on or off as clients get or lose limits. True when it is on.
    fn activate(&self, on: bool) -> bool {
        let mut ledger = self.ledger.lock();
        if ledger.active != on {
            ledger.clear();
            ledger.active = on;
        }
        on
    }

    /// Runs on the database worker, as `reconcile_before` does: rows are read in one
    /// snapshot, and a finished request stays counted here until a snapshot shows it.
    fn read_ledger(&self, conn: &mut rusqlite::Connection, deadline: Instant) -> anyhow::Result<usize> {
        let started = Instant::now();
        let floor = Utc::now().timestamp_millis() - KEEP_MS;
        let prices = self.store.as_ref().map(Store::catalogue);
        let (full, after, pending) = {
            let ledger = self.ledger.lock();
            let repriced = match (&ledger.priced_by, &prices) {
                (Some(before), Some(now)) => !Arc::ptr_eq(before, now),
                _ => false,
            };
            let full = repriced || ledger.full_at.is_none_or(|at| at.elapsed() >= FULL_EVERY);
            let pending: Vec<_> = ledger.pending.iter().map(|(event, p)| (event.clone(), p.origin.clone())).collect();
            (full, ledger.watermark, pending)
        };
        let tx = conn.transaction()?;
        let top: i64 = tx.query_row("SELECT COALESCE(MAX(id),0) FROM usage_observations", [], |r| r.get(0))?;
        let rows = {
            let mut stmt = tx.prepare(&load_sql(!full))?;
            let row = |r: &rusqlite::Row<'_>| {
                let count = |i: usize| r.get::<_, i64>(i).map(|n| n.max(0) as u64);
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, i64>(2)?,
                    Use {
                        tokens: count(3)?,
                        cost_nanos: count(4)?,
                        requests: count(5)?,
                        unpriced_tokens: count(6)?,
                        unpriced: count(7)?,
                    },
                ))
            };
            let rows = if full { stmt.query_map([floor], row)? } else { stmt.query_map([floor, after], row)? };
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let mut shown = HashSet::new();
        {
            let mut stmt = tx.prepare(
                "SELECT EXISTS(SELECT 1 FROM usage_observations WHERE source='proxy' AND origin_id=?1 AND source_event_id=?2)",
            )?;
            for (event, origin) in pending {
                if stmt.query_row([&origin, &event], |r| r.get::<_, bool>(0))? {
                    shown.insert(event);
                }
            }
        }
        tx.commit()?;
        let mut ledger = self.ledger.lock();
        // A job its caller gave up on must not publish afterward.
        anyhow::ensure!(Instant::now() < deadline, "client use refresh expired");
        anyhow::ensure!(ledger.active, "client limits were removed during the refresh");
        if full {
            ledger.base.clear();
            ledger.models.clear();
            ledger.full_at = Some(started);
            ledger.priced_by = prices;
        } else {
            anyhow::ensure!(ledger.watermark == after, "client use changed during the refresh");
        }
        let read = rows.len();
        for (client, model, bucket, used) in rows {
            ledger.add(&client, bucket, &model, used);
        }
        ledger.watermark = top;
        let oldest = floor.div_euclid(BUCKET_MS);
        for buckets in ledger.base.values_mut() {
            *buckets = buckets.split_off(&oldest);
        }
        ledger.base.retain(|_, buckets| !buckets.is_empty());
        ledger.pending.retain(|event, p| p.at_ms >= floor && !shown.contains(event));
        ledger.refreshed = Some(started);
        ledger.failed = false;
        // The database worker writes nothing while this runs: say so when it is slow.
        if started.elapsed() >= Duration::from_secs(2) {
            tracing::warn!(rows = read, ms = started.elapsed().as_millis() as u64, full, "reading client use was slow");
        }
        Ok(read)
    }

    /// Logs once when a client's limit passes a `warn-at` mark or is spent.
    fn note_marks(&self, clients: &[NamedClient]) {
        for client in clients {
            for (i, window) in self.windows(client).into_iter().enumerate() {
                let mark = if window.reached { 100 } else { window.warn.unwrap_or(0) };
                let key = (client.id.clone(), i);
                let before = self.ledger.lock().marks.insert(key, mark).unwrap_or(0);
                if mark > before {
                    tracing::warn!(
                        client = %client.id, every = %window.every, unit = ?window.unit,
                        used = window.used, limit = window.limit, percent = window.percent,
                        "{}", if window.reached { "a client key spent a limit" } else { "a client key is close to a limit" }
                    );
                }
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn seed_window_for_test(&self, id: &str, model: &str, at_ms: i64, used: (u64, u64, u64)) {
        let mut ledger = self.ledger.lock();
        ledger.active = true;
        ledger.refreshed = Some(Instant::now());
        let (tokens, cost_nanos, requests) = used;
        ledger.add(id, at_ms.div_euclid(BUCKET_MS), model, Use { tokens, cost_nanos, requests, ..Default::default() });
    }
}

/// Keeps the ledger current; called after the older totals' own refresh.
pub(super) async fn refresh(app: &App, store: &Store) {
    let cfg = app.cfg();
    let clients = app.clients.clone();
    if !clients.activate(cfg.named_clients.iter().any(|c| clients.has_windows(c))) {
        return;
    }
    // The first read, and one after the price list changes, takes a month of rows.
    let wait = Duration::from_secs(30);
    let deadline = Instant::now() + wait;
    let job = {
        let clients = clients.clone();
        store.call(move |conn| clients.read_ledger(conn, deadline))
    };
    match tokio::time::timeout(wait, job).await {
        Ok(Ok(_)) => clients.note_marks(&cfg.named_clients),
        _ => {
            clients.ledger.lock().failed = true;
            tracing::warn!("could not read client use; keys with a limits list are unavailable");
        }
    }
}

#[cfg(test)]
#[path = "limits_tests.rs"]
mod tests;
