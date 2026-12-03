//! The muse.ai tunnel's cryptography and framing: `Noise_XX_25519_AESGCM_SHA256`
//! (client = initiator), the chunked `NoiseTransportFrame`, the `ServiceFrame`
//! envelope, and a streaming zstd decoder for response bodies.
//! See `docs/muse-ai-protocol.md`.

use anyhow::{Result, anyhow, bail};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use ring::hmac;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};

const PROTOCOL: &[u8] = b"Noise_XX_25519_AESGCM_SHA256";
/// Largest payload one transport frame carries.
pub const CHUNK: usize = 65489;
const MAX_CHUNKS: usize = 256;

// ------------------------------------------------------------------ protobuf

pub fn varint(mut n: u64, out: &mut Vec<u8>) {
    loop {
        let b = (n & 0x7f) as u8;
        n >>= 7;
        if n == 0 {
            out.push(b);
            return;
        }
        out.push(b | 0x80);
    }
}

pub fn field_varint(num: u32, v: u64, out: &mut Vec<u8>) {
    varint(u64::from(num) << 3, out);
    varint(v, out);
}

pub fn field_bytes(num: u32, v: &[u8], out: &mut Vec<u8>) {
    varint((u64::from(num) << 3) | 2, out);
    varint(v.len() as u64, out);
    out.extend_from_slice(v);
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Field<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

impl<'a> Field<'a> {
    pub fn int(self) -> u64 {
        match self {
            Field::Varint(v) => v,
            Field::Bytes(_) => 0,
        }
    }
    pub fn bytes(self) -> &'a [u8] {
        match self {
            Field::Bytes(b) => b,
            Field::Varint(_) => &[],
        }
    }
}

fn read_varint(buf: &[u8], i: &mut usize) -> Result<u64> {
    let mut v = 0u64;
    for shift in (0..64).step_by(7) {
        let b = *buf.get(*i).ok_or_else(|| anyhow!("truncated varint"))?;
        *i += 1;
        v |= u64::from(b & 0x7f) << shift;
        if b < 0x80 {
            return Ok(v);
        }
    }
    bail!("varint too long")
}

/// Every field of one message, in wire order.
pub fn parse(buf: &[u8]) -> Result<Vec<(u32, Field<'_>)>> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < buf.len() {
        let key = read_varint(buf, &mut i)?;
        let num = (key >> 3) as u32;
        match key & 7 {
            0 => out.push((num, Field::Varint(read_varint(buf, &mut i)?))),
            2 => {
                let len = read_varint(buf, &mut i)? as usize;
                let end = i.checked_add(len).filter(|e| *e <= buf.len()).ok_or_else(|| anyhow!("truncated field"))?;
                out.push((num, Field::Bytes(&buf[i..end])));
                i = end;
            }
            1 => i += 8,
            5 => i += 4,
            t => bail!("unsupported wire type {t}"),
        }
    }
    if i > buf.len() {
        bail!("truncated message");
    }
    Ok(out)
}

pub fn first<'a>(fields: &[(u32, Field<'a>)], num: u32) -> Option<Field<'a>> {
    fields.iter().find(|(n, _)| *n == num).map(|(_, f)| *f)
}

// ------------------------------------------------------------------ noise

fn hmac256(key: &[u8], parts: &[&[u8]]) -> [u8; 32] {
    let key = hmac::Key::new(hmac::HMAC_SHA256, key);
    let mut ctx = hmac::Context::with_key(&key);
    for p in parts {
        ctx.update(p);
    }
    ctx.sign().as_ref().try_into().expect("32-byte HMAC")
}

fn hkdf2(ck: &[u8; 32], ikm: &[u8]) -> ([u8; 32], [u8; 32]) {
    let prk = hmac256(ck, &[ikm]);
    let a = hmac256(&prk, &[&[1]]);
    let b = hmac256(&prk, &[&a, &[2]]);
    (a, b)
}

/// One direction of an AES-256-GCM Noise cipher (nonce = 4 zero bytes + big-endian counter).
pub struct Cipher {
    key: Option<LessSafeKey>,
    n: u64,
}

