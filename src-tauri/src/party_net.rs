//! Network side of Claake Party: the hub socket of one workspace party and the frame handling that
//! keeps its roster, group key, replay position and outbox up to date.
//!
//! `Link::handle_frame` is a pure step (state + incoming frame -> state change + frames to send).
//! The socket loop only moves frames; it never touches the Tauri app, so tests can run two clients
//! in one process against a fake hub.

use crate::party::{now_ms, PartyStateView, SharedParty};
use claakecode_party::{
    EncryptedFrame, GroupCipher, HarnessKind, IdentityKeyPair, PartyMessage, PartySession,
    PresenceStatus, SealedGroupKey,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::VecDeque, sync::Arc, time::Duration};
use tokio::sync::{watch, Notify};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{self, client::IntoClientRequest, http::HeaderValue, Message},
    MaybeTlsStream, WebSocketStream,
};

const PING_INTERVAL: Duration = Duration::from_secs(25);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// A member without the group key asks again at most this often.
const KEY_REQUEST_COOLDOWN_MS: i64 = 5_000;
const MAX_QUEUED: usize = 200;

pub(super) const SIGN_IN_REQUIRED: &str =
    "Connecte ton compte Claake (GitHub) dans Réglages pour utiliser la Party.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Connection {
    Offline,
    Connecting,
    Connected,
    Denied,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PendingInvite {
    pub login: String,
    pub expires_at_ms: i64,
}

/// What the hub frames inside a `party_cipher` carry once decrypted.
#[derive(Serialize, Deserialize)]
struct Envelope {
    v: u32,
    harness: HarnessKind,
    message: PartyMessage,
}

/// Result of one frame: frames to send back and whether the visible state changed.
#[derive(Default)]
pub(super) struct Outcome {
    pub send: Vec<Value>,
    pub changed: bool,
}

pub(super) fn clean_login(raw: &str) -> String {
    raw.trim().trim_start_matches('@').to_ascii_lowercase()
}

fn status_label(status: PresenceStatus) -> &'static str {
    match status {
        PresenceStatus::Online => "online",
        PresenceStatus::Afk => "afk",
        PresenceStatus::Offline => "offline",
    }
}

fn parse_status(raw: &str) -> Option<PresenceStatus> {
    match raw {
        "online" => Some(PresenceStatus::Online),
        "afk" => Some(PresenceStatus::Afk),
        "offline" => Some(PresenceStatus::Offline),
        _ => None,
    }
}

pub(super) fn presence_frame(status: PresenceStatus, chat_visible: bool) -> Value {
    json!({ "type": "party_presence", "status": status_label(status), "chatVisible": chat_visible })
}

pub(super) fn seen_frame(message_id: &str) -> Value {
    json!({ "type": "party_seen", "messageId": message_id, "chatVisible": true })
}

/// Per-party network state: identity, group key, replay position and what still has to be sent.
pub(super) struct Link {
    identity: IdentityKeyPair,
    cipher: Option<GroupCipher>,
    harness: HarnessKind,
    pub connection: Connection,
    pub error: Option<String>,
    last_seq: u64,
    last_key_request_ms: Option<i64>,
    /// Posted messages that were not sent yet (no socket, or no group key).
    outbox: VecDeque<PartyMessage>,
    /// Messages written to the socket since the last pong. They go back to the outbox when the
    /// socket dies, because a silently dead connection swallows what was written to it.
    unconfirmed: VecDeque<PartyMessage>,
    ping_mark: usize,
    /// Presence and read-receipt frames.
    queued: VecDeque<Value>,
    pub pending_invites: Vec<PendingInvite>,
}

impl Link {
    pub(super) fn new(harness: HarnessKind, cipher: Option<GroupCipher>) -> Result<Self, String> {
        Ok(Self {
            identity: IdentityKeyPair::generate().map_err(|e| e.to_string())?,
            cipher,
            harness,
            connection: Connection::Offline,
            error: None,
            last_seq: 0,
            last_key_request_ms: None,
            outbox: VecDeque::new(),
            unconfirmed: VecDeque::new(),
            ping_mark: 0,
            queued: VecDeque::new(),
            pending_invites: Vec::new(),
        })
    }

    pub(super) fn public_key_b64(&self) -> String {
        self.identity.public_key_b64()
    }

    pub(super) fn key_ready(&self) -> bool {
        self.cipher.is_some()
    }

    pub(super) fn queue_message(&mut self, msg: PartyMessage) {
        self.outbox.push_back(msg);
        while self.outbox.len() > MAX_QUEUED {
            self.outbox.pop_front();
        }
    }

    pub(super) fn queue_frame(&mut self, frame: Value) {
        self.queued.push_back(frame);
        while self.queued.len() > MAX_QUEUED {
            self.queued.pop_front();
        }
    }

    pub(super) fn add_pending_invite(&mut self, login: &str, expires_at_ms: i64) {
        self.pending_invites.retain(|i| i.login != login);
        self.pending_invites.push(PendingInvite {
            login: login.to_string(),
            expires_at_ms,
        });
    }

    /// Frames that can go out now: queued presence/receipts, and the outbox once the key is known.
    pub(super) fn take_outgoing(&mut self, party_id: &str) -> Vec<Value> {
        if self.connection != Connection::Connected {
            return Vec::new();
        }
        let mut frames: Vec<Value> = self.queued.drain(..).collect();
        if self.cipher.is_some() {
            while let Some(msg) = self.outbox.pop_front() {
                match self.cipher_frame(party_id, &msg) {
                    Some(frame) => {
                        frames.push(frame);
                        self.unconfirmed.push_back(msg);
                    }
                    None => tracing::warn!("party message could not be encrypted"),
                }
            }
        }
        frames
    }

    pub(super) fn on_ping_sent(&mut self) {
        self.ping_mark = self.unconfirmed.len();
    }

    fn on_pong(&mut self) {
        let confirmed = self.ping_mark.min(self.unconfirmed.len());
        self.unconfirmed.drain(..confirmed);
        self.ping_mark = 0;
    }

    /// The socket is gone: unconfirmed messages are sent again later (receivers deduplicate by id)
    /// and the other members' presence is unknown until the next `party_joined`.
    pub(super) fn on_disconnected(&mut self, session: &mut PartySession, local: &str, now_ms: i64) {
        while let Some(msg) = self.unconfirmed.pop_back() {
            self.outbox.push_front(msg);
        }
        self.ping_mark = 0;
        let others: Vec<String> = session
            .members
            .iter()
            .filter(|m| m.login != local)
            .map(|m| m.login.clone())
            .collect();
        for login in others {
            let _ = session.update_presence(&login, PresenceStatus::Offline, false, now_ms);
        }
    }

