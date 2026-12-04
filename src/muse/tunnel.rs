//! One encrypted WebSocket to an account's Muse VM, carrying many HTTP-like
//! streams. A reader task decrypts frames and hands each stream its events.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use futures::{SinkExt, StreamExt};
use parking_lot::Mutex;
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;

use super::noise::{self, Incoming};

pub const GATEWAY: &str = "wss://hatch.metaaivm.com/v1/noise";
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);

/// What a tunnel needs from an account's sign-in.
#[derive(Clone, Debug)]
pub struct Creds {
    pub token: String,
    pub notary: Option<String>,
    pub vm_id: String,
}

type Streams = Arc<Mutex<HashMap<u64, mpsc::UnboundedSender<Incoming>>>>;

pub struct Tunnel {
    out: mpsc::UnboundedSender<Vec<u8>>,
    streams: Streams,
    next: AtomicU64,
    closed: Arc<Mutex<Option<String>>>,
}

/// Why connecting failed: refused credentials ask for a new token.
#[derive(Debug)]
pub struct Refused(pub String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "muse.ai refused the tunnel: {}", self.0)
    }
}

impl std::error::Error for Refused {}

/// muse.ai's gateway answers 502 to 504 while the account's VM is asleep.
#[derive(Debug)]
pub struct Asleep(pub String);

impl std::fmt::Display for Asleep {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "muse.ai tunnel: {}", self.0)
    }
}

impl std::error::Error for Asleep {}

pub fn url(c: &Creds) -> String {
    let mut q = url::form_urlencoded::Serializer::new(String::new());
    q.append_pair("vm_id", &c.vm_id).append_pair("auth_token", &c.token);
    if let Some(n) = c.notary.as_deref().filter(|n| !n.is_empty()) {
        q.append_pair("notary_token", n);
    }
    q.append_pair("app_id", "hatch-web")
        .append_pair("app_version", "2")
        .append_pair("request_id", &uuid::Uuid::new_v4().to_string());
    format!("{GATEWAY}?{}", q.finish())
}

impl Tunnel {
    pub async fn connect(c: &Creds) -> Result<Tunnel> {
        Self::connect_to(url(c)).await
    }