impl Cipher {
    fn empty() -> Self {
        Cipher { key: None, n: 0 }
    }

    fn new(k: &[u8; 32]) -> Self {
        let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, k).expect("AES-256 key"));
        Cipher { key: Some(key), n: 0 }
    }

    fn nonce(&mut self) -> Nonce {
        let mut n = [0u8; 12];
        n[4..].copy_from_slice(&self.n.to_be_bytes());
        self.n += 1;
        Nonce::assume_unique_for_key(n)
    }

    pub fn encrypt(&mut self, ad: &[u8], plain: &[u8]) -> Vec<u8> {
        let mut buf = plain.to_vec();
        let nonce = self.nonce();
        if let Some(key) = &self.key {
            key.seal_in_place_append_tag(nonce, Aad::from(ad), &mut buf).expect("AES-GCM seal");
        }
        buf
    }

    pub fn decrypt(&mut self, ad: &[u8], sealed: &[u8]) -> Result<Vec<u8>> {
        let nonce = self.nonce();
        let Some(key) = &self.key else { return Ok(sealed.to_vec()) };
        let mut buf = sealed.to_vec();
        let n = key.open_in_place(nonce, Aad::from(ad), &mut buf).map_err(|_| anyhow!("noise decrypt failed"))?.len();
        buf.truncate(n);
        Ok(buf)
    }
}

struct Symmetric {
    ck: [u8; 32],
    h: [u8; 32],
    c: Cipher,
}

impl Symmetric {
    fn new() -> Self {
        let mut name = [0u8; 32];
        name[..PROTOCOL.len()].copy_from_slice(PROTOCOL);
        let mut s = Symmetric { ck: name, h: name, c: Cipher::empty() };
        s.mix_hash(&[]);
        s
    }

    fn mix_hash(&mut self, data: &[u8]) {
        let mut d = Sha256::new();
        d.update(self.h);
        d.update(data);
        self.h = d.finalize().into();
    }

    fn mix_key(&mut self, ikm: &[u8]) {
        let (ck, k) = hkdf2(&self.ck, ikm);
        self.ck = ck;
        self.c = Cipher::new(&k);
    }

    fn encrypt_and_hash(&mut self, plain: &[u8]) -> Vec<u8> {
        let h = self.h;
        let sealed = self.c.encrypt(&h, plain);
        self.mix_hash(&sealed);
        sealed
    }

    fn decrypt_and_hash(&mut self, sealed: &[u8]) -> Result<Vec<u8>> {
        let h = self.h;
        let plain = self.c.decrypt(&h, sealed)?;
        self.mix_hash(sealed);
        Ok(plain)
    }

    fn split(&self) -> (Cipher, Cipher) {
        let (a, b) = hkdf2(&self.ck, &[]);
        (Cipher::new(&a), Cipher::new(&b))
    }
}

fn secret() -> StaticSecret {
    StaticSecret::from(rand::random::<[u8; 32]>())
}

/// The initiator's side of an XX handshake.
pub struct Initiator {
    sym: Symmetric,
    e: StaticSecret,
    re: [u8; 32],
}

impl Initiator {
    /// Message 1: `e`, then the payload (the client's 32-byte nonce).
    pub fn start() -> (Self, Vec<u8>) {
        let mut sym = Symmetric::new();
        let e = secret();
        let epub = PublicKey::from(&e);
        sym.mix_hash(epub.as_bytes());
        let mut nonce_msg = Vec::new();
        field_bytes(1, &rand::random::<[u8; 32]>(), &mut nonce_msg);
        let mut msg = epub.as_bytes().to_vec();
        msg.extend(sym.encrypt_and_hash(&nonce_msg));
        (Initiator { sym, e, re: [0; 32] }, msg)
    }

