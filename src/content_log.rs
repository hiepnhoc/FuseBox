//! What a named client asked and was answered, for the clients whose `record-content` is on.
//!
//! Off for everyone by default: a prompt can hold passwords, keys and private code. What
//! is kept is the last thing the user wrote and the text of the answer, each cut to
//! `max-chars`, in one file a day under the auth directory. Files older than `keep-days`
//! go, and the oldest go first when all of them together pass `max-mb`.
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use chrono::{DateTime, NaiveDate, Utc};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The folder under the auth directory.
const DIR: &str = "content-log";
/// Most tool names kept for one answer.
const TOOLS: usize = 20;

/// `content-log:` in config.yaml.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case", default, deny_unknown_fields)]
pub struct Config {
    /// Days a record is kept, today included.
    pub keep_days: u32,
    /// Most disk all records may take together, in megabytes.
    pub max_mb: u32,
    /// Most characters kept of a question and of an answer.
    pub max_chars: usize,
}

impl Default for Config {
    fn default() -> Self {
        Self { keep_days: 3, max_mb: 20, max_chars: 4000 }
    }
}

impl Config {
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }

    fn max_bytes(&self) -> u64 {
        u64::from(self.max_mb) << 20
    }
}

/// One request of a recorded client.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Record {
    pub at: DateTime<Utc>,
    /// The request's number in the request log of the run that served it.
    pub id: u64,
    pub client: String,
    pub provider: String,
    pub model: String,
    pub status: u16,
    pub latency_ms: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// The last text the user wrote; empty when the request had none.
    pub question: String,
    pub answer: String,
    /// Tools the answer called, in order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tools: Vec<String>,
    /// Set when `question` or `answer` is only the beginning of it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub question_cut: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub answer_cut: bool,
}

/// Text gathered while a request runs, never more than `max` characters of it.
#[derive(Debug, Default)]
pub struct Gathered {
    pub text: String,
    pub cut: bool,
    chars: usize,
    max: usize,
}

impl Gathered {
    pub fn new(max: usize) -> Self {
        Self { max, ..Default::default() }
    }

    pub fn push(&mut self, more: &str) {
        for c in more.chars() {
            if self.chars >= self.max {
                self.cut = true;
                return;
            }
            self.text.push(c);
            self.chars += 1;
        }
    }

    pub fn clear(&mut self) {
        *self = Self::new(self.max);
    }
}

/// What a request in flight has gathered for its record.
#[derive(Debug)]
pub struct Pending {
    client: String,
    /// Set once the request was read for its question: only such a request is recorded.
    pub asked: bool,
    pub question: Gathered,
    pub answer: Gathered,
    pub tools: Vec<String>,
}

impl Pending {
    pub fn new(client: &str, max: usize) -> Self {
        Self {
            client: client.into(),
            asked: false,
            question: Gathered::new(max),
            answer: Gathered::new(max),
            tools: Vec::new(),
        }
    }

    /// The record of the request once it has ended.
    pub fn record(self, log: &crate::state::RequestLog) -> Record {
        Record {
            at: log.ts,
            id: log.id,
            client: self.client,
            provider: log.provider.clone(),
            model: log.model.clone(),
            status: log.status,
            latency_ms: log.latency_ms,
            input_tokens: log.input_tokens,
            output_tokens: log.output_tokens,
            question: self.question.text,
            answer: self.answer.text,
            tools: self.tools,
            question_cut: self.question.cut,
            answer_cut: self.answer.cut,
        }
    }

    pub fn tool(&mut self, name: &str) {
        if self.tools.len() < TOOLS {
            self.tools.push(name.to_string());
        }
    }

    /// An account that did not answer leaves nothing behind.
    pub fn new_attempt(&mut self) {
        self.answer.clear();
        self.tools.clear();
    }
}

/// The last text the user wrote in a request body, in any of the dialects: Chat and
/// Anthropic `messages`, Responses `input`, Gemini `contents`, or a plain `prompt`.
/// Tool results and images are not text the user wrote.
pub fn question(body: &Value) -> Option<String> {
    question_of(|key| body.get(key).cloned())
}

