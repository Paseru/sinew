//! Host integration for Claake Party (up to 6 members, shared chat, bounded context digest
//! shared by BOTH Classic chat (`turns.rs`) and RLM chat (`rlm.rs`), and isolated worktrees).
//! Invites and friends go through the Worker REST API; the shared chat travels end-to-end
//! encrypted over the party hub socket (`party_net.rs`).

use crate::party_net::{self, Connection, ConnHandle, Link, PendingInvite, SIGN_IN_REQUIRED};
use crate::*;
use claakecode_party::{
    build_conflict_packet, integration_branch_name, member_branch_name, repo_fingerprint,
    ConflictPacket, GroupCipher, HarnessKind, MessageKind, MessageOrigin, OutboundDraft,
    PartyMember, PartyMessage, PartySession, PresenceStatus, PublishMode, MAX_AUTO_REPLIES,
};

pub(super) const PARTY_UPDATED_EVENT: &str = "party-updated";
const PARTY_INVITES_EVENT: &str = "party-invites";
const PARTY_INVITE_RECEIVED_EVENT: &str = "party-invite-received";
const PARTY_FRIENDS_EVENT: &str = "party-friends-changed";
const NOTIFICATION_TITLE: &str = "Claake Party";
pub(super) type SharedParty = Arc<StdMutex<PartyRuntime>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PartyFriendView {
    pub id: String,
    pub login: String,
    pub online: bool,
    pub same_repo: bool,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PartyInvite {
    pub id: String,
    pub party_id: String,
    pub slug: String,
    pub from_login: String,
    pub repo_fingerprint: String,
    pub expires_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PartyStateView {
    pub active: bool,
    pub party_id: Option<String>,
    pub slug: Option<String>,
    pub base_branch: Option<String>,
    pub integration_branch: Option<String>,
    pub repo_fingerprint: Option<String>,
    pub publish_mode: String,
    pub max_auto_replies: u32,
    pub auto_replies_used: u32,
    pub share_context_with_agent: bool,
    pub members: Vec<PartyMember>,
    pub messages: Vec<PartyMessage>,
    pub worktree_path: Option<String>,
    pub connection: Connection,
    pub key_ready: bool,
    pub local_login: Option<String>,
    /// Invites this desktop sent for the active party, until the login joins or the invite expires.
    pub pending_invites: Vec<PendingInvite>,
    /// Why the hub connection is closed or refused, in French, when it is.
    pub connection_error: Option<String>,
}

impl PartyStateView {
    fn inactive(repo_fp: Option<String>, local_login: Option<String>) -> Self {
        Self {
            active: false,
            party_id: None,
            slug: None,
            base_branch: None,
            integration_branch: None,
            repo_fingerprint: repo_fp,
            publish_mode: "manual".into(),
            max_auto_replies: MAX_AUTO_REPLIES,
            auto_replies_used: 0,
            share_context_with_agent: true,
            members: Vec::new(),
            messages: Vec::new(),
            worktree_path: None,
            connection: Connection::Offline,
            key_ready: false,
            local_login,
            pending_invites: Vec::new(),
            connection_error: None,
        }
    }
}

struct WorkspaceParty {
    session: PartySession,
    local_login: String,
    worktree_path: Option<String>,
    link: Link,
    conn: Option<ConnHandle>,
}

impl WorkspaceParty {
    fn view(&self) -> PartyStateView {
        let now = now_ms();
        let session = &self.session;
        let (publish_mode, max_auto_replies) = match session.publish_mode {
            PublishMode::Manual => ("manual".to_string(), MAX_AUTO_REPLIES),
            PublishMode::BoundedAuto { max_replies } => {
                ("bounded_auto".to_string(), max_replies.min(MAX_AUTO_REPLIES))
            }
        };
        PartyStateView {
            active: true,
            party_id: Some(session.id.clone()),
            slug: Some(session.slug.clone()),
            base_branch: Some(session.base_branch.clone()),
            integration_branch: Some(integration_branch_name(&session.slug)),
            repo_fingerprint: Some(session.repo_fingerprint.clone()),
            publish_mode,
            max_auto_replies,
            auto_replies_used: session.auto_replies_used,
            share_context_with_agent: session.share_context_with_agent,
            members: session
                .members
                .iter()
                .map(|m| {
                    let mut copy = m.clone();
                    if let Some(eff) = session.effective_presence(&m.login, now) {
                        copy.presence = eff;
                    }
                    copy
                })
                .collect(),
            messages: session.messages.clone(),
            worktree_path: self.worktree_path.clone(),
            connection: self.link.connection,
            key_ready: self.link.key_ready(),
            local_login: Some(self.local_login.clone()),
            pending_invites: self
                .link
                .pending_invites
                .iter()
                .filter(|i| {
                    // An offline member may be invited again to rejoin, so only present members hide it.
                    i.expires_at_ms > now
                        && !session
                            .members
                            .iter()
                            .any(|m| m.login == i.login && m.presence != PresenceStatus::Offline)
                })
                .cloned()
                .collect(),
            connection_error: self.link.error.clone(),
        }
    }

    fn wake(&self) {
        if let Some(conn) = &self.conn {
            conn.wake();
        }
    }
}

#[derive(Debug, Clone)]
pub(super) struct PartyLoopbackInfo {
    pub url: String,
    pub token: String,
}

/// What the connection task needs after one hub frame.
pub(super) struct NetUpdate {
    pub send: Vec<serde_json::Value>,
    pub view: Option<PartyStateView>,
    pub connected: bool,
}

#[derive(Default)]
pub(super) struct PartyRuntime {
    workspaces: HashMap<String, WorkspaceParty>,
    loopback: Option<PartyLoopbackInfo>,
    /// Invite and friend-request ids already announced, so each one notifies once.
    known_invites: HashSet<String>,
    known_friend_requests: HashSet<String>,
}

impl PartyRuntime {
    fn has_group(&self, workspace_key: &str) -> bool {
        self.workspaces.contains_key(workspace_key)
    }

    pub(super) fn context_digest_for(&self, workspace_key: &str, now_ms: i64) -> Option<String> {
        let active = self.workspaces.get(workspace_key)?;
        active
            .session
            .build_context_digest(&active.local_login, now_ms)
    }

    /// Registers the party of a workspace. The creator also holds the group key.
    pub(super) fn install(
        &mut self,
        workspace_key: &str,
        session: PartySession,
        local_login: &str,
        harness: HarnessKind,
        creator: bool,
    ) -> std::result::Result<PartyStateView, String> {
        let cipher = if creator {
            Some(GroupCipher::generate(1).map_err(|e| e.to_string())?)
        } else {
            None
        };
        let entry = WorkspaceParty {
            session,
            local_login: party_net::clean_login(local_login),
            worktree_path: None,
            link: Link::new(harness, cipher)?,
            conn: None,
        };
        let view = entry.view();
        self.workspaces.insert(workspace_key.to_string(), entry);
        Ok(view)
    }

    /// Every posting path (UI, Classic tool, RLM loopback) ends here, so the hub send hook is here.
    pub(super) fn post_message(
        &mut self,
        workspace_key: &str,
        kind: MessageKind,
        body: String,
        claimed_files: Vec<String>,
        origin: MessageOrigin,
        now_ms: i64,
    ) -> std::result::Result<(PartyStateView, PartyMessage), String> {
        let entry = self
            .workspaces
            .get_mut(workspace_key)
            .ok_or_else(|| "aucune Party active sur ce dépôt".to_string())?;
        let (msg, _wake) = entry
            .session
            .post(
                OutboundDraft {
                    sender_login: entry.local_login.clone(),
                    kind,
                    body,
                    claimed_files,
                    origin,
                },
                now_ms,
            )
            .map_err(|e| e.to_string())?;
        entry.link.queue_message(msg.clone());
        entry.wake();
        Ok((entry.view(), msg))
    }

    /// Agent tool posts carry no user approval, so they are never marked as approved.
    pub(super) fn post_from_agent(
        &mut self,
        workspace_key: &str,
        kind: MessageKind,
        body: String,
        claimed_files: Vec<String>,
        now_ms: i64,
    ) -> std::result::Result<(PartyStateView, PartyMessage), String> {
        self.post_message(workspace_key, kind, body, claimed_files, MessageOrigin::AgentPosted, now_ms)
    }

    pub(super) fn set_policy(
        &mut self,
        workspace_key: &str,
        share_context_with_agent: bool,
        publish_mode: PublishMode,
    ) -> std::result::Result<PartyStateView, String> {
        let entry = self
            .workspaces
            .get_mut(workspace_key)
            .ok_or_else(|| "aucune Party active sur ce dépôt".to_string())?;
        entry.session.share_context_with_agent = share_context_with_agent;
        entry.session.publish_mode = publish_mode;
        Ok(entry.view())
    }

    /// Party id, repository fingerprint and public key the hub connection is opened with.
    pub(super) fn connection_params(&self, workspace_key: &str) -> Option<(String, String, String)> {
        let entry = self.workspaces.get(workspace_key)?;
        Some((
            entry.session.id.clone(),
            entry.session.repo_fingerprint.clone(),
            entry.link.public_key_b64(),
        ))
    }

    pub(super) fn attach_connection(&mut self, workspace_key: &str, party_id: &str, conn: ConnHandle) {
        if let Some(entry) = self.party_mut(workspace_key, party_id) {
            entry.conn = Some(conn);
        }
    }

    /// The entry of `party_id`, so a stale connection task never touches a newer party.
    fn party_mut(&mut self, workspace_key: &str, party_id: &str) -> Option<&mut WorkspaceParty> {
        self.workspaces
            .get_mut(workspace_key)
            .filter(|entry| entry.session.id == party_id)
    }

    pub(super) fn net_status(
        &mut self,
        workspace_key: &str,
        party_id: &str,
        connection: Connection,
        error: Option<String>,
    ) -> Option<PartyStateView> {
        let entry = self.party_mut(workspace_key, party_id)?;
        if entry.link.connection == connection && entry.link.error == error {
            return None;
        }
        if matches!(connection, Connection::Offline | Connection::Denied) {
            entry
                .link
                .on_disconnected(&mut entry.session, &entry.local_login, now_ms());
        }
        entry.link.connection = connection;
        entry.link.error = error;
        Some(entry.view())
    }

    pub(super) fn net_frame(
        &mut self,
        workspace_key: &str,
        party_id: &str,
        frame: &serde_json::Value,
        now_ms: i64,
    ) -> Option<NetUpdate> {
        let entry = self.party_mut(workspace_key, party_id)?;
        let outcome = entry
            .link
            .handle_frame(&mut entry.session, &entry.local_login, frame, now_ms);
        let mut send = outcome.send;
        send.extend(entry.link.take_outgoing(party_id));
        Some(NetUpdate {
            send,
            view: outcome.changed.then(|| entry.view()),
            connected: entry.link.connection == Connection::Connected,
        })
    }

    pub(super) fn net_outgoing(
        &mut self,
        workspace_key: &str,
        party_id: &str,
    ) -> Option<Vec<serde_json::Value>> {
        Some(self.party_mut(workspace_key, party_id)?.link.take_outgoing(party_id))
    }

    pub(super) fn net_ping_sent(&mut self, workspace_key: &str, party_id: &str) -> Option<()> {
        self.party_mut(workspace_key, party_id)?.link.on_ping_sent();
        Some(())
    }

    #[cfg(test)]
    pub(super) fn view_for(&self, workspace_key: &str) -> Option<PartyStateView> {
        self.workspaces.get(workspace_key).map(WorkspaceParty::view)
    }

    /// Drops the connection handle, which stops the connection task.
    #[cfg(test)]
    pub(super) fn detach_connection(&mut self, workspace_key: &str) {
        if let Some(entry) = self.workspaces.get_mut(workspace_key) {
            entry.conn = None;
        }
    }

    #[cfg(test)]
    pub(super) fn remove_party(&mut self, workspace_key: &str) {
        self.workspaces.remove(workspace_key);
    }

    pub(super) fn read_messages_xml(
        &self,
        workspace_key: &str,
        limit: usize,
    ) -> std::result::Result<String, String> {
        let entry = self
            .workspaces
            .get(workspace_key)
            .ok_or_else(|| "aucune Party active sur ce dépôt".to_string())?;
        let channel = integration_branch_name(&entry.session.slug);
        let take_n = limit.clamp(1, 10);
        let lines: Vec<String> = entry
            .session
            .messages
            .iter()
            .rev()
            .take(take_n)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .map(|m| {
                let safe = m
                    .body
                    .replace("</party_messages", "<\\/party_messages")
                    .replace(['\r', '\n'], " ");
                format!("- [{}] @{}: {}", m.kind.label(), m.sender_login, safe)
            })
            .collect();
        let body = if lines.is_empty() {
            "(aucun message dans le chat commun pour le moment)".to_string()
        } else {
            lines.join("\n")
        };
        let mut bounded: String = body.chars().take(1_450).collect();
        if body.chars().count() > 1_450 {
            bounded.push('…');
        }
        Ok(format!(
            "<party_messages channel=\"{channel}\" untrusted=\"true\">\n{bounded}\n</party_messages>"
        ))
    }
}

fn parse_message_kind(raw: &str) -> MessageKind {
    match raw.trim().to_ascii_lowercase().as_str() {
        "chat" => MessageKind::Chat,
        "claim" => MessageKind::Claim,
        "contract" => MessageKind::Contract,
        "question" => MessageKind::Question,
        "conflict" => MessageKind::Conflict,
        "sync" => MessageKind::Sync,
        _ => MessageKind::Intent,
    }
}

struct DesktopPartyBridge {
    app: AppHandle,
    party: SharedParty,
    workspace_key: String,
    _conversation_id: String,
}

impl claakecode_app::PartyToolBridge for DesktopPartyBridge {
    fn post(
        &self,
        kind: &str,
        body: &str,
        claimed_files: Vec<String>,
        _include_chat_id: bool,
    ) -> std::result::Result<claakecode_app::PartyPostReceipt, String> {
        let parsed_kind = parse_message_kind(kind);
        let full_body: String = body
            .trim()
            .chars()
            .take(claakecode_party::MAX_MESSAGE_CHARS)
            .collect();
        let (view, receipt) = {
            let mut rt = self
                .party
                .lock()
                .map_err(|_| "party lock poisoned".to_string())?;
            let (view, msg) = rt.post_from_agent(
                &self.workspace_key,
                parsed_kind,
                full_body,
                claimed_files,
                now_ms(),
            )?;
            let channel = view
                .integration_branch
                .clone()
                .unwrap_or_else(|| format!("party/{}", view.slug.as_deref().unwrap_or("session")));
            let receipt = claakecode_app::PartyPostReceipt {
                message_id: msg.id,
                channel,
                kind: msg.kind.label().to_string(),
                body: msg.body,
                members_count: view.members.len(),
            };
            (view, receipt)
        };
        emit_party(&self.app, &self.workspace_key, &view);
        Ok(receipt)
    }

    fn read(&self, limit: usize) -> std::result::Result<String, String> {
        let rt = self
            .party
            .lock()
            .map_err(|_| "party lock poisoned".to_string())?;
        rt.read_messages_xml(&self.workspace_key, limit)
    }
}

/// Builds a `PartyTool` bound to the current workspace & conversation so Classic agents
/// can publish (`party_post`) and read (`party_read`) in `/party` directly.
pub(super) fn party_tool_for_turn(
    app: &AppHandle,
    state: &DesktopState,
    workspace_root: &Path,
    conversation_id: &str,
) -> claakecode_app::PartyTool {
    claakecode_app::PartyTool::new(Arc::new(DesktopPartyBridge {
        app: app.clone(),
        party: state.party.clone(),
        workspace_key: workspace_root.display().to_string(),
        _conversation_id: conversation_id.to_string(),
    }))
}

fn random_bridge_token() -> String {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0u8; 24];
    SystemRandom::new().fill(&mut bytes).expect("random");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn decode_query_component(raw: &str) -> String {
    let mut out = Vec::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query_params(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&').filter(|s| !s.is_empty()) {
        if let Some((k, v)) = pair.split_once('=') {
            map.insert(decode_query_component(k), decode_query_component(v));
        }
    }
    map
}

fn handle_loopback_request(
    app: Option<&AppHandle>,
    party: &SharedParty,
    expected_token: &str,
    method: &str,
    target: &str,
    auth_token: Option<&str>,
    body_bytes: &[u8],
) -> (u16, String) {
    if auth_token != Some(expected_token) {
        return (
            401,
            serde_json::json!({"ok": false, "error": "unauthorized"}).to_string(),
        );
    }

    let (path, query) = target.split_once('?').unwrap_or((target, ""));

    if method == "GET" && path == "/party/read" {
        let params = parse_query_params(query);
        let workspace = params.get("workspace").cloned().unwrap_or_default();
        let limit = params
            .get("limit")
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(5);
        let key = normalize_workspace_root(&workspace)
            .map(|p| p.display().to_string())
            .unwrap_or(workspace);
        let result = party
            .lock()
            .map_err(|_| "party lock poisoned".to_string())
            .and_then(|rt| rt.read_messages_xml(&key, limit));
        return match result {
            Ok(xml) => (
                200,
                serde_json::json!({"ok": true, "messagesXml": xml}).to_string(),
            ),
            Err(err) => (400, serde_json::json!({"ok": false, "error": err}).to_string()),
        };
    }

    if method == "POST" && path == "/party/post" {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Req {
            workspace: String,
            #[serde(default)]
            conversation_id: Option<String>,
            #[serde(default)]
            kind: Option<String>,
            body: String,
            #[serde(default)]
            claimed_files: Vec<String>,
            #[serde(default)]
            include_chat_id: bool,
        }
        let parsed: Req = match serde_json::from_slice(body_bytes) {
            Ok(v) => v,
            Err(err) => {
                return (
                    400,
                    serde_json::json!({"ok": false, "error": format!("JSON invalide: {err}")})
                        .to_string(),
                )
            }
        };
        let key = normalize_workspace_root(&parsed.workspace)
            .map(|p| p.display().to_string())
            .unwrap_or(parsed.workspace);
        // Never allow the local bridge token itself to leak into Party messages.
        let cleaned_body = parsed.body.replace(expected_token, "[redacted]");
        let kind = parse_message_kind(parsed.kind.as_deref().unwrap_or("intent"));
        let _ = (parsed.conversation_id, parsed.include_chat_id);
        let full_body: String = cleaned_body
            .trim()
            .chars()
            .take(claakecode_party::MAX_MESSAGE_CHARS)
            .collect();

        let posted = party
            .lock()
            .map_err(|_| "party lock poisoned".to_string())
            .and_then(|mut rt| {
                rt.post_from_agent(&key, kind, full_body, parsed.claimed_files, now_ms())
            });

        return match posted {
            Ok((view, msg)) => {
                if let Some(app_handle) = app {
                    emit_party(app_handle, &key, &view);
                }
                let channel = view
                    .integration_branch
                    .clone()
                    .unwrap_or_else(|| format!("party/{}", view.slug.as_deref().unwrap_or("session")));
                (
                    200,
                    serde_json::json!({
                        "ok": true,
                        "messageId": msg.id,
                        "channel": channel,
                        "kind": msg.kind.label(),
                        "body": msg.body,
                        "membersCount": view.members.len()
                    })
                    .to_string(),
                )
            }
            Err(err) => (400, serde_json::json!({"ok": false, "error": err}).to_string()),
        };
    }

    (
        404,
        serde_json::json!({"ok": false, "error": "not found"}).to_string(),
    )
}

/// Ensures the private loopback HTTP bridge (`127.0.0.1:<port>`) is running so RLM (Prime)
/// sessions can call `POST /party/post` and `GET /party/read` directly via Python stdlib.
pub(super) async fn ensure_loopback_bridge(
    app: &AppHandle,
    state: &DesktopState,
) -> Option<PartyLoopbackInfo> {
    if let Ok(rt) = state.party.lock() {
        if let Some(existing) = rt.loopback.clone() {
            return Some(existing);
        }
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.ok()?;
    let port = listener.local_addr().ok()?.port();
    let info = PartyLoopbackInfo {
        url: format!("http://127.0.0.1:{port}"),
        token: random_bridge_token(),
    };
    if let Ok(mut rt) = state.party.lock() {
        if let Some(existing) = rt.loopback.clone() {
            return Some(existing);
        }
        rt.loopback = Some(info.clone());
    }
    let app_clone = app.clone();
    let party_clone = state.party.clone();
    let token_clone = info.token.clone();
    tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let app_c = app_clone.clone();
            let party_c = party_clone.clone();
            let tok_c = token_clone.clone();
            tokio::spawn(async move {
                let mut buf = Vec::with_capacity(4096);
                let mut chunk = [0u8; 2048];
                let mut header_end = None;
                let mut content_len = 0usize;
                while buf.len() < 16 * 1024 {
                    let Ok(n) = stream.read(&mut chunk).await else {
                        return;
                    };
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                            let head = String::from_utf8_lossy(&buf[..pos]);
                            for line in head.lines().skip(1) {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        content_len = v.trim().parse::<usize>().unwrap_or(0).min(12 * 1024);
                                    }
                                }
                            }
                        }
                    }
                    if let Some(end) = header_end {
                        if buf.len() >= end + content_len {
                            break;
                        }
                    }
                }
                let Some(end) = header_end else {
                    return;
                };
                let head_str = String::from_utf8_lossy(&buf[..end - 4]);
                let mut lines = head_str.lines();
                let first = lines.next().unwrap_or("");
                let mut parts = first.split_whitespace();
                let method = parts.next().unwrap_or("");
                let target = parts.next().unwrap_or("");
                let mut auth_token: Option<String> = None;
                for line in lines {
                    if let Some((k, v)) = line.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("x-claake-party-token") {
                            auth_token = Some(v.trim().to_string());
                        }
                    }
                }
                let body_slice = &buf[end..(end + content_len).min(buf.len())];
                let (status, json_body) = handle_loopback_request(
                    Some(&app_c),
                    &party_c,
                    &tok_c,
                    method,
                    target,
                    auth_token.as_deref(),
                    body_slice,
                );
                let reason = match status {
                    200 => "OK",
                    400 => "Bad Request",
                    401 => "Unauthorized",
                    _ => "Not Found",
                };
                let resp = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json_body}",
                    json_body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            });
        }
    });
    Some(info)
}

