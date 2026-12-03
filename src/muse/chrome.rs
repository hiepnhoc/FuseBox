//! muse.ai only hands out tunnel tokens to its own web app, so each account keeps
//! a Chrome profile of its own. HiBox opens it in a window for the sign-in, and
//! headless afterwards to get a new token, asking the page through the Chrome
//! DevTools protocol exactly as the web app asks.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

pub const HOME: &str = "https://muse.ai/";

/// What a signed-in muse.ai page gives back.
#[derive(Debug, Clone, PartialEq)]
pub struct Minted {
    pub token: String,
    pub notary: Option<String>,
    pub vm_id: String,
    pub vm_name: String,
    pub endpoint_url: String,
    pub vm_type: Option<String>,
    pub avatar: Option<String>,
    /// Unix seconds when the notary token runs out.
    pub notary_expires: Option<i64>,
}

/// Where the page is in the sign-in.
#[derive(Debug, Clone, PartialEq)]
pub enum Probe {
    Ready(Box<Minted>),
    /// Signed out, or signed in without a VM yet.
    Waiting(String),
}

/// The script the page runs: the same two calls the web app makes.
pub const MINT_JS: &str = r#"(async () => {
  const r = await fetch('/api/session', { credentials: 'include' });
  if (!r.ok) return { state: r.status === 401 ? 'signed_out' : 'session_' + r.status };
  const s = await r.json();
  if (s.status !== 'assigned') return { state: s.status || 'no_vm' };
  const t = await fetch('/api/hatch/token', { method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ vmAddress: s.endpoint_url, vmName: s.vm_name }) });
  if (!t.ok) return { state: 'token_' + t.status };
  const j = await t.json();
  const vm = (s.vms || []).find((v) => v.vm_id === s.vm_id) || {};
  return { state: 'ok', token: j.token, notary: j.notary_token || null, vm_id: s.vm_id, vm_name: s.vm_name,
    endpoint_url: s.endpoint_url, vm_type: s.vm_type || null, avatar: vm.avatar_name || null,
    notary_expires: vm.notary_token_expiration_ts || null };
})()"#;

pub fn parse_probe(v: &Value) -> Probe {
    let s = |k: &str| v[k].as_str().map(str::trim).filter(|s| !s.is_empty()).map(String::from);
    match (v["state"].as_str(), s("token"), s("vm_id")) {
        (Some("ok"), Some(token), Some(vm_id)) => Probe::Ready(Box::new(Minted {
            token,
            notary: s("notary"),
            vm_name: s("vm_name").unwrap_or_else(|| vm_id.clone()),
            vm_id,
            endpoint_url: s("endpoint_url").unwrap_or_default(),
            vm_type: s("vm_type"),
            avatar: s("avatar"),
            notary_expires: v["notary_expires"].as_i64(),
        })),
        (state, _, _) => Probe::Waiting(state.unwrap_or("unknown").to_string()),
    }
}

/// The Chrome binary: `FUSEBOX_CHROME`, then the usual install places.
pub fn chrome_path() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("FUSEBOX_CHROME").map(PathBuf::from).filter(|p| p.exists()) {
        return Some(p);
    }
    let mut candidates: Vec<PathBuf> = vec![
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into(),
        "/Applications/Chromium.app/Contents/MacOS/Chromium".into(),
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge".into(),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe".into(),
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe".into(),
    ];
    if let Some(home) = std::env::var_os("HOME") {
        candidates.push(Path::new(&home).join("Applications/Google Chrome.app/Contents/MacOS/Google Chrome"));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(Path::new(&local).join(r"Google\Chrome\Application\chrome.exe"));
    }
    for name in ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"] {
        for dir in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
            candidates.push(dir.join(name));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// A Chrome running on one account's profile; closed when dropped.
pub struct Browser {
    child: Child,
    pub port: u16,
}