/// The same for a body read one field at a time.
pub fn question_of(field: impl Fn(&str) -> Option<Value>) -> Option<String> {
    for key in ["messages", "input", "contents", "prompt"] {
        match field(key) {
            Some(Value::String(text)) if !text.trim().is_empty() => return Some(text),
            Some(Value::Array(items)) => {
                let found = items.iter().rev().find_map(|item| {
                    let role = item["role"].as_str();
                    let kind = item["type"].as_str();
                    if !matches!(role, Some("user") | None) || !matches!(kind, Some("message") | None) {
                        return None;
                    }
                    match item.get("content").or_else(|| item.get("parts")).or(Some(item)) {
                        Some(Value::String(text)) => Some(text.clone()),
                        Some(Value::Array(parts)) => {
                            let texts: Vec<&str> = parts
                                .iter()
                                .filter(|part| matches!(part["type"].as_str(), Some("text" | "input_text") | None))
                                .filter_map(|part| part["text"].as_str())
                                .collect();
                            (!texts.is_empty()).then(|| texts.join("\n"))
                        }
                        _ => None,
                    }
                    .filter(|text| !text.trim().is_empty())
                });
                if found.is_some() {
                    return found;
                }
            }
            _ => {}
        }
    }
    None
}

pub struct ContentLog {
    dir: PathBuf,
    /// One writer at a time, and the day the old files were last cleared out for.
    cleared: Mutex<Option<NaiveDate>>,
}

impl ContentLog {
    pub fn new(auth_dir: &Path) -> Self {
        Self { dir: auth_dir.join(DIR), cleared: Mutex::new(None) }
    }