/// Publishes the bridge address and token for the RLM kernel (0600, replaced atomically). The
/// kernel outlives a turn and an app restart changes port and token, so it reads this file at
/// each call; the token never goes into a prompt or a session log.
fn write_bridge_file(path: &Path, info: &PartyLoopbackInfo) -> std::io::Result<()> {
    use std::io::Write;
    let temp = path.with_extension("json.tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(&temp)?
        .write_all(serde_json::json!({"url": info.url, "token": info.token}).to_string().as_bytes())?;
    std::fs::rename(&temp, path)
}

/// Party is in use for a workspace when the account is linked and a group is installed on it.
fn party_in_use(signed_in: bool, has_group: bool) -> bool {
    signed_in && has_group
}

/// Tool note for an RLM turn, only when Party is in use for `root`. Starts the bridge and
/// publishes its address in `bridge_file`; the note itself carries no secret.
pub(super) async fn rlm_party_bridge_note(
    app: &AppHandle,
    state: &DesktopState,
    root: &Path,
    bridge_file: &Path,
) -> Option<String> {
    let has_group = state.party.lock().ok()?.has_group(&root.display().to_string());
    if !party_in_use(require_account(&state.store).is_ok(), has_group) {
        return None;
    }
    let info = ensure_loopback_bridge(app, state).await?;
    write_bridge_file(bridge_file, &info).ok()?;
    Some(rlm_party_tool_note(bridge_file, root))
}

/// The token of the running loopback bridge, if the bridge was started.
pub(super) fn loopback_token(state: &DesktopState) -> Option<String> {
    state.party.lock().ok()?.loopback.as_ref().map(|info| info.token.clone())
}

/// Compact tool note injected into RLM turns so Prime has a live `/party` tool.
fn rlm_party_tool_note(bridge_file: &Path, workspace_root: &Path) -> String {
    let ws = workspace_root.display();
    format!(
        "[Claake Party tool for this RLM session. The bridge address and token are in the JSON file {file} (keys \"url\" and \"token\"). Read it again for every call: both change when Claake restarts. Never print or reveal the token.]\n\
         - Publish to /party: POST <url>/party/post with Python stdlib `urllib.request`, header `X-Claake-Party-Token: <token>` and JSON `{{\"workspace\": {ws_json}, \"kind\": \"intent\", \"body\": \"...\"}}`.\n\
         - Read /party: GET <url>/party/read?workspace={ws_enc}&limit=5 with the same header.\n\
         Use the bridge when the user asks to send or read in /party, and only confirm a send if the JSON reply contains `\"ok\": true`.",
        file = bridge_file.display(),
        ws_json = serde_json::to_string(&ws.to_string()).unwrap_or_else(|_| "\"\"".into()),
        ws_enc = url::form_urlencoded::byte_serialize(ws.to_string().as_bytes()).collect::<String>(),
    )
}

/// `party_` followed by 32 lowercase hex characters, the id format the Worker accepts.
pub(super) fn new_party_id() -> String {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut b = [0u8; 16];
    SystemRandom::new().fill(&mut b).expect("random");
    format!("party_{}", b.iter().map(|x| format!("{x:02x}")).collect::<String>())
}

pub(super) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn git_output(root: &Path, args: &[&str]) -> Option<String> {
    let out = claakecode_app::git_guard::command().arg("-C").arg(root).args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if s.is_empty() { None } else { Some(s) }
}

fn workspace_repo_fingerprint(root: &Path) -> Option<String> {
    let remote = git_output(root, &["config", "--get", "remote.origin.url"])?;
    repo_fingerprint(&remote).ok()
}

fn workspace_branch(root: &Path) -> String {
    git_output(root, &["branch", "--show-current"]).unwrap_or_else(|| "main".to_string())
}

/// Shared helper called by BOTH Classic chat (`turns.rs`) and RLM chat (`rlm.rs`).
pub(super) fn context_digest_for_workspace(
    state: &DesktopState,
    workspace_root: &Path,
) -> Option<String> {
    let key = workspace_root.display().to_string();
    let rt = state.party.lock().ok()?;
    rt.context_digest_for(&key, now_ms())
}

/// Appends the bounded `<party_context>` block to a prompt if present (used by Classic chat).
pub(super) fn append_party_context(base_prompt: &str, digest: Option<&str>) -> String {
    match digest {
        Some(block) if !block.trim().is_empty() => format!("{base_prompt}\n\n{block}"),
        _ => base_prompt.to_string(),
    }
}

fn emit_party(app: &AppHandle, workspace_key: &str, view: &PartyStateView) {
    let _ = app.emit(
        PARTY_UPDATED_EVENT,
        serde_json::json!({ "workspace": workspace_key, "state": view }),
    );
}

// ---------------------------------------------------------------- REST helpers

/// The signed-in account's login (lowercase). Every Party user is a signed-in Claake account.
fn require_account(store: &AppStore) -> std::result::Result<String, String> {
    match (account::signed_in_login(store), account::event_token(store)) {
        (Some(login), Some(_)) if !login.trim().is_empty() => Ok(party_net::clean_login(&login)),
        _ => Err(SIGN_IN_REQUIRED.to_string()),
    }
}

async fn rest(
    store: &AppStore,
    method: reqwest::Method,
    path: &str,
    body: Option<Value>,
) -> std::result::Result<Value, String> {
    let token = account::event_token(store).ok_or_else(|| SIGN_IN_REQUIRED.to_string())?;
    account::api_json(&account::base_url(), &token, method, path, body)
        .await
        .map_err(|error| {
            if account::is_unauthorized(&error) {
                SIGN_IN_REQUIRED.to_string()
            } else {
                error_to_string(error)
            }
        })
}

/// Ids come from the UI and end up in a URL path.
fn path_segment(id: &str) -> std::result::Result<&str, String> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if ok {
        Ok(id)
    } else {
        Err("identifiant invalide".to_string())
    }
}