    fn cipher_frame(&self, party_id: &str, msg: &PartyMessage) -> Option<Value> {
        let cipher = self.cipher.as_ref()?;
        let plain = serde_json::to_vec(&Envelope {
            v: 1,
            harness: self.harness,
            message: msg.clone(),
        })
        .ok()?;
        let sealed = cipher.encrypt(party_id, &plain).ok()?;
        Some(json!({
            "type": "party_cipher",
            "partyId": party_id,
            "nonceB64": sealed.nonce_b64,
            "ciphertextB64": sealed.ciphertext_b64,
            "keyEpoch": sealed.key_epoch,
        }))
    }

    fn key_request(&mut self, now_ms: i64) -> Option<Value> {
        if self.cipher.is_some() {
            return None;
        }
        if self
            .last_key_request_ms
            .is_some_and(|at| now_ms.saturating_sub(at) < KEY_REQUEST_COOLDOWN_MS)
        {
            return None;
        }
        self.last_key_request_ms = Some(now_ms);
        Some(json!({ "type": "party_key_request" }))
    }

    fn sync_frame(since_seq: u64) -> Value {
        json!({ "type": "party_sync", "sinceSeq": since_seq })
    }

    /// Applies one hub frame to the session and the link.
    pub(super) fn handle_frame(
        &mut self,
        session: &mut PartySession,
        local: &str,
        frame: &Value,
        now_ms: i64,
    ) -> Outcome {
        let mut out = Outcome::default();
        if frame["partyId"].as_str().is_some_and(|id| id != session.id) {
            return out;
        }
        match frame["type"].as_str().unwrap_or_default() {
            "ping" => out.send.push(json!({ "type": "pong" })),
            "pong" => self.on_pong(),
            "party_joined" => self.on_joined(session, local, frame, now_ms, &mut out),
            "party_presence" => self.on_presence(session, local, frame, now_ms, &mut out),
            "party_member_left" => {
                if let Some(login) = frame["login"].as_str().map(clean_login) {
                    out.changed = session
                        .update_presence(&login, PresenceStatus::Offline, false, now_ms)
                        .is_ok();
                }
            }
            "party_seen" => {
                if let (Some(id), Some(login)) =
                    (frame["messageId"].as_str(), frame["login"].as_str())
                {
                    let at = frame["seenAtMs"].as_i64().unwrap_or(now_ms);
                    out.changed = session.record_remote_seen(id, login, at).unwrap_or(false);
                }
            }
            "party_sync_replay" => {
                for item in frame["frames"].as_array().into_iter().flatten() {
                    out.changed |= self.on_cipher(session, item, now_ms);
                }
            }
            "party_cipher" => out.changed = self.on_cipher(session, frame, now_ms),
            "party_key_request" => {
                if let Some(seal) = self.seal_for(session, frame) {
                    out.send.push(seal);
                }
            }
            "party_key_seal" => {
                if self.accept_seal(session, local, frame) {
                    out.send.push(Self::sync_frame(0));
                    out.changed = true;
                }
            }
            "party_error" => {
                let code = frame["code"].as_str().unwrap_or("inconnue");
                self.error = Some(format!("Erreur de la Party : {code}"));
                out.changed = true;
            }
            _ => {}
        }
        out
    }

    fn on_joined(
        &mut self,
        session: &mut PartySession,
        local: &str,
        frame: &Value,
        now_ms: i64,
        out: &mut Outcome,
    ) {
        self.connection = Connection::Connected;
        self.error = None;
        let members = frame["members"].as_array().into_iter().flatten();
        for login in members.filter_map(Value::as_str).map(clean_login) {
            let _ = session.ensure_member(&login, HarnessKind::Classic, now_ms);
        }
        // Peers are the other open sockets; every other member is offline.
        let mut online: Vec<String> = Vec::new();
        for peer in frame["peers"].as_array().into_iter().flatten() {
            let Some(login) = peer["login"].as_str().map(clean_login) else {
                continue;
            };
            let status = peer["presence"]
                .as_str()
                .and_then(parse_status)
                .unwrap_or(PresenceStatus::Online);
            let _ = session.ensure_member(&login, HarnessKind::Classic, now_ms);
            let visible = peer["chatVisible"].as_bool().unwrap_or(false);
            let _ = session.update_presence(&login, status, visible, now_ms);
            online.push(login);
        }
        let others: Vec<String> = session
            .members
            .iter()
            .filter(|m| m.login != local && !online.contains(&m.login))
            .map(|m| m.login.clone())
            .collect();
        for login in others {
            let _ = session.update_presence(&login, PresenceStatus::Offline, false, now_ms);
        }

        let status = session
            .effective_presence(local, now_ms)
            .unwrap_or(PresenceStatus::Online);
        let visible = session
            .members
            .iter()
            .any(|m| m.login == local && m.chat_visible);
        out.send.push(presence_frame(status, visible));
        // A fresh socket always asks again: the cooldown only paces requests inside one socket.
        self.last_key_request_ms = None;
        match self.key_request(now_ms) {
            Some(request) => out.send.push(request),
            None if self.cipher.is_some() => out.send.push(Self::sync_frame(self.last_seq)),
            None => {}
        }
        out.changed = true;
    }

    fn on_presence(
        &mut self,
        session: &mut PartySession,
        local: &str,
        frame: &Value,
        now_ms: i64,
        out: &mut Outcome,
    ) {
        let (Some(login), Some(status)) = (
            frame["login"].as_str().map(clean_login),
            frame["status"].as_str().and_then(parse_status),
        ) else {
            return;
        };
        if login == local {
            return;
        }
        // The hub only relays frames of members, so a login we do not know yet is a new member.
        if session
            .ensure_member(&login, HarnessKind::Classic, now_ms)
            .is_err()
        {
            return;
        }
        let visible = frame["chatVisible"].as_bool().unwrap_or(false);
        out.changed = session
            .update_presence(&login, status, visible, now_ms)
            .is_ok();
        if status == PresenceStatus::Online {
            out.send.extend(self.key_request(now_ms));
        }
    }

    /// Seals the group key for a member that asked for it. Only a holder of the key answers.
    /// The requester may be another device of the same account, so its login can be ours.
    fn seal_for(&self, session: &PartySession, frame: &Value) -> Option<Value> {
        let cipher = self.cipher.as_ref()?;
        let from = clean_login(frame["fromLogin"].as_str()?);
        if from.is_empty() {
            return None;
        }
        let sealed = cipher
            .seal_for_member(&self.identity, frame["pk"].as_str()?, &session.id)
            .ok()?;
        Some(json!({
            "type": "party_key_seal",
            "partyId": session.id,
            "toLogin": from,
            "senderPublicB64": sealed.sender_public_b64,
            "nonceB64": sealed.nonce_b64,
            "ciphertextB64": sealed.ciphertext_b64,
            "keyEpoch": cipher.epoch(),
        }))
    }