    /// Message 2: `e, ee, s, es`, returning the server's payload.
    pub fn read_message2(&mut self, msg: &[u8]) -> Result<Vec<u8>> {
        if msg.len() < 96 {
            bail!("noise message 2 too short ({} bytes)", msg.len());
        }
        self.re.copy_from_slice(&msg[..32]);
        self.sym.mix_hash(&self.re);
        let ee = self.e.diffie_hellman(&PublicKey::from(self.re));
        self.sym.mix_key(ee.as_bytes());
        let rs: [u8; 32] =
            self.sym.decrypt_and_hash(&msg[32..80])?.try_into().map_err(|_| anyhow!("bad server key"))?;
        let es = self.e.diffie_hellman(&PublicKey::from(rs));
        self.sym.mix_key(es.as_bytes());
        self.sym.decrypt_and_hash(&msg[80..])
    }

    /// Message 3: a fresh `s`, `se`, and an empty payload; returns it and the
    /// (send, receive) transport ciphers.
    pub fn finish(mut self) -> (Vec<u8>, Cipher, Cipher) {
        let s = secret();
        let mut msg = self.sym.encrypt_and_hash(PublicKey::from(&s).as_bytes());
        let se = s.diffie_hellman(&PublicKey::from(self.re));
        self.sym.mix_key(se.as_bytes());
        msg.extend(self.sym.encrypt_and_hash(&[]));
        let (send, recv) = self.sym.split();
        (msg, send, recv)
    }
}

/// A confidential VM answers message 2 with an RV challenge, which needs a
/// recovery key that only the browser holds.
pub fn is_rv_challenge(payload: &[u8]) -> bool {
    let Ok(fields) = parse(payload) else { return false };
    let state = first(&fields, 2).map(Field::int);
    let nonce = first(&fields, 3).map(|f| f.bytes().len());
    first(&fields, 1).is_some() && matches!(state, Some(1 | 2)) && nonce == Some(32)
}

// ------------------------------------------------------------------ framing

/// Splits one `ServiceRequest` into `NoiseTransportFrame`s (plain, not yet encrypted).
pub fn transport_frames(service_request: &[u8]) -> Result<Vec<Vec<u8>>> {
    let chunks: Vec<&[u8]> =
        if service_request.is_empty() { vec![&[][..]] } else { service_request.chunks(CHUNK).collect() };
    if chunks.len() > MAX_CHUNKS {
        bail!("request too large for the tunnel ({} bytes)", service_request.len());
    }
    let id = rand::random::<u64>() >> 1;
    let total = chunks.len() as u64;
    Ok(chunks
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let mut f = Vec::with_capacity(c.len() + 24);
            field_varint(1, id, &mut f);
            field_varint(2, i as u64, &mut f);
            field_varint(3, total, &mut f);
            field_bytes(4, c, &mut f);
            f
        })
        .collect())
}

/// Joins transport frames back into whole payloads.
#[derive(Default)]
pub struct Reassembler {
    parts: std::collections::HashMap<u64, Vec<Option<Vec<u8>>>>,
}

impl Reassembler {
    pub fn push(&mut self, frame: &[u8]) -> Result<Option<Vec<u8>>> {
        let f = parse(frame)?;
        let id = first(&f, 1).map(Field::int).unwrap_or(0);
        let index = first(&f, 2).map(Field::int).unwrap_or(0) as usize;
        let total = first(&f, 3).map(Field::int).unwrap_or(1) as usize;
        let payload = first(&f, 4).map(Field::bytes).unwrap_or(&[]);
        if total == 0 || total > MAX_CHUNKS || index >= total {
            bail!("bad transport frame ({index}/{total})");
        }
        if total == 1 {
            return Ok(Some(payload.to_vec()));
        }
        let slots = self.parts.entry(id).or_insert_with(|| vec![None; total]);
        if slots.len() != total {
            bail!("transport frame count changed mid-message");
        }
        slots[index] = Some(payload.to_vec());
        if slots.iter().all(Option::is_some) {
            let slots = self.parts.remove(&id).unwrap_or_default();
            return Ok(Some(slots.into_iter().flatten().flatten().collect()));
        }
        Ok(None)
    }
}