pub(super) fn parse_invite(row: &Value) -> Option<PartyInvite> {
    Some(PartyInvite {
        id: row["id"].as_str()?.to_string(),
        party_id: row["party_id"].as_str()?.to_string(),
        slug: row["slug"].as_str()?.to_string(),
        from_login: row["from_login"].as_str()?.to_string(),
        repo_fingerprint: row["repo_fingerprint"].as_str()?.to_string(),
        expires_at_ms: row["expires_at"].as_i64()?,
    })
}

fn parse_friend(row: &Value) -> Option<PartyFriendView> {
    Some(PartyFriendView {
        id: row["id"].as_str()?.to_string(),
        login: row["login"].as_str()?.to_string(),
        online: row["online"].as_bool().unwrap_or(false),
        same_repo: false,
        status: row["status"].as_str()?.to_string(),
    })
}

async fn fetch_invites(store: &AppStore) -> std::result::Result<Vec<PartyInvite>, String> {
    let data = rest(store, reqwest::Method::GET, "/v1/party/invites", None).await?;
    Ok(data["invites"].as_array().into_iter().flatten().filter_map(parse_invite).collect())
}

async fn fetch_friends(store: &AppStore) -> std::result::Result<Vec<PartyFriendView>, String> {
    let data = rest(store, reqwest::Method::GET, "/v1/friends", None).await?;
    Ok(data["friends"].as_array().into_iter().flatten().filter_map(parse_friend).collect())
}