    /// The first valid seal wins; later ones are ignored.
    fn accept_seal(&mut self, session: &PartySession, local: &str, frame: &Value) -> bool {
        let unsealed = || -> Option<GroupCipher> {
            if clean_login(frame["toLogin"].as_str()?) != local {
                return None;
            }
            let sealed = SealedGroupKey {
                sender_public_b64: frame["senderPublicB64"].as_str()?.to_string(),
                nonce_b64: frame["nonceB64"].as_str()?.to_string(),
                ciphertext_b64: frame["ciphertextB64"].as_str()?.to_string(),
            };
            let epoch = u32::try_from(frame["keyEpoch"].as_u64()?).ok()?;
            GroupCipher::unseal_from_host(&self.identity, &sealed, &session.id, epoch).ok()
        };
        if self.cipher.is_some() {
            return false;
        }
        match unsealed() {
            Some(cipher) => {
                self.cipher = Some(cipher);
                true
            }
            None => false,
        }
    }

    /// Handles a live or replayed cipher frame. Without the key the frame is skipped, and the
    /// full replay requested after the key arrives brings it back.
    fn on_cipher(&mut self, session: &mut PartySession, frame: &Value, now_ms: i64) -> bool {
        if self.cipher.is_none() {
            return false;
        }
        if let Some(seq) = frame["seq"].as_u64() {
            self.last_seq = self.last_seq.max(seq);
        }
        let Some(from) = frame["fromLogin"].as_str().map(clean_login) else {
            return false;
        };
        self.merge_cipher(session, &from, frame, now_ms)
            .unwrap_or(false)
    }

    fn merge_cipher(
        &self,
        session: &mut PartySession,
        from: &str,
        frame: &Value,
        now_ms: i64,
    ) -> Option<bool> {
        let encrypted = EncryptedFrame {
            key_epoch: u32::try_from(frame["keyEpoch"].as_u64()?).ok()?,
            nonce_b64: frame["nonceB64"].as_str()?.to_string(),
            ciphertext_b64: frame["ciphertextB64"].as_str()?.to_string(),
        };
        let plain = self
            .cipher
            .as_ref()?
            .decrypt(&session.id, &encrypted)
            .ok()?;
        let envelope: Envelope = serde_json::from_slice(&plain).ok()?;
        // The hub names the real sender; a message that claims another author is dropped.
        if envelope.v != 1 || clean_login(&envelope.message.sender_login) != from {
            return None;
        }
        session.ensure_member(from, envelope.harness, now_ms).ok()?;
        session.receive_remote(envelope.message, now_ms).ok()
    }
}

// ---------------------------------------------------------------- socket loop

pub(super) type Emit = Arc<dyn Fn(PartyStateView) + Send + Sync>;
pub(super) type TokenSource = Arc<dyn Fn() -> Option<String> + Send + Sync>;
type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

pub(super) struct ConnectConfig {
    /// HTTP(S) base URL of the Worker; the socket scheme is derived from it.
    pub base: String,
    pub party_id: String,
    pub fingerprint: String,
    pub public_key_b64: String,
    /// Read before every connection attempt, so a new sign-in is picked up.
    pub token: TokenSource,
}

/// Owns one connection task. Dropping the handle stops it.
pub(super) struct ConnHandle {
    wake: Arc<Notify>,
    stop: watch::Sender<bool>,
}

impl ConnHandle {
    /// Tells the task that new frames may be ready.
    pub(super) fn wake(&self) {
        self.wake.notify_one();
    }

    pub(super) fn stop(&self) {
        self.stop.send_replace(true);
    }
}

impl Drop for ConnHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

struct Ctx {
    shared: SharedParty,
    key: String,
    cfg: ConnectConfig,
    emit: Emit,
    wake: Arc<Notify>,
}

impl Ctx {
    fn with_runtime<T>(
        &self,
        f: impl FnOnce(&mut crate::party::PartyRuntime) -> Option<T>,
    ) -> Option<T> {
        let mut runtime = self.shared.lock().ok()?;
        f(&mut runtime)
    }

    fn set_status(&self, connection: Connection, error: Option<String>) {
        let view =
            self.with_runtime(|rt| rt.net_status(&self.key, &self.cfg.party_id, connection, error));
        if let Some(view) = view {
            (self.emit)(view);
        }
    }
}

enum End {
    Stopped,
    AuthLost,
    Denied(String),
    Retry,
}

fn backoff(attempt: u32) -> Duration {
    Duration::from_secs((1u64 << attempt.min(5)).min(30))
}

/// Starts the connection task of the party `key`. It must be called inside a Tokio runtime.
pub(super) fn spawn(
    shared: SharedParty,
    key: String,
    cfg: ConnectConfig,
    emit: Emit,
) -> ConnHandle {
    let wake = Arc::new(Notify::new());
    let (stop_tx, stop_rx) = watch::channel(false);
    let ctx = Ctx {
        shared,
        key,
        cfg,
        emit,
        wake: wake.clone(),
    };
    tokio::spawn(run(ctx, stop_rx));
    ConnHandle {
        wake,
        stop: stop_tx,
    }
}

async fn run(ctx: Ctx, mut stop: watch::Receiver<bool>) {
    let mut attempt = 0u32;
    while !*stop.borrow() {
        ctx.set_status(Connection::Connecting, None);
        match session_once(&ctx, &mut stop, &mut attempt).await {
            End::Stopped => return,
            End::AuthLost => {
                ctx.set_status(Connection::Offline, Some(SIGN_IN_REQUIRED.into()));
                return;
            }
            End::Denied(message) => {
                ctx.set_status(Connection::Denied, Some(message));
                return;
            }
            End::Retry => {
                ctx.set_status(Connection::Offline, None);
                tokio::select! {
                    _ = tokio::time::sleep(backoff(attempt)) => {}
                    _ = stop.changed() => return,
                }
                attempt = attempt.saturating_add(1);
            }
        }
    }
}

/// The bearer goes only in the `Authorization` header, never in the URL.
fn build_request(
    cfg: &ConnectConfig,
    token: &str,
) -> Option<tungstenite::handshake::client::Request> {
    let mut url = url::Url::parse(&cfg.base).ok()?;
    let scheme = match url.scheme() {
        "https" | "wss" => "wss",
        "http" | "ws" => "ws",
        _ => return None,
    };
    url.set_scheme(scheme).ok()?;
    url.set_path("/v1/party/ws");
    url.set_fragment(None);
    url.query_pairs_mut()
        .clear()
        .append_pair("partyId", &cfg.party_id)
        .append_pair("fp", &cfg.fingerprint)
        .append_pair("pk", &cfg.public_key_b64);
    let mut request = url.as_str().into_client_request().ok()?;
    request.headers_mut().insert(
        "Authorization",
        HeaderValue::from_str(&format!("Bearer {token}")).ok()?,
    );
    Some(request)
}

