//! One private ticket event connection for the app. REST remains the source of truth.
use crate::{account, AppHandle, DesktopState};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use std::{sync::OnceLock, time::Duration};
use tauri::{Emitter, Manager};
use tokio::sync::watch;
use tokio_tungstenite::{connect_async, tungstenite::Message};

/// The Worker closes expired sockets with this code: reconnect with a fresh upgrade ticket.
const REAUTHENTICATE: u16 = 4001;
const MAX_LIFETIME: Duration = Duration::from_secs(5 * 60);
const PING_INTERVAL: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Changed {
    ticket_id: Option<String>,
    updated_at_ms: Option<u64>,
}

#[derive(Debug, PartialEq)]
enum Frame {
    Ready,
    Changed(Changed),
    PartyInvitesChanged,
    FriendsChanged,
    Ping,
    Pong,
}

fn parse_frame(text: &str) -> Option<Frame> {
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    match value["type"].as_str()? {
        "ready" => Some(Frame::Ready),
        "ping" => Some(Frame::Ping),
        "pong" => Some(Frame::Pong),
        "party_invites_changed" => Some(Frame::PartyInvitesChanged),
        "friends_changed" => Some(Frame::FriendsChanged),
        "ticket_changed" => {
            let id = value["ticketId"].as_str()?;
            if id.is_empty() || id.len() > 64 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
                return None;
            }
            Some(Frame::Changed(Changed { ticket_id: Some(id.into()), updated_at_ms: Some(value["updatedAtMs"].as_u64()?) }))
        }
        _ => None,
    }
}

fn retry_delay(attempt: u32) -> Duration {
    Duration::from_secs((1u64 << attempt.min(6)).min(60))
}

#[derive(Debug, PartialEq)]
enum Failure { AuthLost, Retry }

fn unauthorized(status: u16) -> bool { status == 401 || status == 403 }

/// A lifetime close reconnects at once; any other close backs off.
fn closed(code: Option<u16>) -> Result<(), Failure> {
    if code == Some(REAUTHENTICATE) { Ok(()) } else { Err(Failure::Retry) }
}

/// The bearer is used only in the POST header. Only a single-use ticket enters the URL.
async fn upgrade_url(client: &reqwest::Client, base: &str, token: &str) -> Result<String, Failure> {
    let response = client.post(format!("{base}/v1/tickets/events/token"))
        .bearer_auth(token).send().await.map_err(|_| Failure::Retry)?;
    if unauthorized(response.status().as_u16()) { return Err(Failure::AuthLost); }
    if !response.status().is_success() { return Err(Failure::Retry); }
    let data: serde_json::Value = response.json().await.map_err(|_| Failure::Retry)?;
    let ticket = data["data"]["ticket"].as_str().filter(|s| !s.is_empty()).ok_or(Failure::Retry)?;
    let mut url = url::Url::parse(base).map_err(|_| Failure::Retry)?;
    let scheme = match url.scheme() { "https" => "wss", "http" => "ws", _ => return Err(Failure::Retry) };
    url.set_scheme(scheme).map_err(|_| Failure::Retry)?;
    url.set_path("/v1/tickets/events");
    url.set_query(None);
    url.set_fragment(None);
    url.query_pairs_mut().append_pair("ticket", ticket);
    Ok(url.into())
}

fn account_signal() -> &'static watch::Sender<()> {
    static SIGNAL: OnceLock<watch::Sender<()>> = OnceLock::new();
    SIGNAL.get_or_init(|| watch::channel(()).0)
}

/// Called after sign-in and sign-out: closes the current socket and restarts with the new token.
pub(super) fn account_changed() {
    account_signal().send_replace(());
}

fn token(app: &AppHandle) -> Option<String> {
    account::event_token(&app.state::<DesktopState>().store)
}

async fn changed(app: &AppHandle, payload: Changed) {
    let _ = app.emit("tickets-changed", payload);
    // Uses the same persisted status deduplication as the existing periodic watcher.
    let _ = account::check_resolved(app).await;
}

/// Party hints carry no data: the REST routes stay the source of truth. Spawned so the socket loop
/// keeps answering pings while the requests run.
fn refresh_party(app: &AppHandle, invites: bool, friends: bool) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if invites {
            crate::party::refresh_invites(&app).await;
        }
        if friends {
            crate::party::refresh_friends(&app).await;
        }
    });
}