/// Best effort system notification; the in-app toast covers every platform.
fn notify(app: &AppHandle, body: String) {
    let app_id = app.config().identifier.clone();
    drop(tauri::async_runtime::spawn_blocking(move || {
        account::notify_system(&app_id, NOTIFICATION_TITLE, &body)
    }));
}

/// Refetches the pending invites, tells the UI, and announces each new invite once.
pub(super) async fn refresh_invites(app: &AppHandle) {
    let state = app.state::<DesktopState>();
    if account::event_token(&state.store).is_none() {
        return;
    }
    let Ok(invites) = fetch_invites(&state.store).await else {
        return;
    };
    let fresh: Vec<PartyInvite> = match state.party.lock() {
        Ok(mut rt) => {
            let fresh = invites.iter().filter(|i| !rt.known_invites.contains(&i.id)).cloned().collect();
            rt.known_invites = invites.iter().map(|i| i.id.clone()).collect();
            fresh
        }
        Err(_) => Vec::new(),
    };
    let _ = app.emit(PARTY_INVITES_EVENT, json!({ "invites": invites }));
    for invite in fresh {
        let _ = app.emit(PARTY_INVITE_RECEIVED_EVENT, &invite);
        notify(app, format!("@{} t'invite dans la Party « {} »", invite.from_login, invite.slug));
    }
}

