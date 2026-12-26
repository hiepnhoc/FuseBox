//! Configurable bounds for upstream streaming responses.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "kebab-case")]
pub struct Limits {
    pub event_bytes: usize,
    pub media_event_bytes: usize,
    pub bootstrap_bytes: usize,
    /// Absolute time for headers and the first event together. 0 preserves legacy timing.
    pub pre_output_timeout_seconds: u64,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            event_bytes: 16 << 20,
            media_event_bytes: 64 << 20,
            bootstrap_bytes: 2 << 20,
            pre_output_timeout_seconds: 0,
        }
    }
}
impl Limits {
    pub fn validate(&self) -> Result<(), String> {
        if !(1024..=256 << 20).contains(&self.event_bytes)
            || !(self.event_bytes..=256 << 20).contains(&self.media_event_bytes)
            || !(1024..=64 << 20).contains(&self.bootstrap_bytes)
            || self.pre_output_timeout_seconds > 3600
        {
            return Err(
                "invalid stream-limits (event/media: 1 KiB–256 MiB; bootstrap: 1 KiB–64 MiB; timeout: 0–3600s)".into(),
            );
        }
        Ok(())
    }
    pub fn for_model(&self, model: &str) -> usize {
        if model.contains("image") || model.contains("audio") || model.contains("video") {
            self.media_event_bytes
        } else {
            self.event_bytes
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_defaults_and_both_ends_of_every_range_are_valid() {
        assert_eq!(Limits::default().validate(), Ok(()));
        let least =
            Limits { event_bytes: 1024, media_event_bytes: 1024, bootstrap_bytes: 1024, pre_output_timeout_seconds: 0 };
        assert_eq!(least.validate(), Ok(()));
        let most = Limits {
            event_bytes: 256 << 20,
            media_event_bytes: 256 << 20,
            bootstrap_bytes: 64 << 20,
            pre_output_timeout_seconds: 3600,
        };
        assert_eq!(most.validate(), Ok(()));
    }

    #[test]
    fn values_past_a_range_are_refused() {
        let ok = Limits::default;
        for bad in [
            Limits { event_bytes: 1023, ..ok() },
            Limits { event_bytes: (256 << 20) + 1, media_event_bytes: (256 << 20) + 1, ..ok() },
            // A media event may never be smaller than a text event.
            Limits { event_bytes: 2048, media_event_bytes: 2047, ..ok() },
            Limits { media_event_bytes: (256 << 20) + 1, ..ok() },
            Limits { bootstrap_bytes: 0, ..ok() },
            Limits { bootstrap_bytes: (64 << 20) + 1, ..ok() },
            Limits { pre_output_timeout_seconds: 3601, ..ok() },
        ] {
            assert!(bad.validate().is_err(), "{bad:?}");
        }
    }

    #[test]
    fn media_models_get_the_larger_event_limit() {
        let limits = Limits { event_bytes: 2000, media_event_bytes: 9000, ..Limits::default() };
        for model in ["gpt-image-2", "gemini-3-flash-image", "gpt-audio", "muse-video"] {
            assert_eq!(limits.for_model(model), 9000, "{model}");
        }
        assert_eq!(limits.for_model("claude-sonnet-5-6"), 2000);
    }

    #[test]
    fn settings_left_out_keep_their_defaults_and_unknown_ones_are_refused() {
        let limits: Limits = serde_json::from_str(r#"{"event-bytes":4096}"#).unwrap();
        assert_eq!((limits.event_bytes, limits.media_event_bytes), (4096, 64 << 20));
        assert!(serde_json::from_str::<Limits>(r#"{"event_bytes":4096}"#).is_err());
    }
}