/// `attempt` restarts at zero once the server accepted the socket, so long sessions keep short reconnect delays.
async fn connected(app: &AppHandle, client: &reqwest::Client, bearer: &str, attempt: &mut u32) -> Result<(), Failure> {
    let url = upgrade_url(client, &account::base_url(), bearer).await?;
    // A refused upgrade only means this single-use ticket is unusable; the next POST decides auth loss.
    let (mut socket, _) = tokio::time::timeout(Duration::from_secs(30), connect_async(url)).await
        .map_err(|_| Failure::Retry)?.map_err(|_| Failure::Retry)?;
    let lifetime = tokio::time::sleep(MAX_LIFETIME);
    tokio::pin!(lifetime);
    let mut ping = tokio::time::interval(PING_INTERVAL);
    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping.tick().await;
    let mut awaiting_pong = false;
    loop {
        // Buffered frames (such as a pong) are read before the ping deadline is judged.
        tokio::select! {
            biased;
            message = socket.next() => {
                match message {
                    Some(Ok(Message::Text(text))) => match parse_frame(&text) {
                        Some(Frame::Ready) => {
                            *attempt = 0;
                            refresh_party(app, true, true);
                            changed(app, Changed { ticket_id: None, updated_at_ms: None }).await;
                        }
                        Some(Frame::Changed(payload)) => changed(app, payload).await,
                        Some(Frame::PartyInvitesChanged) => refresh_party(app, true, false),
                        Some(Frame::FriendsChanged) => refresh_party(app, false, true),
                        Some(Frame::Ping) => socket.send(Message::Text(r#"{"type":"pong"}"#.into())).await.map_err(|_| Failure::Retry)?,
                        Some(Frame::Pong) => awaiting_pong = false,
                        None => {},
                    },
                    Some(Ok(Message::Ping(bytes))) => socket.send(Message::Pong(bytes)).await.map_err(|_| Failure::Retry)?,
                    Some(Ok(Message::Close(frame))) => return closed(frame.map(|frame| u16::from(frame.code))),
                    Some(Err(_)) | None => return Err(Failure::Retry),
                    _ => {},
                }
            }
            _ = &mut lifetime => {
                let _ = socket.close(None).await;
                return Ok(());
            }
            _ = ping.tick() => {
                if awaiting_pong { return Err(Failure::Retry); }
                socket.send(Message::Text(r#"{"type":"ping"}"#.into())).await.map_err(|_| Failure::Retry)?;
                awaiting_pong = true;
            }
        }
    }
}

/// Returns only when the account is no longer accepted.
async fn reconnect(app: &AppHandle, client: &reqwest::Client, bearer: &str) {
    let mut attempt = 0;
    loop {
        match connected(app, client, bearer, &mut attempt).await {
            Err(Failure::AuthLost) => return,
            Ok(()) => attempt = 0,
            Err(Failure::Retry) => {},
        }
        tokio::time::sleep(retry_delay(attempt)).await;
        attempt = attempt.saturating_add(1);
    }
}

pub(super) fn spawn(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let Ok(client) = reqwest::Client::builder().timeout(Duration::from_secs(30)).build() else { return; };
        loop {
            // Subscribing before reading the token means no sign-in/sign-out can be missed.
            let mut changed = account_signal().subscribe();
            if let Some(bearer) = token(&app) {
                // Dropping the connection future closes the socket, including during HTTP/backoff.
                // After auth loss, wait for the account to be reconnected instead of retrying.
                tokio::select! {
                    _ = reconnect(&app, &client, &bearer) => { let _ = changed.changed().await; },
                    _ = changed.changed() => {},
                }
            } else {
                let _ = changed.changed().await;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_frames_only() {
        assert_eq!(parse_frame(r#"{"type":"ready"}"#), Some(Frame::Ready));
        assert_eq!(parse_frame(r#"{"type":"ping"}"#), Some(Frame::Ping));
        assert_eq!(parse_frame(r#"{"type":"pong"}"#), Some(Frame::Pong));
        assert_eq!(parse_frame(r#"{"type":"party_invites_changed"}"#), Some(Frame::PartyInvitesChanged));
        assert_eq!(parse_frame(r#"{"type":"friends_changed","login":"ignored"}"#), Some(Frame::FriendsChanged));
        assert_eq!(parse_frame(r#"{"type":"ticket_changed","ticketId":"t-1","updatedAtMs":12,"description":"never forwarded"}"#),
            Some(Frame::Changed(Changed { ticket_id: Some("t-1".into()), updated_at_ms: Some(12) })));
        for invalid in ["no json", r#"{"type":"ticket_changed","ticketId":"bad/id","updatedAtMs":12}"#,
            r#"{"type":"ticket_changed","ticketId":"t","updatedAtMs":-1}"#, r#"{"type":"secret"}"#] {
            assert_eq!(parse_frame(invalid), None);
        }
    }

    #[test]
    fn retries_are_bounded_and_auth_loss_is_terminal() {
        assert_eq!(retry_delay(0), Duration::from_secs(1));
        assert_eq!(retry_delay(3), Duration::from_secs(8));
        assert_eq!(retry_delay(u32::MAX), Duration::from_secs(60));
        assert!(unauthorized(401));
        assert!(unauthorized(403));
        assert!(!unauthorized(500));
        assert_eq!(closed(Some(REAUTHENTICATE)), Ok(()));
        assert_eq!(closed(Some(1011)), Err(Failure::Retry));
        assert_eq!(closed(None), Err(Failure::Retry));
    }

    #[tokio::test]
    async fn private_bearer_only_in_post_and_ephemeral_ticket_in_upgrade() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buffer = vec![0; 4096];
            let n = stream.read(&mut buffer).await.unwrap();
            let request = String::from_utf8_lossy(&buffer[..n]).to_lowercase();
            assert!(request.starts_with("post /v1/tickets/events/token "));
            assert!(request.contains("authorization: bearer private-bearer"));
            let body = r#"{"data":{"ticket":"single-use","expiresAtMs":123}}"#;
            stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
            drop(stream);
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_hdr_async(stream, |request: &tokio_tungstenite::tungstenite::handshake::server::Request, response| {
                assert_eq!(request.uri().path(), "/v1/tickets/events");
                assert_eq!(request.uri().query(), Some("ticket=single-use"));
                assert!(!request.headers().contains_key("authorization"));
                Ok(response)
            }).await.unwrap();
            socket.send(Message::Text(r#"{"type":"ready"}"#.into())).await.unwrap();
        });
        let client = reqwest::Client::new();
        let url = upgrade_url(&client, &base, "private-bearer").await.unwrap();
        assert!(!url.contains("private-bearer"));
        let (mut socket, _) = connect_async(url).await.unwrap();
        let Message::Text(text) = socket.next().await.unwrap().unwrap() else { panic!("expected ready") };
        assert_eq!(parse_frame(&text), Some(Frame::Ready));
        server.await.unwrap();
    }
}