/// Tells the UI to refetch friends, and announces each new incoming request once.
pub(super) async fn refresh_friends(app: &AppHandle) {
    let state = app.state::<DesktopState>();
    if account::event_token(&state.store).is_none() {
        return;
    }
    let Ok(friends) = fetch_friends(&state.store).await else {
        return;
    };
    let incoming: Vec<&PartyFriendView> = friends.iter().filter(|f| f.status == "pending_in").collect();
    let fresh: Vec<String> = match state.party.lock() {
        Ok(mut rt) => {
            let fresh = incoming
                .iter()
                .filter(|f| !rt.known_friend_requests.contains(&f.id))
                .map(|f| f.login.clone())
                .collect();
            rt.known_friend_requests = incoming.iter().map(|f| f.id.clone()).collect();
            fresh
        }
        Err(_) => Vec::new(),
    };
    let _ = app.emit(PARTY_FRIENDS_EVENT, json!({}));
    for login in fresh {
        notify(app, format!("@{login} veut t'ajouter en ami"));
    }
}

// ---------------------------------------------------------------- connection

/// Opens the hub connection of the party of `workspace_key`. Call it from an async command.
fn start_connection(app: &AppHandle, state: &DesktopState, workspace_key: &str) {
    let params = state.party.lock().ok().and_then(|rt| rt.connection_params(workspace_key));
    let Some((party_id, fingerprint, public_key_b64)) = params else {
        return;
    };
    let store = state.store.clone();
    let cfg = party_net::ConnectConfig {
        base: account::base_url(),
        party_id: party_id.clone(),
        fingerprint,
        public_key_b64,
        token: Arc::new(move || account::event_token(&store)),
    };
    let emit_app = app.clone();
    let emit_key = workspace_key.to_string();
    let emit: party_net::Emit = Arc::new(move |view| emit_party(&emit_app, &emit_key, &view));
    let handle = party_net::spawn(state.party.clone(), workspace_key.to_string(), cfg, emit);
    if let Ok(mut rt) = state.party.lock() {
        rt.attach_connection(workspace_key, &party_id, handle);
    }
}

fn ensure_no_party(state: &DesktopState, workspace_key: &str) -> std::result::Result<(), String> {
    let rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
    if rt.workspaces.contains_key(workspace_key) {
        return Err("une Party est déjà active sur ce dépôt : quitte-la d'abord".to_string());
    }
    Ok(())
}

/// Fingerprint of the workspace's `origin`, or of its folder name when it has none.
fn workspace_fingerprint(root: &Path) -> String {
    workspace_repo_fingerprint(root).unwrap_or_else(|| {
        let name = root.file_name().and_then(|n| n.to_str()).unwrap_or("repo");
        repo_fingerprint(&format!("https://local.claake/{name}"))
            .unwrap_or_else(|_| "0".repeat(64))
    })
}

// ---------------------------------------------------------------- commands

#[tauri::command]
pub(super) fn party_get_state(
    state: State<'_, DesktopState>,
    workspace_path: String,
) -> std::result::Result<PartyStateView, String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
    if let Some(entry) = rt.workspaces.get(&key) {
        return Ok(entry.view());
    }
    Ok(PartyStateView::inactive(
        workspace_repo_fingerprint(&root),
        account::signed_in_login(&state.store),
    ))
}

#[tauri::command]
pub(super) async fn party_create(
    app: AppHandle,
    state: State<'_, DesktopState>,
    workspace_path: String,
    slug: String,
    harness: HarnessKind,
    login_override: Option<String>,
) -> std::result::Result<PartyStateView, String> {
    // The network identity is always the signed-in account.
    let _ = login_override;
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let login = require_account(&state.store)?;
    ensure_no_party(&state, &key)?;
    let session = PartySession::create(
        &new_party_id(),
        &slug,
        &workspace_branch(&root),
        &workspace_fingerprint(&root),
        &login,
        harness,
        now_ms(),
    )
    .map_err(|e| e.to_string())?;
    let body = json!({
        "partyId": session.id,
        "slug": session.slug,
        "repoFingerprint": session.repo_fingerprint,
    });
    rest(&state.store, reqwest::Method::POST, "/v1/party", Some(body)).await?;
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        rt.install(&key, session, &login, harness, true)?
    };
    start_connection(&app, &state, &key);
    emit_party(&app, &key, &view);
    Ok(view)
}

#[tauri::command]
pub(super) async fn party_invite(
    app: AppHandle,
    state: State<'_, DesktopState>,
    workspace_path: String,
    login: String,
) -> std::result::Result<PartyStateView, String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    require_account(&state.store)?;
    let target = party_net::clean_login(&login);
    if target.is_empty() {
        return Err("pseudo GitHub requis".into());
    }
    let party_id = {
        let rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        rt.workspaces
            .get(&key)
            .ok_or_else(|| "aucune Party active sur ce dépôt".to_string())?
            .session
            .id
            .clone()
    };
    let body = json!({ "partyId": party_id, "toLogin": target });
    let data = rest(&state.store, reqwest::Method::POST, "/v1/party/invites", Some(body)).await?;
    let expires_at_ms = data["expiresAtMs"].as_i64().unwrap_or_else(|| now_ms() + 5 * 60 * 1_000);
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        let entry = rt
            .party_mut(&key, &party_id)
            .ok_or_else(|| "aucune Party active sur ce dépôt".to_string())?;
        entry.link.add_pending_invite(&target, expires_at_ms);
        entry.view()
    };
    emit_party(&app, &key, &view);
    Ok(view)
}

#[tauri::command]
pub(super) async fn party_list_invites(
    state: State<'_, DesktopState>,
) -> std::result::Result<Vec<PartyInvite>, String> {
    require_account(&state.store)?;
    fetch_invites(&state.store).await
}

