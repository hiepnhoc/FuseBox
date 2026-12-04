//! A muse.ai account in HiBox: its credential file, its Chrome profile, the
//! sign-in window and one shared tunnel per account.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use anyhow::{Result, anyhow, bail};
use chrono::{DateTime, Utc};
use parking_lot::Mutex;
use serde_json::{Map, Value};

use super::chrome::{Browser, Minted, Probe};
use super::tunnel::{Asleep, Creds, Tunnel};
use crate::accounts::{Account, Credential, OAuth};

/// Chrome profiles live beside the credential files, one folder per sign-in. The
/// account scan reads only top-level `*.json`, so these folders are never taken for
/// accounts.
pub fn profiles_dir(auth_dir: &Path) -> PathBuf {
    auth_dir.join("muse-chrome")
}

/// When HiBox mints again: before the notary token runs out, and at least twice a day.
pub fn expiry(m: &Minted, now: DateTime<Utc>) -> DateTime<Utc> {
    let cap = now + chrono::Duration::hours(12);
    m.notary_expires
        .and_then(|s| DateTime::<Utc>::from_timestamp(s, 0))
        .map(|t| t - chrono::Duration::minutes(30))
        .filter(|t| *t > now)
        .map_or(cap, |t| t.min(cap))
}

fn slug(s: &str) -> String {
    let s: String = s
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    s.chars().take(40).collect()
}