    async fn connect_to(url: String) -> Result<Tunnel> {
        let (ws, _) = match tokio::time::timeout(HANDSHAKE_TIMEOUT, tokio_tungstenite::connect_async(url)).await {
            Err(_) => bail!("muse.ai tunnel: connect timed out"),
            Ok(Err(tokio_tungstenite::tungstenite::Error::Http(resp))) => {
                let status = resp.status().as_u16();
                let body = resp.body().as_ref().map(|b| String::from_utf8_lossy(b).into_owned()).unwrap_or_default();
                let msg = format!("{status} {}", body.chars().take(200).collect::<String>());
                if matches!(status, 401 | 403) {
                    return Err(Refused(msg).into());
                }
                if matches!(status, 502..=504) {
                    return Err(Asleep(msg).into());
                }
                bail!("muse.ai tunnel: {msg}");
            }
            Ok(r) => r.context("muse.ai tunnel: connect failed")?,
        };
        let (mut sink, mut stream) = ws.split();
        let (hs, m1) = noise::Initiator::start();
        sink.send(Message::Binary(m1.into())).await?;
        let m2 = loop {
            match tokio::time::timeout(HANDSHAKE_TIMEOUT, stream.next()).await {
                Err(_) => bail!("muse.ai tunnel: no handshake answer"),
                Ok(None) => return Err(Refused("closed during the handshake".into()).into()),
                Ok(Some(Err(e))) => bail!("muse.ai tunnel: {e}"),
                Ok(Some(Ok(Message::Binary(b)))) => break b.to_vec(),
                Ok(Some(Ok(Message::Close(f)))) => {
                    let reason = f.map(|f| format!("{} {}", u16::from(f.code), f.reason)).unwrap_or_default();
                    return Err(Refused(format!("closed during the handshake {reason}")).into());
                }
                Ok(Some(Ok(_))) => continue,
            }
        };
        let mut hs = hs;
        let p2 = hs.read_message2(&m2)?;
        if noise::is_rv_challenge(&p2) {
            bail!("this muse.ai account runs a confidential VM, which needs the browser's recovery key; not supported");
        }
        let (m3, mut send, mut recv) = hs.finish();
        sink.send(Message::Binary(m3.into())).await?;

        let streams: Streams = Arc::default();
        let closed: Arc<Mutex<Option<String>>> = Arc::default();
        let (out, mut out_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        // Writer: encrypts in send order, so nonces match what the VM expects.
        tokio::spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                if sink.send(Message::Binary(send.encrypt(&[], &frame).into())).await.is_err() {
                    break;
                }
            }
            let _ = sink.close().await;
        });
        let (streams2, closed2) = (streams.clone(), closed.clone());
        tokio::spawn(async move {
            let mut joiner = noise::Reassembler::default();
            let reason = loop {
                let msg = match stream.next().await {
                    None => break "the VM closed the tunnel".to_string(),
                    Some(Err(e)) => break format!("tunnel error: {e}"),
                    Some(Ok(Message::Binary(b))) => b,
                    Some(Ok(Message::Close(f))) => {
                        break format!(
                            "the VM closed the tunnel {}",
                            f.map(|f| f.reason.to_string()).unwrap_or_default()
                        );
                    }
                    Some(Ok(_)) => continue,
                };
                let frame = match recv.decrypt(&[], &msg) {
                    Ok(f) => f,
                    Err(e) => break format!("{e}"),
                };
                let whole = match joiner.push(&frame) {
                    Ok(Some(w)) => w,
                    Ok(None) => continue,
                    Err(e) => break format!("{e}"),
                };
                match noise::decode_service_response(&whole) {
                    Ok(Some((id, ev))) => {
                        let tx = streams2.lock().get(&id).cloned();
                        if let Some(tx) = tx {
                            let _ = tx.send(ev);
                        }
                    }
                    Ok(None) => {}
                    Err(e) => break format!("{e}"),
                }
            };
            *closed2.lock() = Some(reason);
            // Dropping the senders ends every open stream.
            streams2.lock().clear();
        });
        Ok(Tunnel { out, streams, next: AtomicU64::new(1), closed })
    }

    pub fn closed(&self) -> Option<String> {
        self.closed.lock().clone()
    }

    /// Sends one request; the reply's events arrive on the returned stream.
    pub fn send(&self, verb: &str, path: &str, body: Option<&Value>) -> Result<Reply> {
        if let Some(reason) = self.closed() {
            bail!("muse.ai tunnel closed: {reason}");
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::unbounded_channel();
        self.streams.lock().insert(id, tx);
        let body = body.map(|b| serde_json::to_vec(b).unwrap_or_default()).unwrap_or_default();
        let rid = uuid::Uuid::new_v4().to_string();
        let mut headers = vec![("x-request-id", rid.as_str()), ("x-app-id", "hatch-web"), ("Accept-Encoding", "zstd")];
        if !body.is_empty() {
            headers.insert(0, ("Content-Type", "application/json"));
        }
        let svc = noise::request_frame(id, verb, path, &headers, &body);
        for frame in noise::transport_frames(&svc)? {
            self.out.send(frame).map_err(|_| anyhow!("muse.ai tunnel closed"))?;
        }
        Ok(Reply { id, rx, streams: self.streams.clone(), status: 0, headers: Vec::new(), zstd: None, ended: false })
    }

    /// A whole JSON answer.
    pub async fn call(&self, verb: &str, path: &str, body: Option<&Value>, wait: Duration) -> Result<(u16, Value)> {
        let mut reply = self.send(verb, path, body)?;
        let bytes =
            tokio::time::timeout(wait, reply.all()).await.map_err(|_| anyhow!("muse.ai: {path} timed out"))??;
        let v =
            serde_json::from_slice(&bytes).unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into()));
        Ok((reply.status, v))
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        // Closing the writer's queue closes the socket.
        self.streams.lock().clear();
    }
}

