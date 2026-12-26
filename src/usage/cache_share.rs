//! What part of the input the providers served from their prompt caches.
//!
//! Some providers never say. Their calls are recorded with an estimated input and no
//! cache read, and counting those would read as calls that missed the cache. So their
//! tokens stay out of the share, and a row with nothing else has no share at all.
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Most models the share is given for, those with the most input first.
const MODELS: usize = 8;

/// Whether this provider's answers say how much of the prompt came from its cache.
pub(crate) fn told(provider: Option<&str>) -> bool {
    !matches!(provider, Some("kiro" | "museai"))
}

/// Input tokens and those of them read from a cache.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Share {
    pub input: u64,
    pub read: u64,
}

impl Share {
    fn add(&mut self, input: u64, read: u64) {
        self.input = self.input.saturating_add(input);
        self.read = self.read.saturating_add(read);
    }

    /// Whole percent. Neither 0 nor 100 unless it is exactly that.
    pub fn percent(self) -> u64 {
        if self.read == 0 || self.input == 0 {
            return 0;
        }
        if self.read >= self.input {
            return 100;
        }
        let percent = (self.read as f64 / self.input as f64 * 100.0).round() as u64;
        percent.clamp(1, 99)
    }

    fn value(self) -> Value {
        json!({ "percent": self.percent(), "input_tokens": self.input, "from_cache": self.read })
    }
}

/// The share of one key's recent requests, whole and for each model.
#[derive(Default)]
pub(crate) struct Recent(BTreeMap<(String, String), Share>);

impl Recent {
    /// `input` is what was sent without a cache read, as the request log counts it.
    pub fn add(&mut self, provider: &str, model: &str, input: u64, read: u64) {
        if told(Some(provider)) && input.saturating_add(read) > 0 {
            self.0.entry((provider.into(), model.into())).or_default().add(input.saturating_add(read), read);
        }
    }

    /// None when no request says anything about a cache.
    pub fn value(self) -> Option<Value> {
        // The log keeps 0 for a compatible provider that says nothing, so a model of one
        // counts only once a read was seen.
        let mut models: Vec<_> =
            self.0.into_iter().filter(|((provider, _), share)| provider != "openai-compat" || share.read > 0).collect();
        if models.is_empty() {
            return None;
        }
        let mut whole = Share::default();
        for (_, share) in &models {
            whole.add(share.input, share.read);
        }
        models.sort_by(|a, b| b.1.input.cmp(&a.1.input).then_with(|| a.0.cmp(&b.0)));
        models.truncate(MODELS);
        let mut value = whole.value();
        value["models"] = models
            .into_iter()
            .map(|((provider, model), share)| {
                let mut value = share.value();
                value["model"] = model.into();
                value["provider"] = provider.into();
                value
            })
            .collect();
        Some(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_percent_is_0_or_100_only_when_exact() {
        let percent = |read, input| Share { input, read }.percent();
        assert_eq!(percent(0, 0), 0);
        assert_eq!(percent(0, 500), 0);
        assert_eq!(percent(1, 100_000), 1);
        assert_eq!(percent(50, 200), 25);
        assert_eq!(percent(99_999, 100_000), 99);
        assert_eq!(percent(700, 700), 100);
    }

    #[test]
    fn providers_that_never_say_are_left_out() {
        assert!(told(Some("openai")) && told(Some("anthropic")) && told(None));
        assert!(!told(Some("kiro")) && !told(Some("museai")));
        let mut recent = Recent::default();
        recent.add("kiro", "claude-sonnet-5-6", 90_000, 0);
        recent.add("museai", "muse-chat", 90_000, 0);
        recent.add("openai-compat", "llama-9", 90_000, 0);
        recent.add("codex", "gpt-6-luna", 0, 0);
        assert_eq!(recent.value(), None, "nothing said about a cache is not a share of 0");
    }

    #[test]
    fn the_whole_and_each_model_largest_input_first() {
        let mut recent = Recent::default();
        recent.add("codex", "gpt-6-luna", 100, 300);
        recent.add("codex", "gpt-6-luna", 400, 0);
        recent.add("claude", "claude-sonnet-5-6", 0, 1200);
        recent.add("openai-compat", "llama-9", 50, 50);
        recent.add("kiro", "claude-sonnet-5-6", 90_000, 0);
        assert_eq!(
            recent.value().unwrap(),
            json!({ "percent": 74, "input_tokens": 2100, "from_cache": 1550, "models": [
                { "model": "claude-sonnet-5-6", "provider": "claude", "percent": 100, "input_tokens": 1200, "from_cache": 1200 },
                { "model": "gpt-6-luna", "provider": "codex", "percent": 38, "input_tokens": 800, "from_cache": 300 },
                { "model": "llama-9", "provider": "openai-compat", "percent": 50, "input_tokens": 100, "from_cache": 50 },
            ] })
        );
    }

    #[test]
    fn only_the_models_with_the_most_input_are_listed_and_all_are_counted() {
        let mut recent = Recent::default();
        for n in 1..=20 {
            recent.add("codex", &format!("model-{n:02}"), n * 10, n * 10);
        }
        let value = recent.value().unwrap();
        assert_eq!(value["models"].as_array().unwrap().len(), MODELS);
        assert_eq!(value["models"][0]["model"], "model-20");
        assert_eq!(value["input_tokens"], 4200);
    }
}
