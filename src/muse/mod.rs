//! muse.ai (Meta's personal agent): sign-in through Chrome, then an encrypted
//! tunnel to the account's agent VM for chat, images and videos.
//! Protocol notes: `docs/muse-ai-protocol.md`.

pub mod account;
pub mod chat;
pub mod chrome;
pub mod jobs;
pub mod media;
pub mod noise;
pub mod tunnel;
pub mod turn;
