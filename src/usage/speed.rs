//! How fast a key's recent requests were answered, and what part of the wait was HiBox's own.
//!
//! Only answered requests count: a refusal or a failure is fast and says nothing about
//! how long an answer takes.
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Most models the times are given for, those with the most requests first.
const MODELS: usize = 8;

#[derive(Default)]
struct Times {
    first_word: Vec<u64>,
    whole: Vec<u64>,
    hibox: Vec<u64>,
}

impl Times {
    fn add(&mut self, first_word: Option<u64>, whole: u64, hibox: Option<u64>) {
        self.whole.push(whole);
        self.first_word.extend(first_word);
        self.hibox.extend(hibox);
    }

    fn value(mut self) -> Value {
        let mut value = json!({ "requests": self.whole.len(), "whole_ms": spread(&mut self.whole) });
        for (name, times) in [("first_word_ms", &mut self.first_word), ("proxy_ms", &mut self.hibox)] {
            if !times.is_empty() {
                value[name] = spread(times);
            }
        }
        value
    }
}

/// The middle time and the one 95 of 100 requests stay under.
fn spread(times: &mut [u64]) -> Value {
    times.sort_unstable();
    let at = |part: usize| times[((times.len() * part).div_ceil(100)).clamp(1, times.len()) - 1];
    json!({ "p50": at(50), "p95": at(95) })
}

/// The times of one key's recent requests, whole and for each model.
#[derive(Default)]
pub(crate) struct Recent {
    all: Times,
    models: BTreeMap<(String, String), Times>,
}

impl Recent {
    /// `first_word` is the time to the first content, `whole` to the end of the answer and
    /// `hibox` what HiBox took before the provider had the request, all in milliseconds.
    pub fn add(
        &mut self,
        provider: &str,
        model: &str,
        status: u16,
        first_word: Option<u64>,
        whole: u64,
        hibox: Option<u64>,
    ) {
        if (200..400).contains(&status) {
            self.all.add(first_word, whole, hibox);
            self.models.entry((provider.into(), model.into())).or_default().add(first_word, whole, hibox);
        }
    }

    /// None when no request was answered.
    pub fn value(self) -> Option<Value> {
        if self.all.whole.is_empty() {
            return None;
        }
        let mut models: Vec<_> = self.models.into_iter().collect();
        models.sort_by(|a, b| b.1.whole.len().cmp(&a.1.whole.len()).then_with(|| a.0.cmp(&b.0)));
        let models: Vec<Value> = models
            .into_iter()
            .take(MODELS)
            .map(|((provider, model), times)| {
                let mut value = times.value();
                value["model"] = model.into();
                value["provider"] = provider.into();
                value
            })
            .collect();
        let mut value = self.all.value();
        value["models"] = models.into();
        Some(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_middle_and_the_slow_end_of_answered_requests() {
        let mut recent = Recent::default();
        assert!(Recent::default().value().is_none());
        for whole in 1..=20u64 {
            recent.add("codex", "gpt-a", 200, Some(whole * 10), whole * 100, Some(whole));
        }
        // Failed and refused requests are fast and would flatter the numbers.
        recent.add("codex", "gpt-a", 503, Some(1), 1, Some(1));
        recent.add("codex", "gpt-a", 429, None, 1, None);
        // One that never streamed and never reached a provider the usual way.
        recent.add("kiro", "claude-b", 200, None, 7000, None);
        let value = recent.value().unwrap();
        assert_eq!(value["requests"], 21);
        assert_eq!(value["whole_ms"], json!({ "p50": 1100, "p95": 2000 }));
        assert_eq!(value["first_word_ms"], json!({ "p50": 100, "p95": 190 }));
        assert_eq!(value["proxy_ms"], json!({ "p50": 10, "p95": 19 }));
        assert_eq!(
            value["models"],
            json!([
                { "model": "gpt-a", "provider": "codex", "requests": 20,
                  "whole_ms": { "p50": 1000, "p95": 1900 }, "first_word_ms": { "p50": 100, "p95": 190 },
                  "proxy_ms": { "p50": 10, "p95": 19 } },
                { "model": "claude-b", "provider": "kiro", "requests": 1, "whole_ms": { "p50": 7000, "p95": 7000 } },
            ])
        );
    }

    #[test]
    fn one_request_is_its_own_middle_and_only_some_models_are_listed() {
        let mut recent = Recent::default();
        for model in 0..(MODELS + 3) {
            for _ in 0..=model {
                recent.add("codex", &format!("m{model:02}"), 200, Some(5), 9, None);
            }
        }
        let value = recent.value().unwrap();
        let models = value["models"].as_array().unwrap();
        assert_eq!(models.len(), MODELS);
        assert_eq!((models[0]["model"].as_str(), models[0]["requests"].as_u64()), (Some("m10"), Some(11)));
        assert!(value.get("proxy_ms").is_none(), "nothing measured, nothing said");
        let mut one = Recent::default();
        one.add("codex", "m", 200, Some(5), 9, Some(2));
        assert_eq!(one.value().unwrap()["whole_ms"], json!({ "p50": 9, "p95": 9 }));
    }
}