fn denied_message(body: Option<&Vec<u8>>) -> String {
    let value: Value = body
        .and_then(|b| serde_json::from_slice(b).ok())
        .unwrap_or(Value::Null);
    let code = value["error"]["code"]
        .as_str()
        .or_else(|| value["error"].as_str());
    match code {
        Some("repo_mismatch") => "Cette Party concerne un autre dépôt.".into(),
        Some("not_member") => "Tu n'es pas membre de cette Party.".into(),
        Some("party_not_found") => "Cette Party n'existe plus.".into(),
        _ => value["error"]["message"]
            .as_str()
            .unwrap_or("Connexion à la Party refusée.")
            .into(),
    }
}

async fn send_all(socket: &mut Socket, frames: Vec<Value>) -> Result<(), End> {
    for frame in frames {
        socket
            .send(Message::Text(frame.to_string().into()))
            .await
            .map_err(|_| End::Retry)?;
    }
    Ok(())
}

async fn on_text(
    ctx: &Ctx,
    socket: &mut Socket,
    text: &str,
    awaiting_pong: &mut bool,
    attempt: &mut u32,
) -> Result<(), End> {
    let Ok(frame) = serde_json::from_str::<Value>(text) else {
        return Ok(());
    };
    if frame["type"] == "pong" {
        *awaiting_pong = false;
    }
    let Some(update) =
        ctx.with_runtime(|rt| rt.net_frame(&ctx.key, &ctx.cfg.party_id, &frame, now_ms()))
    else {
        // The party was left (or replaced) while the socket was open.
        return Err(End::Stopped);
    };
    if update.connected {
        *attempt = 0;
    }
    if let Some(view) = update.view {
        (ctx.emit)(view);
    }
    send_all(socket, update.send).await
}