pub struct Reply {
    id: u64,
    rx: mpsc::UnboundedReceiver<Incoming>,
    streams: Streams,
    pub status: u16,
    pub headers: Vec<(String, String)>,
    zstd: Option<noise::Zstd>,
    ended: bool,
}

impl Reply {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }

    fn decode(&mut self, data: Vec<u8>) -> Result<Vec<u8>> {
        if data.is_empty() {
            return Ok(data);
        }
        match &mut self.zstd {
            Some(z) => z.feed(&data),
            None => Ok(data),
        }
    }

    /// The next piece of the (decoded) body; `None` once it has ended.
    pub async fn chunk(&mut self) -> Result<Option<Vec<u8>>> {
        while !self.ended {
            let ev = self.rx.recv().await.ok_or_else(|| anyhow!("muse.ai tunnel closed mid-reply"))?;
            match ev {
                Incoming::Response { status, headers, body, end } => {
                    self.status = status;
                    self.headers = headers;
                    if self.header("content-encoding") == Some("zstd") {
                        self.zstd = Some(noise::Zstd::new()?);
                    }
                    self.ended = end;
                    let body = self.decode(body)?;
                    if !body.is_empty() {
                        return Ok(Some(body));
                    }
                }
                Incoming::Body { data, end } => {
                    self.ended = end;
                    let data = self.decode(data)?;
                    if !data.is_empty() {
                        return Ok(Some(data));
                    }
                }
                Incoming::Reset { code, reason } => bail!("muse.ai reset the stream ({code}): {reason}"),
            }
        }
        Ok(None)
    }

    pub async fn all(&mut self) -> Result<Vec<u8>> {
        let mut out = Vec::new();
        while let Some(c) = self.chunk().await? {
            out.extend(c);
        }
        Ok(out)
    }

    /// Splits an NDJSON body into lines as they arrive.
    pub fn lines(self) -> Lines {
        Lines { reply: self, buf: Vec::new() }
    }
}

impl Drop for Reply {
    fn drop(&mut self) {
        self.streams.lock().remove(&self.id);
    }
}

pub struct Lines {
    reply: Reply,
    buf: Vec<u8>,
}

impl Lines {
    pub async fn next(&mut self) -> Result<Option<Value>> {
        loop {
            if let Some(i) = self.buf.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = self.buf.drain(..=i).collect();
                let line = &line[..line.len() - 1];
                if line.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                return Ok(Some(serde_json::from_slice(line).unwrap_or(Value::Null)));
            }
            match self.reply.chunk().await? {
                Some(c) => self.buf.extend(c),
                None if self.buf.iter().all(u8::is_ascii_whitespace) => return Ok(None),
                None => {
                    let rest = std::mem::take(&mut self.buf);
                    return Ok(Some(serde_json::from_slice(&rest).unwrap_or(Value::Null)));
                }
            }
        }
    }

    pub fn status(&self) -> u16 {
        self.reply.status
    }
}

#[cfg(test)]
mod gateway_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// A gateway that answers every upgrade with `status`.
    async fn gateway(status: &'static str) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let reply = format!("HTTP/1.1 {status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
                let _ = sock.write_all(reply.as_bytes()).await;
            }
        });
        format!("ws://{addr}/v1/noise")
    }

    #[tokio::test]
    async fn a_sleeping_vm_and_a_refused_token_are_told_apart() {
        let asleep = Tunnel::connect_to(gateway("502 Bad Gateway").await).await.err().unwrap();
        assert!(asleep.downcast_ref::<Asleep>().is_some(), "{asleep:#}");
        assert!(asleep.to_string().starts_with("muse.ai tunnel: 502"));
        let refused = Tunnel::connect_to(gateway("403 Forbidden").await).await.err().unwrap();
        assert!(refused.downcast_ref::<Refused>().is_some(), "{refused:#}");
        let other = Tunnel::connect_to(gateway("404 Not Found").await).await.err().unwrap();
        assert!(other.downcast_ref::<Asleep>().is_none() && other.downcast_ref::<Refused>().is_none());
    }
}