/// The credential a mint makes, with the fields only muse.ai needs.
pub fn oauth(m: &Minted, profile: &Path, base: Option<&OAuth>) -> (OAuth, Vec<(&'static str, Value)>) {
    let mut raw = base.map(|b| b.raw.clone()).unwrap_or_default();
    let mut extra: Vec<(&'static str, Value)> = vec![
        ("vm_id", m.vm_id.clone().into()),
        ("vm_name", m.vm_name.clone().into()),
        ("endpoint_url", m.endpoint_url.clone().into()),
        ("chrome_profile", profile.display().to_string().into()),
        ("notary_token", m.notary.clone().map(Value::from).unwrap_or(Value::Null)),
    ];
    if let Some(t) = &m.vm_type {
        extra.push(("vm_type", t.clone().into()));
    }
    if let Some(a) = &m.avatar {
        extra.push(("avatar", a.clone().into()));
    }
    for (k, v) in &extra {
        raw.insert((*k).into(), v.clone());
    }
    let o = OAuth {
        access_token: m.token.clone(),
        refresh_token: String::new(),
        expires_at: Some(expiry(m, Utc::now())),
        email: base.and_then(|b| b.email.clone()),
        account_id: Some(m.vm_id.clone()),
        base_url: None,
        project_id: None,
        raw,
    };
    (o, extra)
}

/// What a finished sign-in saves.
pub fn signed(m: &Minted, profile: &Path) -> crate::device::Signed {
    let (oauth, extra) = oauth(m, profile, None);
    let short = slug(&m.vm_id).chars().take(8).collect::<String>();
    let file = match m.avatar.as_deref().map(slug).filter(|s| !s.is_empty()) {
        Some(who) => format!("museai-{who}-{short}.json"),
        None => format!("museai-{short}.json"),
    };
    crate::device::Signed { oauth, file, extra }
}

/// A token copied from a signed-in muse.ai page, for machines without Chrome.
#[derive(Debug, Clone, PartialEq)]
pub struct Pasted {
    pub token: String,
    pub vm_id: String,
    pub vm_name: Option<String>,
    pub endpoint_url: Option<String>,
}

/// Reads what the dashboard's console snippet copies (`{"token", "vm_id", …}`), or a
/// tunnel address (`wss://hatch.metaaivm.com/v1/noise?vm_id=…&auth_token=…`).
pub fn parse_pasted(input: &str) -> Result<Pasted> {
    let input = input.trim();
    let field = |v: &Value, keys: &[&str]| {
        keys.iter().find_map(|k| v[*k].as_str()).map(str::trim).filter(|s| !s.is_empty()).map(String::from)
    };
    let (token, vm_id, vm_name, endpoint_url) = if input.starts_with('{') {
        let v: Value =
            serde_json::from_str(input).map_err(|e| anyhow!("that isn't the JSON the snippet copies: {e}"))?;
        (
            field(&v, &["token", "auth_token", "access_token"]),
            field(&v, &["vm_id", "vmId"]),
            field(&v, &["vm_name", "vmName"]),
            field(&v, &["endpoint_url", "endpointUrl"]),
        )
    } else if let Ok(u) = url::Url::parse(input) {
        let q = |k: &str| u.query_pairs().find(|(n, _)| n == k).map(|(_, v)| v.into_owned()).filter(|v| !v.is_empty());
        (q("auth_token"), q("vm_id"), None, None)
    } else {
        bail!("paste the JSON the snippet copied");
    };
    let token = token.ok_or_else(|| anyhow!("no token in what was pasted"))?;
    let vm_id = vm_id.ok_or_else(|| anyhow!("no vm_id in what was pasted"))?;
    if token.chars().any(char::is_whitespace) || vm_id.chars().any(|c| !(c.is_ascii_alphanumeric() || c == '-')) {
        bail!("the token or vm_id looks damaged; copy it again");
    }
    Ok(Pasted { token, vm_id, vm_name, endpoint_url })
}

/// What a pasted token saves. It has no expiry date, so HiBox keeps it until muse.ai
/// refuses it; the account then asks for a new one.
pub fn pasted_signed(p: &Pasted) -> crate::device::Signed {
    let mut extra: Vec<(&'static str, Value)> =
        vec![("vm_id", p.vm_id.clone().into()), ("pasted", true.into()), ("notary_token", Value::Null)];
    if let Some(n) = &p.vm_name {
        extra.push(("vm_name", n.clone().into()));
    }
    if let Some(e) = &p.endpoint_url {
        extra.push(("endpoint_url", e.clone().into()));
    }
    let raw = extra.iter().map(|(k, v)| ((*k).to_string(), v.clone())).collect();
    let oauth = OAuth {
        access_token: p.token.clone(),
        refresh_token: String::new(),
        expires_at: None,
        email: None,
        account_id: Some(p.vm_id.clone()),
        base_url: None,
        project_id: None,
        raw,
    };
    let short = slug(&p.vm_id).chars().take(8).collect::<String>();
    crate::device::Signed { oauth, file: format!("museai-{short}.json"), extra }
}

/// Opens a tunnel with a pasted token and asks for the chat list, so a bad paste is
/// refused before it becomes an account.
pub async fn check_pasted(p: &Pasted) -> Result<()> {
    let creds = Creds { token: p.token.clone(), notary: None, vm_id: p.vm_id.clone() };
    let tunnel = Tunnel::connect(&creds).await.map_err(|e| {
        if e.downcast_ref::<super::tunnel::Refused>().is_some() {
            anyhow!("muse.ai refused this token; copy a fresh one")
        } else {
            e
        }
    })?;
    let (status, _) = tunnel.call("GET", "/api/session/list", None, std::time::Duration::from_secs(20)).await?;
    if status != 200 {
        bail!("muse.ai answered {status} with this token");
    }
    Ok(())
}

fn raw_str<'a>(raw: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    raw.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

pub fn creds(acct: &Account) -> Result<Creds> {
    match &*acct.cred.read() {
        Credential::OAuth(o) => {
            let vm_id = o
                .account_id
                .clone()
                .or_else(|| raw_str(&o.raw, "vm_id").map(String::from))
                .ok_or_else(|| anyhow!("this muse.ai account has no VM id; sign in again"))?;
            if o.access_token.is_empty() {
                bail!("this muse.ai account has no token yet");
            }
            Ok(Creds {
                token: o.access_token.clone(),
                notary: raw_str(&o.raw, "notary_token").map(String::from),
                vm_id,
            })
        }
        Credential::ApiKey { .. } => bail!("muse.ai accounts sign in through Chrome, not with a key"),
    }
}

/// The Chrome profile an account signed in with.
pub fn profile(o: &OAuth) -> Result<PathBuf> {
    raw_str(&o.raw, "chrome_profile")
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .ok_or_else(|| anyhow!("this muse.ai account's Chrome profile is gone; sign in again"))
}

/// A new token for an account, from its Chrome profile, without a window.
pub async fn refresh(old: &OAuth) -> Result<(OAuth, Vec<(&'static str, Value)>)> {
    if raw_str(&old.raw, "chrome_profile").is_none() {
        bail!("muse.ai refused this account's token; paste a new one");
    }
    let dir = profile(old)?;
    let m = super::chrome::mint(&dir).await?;
    if old.account_id.as_deref().is_some_and(|id| id != m.vm_id) {
        tracing::info!("muse.ai moved this account to another VM");
    }
    Ok(oauth(&m, &dir, Some(old)))
}

// ------------------------------------------------------------------ tunnels

struct Open {
    token: String,
    tunnel: Arc<Tunnel>,
}

static TUNNELS: LazyLock<Mutex<HashMap<String, Open>>> = LazyLock::new(Default::default);

/// The account's open tunnel, or a new one. A token change opens a new one.
pub async fn tunnel(acct: &Account) -> Result<Arc<Tunnel>> {
    let c = creds(acct)?;
    if let Some(open) = TUNNELS.lock().get(&acct.id)
        && open.token == c.token
        && open.tunnel.closed().is_none()
    {
        return Ok(open.tunnel.clone());
    }
    let tunnel = match Tunnel::connect(&c).await {
        Ok(t) => t,
        Err(e) if e.downcast_ref::<Asleep>().is_some() => wake(acct, &c, e).await?,
        Err(e) => return Err(e),
    };
    let tunnel = Arc::new(tunnel);
    TUNNELS.lock().insert(acct.id.clone(), Open { token: c.token, tunnel: tunnel.clone() });
    Ok(tunnel)
}

/// How long a sleeping VM gets to wake up, and how often the tunnel is tried meanwhile.
const WAKE_FOR: Duration = Duration::from_secs(90);
const WAKE_TRY_EVERY: Duration = Duration::from_secs(3);

/// One wake-up at a time: each opens a Chrome window.
static WAKING: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);

/// muse.ai lets an account's VM sleep and wakes it when the web app opens, so a
/// gateway 502 opens muse.ai in a headless Chrome on the account's profile and
/// tries the tunnel until the VM answers. A pasted account has no profile.
async fn wake(acct: &Account, c: &Creds, asleep: anyhow::Error) -> Result<Tunnel> {
    let dir = match &*acct.cred.read() {
        Credential::OAuth(o) if raw_str(&o.raw, "chrome_profile").is_some() => profile(o)?,
        _ => bail!(
            "{asleep:#}: muse.ai's VM for this account is asleep; open muse.ai in a browser to wake it, then try again"
        ),
    };
    let _one = WAKING.lock().await;
    // Another request may have woken it while this one waited.
    if let Ok(t) = Tunnel::connect(c).await {
        return Ok(t);
    }
    tracing::info!(account = %acct.id, "muse.ai VM is asleep; opening muse.ai to wake it");
    let browser = Browser::launch(&dir, true).await?;
    let started = std::time::Instant::now();
    let mut last = asleep;
    let woke = loop {
        tokio::time::sleep(WAKE_TRY_EVERY).await;
        match Tunnel::connect(c).await {
            Ok(t) => break Some(t),
            Err(e) if e.downcast_ref::<Asleep>().is_some() && started.elapsed() < WAKE_FOR => last = e,
            Err(e) => {
                last = e;
                break None;
            }
        }
    };
    browser.close().await;
    match woke {
        Some(t) => {
            tracing::info!(account = %acct.id, secs = started.elapsed().as_secs(), "muse.ai VM woke up");
            Ok(t)
        }
        None => Err(last.context("muse.ai's VM did not wake up")),
    }
}

/// Drops an account's tunnel, so the next request opens one with fresh credentials.
pub fn forget(acct_id: &str) {
    TUNNELS.lock().remove(acct_id);
}

// ------------------------------------------------------------------ sign-in

/// How long the sign-in window waits for the user.
const SIGN_IN_WINDOW: Duration = Duration::from_secs(20 * 60);

/// Opens a Chrome window on a new profile at muse.ai and waits until the page
/// can hand out a token; the window closes then.
pub async fn sign_in(auth_dir: &Path) -> Result<(Browser, PathBuf)> {
    let id = uuid::Uuid::new_v4().simple().to_string();
    let dir = profiles_dir(auth_dir).join(&id[..12]);
    let browser = Browser::launch(&dir, false).await?;
    Ok((browser, dir))
}

/// Polls the sign-in window until it gives a token.
pub async fn wait_signed_in(browser: &mut Browser) -> Result<Minted> {
    let started = std::time::Instant::now();
    let mut last = String::new();
    while started.elapsed() < SIGN_IN_WINDOW {
        tokio::time::sleep(Duration::from_secs(3)).await;
        if !browser.running() {
            bail!("the Chrome window was closed before the sign-in finished");
        }
        match browser.probe().await {
            Ok(Probe::Ready(m)) => return Ok(*m),
            Ok(Probe::Waiting(state)) => {
                if state != last {
                    tracing::debug!(state, "muse.ai sign-in waiting");
                    last = state;
                }
            }
            // The page may be between loads, or on the sign-in provider's site.
            Err(e) => tracing::debug!("muse.ai sign-in probe: {e:#}"),
        }
    }
    bail!("the muse.ai sign-in timed out after 20 minutes")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn minted(avatar: Option<&str>, notary_expires: Option<i64>) -> Minted {
        Minted {
            token: "muse-secret-t".into(),
            notary: Some("endorsement.v1.n".into()),
            vm_id: "f43c4a0e9b".into(),
            vm_name: "f43c4a0e9b".into(),
            endpoint_url: "wss://f43c4a0e9b.metaaivm.com/".into(),
            vm_type: Some("hatch_vm".into()),
            avatar: avatar.map(String::from),
            notary_expires,
        }
    }

    #[test]
    fn a_sign_in_is_saved_under_the_avatar_with_the_vm_and_profile() {
        let s = signed(&minted(Some("Ari Muse"), None), Path::new("/a/muse-chrome/x"));
        assert_eq!(s.file, "museai-ari-muse-f43c4a0e.json");
        assert_eq!(s.oauth.access_token, "muse-secret-t");
        assert_eq!(s.oauth.account_id.as_deref(), Some("f43c4a0e9b"));
        assert!(s.oauth.refresh_token.is_empty());
        let get = |k: &str| s.extra.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone());
        assert_eq!(get("notary_token"), Some("endorsement.v1.n".into()));
        assert_eq!(get("chrome_profile"), Some("/a/muse-chrome/x".into()));
        assert_eq!(signed(&minted(None, None), Path::new("/p")).file, "museai-f43c4a0e.json");
    }

    #[test]
    fn a_pasted_token_is_read_from_the_snippet_json_or_a_tunnel_address() {
        let want = Pasted {
            token: "muse-secret-a.b.c".into(),
            vm_id: "f430b53a-ee7e".into(),
            vm_name: Some("f430".into()),
            endpoint_url: None,
        };
        let json = r#" {"museai":1,"token":"muse-secret-a.b.c","vm_id":"f430b53a-ee7e","vm_name":"f430"} "#;
        assert_eq!(parse_pasted(json).unwrap(), want);
        let url = "wss://hatch.metaaivm.com/v1/noise?vm_id=f430b53a-ee7e&auth_token=muse-secret-a.b.c&app_id=hatch-web";
        assert_eq!(parse_pasted(url).unwrap(), Pasted { vm_name: None, ..want.clone() });
        assert!(parse_pasted(r#"{"token":"x"}"#).is_err());
        assert!(parse_pasted("hello").is_err());
        assert!(parse_pasted(r#"{"token":"a b","vm_id":"x"}"#).is_err());
    }

    #[test]
    fn a_pasted_token_never_expires_and_asks_for_a_new_paste_when_refused() {
        let p = parse_pasted(r#"{"token":"muse-secret-t","vm_id":"f43c4a0e9b"}"#).unwrap();
        let s = pasted_signed(&p);
        assert_eq!(s.file, "museai-f43c4a0e.json");
        assert_eq!(s.oauth.expires_at, None);
        assert_eq!(s.oauth.account_id.as_deref(), Some("f43c4a0e9b"));
        assert_eq!(s.oauth.raw["pasted"], true);
        let err = tokio::runtime::Runtime::new().unwrap().block_on(refresh(&s.oauth)).unwrap_err();
        assert!(format!("{err}").contains("paste a new one"), "{err}");
    }

    #[test]
    fn tokens_are_minted_again_before_the_notary_runs_out_and_twice_a_day() {
        let now = Utc::now();
        let soon = (now + chrono::Duration::hours(3)).timestamp();
        let t = expiry(&minted(None, Some(soon)), now);
        assert!((t - now - chrono::Duration::minutes(150)).num_seconds().abs() < 2);
        let late = (now + chrono::Duration::hours(20)).timestamp();
        assert_eq!(expiry(&minted(None, Some(late)), now), now + chrono::Duration::hours(12));
        assert_eq!(expiry(&minted(None, None), now), now + chrono::Duration::hours(12));
    }

    #[test]
    fn a_refreshed_credential_keeps_operator_fields() {
        let mut base = OAuth::default();
        base.raw.insert("priority".into(), 3.into());
        base.email = Some("label".into());
        let (o, _) = oauth(&minted(None, None), Path::new("/p"), Some(&base));
        assert_eq!(o.raw["priority"], 3);
        assert_eq!(o.raw["vm_id"], "f43c4a0e9b");
        assert_eq!(o.email.as_deref(), Some("label"));
    }
}