/// `ServiceRequest { service = 0 (daemon); payload = ServiceFrame { stream_id; request } }`.
pub fn request_frame(stream: u64, verb: &str, path: &str, headers: &[(&str, &str)], body: &[u8]) -> Vec<u8> {
    let mut req = Vec::new();
    field_bytes(1, verb.as_bytes(), &mut req);
    field_bytes(2, path.as_bytes(), &mut req);
    for (k, v) in headers {
        let mut h = Vec::new();
        field_bytes(1, k.as_bytes(), &mut h);
        field_bytes(2, v.as_bytes(), &mut h);
        field_bytes(3, &h, &mut req);
    }
    if !body.is_empty() {
        field_bytes(4, body, &mut req);
    }
    field_varint(5, 1, &mut req);
    let mut frame = Vec::new();
    field_varint(1, stream, &mut frame);
    field_bytes(2, &req, &mut frame);
    let mut service = Vec::new();
    field_bytes(2, &frame, &mut service);
    service
}

/// What the VM sent on one stream.
#[derive(Debug, Clone, PartialEq)]
pub enum Incoming {
    Response { status: u16, headers: Vec<(String, String)>, body: Vec<u8>, end: bool },
    Body { data: Vec<u8>, end: bool },
    Reset { code: u64, reason: String },
}

/// Decodes a `ServiceResponse` into its stream id and event.
pub fn decode_service_response(payload: &[u8]) -> Result<Option<(u64, Incoming)>> {
    let outer = parse(payload)?;
    let frame = first(&outer, 1).map(Field::bytes).unwrap_or(&[]);
    if frame.is_empty() {
        bail!("empty ServiceResponse payload");
    }
    let f = parse(frame)?;
    let stream = first(&f, 1).map(Field::int).unwrap_or(0);
    let text = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
    for (num, v) in &f {
        match num {
            3 => {
                let r = parse(v.bytes())?;
                let mut headers = Vec::new();
                for (n, h) in &r {
                    if *n == 2 {
                        let kv = parse(h.bytes())?;
                        let k = first(&kv, 1).map(|f| text(f.bytes())).unwrap_or_default();
                        let val = first(&kv, 2).map(|f| text(f.bytes())).unwrap_or_default();
                        headers.push((k.to_ascii_lowercase(), val));
                    }
                }
                return Ok(Some((
                    stream,
                    Incoming::Response {
                        status: first(&r, 1).map(Field::int).unwrap_or(0) as u16,
                        headers,
                        body: first(&r, 3).map(|f| f.bytes().to_vec()).unwrap_or_default(),
                        end: first(&r, 4).map(Field::int).unwrap_or(0) != 0,
                    },
                )));
            }
            4 => {
                let b = parse(v.bytes())?;
                return Ok(Some((
                    stream,
                    Incoming::Body {
                        data: first(&b, 1).map(|f| f.bytes().to_vec()).unwrap_or_default(),
                        end: first(&b, 2).map(Field::int).unwrap_or(0) != 0,
                    },
                )));
            }
            5 => {
                let r = parse(v.bytes())?;
                return Ok(Some((
                    stream,
                    Incoming::Reset {
                        code: first(&r, 1).map(Field::int).unwrap_or(0),
                        reason: first(&r, 2).map(|f| text(f.bytes())).unwrap_or_default(),
                    },
                )));
            }
            _ => {}
        }
    }
    Ok(None)
}

// ------------------------------------------------------------------ zstd

/// Decodes one stream's body, which may be a single zstd stream or frames back to back.
pub struct Zstd {
    dec: zstd::stream::raw::Decoder<'static>,
}

impl Zstd {
    pub fn new() -> Result<Self> {
        Ok(Zstd { dec: zstd::stream::raw::Decoder::new()? })
    }