/// One connection, from the upgrade to the first failure.
async fn session_once(ctx: &Ctx, stop: &mut watch::Receiver<bool>, attempt: &mut u32) -> End {
    let Some(token) = (ctx.cfg.token)() else {
        return End::AuthLost;
    };
    let Some(request) = build_request(&ctx.cfg, &token) else {
        return End::Denied("Adresse du serveur Claake invalide.".into());
    };
    let connecting = tokio::time::timeout(CONNECT_TIMEOUT, connect_async(request));
    let connected = tokio::select! {
        result = connecting => result,
        _ = stop.changed() => return End::Stopped,
    };
    let mut socket = match connected {
        Ok(Ok((socket, _))) => socket,
        Ok(Err(tungstenite::Error::Http(response))) => {
            return match response.status().as_u16() {
                401 => End::AuthLost,
                403 => End::Denied(denied_message(response.body().as_ref())),
                _ => End::Retry,
            }
        }
        _ => return End::Retry,
    };

    let mut ping = tokio::time::interval(PING_INTERVAL);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping.tick().await;
    let mut awaiting_pong = false;
    loop {
        tokio::select! {
            biased;
            _ = stop.changed() => {
                let _ = socket.close(None).await;
                return End::Stopped;
            }
            message = socket.next() => match message {
                Some(Ok(Message::Text(text))) => {
                    if let Err(end) = on_text(ctx, &mut socket, &text, &mut awaiting_pong, attempt).await {
                        return end;
                    }
                }
                Some(Ok(Message::Ping(bytes))) => {
                    if socket.send(Message::Pong(bytes)).await.is_err() {
                        return End::Retry;
                    }
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return End::Retry,
                _ => {}
            },
            _ = ctx.wake.notified() => {
                let frames = ctx
                    .with_runtime(|rt| rt.net_outgoing(&ctx.key, &ctx.cfg.party_id))
                    .unwrap_or_default();
                if let Err(end) = send_all(&mut socket, frames).await {
                    return end;
                }
            }
            _ = ping.tick() => {
                if awaiting_pong {
                    return End::Retry;
                }
                ctx.with_runtime(|rt| rt.net_ping_sent(&ctx.key, &ctx.cfg.party_id));
                if socket.send(Message::Text(r#"{"type":"ping"}"#.into())).await.is_err() {
                    return End::Retry;
                }
                awaiting_pong = true;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::party::PartyRuntime;
    use claakecode_party::{MessageKind, MessageOrigin, OutboundDraft};
    use std::sync::Mutex as StdMutex;
    use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

    const PARTY: &str = "party_0123456789abcdef0123456789abcdef";
    const KEY: &str = "/w";

    // ------------------------------------------------------------ pure frame handling

    struct Node {
        session: PartySession,
        link: Link,
        login: String,
    }

    impl Node {
        /// `alice` is the host and holds the group key; everybody else has to ask for it.
        fn new(login: &str) -> Self {
            let host = login == "alice";
            let mut session = PartySession::create(
                PARTY,
                "feature",
                "main",
                &"a".repeat(64),
                "alice",
                HarnessKind::Classic,
                0,
            )
            .unwrap();
            if !host {
                session.join(login, HarnessKind::Rlm, 0).unwrap();
            }
            let cipher = host.then(|| GroupCipher::generate(1).unwrap());
            Self {
                session,
                link: Link::new(HarnessKind::Classic, cipher).unwrap(),
                login: login.into(),
            }
        }

        fn on(&mut self, frame: Value, now_ms: i64) -> Outcome {
            self.link
                .handle_frame(&mut self.session, &self.login, &frame, now_ms)
        }

        fn post(&mut self, body: &str, at: i64) -> PartyMessage {
            let draft = OutboundDraft {
                sender_login: self.login.clone(),
                kind: MessageKind::Chat,
                body: body.into(),
                claimed_files: vec![],
                origin: MessageOrigin::Human,
            };
            let (msg, _) = self.session.post(draft, at).unwrap();
            self.link.queue_message(msg.clone());
            msg
        }
    }

    fn types(out: &Outcome) -> Vec<&str> {
        out.send.iter().filter_map(|f| f["type"].as_str()).collect()
    }

    fn joined(members: &[&str], peers: Value) -> Value {
        json!({ "type": "party_joined", "partyId": PARTY, "latestSeq": 0, "members": members, "peers": peers })
    }

    fn from_hub(mut frame: Value, seq: u64, from: &str) -> Value {
        frame["seq"] = json!(seq);
        frame["fromLogin"] = json!(from);
        frame
    }

    /// Runs the whole key flow: bob joins, asks, alice seals, bob unseals.
    fn give_key(alice: &mut Node, bob: &mut Node, now_ms: i64) {
        alice.on(joined(&["alice", "bob"], json!([])), now_ms);
        let out = bob.on(
            joined(
                &["alice", "bob"],
                json!([{"login": "alice", "pk": null, "presence": "online", "chatVisible": false}]),
            ),
            now_ms,
        );
        assert!(types(&out).contains(&"party_key_request"));
        let request = json!({"type": "party_key_request", "fromLogin": "bob", "pk": bob.link.public_key_b64()});
        let sealed = alice.on(request, now_ms).send.remove(0);
        bob.on(from_hub(sealed, 0, "alice"), now_ms);
    }

    #[test]
    fn a_member_without_the_key_asks_a_holder_seals_and_the_first_seal_wins() {
        let (mut alice, mut bob) = (Node::new("alice"), Node::new("bob"));
        assert!(!bob.link.key_ready());
        let out = bob.on(joined(&["alice", "bob"], json!([])), 1_000);
        assert_eq!(types(&out), ["party_presence", "party_key_request"]);

        let request = json!({"type": "party_key_request", "fromLogin": "Bob", "pk": bob.link.public_key_b64()});
        // Without the key nobody can answer.
        assert!(types(&bob.on(request.clone(), 1_100)).is_empty());
        let seal = alice.on(request, 1_100).send.remove(0);
        assert_eq!(seal["type"], "party_key_seal");
        assert_eq!(seal["toLogin"], "bob");
        assert_eq!(seal["keyEpoch"], 1);
        assert!(seal.get("body").is_none() && seal.get("text").is_none());

        // A seal meant for someone else, or for another party, gives nothing.
        let mut other = seal.clone();
        other["toLogin"] = json!("carol");
        assert!(!bob.on(from_hub(other, 0, "alice"), 1_200).changed);
        let mut foreign = seal.clone();
        foreign["partyId"] = json!("party_ffffffffffffffffffffffffffffffff");
        assert!(!bob.on(from_hub(foreign, 0, "alice"), 1_200).changed);
        assert!(!bob.link.key_ready());

        let out = bob.on(from_hub(seal.clone(), 0, "alice"), 1_300);
        assert!(bob.link.key_ready() && out.changed);
        assert_eq!(out.send, [json!({"type": "party_sync", "sinceSeq": 0})]);
        // Later seals are ignored.
        let again = bob.on(from_hub(seal, 0, "alice"), 1_400);
        assert!(!again.changed && again.send.is_empty());
    }

    #[test]
    fn key_requests_follow_presence_at_most_every_five_seconds() {
        let mut bob = Node::new("bob");
        bob.on(joined(&["alice", "bob"], json!([])), 1_000);
        let online = |at| json!({"type": "party_presence", "login": "alice", "status": "online", "chatVisible": false, "at": at});
        assert!(
            types(&bob.on(online(1), 3_000)).is_empty(),
            "too soon after the request at join"
        );
        assert_eq!(types(&bob.on(online(2), 6_500)), ["party_key_request"]);
        assert!(types(&bob.on(online(3), 7_000)).is_empty());
        let away = json!({"type": "party_presence", "login": "alice", "status": "afk", "chatVisible": false});
        assert!(
            types(&bob.on(away, 20_000)).is_empty(),
            "only an online member triggers a request"
        );
    }

    #[test]
    fn cipher_frames_carry_messages_and_replays_never_duplicate() {
        let (mut alice, mut bob) = (Node::new("alice"), Node::new("bob"));
        give_key(&mut alice, &mut bob, 1_000);
        alice.post("hello bob", 1_500);
        let frame = alice.link.take_outgoing(PARTY).remove(0);
        assert_eq!(frame["type"], "party_cipher");
        for forbidden in [
            "body", "text", "content", "message", "diff", "code", "prompt",
        ] {
            assert!(
                frame.get(forbidden).is_none(),
                "{forbidden} must stay inside the ciphertext"
            );
        }
        let live = from_hub(frame, 1, "alice");
        assert!(bob.on(live.clone(), 2_000).changed);
        assert_eq!(bob.session.messages[0].body, "hello bob");
        assert!(bob
            .session
            .members
            .iter()
            .any(|m| m.login == "alice" && m.harness == HarnessKind::Classic));

        let replay = bob.on(
            json!({"type": "party_sync_replay", "frames": [live]}),
            2_100,
        );
        assert!(!replay.changed);
        assert_eq!(bob.session.messages.len(), 1);
        assert_eq!(bob.link.last_seq, 1);
        // After a reconnect a member that holds the key resumes after its last sequence number.
        let out = bob.on(joined(&["alice", "bob"], json!([])), 3_000);
        assert!(out
            .send
            .contains(&json!({"type": "party_sync", "sinceSeq": 1})));
    }

    #[test]
    fn a_cipher_frame_whose_author_differs_from_the_hub_sender_is_dropped() {
        let (mut alice, mut bob) = (Node::new("alice"), Node::new("bob"));
        give_key(&mut alice, &mut bob, 1_000);
        bob.session
            .ensure_member("carol", HarnessKind::Classic, 1_000)
            .unwrap();
        let mut forged = alice.post("I am carol", 1_500);
        forged.sender_login = "carol".into();
        forged.id = "pm_carol_1500_1".into();
        let frame = alice.link.cipher_frame(PARTY, &forged).unwrap();

        assert!(!bob.on(from_hub(frame.clone(), 1, "alice"), 2_000).changed);
        assert!(bob.session.messages.is_empty());
        // The same frame from the real author is fine, so the sender check is what dropped it.
        assert!(bob.on(from_hub(frame, 2, "carol"), 2_100).changed);
        assert_eq!(bob.session.messages.len(), 1);
    }

    #[test]
    fn frames_before_the_key_are_skipped_and_do_not_move_the_replay_position() {
        let (mut alice, mut bob) = (Node::new("alice"), Node::new("bob"));
        alice.on(joined(&["alice", "bob"], json!([])), 1_000);
        bob.on(joined(&["alice", "bob"], json!([])), 1_000);
        alice.post("early", 1_500);
        let frame = from_hub(alice.link.take_outgoing(PARTY).remove(0), 7, "alice");
        assert!(!bob.on(frame, 2_000).changed);
        assert_eq!(bob.link.last_seq, 0);
    }

    #[test]
    fn messages_wait_for_the_connection_and_unconfirmed_ones_are_sent_again() {
        let (mut alice, mut bob) = (Node::new("alice"), Node::new("bob"));
        alice.post("zero", 500);
        assert!(
            alice.link.take_outgoing(PARTY).is_empty(),
            "not connected yet"
        );
        give_key(&mut alice, &mut bob, 1_000);
        let first = alice.link.take_outgoing(PARTY);
        assert_eq!(first.len(), 1);
        assert!(alice.link.take_outgoing(PARTY).is_empty(), "sent once");

        // A pong proves the socket delivered everything written before the ping.
        alice.link.on_ping_sent();
        alice.on(json!({"type": "pong"}), 1_100);
        alice.post("one", 1_200);
        assert_eq!(alice.link.take_outgoing(PARTY).len(), 1);

        // The socket dies before the next pong: only the unconfirmed message goes again.
        alice
            .link
            .on_disconnected(&mut alice.session, "alice", 2_000);
        alice.link.connection = Connection::Offline;
        assert!(alice.link.take_outgoing(PARTY).is_empty());
        alice.on(joined(&["alice", "bob"], json!([])), 3_000);
        let again = alice.link.take_outgoing(PARTY);
        assert_eq!(again.len(), 1);
        bob.on(from_hub(again[0].clone(), 2, "alice"), 3_100);
        assert_eq!(bob.session.messages.len(), 1);
        assert_eq!(bob.session.messages[0].body, "one");
    }

    #[test]
    fn joined_peers_seen_receipts_and_departures_update_the_roster() {
        let mut alice = Node::new("alice");
        let peers = json!([{"login": "bob", "pk": "x", "presence": "afk", "chatVisible": false}]);
        let out = alice.on(joined(&["alice", "bob", "carol"], peers), 1_000);
        assert!(out.changed);
        assert_eq!(alice.link.connection, Connection::Connected);
        let presence = |n: &Node, l: &str| {
            n.session
                .members
                .iter()
                .find(|m| m.login == l)
                .map(|m| m.presence)
        };
        assert_eq!(presence(&alice, "bob"), Some(PresenceStatus::Afk));
        assert_eq!(presence(&alice, "carol"), Some(PresenceStatus::Offline));

        alice.on(json!({"type": "party_presence", "login": "carol", "status": "online", "chatVisible": true}), 1_100);
        assert_eq!(presence(&alice, "carol"), Some(PresenceStatus::Online));
        alice.on(json!({"type": "party_member_left", "login": "carol", "status": "offline", "hostLogin": "alice"}), 1_200);
        assert_eq!(presence(&alice, "carol"), Some(PresenceStatus::Offline));

        let msg = alice.post("read me", 1_300);
        let seen =
            json!({"type": "party_seen", "messageId": msg.id, "login": "bob", "seenAtMs": 1_400});
        assert!(alice.on(seen.clone(), 1_500).changed);
        assert!(!alice.on(seen, 1_600).changed, "one receipt per reader");
        assert_eq!(alice.session.messages[0].seen_by[0].login, "bob");

        // Losing the socket makes everybody else offline until the next join.
        alice
            .link
            .on_disconnected(&mut alice.session, "alice", 2_000);
        assert_eq!(presence(&alice, "bob"), Some(PresenceStatus::Offline));
        assert_eq!(presence(&alice, "alice"), Some(PresenceStatus::Online));
    }

    #[test]
    fn the_socket_request_keeps_the_bearer_out_of_the_url() {
        let cfg = ConnectConfig {
            base: "https://relay.example.com/".into(),
            party_id: PARTY.into(),
            fingerprint: "f".repeat(64),
            public_key_b64: "A".repeat(43) + "=",
            token: Arc::new(|| None),
        };
        let request = build_request(&cfg, "secret-token").unwrap();
        let uri = request.uri().to_string();
        assert!(uri.starts_with("wss://relay.example.com/v1/party/ws?partyId=party_0123"));
        assert!(uri.contains("&fp=") && uri.contains("&pk=AAAA"));
        assert!(!uri.contains("secret-token"));
        assert_eq!(request.headers()["authorization"], "Bearer secret-token");
        let http = ConnectConfig {
            base: "http://127.0.0.1:8787".into(),
            ..cfg
        };
        assert!(build_request(&http, "t")
            .unwrap()
            .uri()
            .to_string()
            .starts_with("ws://127.0.0.1:8787/v1/party/ws?"));
        assert_eq!(backoff(0), Duration::from_secs(1));
        assert_eq!(backoff(3), Duration::from_secs(8));
        assert_eq!(backoff(40), Duration::from_secs(30));
    }

    // ------------------------------------------------------------ fake hub, two clients

    struct Peer {
        login: String,
        pk: String,
        tx: UnboundedSender<Option<String>>,
    }

    #[derive(Default)]
    struct Hub {
        peers: Vec<Peer>,
        seq: u64,
        buffer: Vec<Value>,
        /// Request URI and Authorization header of every upgrade.
        upgrades: Vec<(String, String)>,
    }

    impl Hub {
        fn send_to(&self, who: impl Fn(&Peer) -> bool, frame: &Value) {
            for peer in self.peers.iter().filter(|p| who(p)) {
                let _ = peer.tx.send(Some(frame.to_string()));
            }
        }
    }

    async fn serve(stream: tokio::net::TcpStream, hub: Arc<StdMutex<Hub>>) {
        let mut upgrade = None;
        let socket = tokio_tungstenite::accept_hdr_async(
            stream,
            |request: &tungstenite::handshake::server::Request, response| {
                let auth = request
                    .headers()
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or_default();
                upgrade = Some((request.uri().to_string(), auth.to_string()));
                Ok(response)
            },
        )
        .await
        .unwrap();
        let (uri, auth) = upgrade.unwrap();
        let login = auth
            .strip_prefix("Bearer tok-")
            .expect("bearer header")
            .to_string();
        let pk = url::Url::parse(&format!("ws://hub{uri}"))
            .unwrap()
            .query_pairs()
            .find(|(k, _)| k == "pk")
            .map(|(_, v)| v.into_owned())
            .unwrap();
        let (mut sink, mut source) = socket.split();
        let (tx, mut rx) = unbounded_channel::<Option<String>>();
        tokio::spawn(async move {
            while let Some(item) = rx.recv().await {
                let Some(text) = item else {
                    let close = tungstenite::protocol::CloseFrame {
                        code: tungstenite::protocol::frame::coding::CloseCode::Error,
                        reason: "kicked".into(),
                    };
                    let _ = sink.send(Message::Close(Some(close))).await;
                    break;
                };
                if sink.send(Message::Text(text.into())).await.is_err() {
                    break;
                }
            }
        });
        {
            let mut hub = hub.lock().unwrap();
            hub.upgrades.push((uri, auth));
            let peers: Vec<Value> = hub
                .peers
                .iter()
                .map(|p| json!({"login": p.login, "pk": p.pk, "presence": "online", "chatVisible": false}))
                .collect();
            let joined = json!({"type": "party_joined", "partyId": PARTY, "latestSeq": hub.seq, "members": ["alice", "bob"], "peers": peers});
            let _ = tx.send(Some(joined.to_string()));
            hub.send_to(|_| true, &json!({"type": "party_presence", "login": login, "status": "online", "chatVisible": false}));
            hub.peers.push(Peer {
                login: login.clone(),
                pk: pk.clone(),
                tx: tx.clone(),
            });
        }
        while let Some(Ok(message)) = source.next().await {
            let Message::Text(text) = message else {
                continue;
            };
            let Ok(frame) = serde_json::from_str::<Value>(&text) else {
                continue;
            };
            let mut hub = hub.lock().unwrap();
            let others = |p: &Peer| p.login != login;
            match frame["type"].as_str().unwrap_or_default() {
                "ping" => {
                    let _ = tx.send(Some(json!({"type": "pong"}).to_string()));
                }
                "party_presence" => {
                    let relay = json!({"type": "party_presence", "login": login, "status": frame["status"], "chatVisible": frame["chatVisible"]});
                    hub.send_to(others, &relay);
                }
                "party_seen" => {
                    let relay = json!({"type": "party_seen", "messageId": frame["messageId"], "login": login, "seenAtMs": 1});
                    hub.send_to(others, &relay);
                }
                "party_key_request" => {
                    hub.send_to(
                        others,
                        &json!({"type": "party_key_request", "fromLogin": login, "pk": pk}),
                    );
                }
                "party_key_seal" => {
                    let mut relay = frame.clone();
                    relay["fromLogin"] = json!(login);
                    let to = frame["toLogin"].as_str().unwrap_or_default().to_string();
                    hub.send_to(|p| p.login == to, &relay);
                }
                "party_cipher" => {
                    hub.seq += 1;
                    let mut relay = frame.clone();
                    relay["seq"] = json!(hub.seq);
                    relay["fromLogin"] = json!(login);
                    hub.buffer.push(relay.clone());
                    hub.send_to(others, &relay);
                }
                "party_sync" => {
                    let since = frame["sinceSeq"].as_u64().unwrap_or(0);
                    let frames: Vec<&Value> = hub
                        .buffer
                        .iter()
                        .filter(|f| f["seq"].as_u64() > Some(since))
                        .collect();
                    let _ = tx.send(Some(
                        json!({"type": "party_sync_replay", "frames": frames}).to_string(),
                    ));
                }
                _ => {}
            }
        }
        let mut hub = hub.lock().unwrap();
        hub.peers.retain(|p| !p.tx.same_channel(&tx));
        let left = json!({"type": "party_member_left", "login": login, "status": "offline", "hostLogin": "alice"});
        hub.send_to(|_| true, &left);
    }

    async fn wait_until(what: &str, seconds: u64, mut ready: impl FnMut() -> bool) {
        for _ in 0..seconds * 50 {
            if ready() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("timed out waiting for {what}");
    }

    /// A runtime holding one party: `alice` creates it (and holds the key), anyone else joined it.
    fn runtime_for(login: &str) -> SharedParty {
        let fp = "a".repeat(64);
        let mut session = PartySession::create(
            PARTY,
            "feature",
            "main",
            &fp,
            "alice",
            HarnessKind::Classic,
            now_ms(),
        )
        .unwrap();
        if login != "alice" {
            session.join(login, HarnessKind::Rlm, now_ms()).unwrap();
        }
        let mut rt = PartyRuntime::default();
        rt.install(KEY, session, login, HarnessKind::Classic, login == "alice")
            .unwrap();
        Arc::new(StdMutex::new(rt))
    }

    fn connect(rt: &SharedParty, base: &str, token: &str) {
        let (party_id, fingerprint, public_key_b64) =
            rt.lock().unwrap().connection_params(KEY).unwrap();
        let token = token.to_string();
        let cfg = ConnectConfig {
            base: base.into(),
            party_id: party_id.clone(),
            fingerprint,
            public_key_b64,
            token: Arc::new(move || Some(token.clone())),
        };
        let handle = spawn(rt.clone(), KEY.into(), cfg, Arc::new(|_| {}));
        rt.lock().unwrap().attach_connection(KEY, &party_id, handle);
    }

    fn view(rt: &SharedParty) -> PartyStateView {
        rt.lock().unwrap().view_for(KEY).unwrap()
    }

    fn post(rt: &SharedParty, body: &str) {
        rt.lock()
            .unwrap()
            .post_message(
                KEY,
                MessageKind::Chat,
                body.into(),
                vec![],
                MessageOrigin::Human,
                now_ms(),
            )
            .unwrap();
    }

    fn bodies(rt: &SharedParty) -> Vec<String> {
        view(rt).messages.into_iter().map(|m| m.body).collect()
    }

    fn assert_unique_ids(rt: &SharedParty) {
        let ids: Vec<String> = view(rt).messages.into_iter().map(|m| m.id).collect();
        let mut sorted = ids.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), ids.len(), "duplicate message ids: {ids:?}");
    }

    #[tokio::test]
    async fn two_clients_exchange_the_key_and_messages_through_a_fake_hub_and_resume_after_a_drop()
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let hub = Arc::new(StdMutex::new(Hub::default()));
        let accepting = hub.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(serve(stream, accepting.clone()));
            }
        });

        let (alice, bob) = (runtime_for("alice"), runtime_for("bob"));
        assert!(!view(&bob).key_ready);
        // Posted before the connection exists: it waits in the outbox.
        post(&alice, "written offline");
        connect(&alice, &base, "tok-alice");
        connect(&bob, &base, "tok-bob");

        wait_until("the key reaches bob", 10, || {
            view(&bob).key_ready && view(&bob).connection == Connection::Connected
        })
        .await;
        wait_until("bob receives the offline message", 10, || {
            bodies(&bob) == ["written offline"]
        })
        .await;
        post(&alice, "hello bob");
        wait_until("bob receives hello", 10, || {
            bodies(&bob).contains(&"hello bob".to_string())
        })
        .await;
        post(&bob, "hello alice");
        wait_until("alice receives hello", 10, || {
            bodies(&alice).contains(&"hello alice".to_string())
        })
        .await;
        assert_eq!(view(&alice).messages.len(), 3);
        assert_eq!(view(&bob).messages.len(), 3);
        assert_eq!(view(&bob).messages.last().unwrap().sender_login, "bob");

        {
            let hub = hub.lock().unwrap();
            let (uri, auth) = &hub.upgrades[0];
            assert!(
                uri.starts_with("/v1/party/ws?partyId=party_0123456789abcdef0123456789abcdef&fp=")
            );
            assert!(uri.contains("&pk=") && !uri.contains("tok-"));
            assert!(auth.starts_with("Bearer tok-"));
        }

        // The hub drops bob; alice writes meanwhile; bob reconnects and resumes after its last seq.
        {
            let hub = hub.lock().unwrap();
            for peer in hub.peers.iter().filter(|p| p.login == "bob") {
                let _ = peer.tx.send(None);
            }
        }
        wait_until("bob notices the drop", 10, || {
            view(&bob).connection != Connection::Connected
        })
        .await;
        post(&alice, "while you were away");
        wait_until("bob catches up", 15, || {
            bodies(&bob).contains(&"while you were away".to_string())
        })
        .await;
        assert_eq!(view(&bob).messages.len(), 4);
        assert_unique_ids(&bob);
        assert_unique_ids(&alice);
        assert_eq!(hub.lock().unwrap().upgrades.len(), 3);

        // Leaving stops the connection: the hub sees the socket close.
        bob.lock().unwrap().remove_party(KEY);
        wait_until("the hub sees bob leave", 10, || {
            hub.lock().unwrap().peers.iter().all(|p| p.login != "bob")
        })
        .await;
    }

    // ------------------------------------------------------------ live Worker (run on demand)

    #[derive(serde::Deserialize)]
    struct Who {
        token: String,
        login: String,
    }

    #[derive(serde::Deserialize)]
    struct LiveConfig {
        base: String,
        alice: Who,
        bob: Who,
    }

    /// Runs the real flow against a Worker. `PARTY_E2E_FILE` names a JSON file:
    /// `{"base": "http://127.0.0.1:8787", "alice": {"token", "login"}, "bob": {"token", "login"}}`.
    #[tokio::test]
    #[ignore = "needs a running Worker and PARTY_E2E_FILE"]
    async fn live_flow_friends_invite_key_messages_and_replay_after_reconnect() {
        use reqwest::Method;
        let path = std::env::var("PARTY_E2E_FILE").expect("PARTY_E2E_FILE");
        let cfg: LiveConfig = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let call = |who: &Who, method: Method, path: String, body: Option<Value>| {
            let (base, token) = (cfg.base.clone(), who.token.clone());
            async move { crate::account::api_json(&base, &token, method, &path, body).await }
        };
        let (alice_id, bob_id) = (
            cfg.alice.login.to_ascii_lowercase(),
            cfg.bob.login.to_ascii_lowercase(),
        );

        // Friends: alice asks, bob accepts (both steps tolerate a previous run).
        let _ = call(
            &cfg.alice,
            Method::POST,
            "/v1/friends/request".into(),
            Some(json!({"login": bob_id})),
        )
        .await;
        let bob_friends = call(&cfg.bob, Method::GET, "/v1/friends".into(), None)
            .await
            .unwrap();
        let incoming = bob_friends["friends"].as_array().unwrap().iter().find(|f| {
            f["login"].as_str().map(str::to_ascii_lowercase) == Some(alice_id.clone())
                && f["status"] == "pending_in"
        });
        if let Some(friend) = incoming {
            let id = friend["id"].as_str().unwrap();
            call(
                &cfg.bob,
                Method::POST,
                format!("/v1/friends/{id}/accept"),
                None,
            )
            .await
            .unwrap();
        }

        // Alice creates the party and invites bob; bob lists and accepts.
        let party_id = crate::party::new_party_id();
        let fingerprint =
            claakecode_party::repo_fingerprint("https://github.com/claake/party-e2e.git").unwrap();
        let created = json!({"partyId": party_id, "slug": "e2e", "repoFingerprint": fingerprint});
        call(&cfg.alice, Method::POST, "/v1/party".into(), Some(created))
            .await
            .unwrap();
        let invited = json!({"partyId": party_id, "toLogin": bob_id});
        let invite = call(
            &cfg.alice,
            Method::POST,
            "/v1/party/invites".into(),
            Some(invited),
        )
        .await
        .unwrap();
        let invite_id = invite["inviteId"].as_str().unwrap().to_string();
        let listed = call(&cfg.bob, Method::GET, "/v1/party/invites".into(), None)
            .await
            .unwrap();
        let row = listed["invites"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["id"] == invite_id.as_str())
            .expect("bob sees the invite");
        let parsed = crate::party::parse_invite(row).expect("invite row shape");
        assert_eq!(
            (
                parsed.from_login.to_ascii_lowercase(),
                parsed.party_id.as_str()
            ),
            (alice_id.clone(), party_id.as_str())
        );
        call(
            &cfg.bob,
            Method::POST,
            format!("/v1/party/invites/{invite_id}"),
            Some(json!({"accept": true})),
        )
        .await
        .unwrap();

        // Both desktops connect with their own session of the same party.
        let session_for = |login: &str, creator: bool| {
            let mut session = PartySession::create(
                &party_id,
                "e2e",
                "main",
                &fingerprint,
                &alice_id,
                HarnessKind::Classic,
                now_ms(),
            )
            .unwrap();
            if !creator {
                session.join(login, HarnessKind::Rlm, now_ms()).unwrap();
            }
            let mut rt = PartyRuntime::default();
            rt.install(KEY, session, login, HarnessKind::Classic, creator)
                .unwrap();
            Arc::new(StdMutex::new(rt))
        };
        let (alice, bob) = (session_for(&alice_id, true), session_for(&bob_id, false));
        connect(&alice, &cfg.base, &cfg.alice.token);
        connect(&bob, &cfg.base, &cfg.bob.token);
        wait_until("bob gets the key", 20, || view(&bob).key_ready).await;

        post(&alice, "hello from alice");
        post(&bob, "hello from bob");
        wait_until("bob receives alice", 20, || {
            bodies(&bob).contains(&"hello from alice".to_string())
        })
        .await;
        wait_until("alice receives bob", 20, || {
            bodies(&alice).contains(&"hello from bob".to_string())
        })
        .await;

        // Bob disconnects, alice writes, bob reconnects and replays without duplicates.
        bob.lock().unwrap().detach_connection(KEY);
        wait_until("alice sees bob offline", 15, || {
            view(&alice).members.iter().any(|m| {
                m.login.eq_ignore_ascii_case(&bob_id) && m.presence == PresenceStatus::Offline
            })
        })
        .await;
        post(&alice, "while bob was away");
        connect(&bob, &cfg.base, &cfg.bob.token);
        wait_until("bob replays", 30, || {
            bodies(&bob).contains(&"while bob was away".to_string())
        })
        .await;
        assert_eq!(view(&bob).messages.len(), 3);
        assert_eq!(view(&alice).messages.len(), 3);
        assert_unique_ids(&bob);
        assert_unique_ids(&alice);
    }
}