    /// The day files there are, oldest first, with their sizes.
    fn files(&self) -> Vec<(NaiveDate, PathBuf, u64)> {
        let mut files: Vec<_> = std::fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                let day = path.file_name()?.to_str()?.strip_suffix(".jsonl")?.parse::<NaiveDate>().ok()?;
                let size = entry.metadata().ok()?.len();
                Some((day, path, size))
            })
            .collect();
        files.sort();
        files
    }

    fn drop_old(&self, cfg: &Config, today: NaiveDate) {
        let kept = chrono::Days::new(u64::from(cfg.keep_days.max(1)) - 1);
        // A number of days too large for the calendar keeps everything.
        let first_kept = today.checked_sub_days(kept).unwrap_or(chrono::NaiveDate::MIN);
        for (day, path, _) in self.files() {
            if day < first_kept {
                let _ = std::fs::remove_file(path);
            }
        }
    }

    /// Adds a record. Older days are removed to make room; when today's file alone is at
    /// the limit the record is not kept, and the error says so.
    pub fn write(&self, cfg: &Config, record: &Record) -> anyhow::Result<()> {
        let mut cleared = self.cleared.lock();
        let today = record.at.date_naive();
        std::fs::create_dir_all(&self.dir)?;
        if *cleared != Some(today) {
            self.drop_old(cfg, today);
            *cleared = Some(today);
        }
        let mut line = serde_json::to_vec(record)?;
        line.push(b'\n');
        let mut files = self.files();
        let mut total: u64 = files.iter().map(|(_, _, size)| size).sum();
        while total + line.len() as u64 > cfg.max_bytes() {
            match files.first() {
                Some((day, path, size)) if *day < today => {
                    std::fs::remove_file(path)?;
                    total -= size;
                    files.remove(0);
                }
                _ => anyhow::bail!("the content log is full ({} MB today); raise content-log.max-mb", cfg.max_mb),
            }
        }
        let mut options = std::fs::OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(self.dir.join(format!("{today}.jsonl")))?.write_all(&line)?;
        Ok(())
    }

    /// The newest records first: at most `limit`, of one client when named, and older
    /// than `before` when given. A line that cannot be read is skipped.
    pub fn read(
        &self,
        cfg: &Config,
        today: NaiveDate,
        client: Option<&str>,
        limit: usize,
        before: Option<DateTime<Utc>>,
    ) -> Vec<Record> {
        {
            let _one = self.cleared.lock();
            self.drop_old(cfg, today);
        }
        let mut found: Vec<Record> = Vec::new();
        for (_, path, _) in self.files().into_iter().rev() {
            if found.len() >= limit {
                break;
            }
            let Ok(file) = std::fs::File::open(path) else { continue };
            let mut day: std::collections::VecDeque<Record> = std::collections::VecDeque::new();
            for line in std::io::BufReader::new(file).lines().map_while(Result::ok) {
                let Ok(record) = serde_json::from_str::<Record>(&line) else { continue };
                if client.is_some_and(|id| id != record.client) || before.is_some_and(|at| record.at >= at) {
                    continue;
                }
                day.push_back(record);
                if day.len() > limit - found.len() {
                    day.pop_front();
                }
            }
            found.extend(day.into_iter().rev());
        }
        found
    }

    /// Removes every record, or one client's. Returns how many records went.
    pub fn clear(&self, client: Option<&str>) -> anyhow::Result<usize> {
        let _one = self.cleared.lock();
        let mut removed = 0;
        for (_, path, _) in self.files() {
            let text = std::fs::read_to_string(&path)?;
            let mut kept = String::new();
            for line in text.lines() {
                // A line that cannot be read is nobody's to keep.
                let Ok(record) = serde_json::from_str::<Record>(line) else { continue };
                if client.is_none_or(|id| id == record.client) {
                    removed += 1;
                } else {
                    kept.push_str(line);
                    kept.push('\n');
                }
            }
            if kept.is_empty() {
                std::fs::remove_file(&path)?;
            } else if kept.len() != text.len() {
                crate::files::write_private(&path, kept.as_bytes())?;
            }
        }
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn log() -> (ContentLog, PathBuf) {
        let dir = std::env::temp_dir().join(format!("hibox-content-{}", uuid::Uuid::new_v4()));
        (ContentLog::new(&dir), dir)
    }

    fn record(day: &str, id: u64, client: &str, question: &str) -> Record {
        Record {
            at: format!("{day}T10:00:{:02}Z", id % 60).parse().unwrap(),
            id,
            client: client.into(),
            question: question.into(),
            answer: "fine".into(),
            status: 200,
            ..Default::default()
        }
    }

    fn day(text: &str) -> NaiveDate {
        text.parse().unwrap()
    }

    #[test]
    fn the_question_is_the_last_text_the_user_wrote_in_any_dialect() {
        let chat = json!({"messages": [
            {"role": "system", "content": "be brief"},
            {"role": "user", "content": "first"},
            {"role": "assistant", "content": "ok"},
            {"role": "user", "content": [{"type": "text", "text": "second"}, {"type": "image_url", "image_url": {}}]},
            {"role": "tool", "content": "tool output"},
        ]});
        assert_eq!(question(&chat).as_deref(), Some("second"));
        // Anthropic: a turn that only carries tool results is not the user writing.
        let claude = json!({"messages": [
            {"role": "user", "content": "fix the test"},
            {"role": "assistant", "content": [{"type": "tool_use", "id": "t", "name": "read", "input": {}}]},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t", "content": "secret file"}]},
        ]});
        assert_eq!(question(&claude).as_deref(), Some("fix the test"));
        let responses = json!({"input": [
            {"type": "message", "role": "user", "content": [{"type": "input_text", "text": "a"}, {"type": "input_text", "text": "b"}]},
            {"type": "function_call", "call_id": "c", "name": "shell", "arguments": "{}"},
            {"type": "function_call_output", "call_id": "c", "output": "ls output"},
        ]});
        assert_eq!(question(&responses).as_deref(), Some("a\nb"));
        assert_eq!(question(&json!({"input": "plain"})).as_deref(), Some("plain"));
        assert_eq!(question(&json!({"prompt": "complete me"})).as_deref(), Some("complete me"));
        let gemini =
            json!({"contents": [{"role": "model", "parts": [{"text": "hi"}]}, {"parts": [{"text": "hello"}]}]});
        assert_eq!(question(&gemini).as_deref(), Some("hello"));
        assert_eq!(question(&json!({"messages": [{"role": "assistant", "content": "alone"}]})), None);
        assert_eq!(question(&json!({"input": "  "})), None);
    }

    #[test]
    fn gathered_text_stops_at_its_limit_and_says_so() {
        let mut text = Gathered::new(5);
        text.push("día");
        assert!(!text.cut);
        text.push(" tốt lành");
        assert_eq!((text.text.as_str(), text.cut), ("día t", true), "characters, not bytes");
        let mut pending = Pending::new("a", 3);
        pending.answer.push("abcdef");
        for i in 0..(TOOLS + 5) {
            pending.tool(&format!("t{i}"));
        }
        assert_eq!(pending.tools.len(), TOOLS);
        pending.new_attempt();
        assert!(pending.answer.text.is_empty() && !pending.answer.cut && pending.tools.is_empty());
        pending.answer.push("abcd");
        assert_eq!(pending.answer.text, "abc");
    }

    #[test]
    fn records_are_read_newest_first_for_one_client_or_all() {
        let (log, dir) = log();
        let cfg = Config::default();
        assert!(log.read(&cfg, day("2027-01-02"), None, 10, None).is_empty(), "no folder yet");
        for (d, id, client) in
            [("2027-01-01", 1, "a"), ("2027-01-01", 2, "b"), ("2027-01-02", 3, "a"), ("2027-01-02", 4, "a")]
        {
            log.write(&cfg, &record(d, id, client, &format!("q{id}"))).unwrap();
        }
        std::fs::write(dir.join(DIR).join("notes.txt"), "not a day").unwrap();
        std::fs::OpenOptions::new()
            .append(true)
            .open(dir.join(DIR).join("2027-01-02.jsonl"))
            .unwrap()
            .write_all(b"half a li")
            .unwrap();
        let ids = |client: Option<&str>, limit: usize, before: Option<&str>| -> Vec<u64> {
            let before = before.map(|at| at.parse().unwrap());
            log.read(&cfg, day("2027-01-02"), client, limit, before).iter().map(|r| r.id).collect()
        };
        assert_eq!(ids(None, 10, None), [4, 3, 2, 1]);
        assert_eq!(ids(None, 3, None), [4, 3, 2], "the newest of the older day");
        assert_eq!(ids(Some("a"), 10, None), [4, 3, 1]);
        assert_eq!(ids(Some("nobody"), 10, None), [] as [u64; 0]);
        assert_eq!(ids(None, 10, Some("2027-01-02T10:00:04Z")), [3, 2, 1], "the page before");
        let first = &log.read(&cfg, day("2027-01-02"), None, 1, None)[0];
        assert_eq!((first.question.as_str(), first.answer.as_str(), first.status), ("q4", "fine", 200));

        assert_eq!(log.clear(Some("a")).unwrap(), 3);
        assert_eq!(ids(None, 10, None), [2]);
        assert!(!dir.join(DIR).join("2027-01-02.jsonl").exists(), "a day left empty is removed");
        assert_eq!(log.clear(None).unwrap(), 1);
        assert!(ids(None, 10, None).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn old_days_go_and_the_oldest_make_room_when_the_log_is_full() {
        let (log, dir) = log();
        let cfg = Config { keep_days: 2, ..Default::default() };
        for (d, id) in [("2027-01-01", 1), ("2027-01-02", 2), ("2027-01-03", 3)] {
            log.write(&cfg, &record(d, id, "a", "q")).unwrap();
        }
        let days = || -> Vec<String> { log.files().iter().map(|(day, ..)| day.to_string()).collect() };
        assert_eq!(days(), ["2027-01-02", "2027-01-03"], "two days are kept, today included");
        // Nothing is written on the 5th; reading still clears out what is too old.
        assert!(log.read(&cfg, day("2027-01-05"), None, 10, None).is_empty());
        assert!(days().is_empty());
        let forever = Config { keep_days: u32::MAX, ..Default::default() };
        log.write(&forever, &record("2027-01-05", 9, "a", "q")).unwrap();
        assert_eq!(log.read(&forever, day("2027-01-05"), None, 10, None).len(), 1, "no day is too far back to count");
        log.clear(None).unwrap();

        // A megabyte in all: the older day goes first, and today's own limit refuses.
        let small = Config { max_mb: 1, keep_days: 30, max_chars: 4000 };
        let big = "x".repeat(400 << 10);
        log.write(&small, &record("2027-01-06", 1, "a", &big)).unwrap();
        log.write(&small, &record("2027-01-06", 2, "a", &big)).unwrap();
        log.write(&small, &record("2027-01-07", 3, "a", &big)).unwrap();
        assert_eq!(days(), ["2027-01-07"]);
        log.write(&small, &record("2027-01-07", 4, "a", &big)).unwrap();
        let full = log.write(&small, &record("2027-01-07", 5, "a", &big)).unwrap_err().to_string();
        assert!(full.contains("content log is full") && full.contains("max-mb"), "{full}");
        let kept: Vec<u64> = log.read(&small, day("2027-01-07"), None, 10, None).iter().map(|r| r.id).collect();
        assert_eq!(kept, [4, 3], "what was there stays");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_log_that_cannot_be_written_says_so() {
        let (log, dir) = log();
        // A file where the folder goes: nothing can be created under it.
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(DIR), "in the way").unwrap();
        assert!(log.write(&Config::default(), &record("2027-01-01", 1, "a", "q")).is_err());
        assert!(log.read(&Config::default(), day("2027-01-01"), None, 10, None).is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn settings_have_defaults_and_stay_out_of_a_saved_config_until_changed() {
        assert!(Config::default().is_default());
        let cfg: Config = serde_json::from_value(crate::yaml::from_str("keep-days: 7").unwrap()).unwrap();
        assert_eq!((cfg.keep_days, cfg.max_mb, cfg.max_chars), (7, 20, 4000));
        assert!(!cfg.is_default());
        assert!(
            serde_json::from_value::<Config>(crate::yaml::from_str("keep-day: 7").unwrap()).is_err(),
            "a misspelt setting"
        );
    }
}