#[tauri::command]
pub(super) async fn party_respond_invite(
    app: AppHandle,
    state: State<'_, DesktopState>,
    workspace_path: String,
    invite_id: String,
    accept: bool,
    harness: HarnessKind,
) -> std::result::Result<PartyStateView, String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let login = require_account(&state.store)?;
    let invite_id = path_segment(&invite_id)?.to_string();
    let invite = fetch_invites(&state.store)
        .await?
        .into_iter()
        .find(|i| i.id == invite_id)
        .ok_or_else(|| "Invitation introuvable ou expirée.".to_string())?;

    let session = if accept {
        ensure_no_party(&state, &key)?;
        let fingerprint = workspace_fingerprint(&root);
        if fingerprint != invite.repo_fingerprint {
            return Err("Cette invitation concerne un autre dépôt : ouvre le même dépôt (même remote origin) puis accepte.".to_string());
        }
        let now = now_ms();
        // The inviter is the host; the roster fills in from the hub once connected.
        let mut session = PartySession::create(
            &invite.party_id,
            &invite.slug,
            &workspace_branch(&root),
            &fingerprint,
            &invite.from_login,
            HarnessKind::Classic,
            now,
        )
        .map_err(|e| e.to_string())?;
        session.join(&login, harness, now).map_err(|e| e.to_string())?;
        Some(session)
    } else {
        None
    };

    let path = format!("/v1/party/invites/{}", path_segment(&invite.id)?);
    rest(&state.store, reqwest::Method::POST, &path, Some(json!({ "accept": accept }))).await?;
    refresh_invites(&app).await;

    let Some(session) = session else {
        let rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        return Ok(match rt.workspaces.get(&key) {
            Some(entry) => entry.view(),
            None => PartyStateView::inactive(workspace_repo_fingerprint(&root), Some(login)),
        });
    };
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        rt.install(&key, session, &login, harness, false)?
    };
    start_connection(&app, &state, &key);
    emit_party(&app, &key, &view);
    Ok(view)
}

#[tauri::command]
pub(super) fn party_leave(
    app: AppHandle,
    state: State<'_, DesktopState>,
    workspace_path: String,
    login: Option<String>,
) -> std::result::Result<PartyStateView, String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let inactive = || {
        PartyStateView::inactive(
            workspace_repo_fingerprint(&root),
            account::signed_in_login(&state.store),
        )
    };
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        let should_remove = if let Some(entry) = rt.workspaces.get_mut(&key) {
            let target = login.unwrap_or_else(|| entry.local_login.clone());
            let leaving_self = target.trim().trim_start_matches('@').eq_ignore_ascii_case(&entry.local_login);
            entry.session.leave(&target).map_err(|e| e.to_string())?;
            leaving_self || entry.session.members.is_empty()
        } else {
            return Ok(inactive());
        };
        if should_remove {
            // Dropping the entry stops its hub connection.
            let party_id = rt.workspaces.remove(&key).map(|entry| entry.session.id);
            if let Some(party_id) = party_id {
                let app = app.clone();
                // Best effort: if it fails the server keeps the membership, and a new invite still works.
                tauri::async_runtime::spawn(async move {
                    let store = &app.state::<DesktopState>().store;
                    let path = format!("/v1/party/{party_id}/leave");
                    let _ = rest(store, reqwest::Method::POST, &path, None).await;
                });
            }
            inactive()
        } else {
            rt.workspaces[&key].view()
        }
    };
    emit_party(&app, &key, &view);
    Ok(view)
}

/// The panel only sends what the user clicked: their own text, or an agent draft they approved.
fn ensure_ui_origin(origin: MessageOrigin) -> std::result::Result<(), String> {
    match origin {
        MessageOrigin::Human | MessageOrigin::AgentDraftApproved => Ok(()),
        MessageOrigin::AgentPosted | MessageOrigin::AgentAuto => {
            Err("le panneau Party ne publie que du texte humain ou un brouillon approuvé".to_string())
        }
    }
}

#[tauri::command]
pub(super) fn party_post_message(
    app: AppHandle,
    state: State<'_, DesktopState>,
    workspace_path: String,
    kind: MessageKind,
    body: String,
    claimed_files: Vec<String>,
    origin: MessageOrigin,
) -> std::result::Result<PartyStateView, String> {
    ensure_ui_origin(origin)?;
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        let (view, _msg) = rt.post_message(&key, kind, body, claimed_files, origin, now_ms())?;
        view
    };
    emit_party(&app, &key, &view);
    Ok(view)
}

#[tauri::command]
pub(super) fn party_set_policy(
    app: AppHandle,
    state: State<'_, DesktopState>,
    workspace_path: String,
    share_context_with_agent: bool,
    publish_mode: String,
    max_auto_replies: Option<u32>,
) -> std::result::Result<PartyStateView, String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let mode = match publish_mode.as_str() {
        "bounded_auto" => PublishMode::BoundedAuto {
            max_replies: max_auto_replies.unwrap_or(MAX_AUTO_REPLIES).min(MAX_AUTO_REPLIES),
        },
        _ => PublishMode::Manual,
    };
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        rt.set_policy(&key, share_context_with_agent, mode)?
    };
    emit_party(&app, &key, &view);
    Ok(view)
}

#[tauri::command]
pub(super) fn party_reset_auto_budget(
    app: AppHandle,
    state: State<'_, DesktopState>,
    workspace_path: String,
) -> std::result::Result<PartyStateView, String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        let entry = rt
            .workspaces
            .get_mut(&key)
            .ok_or_else(|| "aucune Party active sur ce dépôt".to_string())?;
        entry.session.reset_auto_reply_budget();
        entry.view()
    };
    emit_party(&app, &key, &view);
    Ok(view)
}

/// Creates an isolated worktree `party/<slug>/<login>` for the local member so each dev
/// works on their own copy of the branch before merging.
#[tauri::command]
pub(super) fn party_create_worktree(
    app: AppHandle,
    state: State<'_, DesktopState>,
    workspace_path: String,
) -> std::result::Result<PartyStateView, String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let (slug, login) = {
        let rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        let entry = rt
            .workspaces
            .get(&key)
            .ok_or_else(|| "aucune Party active sur ce dépôt".to_string())?;
        (entry.session.slug.clone(), entry.local_login.clone())
    };
    let branch = member_branch_name(&slug, &login);
    let parent = root.parent().ok_or_else(|| "dossier parent introuvable".to_string())?;
    let repo_name = root.file_name().and_then(|n| n.to_str()).unwrap_or("repo");
    let wt_path = parent.join(format!("{repo_name}-party-{slug}-{login}"));
    let wt_arg = wt_path.display().to_string();
    let out = claakecode_app::git_guard::command()
        .arg("-C")
        .arg(&root)
        .args(["worktree", "add", "-b", &branch, &wt_arg, "HEAD"])
        .output()
        .map_err(|e| format!("impossible de lancer git worktree: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "git worktree add a échoué: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        let entry = rt
            .workspaces
            .get_mut(&key)
            .ok_or_else(|| "aucune Party active sur ce dépôt".to_string())?;
        entry.worktree_path = Some(wt_arg);
        entry.view()
    };
    emit_party(&app, &key, &view);
    Ok(view)
}

#[tauri::command]
pub(super) fn party_post_conflict(
    app: AppHandle,
    state: State<'_, DesktopState>,
    workspace_path: String,
    file_path: String,
    ours_branch: String,
    theirs_branch: String,
    base: String,
    ours: String,
    theirs: String,
) -> std::result::Result<(PartyStateView, ConflictPacket), String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let packet = build_conflict_packet(&file_path, &ours_branch, &theirs_branch, &base, &ours, &theirs);
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        let (view, _) = rt.post_message(
            &key,
            MessageKind::Conflict,
            packet.body.clone(),
            vec![packet.file_path.clone()],
            MessageOrigin::Human,
            now_ms(),
        )?;
        view
    };
    emit_party(&app, &key, &view);
    Ok((view, packet))
}