impl Drop for Browser {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Browser {
    pub async fn launch(profile: &Path, headless: bool) -> Result<Browser> {
        let chrome = chrome_path().ok_or_else(|| {
            anyhow!("Google Chrome isn't installed here (set FUSEBOX_CHROME to its path); muse.ai signs in through it")
        })?;
        std::fs::create_dir_all(profile).with_context(|| format!("cannot create {}", profile.display()))?;
        let port_file = profile.join("DevToolsActivePort");
        let _ = std::fs::remove_file(&port_file);
        let mut cmd = Command::new(&chrome);
        cmd.arg(format!("--user-data-dir={}", profile.display()))
            .arg("--remote-debugging-port=0")
            .arg("--no-first-run")
            .arg("--no-default-browser-check")
            .arg("--disable-background-networking")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if headless {
            cmd.arg("--headless=new");
        } else {
            cmd.arg("--new-window").arg("--window-size=1100,860");
        }
        cmd.arg(HOME);
        let child = cmd.spawn().with_context(|| format!("cannot start {}", chrome.display()))?;
        let mut browser = Browser { child, port: 0 };
        for _ in 0..150 {
            if let Some(port) = std::fs::read_to_string(&port_file)
                .ok()
                .and_then(|t| t.lines().next().and_then(|l| l.trim().parse::<u16>().ok()))
            {
                browser.port = port;
                return Ok(browser);
            }
            if let Ok(Some(status)) = browser.child.try_wait() {
                bail!("Chrome quit at once ({status}); is this profile already open in another window?");
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        bail!("Chrome did not open its DevTools port")
    }

    pub fn running(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// Closes Chrome the way its own menu does, so the sign-in cookies reach the
    /// profile on disk; killing it could lose the last few seconds of them.
    pub async fn close(mut self) {
        let asked = async {
            let http = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(3)).build()?;
            let v: Value =
                http.get(format!("http://127.0.0.1:{}/json/version", self.port)).send().await?.json().await?;
            let ws_url = v["webSocketDebuggerUrl"].as_str().ok_or_else(|| anyhow!("no browser debugger address"))?;
            let (mut ws, _) = tokio_tungstenite::connect_async(ws_url).await?;
            ws.send(Message::Text(json!({"id": 1, "method": "Browser.close"}).to_string().into())).await?;
            Ok::<_, anyhow::Error>(())
        }
        .await;
        if asked.is_ok() {
            for _ in 0..100 {
                if !self.running() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
        // Drop kills what is left.
    }

    /// Runs `expr` in the muse.ai tab and returns its (awaited) value.
    pub async fn eval(&self, expr: &str) -> Result<Value> {
        let http = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5)).build()?;
        let targets: Value = http.get(format!("http://127.0.0.1:{}/json/list", self.port)).send().await?.json().await?;
        let page = targets
            .as_array()
            .into_iter()
            .flatten()
            .filter(|t| t["type"] == "page")
            .find(|t| t["url"].as_str().is_some_and(|u| u.starts_with("https://muse.ai")))
            .ok_or_else(|| anyhow!("no muse.ai tab is open"))?;
        let ws_url = page["webSocketDebuggerUrl"].as_str().ok_or_else(|| anyhow!("the tab has no debugger address"))?;
        let (mut ws, _) = tokio_tungstenite::connect_async(ws_url).await.context("cannot reach the muse.ai tab")?;
        let req = json!({ "id": 1, "method": "Runtime.evaluate",
            "params": { "expression": expr, "awaitPromise": true, "returnByValue": true } });
        ws.send(Message::Text(req.to_string().into())).await?;
        let answer = tokio::time::timeout(Duration::from_secs(30), async {
            while let Some(msg) = ws.next().await {
                if let Message::Text(t) = msg? {
                    let v: Value = serde_json::from_str(&t)?;
                    if v["id"] == 1 {
                        return Ok::<_, anyhow::Error>(v);
                    }
                }
            }
            bail!("the muse.ai tab closed")
        })
        .await
        .map_err(|_| anyhow!("the muse.ai tab did not answer"))??;
        let _ = ws.close(None).await;
        if let Some(e) = answer["result"]["exceptionDetails"].as_object() {
            bail!("the page script failed: {}", e.get("text").and_then(Value::as_str).unwrap_or("error"));
        }
        Ok(answer["result"]["result"]["value"].clone())
    }

    pub async fn probe(&self) -> Result<Probe> {
        Ok(parse_probe(&self.eval(MINT_JS).await?))
    }
}

/// A new token from a profile that is already signed in, without showing a window.
pub async fn mint(profile: &Path) -> Result<Minted> {
    let browser = Browser::launch(profile, true).await?;
    let mut last = String::from("the page did not load");
    let mut answer = None;
    // The web app may need a moment (and a VM wake-up) before it answers.
    for _ in 0..30 {
        tokio::time::sleep(Duration::from_secs(2)).await;
        match browser.probe().await {
            Ok(Probe::Ready(m)) => {
                answer = Some(Ok(*m));
                break;
            }
            Ok(Probe::Waiting(state)) if state == "signed_out" => {
                answer = Some(Err(anyhow!("muse.ai signed this account out; sign in again")));
                break;
            }
            Ok(Probe::Waiting(state)) => last = state,
            Err(e) => last = format!("{e:#}"),
        }
    }
    // Closing cleanly keeps any cookies the page just renewed.
    browser.close().await;
    answer.unwrap_or_else(|| Err(anyhow!("muse.ai gave no token: {last}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_ready_page_gives_the_token_and_vm() {
        let v = json!({"state":"ok","token":"muse-secret-x","notary":"endorsement.v1.y","vm_id":"f43","vm_name":"f43",
            "endpoint_url":"wss://f43.metaaivm.com/","vm_type":"hatch_vm","avatar":"Ari","notary_expires":1796343574});
        let Probe::Ready(m) = parse_probe(&v) else { panic!("not ready") };
        assert_eq!(m.token, "muse-secret-x");
        assert_eq!(m.notary.as_deref(), Some("endorsement.v1.y"));
        assert_eq!(m.vm_id, "f43");
        assert_eq!(m.avatar.as_deref(), Some("Ari"));
        assert_eq!(m.notary_expires, Some(1796343574));
    }

    #[test]
    fn anything_short_of_a_token_is_still_waiting() {
        assert_eq!(parse_probe(&json!({"state":"signed_out"})), Probe::Waiting("signed_out".into()));
        assert_eq!(parse_probe(&json!({"state":"ok","vm_id":"x"})), Probe::Waiting("ok".into()));
        assert_eq!(parse_probe(&Value::Null), Probe::Waiting("unknown".into()));
    }
}