    pub fn feed(&mut self, input: &[u8]) -> Result<Vec<u8>> {
        use zstd::stream::raw::{InBuffer, Operation, OutBuffer};
        let mut out = Vec::new();
        let mut buf = vec![0u8; 64 * 1024];
        let mut inb = InBuffer::around(input);
        loop {
            let mut outb = OutBuffer::around(&mut buf[..]);
            let hint = self.dec.run(&mut inb, &mut outb)?;
            let n = outb.pos();
            out.extend_from_slice(&buf[..n]);
            if hint == 0 {
                self.dec.reinit()?;
            }
            if inb.pos() >= input.len() && n < buf.len() {
                return Ok(out);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The responder's side, enough to check the initiator against.
    struct Responder {
        sym: Symmetric,
        s: StaticSecret,
        e: StaticSecret,
        re: [u8; 32],
    }

    impl Responder {
        fn read1_write2(msg1: &[u8], payload: &[u8]) -> (Self, Vec<u8>) {
            let mut sym = Symmetric::new();
            let re: [u8; 32] = msg1[..32].try_into().unwrap();
            sym.mix_hash(&re);
            let p1 = sym.decrypt_and_hash(&msg1[32..]).unwrap();
            assert_eq!(first(&parse(&p1).unwrap(), 1).unwrap().bytes().len(), 32);
            let (e, s) = (secret(), secret());
            let mut out = PublicKey::from(&e).as_bytes().to_vec();
            sym.mix_hash(PublicKey::from(&e).as_bytes());
            sym.mix_key(e.diffie_hellman(&PublicKey::from(re)).as_bytes());
            out.extend(sym.encrypt_and_hash(PublicKey::from(&s).as_bytes()));
            sym.mix_key(s.diffie_hellman(&PublicKey::from(re)).as_bytes());
            out.extend(sym.encrypt_and_hash(payload));
            (Responder { sym, s, e, re }, out)
        }

        fn read3(mut self, msg3: &[u8]) -> (Cipher, Cipher) {
            let rs: [u8; 32] = self.sym.decrypt_and_hash(&msg3[..48]).unwrap().try_into().unwrap();
            self.sym.mix_key(self.e.diffie_hellman(&PublicKey::from(rs)).as_bytes());
            assert!(self.sym.decrypt_and_hash(&msg3[48..]).unwrap().is_empty());
            let _ = (&self.s, self.re);
            let (a, b) = self.sym.split();
            (b, a)
        }
    }

    #[test]
    fn an_xx_handshake_agrees_on_transport_keys_both_ways() {
        let (mut client, m1) = Initiator::start();
        let (server, m2) = Responder::read1_write2(&m1, b"attestation");
        assert_eq!(client.read_message2(&m2).unwrap(), b"attestation");
        let (m3, mut c_send, mut c_recv) = client.finish();
        let (mut s_send, mut s_recv) = server.read3(&m3);
        for i in 0..3 {
            let sealed = c_send.encrypt(&[], format!("up {i}").as_bytes());
            assert_eq!(s_recv.decrypt(&[], &sealed).unwrap(), format!("up {i}").as_bytes());
            let sealed = s_send.encrypt(&[], b"down");
            assert_eq!(c_recv.decrypt(&[], &sealed).unwrap(), b"down");
        }
        let mut tampered = c_send.encrypt(&[], b"x");
        tampered[0] ^= 1;
        assert!(s_recv.decrypt(&[], &tampered).is_err());
    }

    #[test]
    fn a_short_message_two_is_refused() {
        let (mut client, _) = Initiator::start();
        assert!(client.read_message2(&[0; 95]).is_err());
    }

    #[test]
    fn big_requests_are_chunked_and_joined_again() {
        let body = vec![7u8; CHUNK * 2 + 10];
        let frames = transport_frames(&body).unwrap();
        assert_eq!(frames.len(), 3);
        let mut r = Reassembler::default();
        assert_eq!(r.push(&frames[2]).unwrap(), None);
        assert_eq!(r.push(&frames[0]).unwrap(), None);
        assert_eq!(r.push(&frames[1]).unwrap().unwrap(), body);
        assert_eq!(Reassembler::default().push(&transport_frames(b"hi").unwrap()[0]).unwrap().unwrap(), b"hi");
    }

    #[test]
    fn responses_body_chunks_and_resets_decode() {
        let wrap = |frame: Vec<u8>| {
            let mut s = Vec::new();
            field_bytes(1, &frame, &mut s);
            s
        };
        let mut resp = Vec::new();
        field_varint(1, 200, &mut resp);
        let mut h = Vec::new();
        field_bytes(1, b"Content-Encoding", &mut h);
        field_bytes(2, b"zstd", &mut h);
        field_bytes(2, &h, &mut resp);
        let mut frame = Vec::new();
        field_varint(1, 3, &mut frame);
        field_bytes(3, &resp, &mut frame);
        let (stream, ev) = decode_service_response(&wrap(frame)).unwrap().unwrap();
        assert_eq!(stream, 3);
        assert_eq!(
            ev,
            Incoming::Response {
                status: 200,
                headers: vec![("content-encoding".into(), "zstd".into())],
                body: vec![],
                end: false
            }
        );

        let mut chunk = Vec::new();
        field_bytes(1, b"data", &mut chunk);
        field_varint(2, 1, &mut chunk);
        let mut frame = Vec::new();
        field_varint(1, 3, &mut frame);
        field_bytes(4, &chunk, &mut frame);
        assert_eq!(
            decode_service_response(&wrap(frame)).unwrap().unwrap().1,
            Incoming::Body { data: b"data".to_vec(), end: true }
        );

        let mut reset = Vec::new();
        field_varint(1, 6, &mut reset);
        field_bytes(2, b"busy", &mut reset);
        let mut frame = Vec::new();
        field_varint(1, 4, &mut frame);
        field_bytes(5, &reset, &mut frame);
        assert_eq!(
            decode_service_response(&wrap(frame)).unwrap().unwrap().1,
            Incoming::Reset { code: 6, reason: "busy".into() }
        );
    }

    #[test]
    fn request_frames_carry_verb_path_headers_and_body() {
        let svc = request_frame(5, "POST", "/chat/stream", &[("x-app-id", "hatch-web")], b"{}");
        let outer = parse(&svc).unwrap();
        assert_eq!(first(&outer, 1), None, "service 0 is the default");
        let frame = parse(first(&outer, 2).unwrap().bytes()).unwrap();
        assert_eq!(first(&frame, 1).unwrap().int(), 5);
        let req = parse(first(&frame, 2).unwrap().bytes()).unwrap();
        assert_eq!(first(&req, 1).unwrap().bytes(), b"POST");
        assert_eq!(first(&req, 2).unwrap().bytes(), b"/chat/stream");
        assert_eq!(first(&req, 4).unwrap().bytes(), b"{}");
        assert_eq!(first(&req, 5).unwrap().int(), 1);
    }

    #[test]
    fn zstd_bodies_decode_whole_split_and_back_to_back() {
        let a = zstd::bulk::compress(b"{\"a\":1}\n", 3).unwrap();
        let b = zstd::bulk::compress(b"{\"b\":2}\n", 3).unwrap();
        let mut z = Zstd::new().unwrap();
        let mut out = z.feed(&a[..5]).unwrap();
        out.extend(z.feed(&a[5..]).unwrap());
        out.extend(z.feed(&b).unwrap());
        assert_eq!(out, b"{\"a\":1}\n{\"b\":2}\n");
        let mut both = a.clone();
        both.extend(&b);
        assert_eq!(Zstd::new().unwrap().feed(&both).unwrap(), b"{\"a\":1}\n{\"b\":2}\n");
    }

    #[test]
    fn rv_challenges_are_told_apart_from_attestation() {
        let mut c = Vec::new();
        field_bytes(1, b"att", &mut c);
        field_varint(2, 1, &mut c);
        field_bytes(3, &[0; 32], &mut c);
        assert!(is_rv_challenge(&c));
        let mut att = Vec::new();
        field_bytes(2, b"quote", &mut att);
        assert!(!is_rv_challenge(&att));
    }
}