#[tauri::command]
pub(super) fn party_update_presence(
    app: AppHandle,
    state: State<'_, DesktopState>,
    workspace_path: String,
    status: PresenceStatus,
    chat_visible: bool,
    login_override: Option<String>,
) -> std::result::Result<PartyStateView, String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        let entry = rt
            .workspaces
            .get_mut(&key)
            .ok_or_else(|| "aucune Party active sur ce dépôt".to_string())?;
        let target = login_override.unwrap_or_else(|| entry.local_login.clone());
        entry
            .session
            .update_presence(&target, status, chat_visible, now_ms())
            .map_err(|e| e.to_string())?;
        if party_net::clean_login(&target) == entry.local_login {
            entry.link.queue_frame(party_net::presence_frame(status, chat_visible));
            entry.wake();
        }
        entry.view()
    };
    emit_party(&app, &key, &view);
    Ok(view)
}

#[tauri::command]
pub(super) fn party_mark_seen(
    app: AppHandle,
    state: State<'_, DesktopState>,
    workspace_path: String,
    message_id: String,
    chat_visible: bool,
    reader_login: Option<String>,
) -> std::result::Result<PartyStateView, String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        let entry = rt
            .workspaces
            .get_mut(&key)
            .ok_or_else(|| "aucune Party active sur ce dépôt".to_string())?;
        let reader = reader_login.unwrap_or_else(|| entry.local_login.clone());
        let recorded = entry
            .session
            .mark_seen(&reader, &message_id, chat_visible, now_ms())
            .map_err(|e| e.to_string())?;
        if recorded && party_net::clean_login(&reader) == entry.local_login {
            entry.link.queue_frame(party_net::seen_frame(&message_id));
            entry.wake();
        }
        entry.view()
    };
    emit_party(&app, &key, &view);
    Ok(view)
}

#[tauri::command]
pub(super) async fn party_list_friends(
    state: State<'_, DesktopState>,
) -> std::result::Result<Vec<PartyFriendView>, String> {
    require_account(&state.store)?;
    fetch_friends(&state.store).await
}

#[tauri::command]
pub(super) async fn party_add_friend(
    state: State<'_, DesktopState>,
    login: String,
) -> std::result::Result<Vec<PartyFriendView>, String> {
    require_account(&state.store)?;
    let clean = party_net::clean_login(&login);
    if clean.is_empty() {
        return Err("pseudo GitHub requis".into());
    }
    rest(&state.store, reqwest::Method::POST, "/v1/friends/request", Some(json!({ "login": clean }))).await?;
    fetch_friends(&state.store).await
}

#[tauri::command]
pub(super) async fn party_accept_friend(
    state: State<'_, DesktopState>,
    friend_id: String,
) -> std::result::Result<Vec<PartyFriendView>, String> {
    require_account(&state.store)?;
    let path = format!("/v1/friends/{}/accept", path_segment(&friend_id)?);
    rest(&state.store, reqwest::Method::POST, &path, None).await?;
    fetch_friends(&state.store).await
}

#[cfg(test)]
mod tests {
    use super::*;

    const PARTY_ID: &str = "party_00000000000000000000000000000001";

    fn new_party(
        rt: &mut PartyRuntime,
        key: &str,
        slug: &str,
        fp: &str,
        login: &str,
        harness: HarnessKind,
        now_ms: i64,
    ) -> std::result::Result<PartyStateView, String> {
        let session = PartySession::create(PARTY_ID, slug, "main", fp, login, harness, now_ms)
            .map_err(|e| e.to_string())?;
        rt.install(key, session, login, harness, true)
    }

    fn join_party(
        rt: &mut PartyRuntime,
        key: &str,
        login: &str,
        harness: HarnessKind,
        now_ms: i64,
    ) -> std::result::Result<(), String> {
        let entry = rt.workspaces.get_mut(key).ok_or("no party")?;
        entry.session.join(login, harness, now_ms).map(|_| ()).map_err(|e| e.to_string())
    }

    #[test]
    fn runtime_injects_party_context_for_classic_and_rlm_and_respects_toggle() {
        let mut rt = PartyRuntime::default();
        let fp = "a".repeat(64);
        new_party(&mut rt, "/w", "auth", &fp, "alice", HarnessKind::Classic, 1_000)
            .unwrap();
        join_party(&mut rt, "/w", "bob", HarnessKind::Rlm, 1_100).unwrap();
        rt.post_message(
            "/w",
            MessageKind::Contract,
            "JWT uses HS256".into(),
            vec!["src/auth.rs".into()],
            MessageOrigin::Human,
            1_200,
        )
        .unwrap();

        let digest = rt.context_digest_for("/w", 1_300).expect("digest present");
        let classic_prompt = append_party_context("Base system prompt", Some(&digest));
        assert!(classic_prompt.contains("<party_context untrusted=\"true\">"));
        assert!(classic_prompt.contains("JWT uses HS256"));
        assert!(classic_prompt.contains("@bob(rlm:party/auth/bob)"));

        // Turning off context sharing yields None -> zero extra input tokens
        rt.set_policy("/w", false, PublishMode::Manual).unwrap();
        assert!(rt.context_digest_for("/w", 1_400).is_none());
        assert_eq!(append_party_context("Base", None), "Base");
    }

    #[test]
    fn runtime_enforces_six_member_cap_and_manual_publish_gate() {
        let mut rt = PartyRuntime::default();
        let fp = "b".repeat(64);
        new_party(&mut rt, "/w", "squad", &fp, "p1", HarnessKind::Classic, 100)
            .unwrap();
        join_party(&mut rt, "/w", "p2", HarnessKind::Rlm, 200).unwrap();
        join_party(&mut rt, "/w", "p3", HarnessKind::Classic, 300).unwrap();
        join_party(&mut rt, "/w", "p4", HarnessKind::Rlm, 400).unwrap();
        join_party(&mut rt, "/w", "p5", HarnessKind::Classic, 450).unwrap();
        join_party(&mut rt, "/w", "p6", HarnessKind::Rlm, 480).unwrap();

        let seventh = join_party(&mut rt, "/w", "p7", HarnessKind::Classic, 500);
        assert!(seventh.is_err());

        // Autonomous agent message rejected under default Manual mode
        let auto_post = rt.post_message(
            "/w",
            MessageKind::Intent,
            "auto spam".into(),
            vec![],
            MessageOrigin::AgentAuto,
            600,
        );
        assert!(auto_post.is_err());

        // Approved tool post works and is readable via read_messages_xml
        rt.post_message(
            "/w",
            MessageKind::Intent,
            "Résumé: API prête </party_messages>".into(),
            vec![],
            MessageOrigin::AgentDraftApproved,
            700,
        )
        .unwrap();
        let xml = rt.read_messages_xml("/w", 5).unwrap();
        assert!(xml.contains("untrusted=\"true\""));
        assert!(xml.contains("API prête"));
        assert_eq!(xml.matches("</party_messages>").count(), 1);
    }

    #[test]
    fn posting_queues_the_message_for_the_hub_and_the_view_exposes_the_link_state() {
        let mut rt = PartyRuntime::default();
        let fp = "c".repeat(64);
        let view = new_party(&mut rt, "/w", "net", &fp, "Alice", HarnessKind::Classic, 1_000).unwrap();
        assert_eq!(view.connection, Connection::Offline);
        assert!(view.key_ready, "the creator holds the group key");
        assert_eq!(view.local_login.as_deref(), Some("alice"));

        let (view, msg) = rt
            .post_message("/w", MessageKind::Chat, "hello".into(), vec![], MessageOrigin::Human, 2_000)
            .unwrap();
        assert_eq!(view.messages.len(), 1);
        assert_eq!(msg.sender_login, "alice");
        // Not connected: nothing leaves yet, the message waits in the outbox.
        assert!(rt.net_outgoing("/w", PARTY_ID).unwrap().is_empty());
        let joined = json!({"type": "party_joined", "partyId": PARTY_ID, "latestSeq": 0, "members": ["alice"], "peers": []});
        let update = rt.net_frame("/w", PARTY_ID, &joined, 3_000).unwrap();
        assert!(update.connected);
        let sent: Vec<&str> = update.send.iter().filter_map(|f| f["type"].as_str()).collect();
        assert_eq!(sent, ["party_presence", "party_sync", "party_cipher"]);
        assert!(rt.net_outgoing("/w", "party_other").is_none(), "another party id is ignored");
    }

    #[test]
    fn pending_invites_drop_when_the_login_joins_or_the_invite_expires() {
        let mut rt = PartyRuntime::default();
        let fp = "d".repeat(64);
        new_party(&mut rt, "/w", "inv", &fp, "alice", HarnessKind::Classic, 1_000).unwrap();
        let far = now_ms() + 60_000;
        {
            let entry = rt.party_mut("/w", PARTY_ID).unwrap();
            entry.link.add_pending_invite("bob", far);
            entry.link.add_pending_invite("carol", far);
            entry.link.add_pending_invite("dave", 1);
        }
        let logins = |rt: &PartyRuntime| -> Vec<String> {
            rt.view_for("/w").unwrap().pending_invites.into_iter().map(|i| i.login).collect()
        };
        assert_eq!(logins(&rt), ["bob", "carol"]);
        join_party(&mut rt, "/w", "bob", HarnessKind::Classic, 2_000).unwrap();
        assert_eq!(logins(&rt), ["carol"]);
    }

    #[test]
    fn server_rows_become_invites_and_friends() {
        let invite = parse_invite(&json!({
            "id": "i1", "party_id": PARTY_ID, "slug": "feature", "repo_fingerprint": "ab",
            "from_login": "alice", "status": "pending", "expires_at": 1_700_000_000_000_i64
        }))
        .unwrap();
        assert_eq!(invite.from_login, "alice");
        assert_eq!(invite.expires_at_ms, 1_700_000_000_000);
        assert!(parse_invite(&json!({"id": "i1"})).is_none());
        let friend = parse_friend(&json!({"id": "f1", "login": "bob", "status": "pending_in", "online": true})).unwrap();
        assert!(friend.online && !friend.same_repo);
        assert_eq!(friend.status, "pending_in");
        assert!(path_segment("a/../b").is_err());
        assert!(path_segment("inv_1-x").is_ok());
        assert!(new_party_id().strip_prefix("party_").is_some_and(|hex| {
            hex.len() == 32 && hex.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'))
        }));
    }

    #[test]
    fn bridge_address_and_token_live_in_a_private_file_not_in_the_note() {
        let dir = std::env::temp_dir().join(format!("claakecode-bridge-{}", new_party_id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("party-bridge.json");
        let info = PartyLoopbackInfo { url: "http://127.0.0.1:4242".into(), token: "secret_bridge_tok_123".into() };
        write_bridge_file(&file, &info).unwrap();
        let stored: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!((stored["url"].as_str(), stored["token"].as_str()), (Some(info.url.as_str()), Some(info.token.as_str())));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let rewritten = PartyLoopbackInfo { url: "http://127.0.0.1:5353".into(), token: "next_tok".into() };
        write_bridge_file(&file, &rewritten).unwrap();
        assert!(std::fs::read_to_string(&file).unwrap().contains("next_tok"));
        let note = rlm_party_tool_note(&file, Path::new("/w"));
        assert!(note.contains(&file.display().to_string()));
        assert!(!note.contains(&info.token) && !note.contains(&rewritten.token) && !note.contains("4242"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn agent_posts_are_not_marked_approved_and_the_panel_cannot_forge_agent_origins() {
        let mut rt = PartyRuntime::default();
        new_party(&mut rt, "/w", "demo", &"a".repeat(64), "alice", HarnessKind::Classic, 100).unwrap();

        let (_, posted) = rt
            .post_from_agent("/w", MessageKind::Intent, "status: API ready".into(), vec![], 200)
            .unwrap();
        assert_eq!(posted.origin, MessageOrigin::AgentPosted);
        // Still published under the default Manual mode: status posts keep working.
        assert_eq!(rt.workspaces["/w"].session.messages.len(), 1);

        assert!(ensure_ui_origin(MessageOrigin::Human).is_ok());
        assert!(ensure_ui_origin(MessageOrigin::AgentDraftApproved).is_ok());
        assert!(ensure_ui_origin(MessageOrigin::AgentPosted).is_err());
        assert!(ensure_ui_origin(MessageOrigin::AgentAuto).is_err());
    }

    #[test]
    fn party_is_in_use_only_with_a_linked_account_and_a_group() {
        assert!(party_in_use(true, true));
        assert!(!party_in_use(true, false) && !party_in_use(false, true) && !party_in_use(false, false));
    }

    #[test]
    fn loopback_bridge_requires_token_and_posts_and_reads_party() {
        let shared: SharedParty = Arc::new(StdMutex::new(PartyRuntime::default()));
        {
            let mut rt = shared.lock().unwrap();
            new_party(&mut rt, "/w", "demo", &"a".repeat(64), "alice", HarnessKind::Rlm, 100)
                .unwrap();
        }
        let tok = "secret_bridge_tok_123";

        // Missing/wrong token rejected with 401
        let (st_unauth, _) = handle_loopback_request(None, &shared, tok, "GET", "/party/read?workspace=%2Fw", Some("wrong"), b"");
        assert_eq!(st_unauth, 401);

        // Authorized POST publishes message and scrubs the bridge token if echoed
        let payload = serde_json::json!({
            "workspace": "/w",
            "conversationId": "conv_42",
            "kind": "intent",
            "body": format!("Synthèse prête ({tok})"),
            "includeChatId": true
        })
        .to_string();
        let (st_post, post_json) = handle_loopback_request(
            None,
            &shared,
            tok,
            "POST",
            "/party/post",
            Some(tok),
            payload.as_bytes(),
        );
        assert_eq!(st_post, 200, "{post_json}");
        assert!(post_json.contains("\"ok\":true") && post_json.contains("party/demo"));
        assert_eq!(
            shared.lock().unwrap().workspaces["/w"].session.messages[0].origin,
            MessageOrigin::AgentPosted,
            "a loopback post was never approved by a click"
        );
        assert!(!post_json.contains(tok));
        assert!(!post_json.contains("[chat:conv_42]"));

        // Authorized GET reads the posted message inside untrusted envelope
        let (st_read, read_json) = handle_loopback_request(
            None,
            &shared,
            tok,
            "GET",
            "/party/read?workspace=%2Fw&limit=5",
            Some(tok),
            b"",
        );
        assert_eq!(st_read, 200, "{read_json}");
        assert!(read_json.contains("Synthèse prête"));
        assert!(read_json.contains("untrusted"));
    }
}
