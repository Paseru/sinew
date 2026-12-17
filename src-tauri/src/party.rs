//! Host integration for Claake Party (up to 4 members, shared chat, bounded context digest
//! shared by BOTH Classic chat (`turns.rs`) and RLM chat (`rlm.rs`), and isolated worktrees).

use crate::*;
use claakecode_party::{
    build_conflict_packet, integration_branch_name, member_branch_name, repo_fingerprint,
    ConflictPacket, GroupCipher, HarnessKind, IdentityKeyPair, MessageKind, MessageOrigin,
    OutboundDraft, PartyMember, PartyMessage, PartySession, PresenceStatus, PublishMode,
    MAX_AUTO_REPLIES,
};

pub(super) const PARTY_UPDATED_EVENT: &str = "party-updated";
pub(super) type SharedParty = Arc<StdMutex<PartyRuntime>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PartyFriendView {
    pub login: String,
    pub online: bool,
    pub same_repo: bool,
    pub status: String,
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
}

impl PartyStateView {
    fn inactive(repo_fp: Option<String>) -> Self {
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
        }
    }

    fn from_session(session: &PartySession, worktree_path: Option<String>) -> Self {
        let (publish_mode, max_auto_replies) = match session.publish_mode {
            PublishMode::Manual => ("manual".to_string(), MAX_AUTO_REPLIES),
            PublishMode::BoundedAuto { max_replies } => {
                ("bounded_auto".to_string(), max_replies.min(MAX_AUTO_REPLIES))
            }
        };
        Self {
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
                    if let Some(eff) = session.effective_presence(&m.login, now_ms()) {
                        copy.presence = eff;
                    }
                    copy
                })
                .collect(),
            messages: session.messages.clone(),
            worktree_path,
        }
    }
}

struct WorkspaceParty {
    session: PartySession,
    local_login: String,
    worktree_path: Option<String>,
    _identity: IdentityKeyPair,
    _cipher: GroupCipher,
}

#[derive(Debug, Clone)]
pub(super) struct PartyLoopbackInfo {
    pub url: String,
    pub token: String,
}

#[derive(Default)]
pub(super) struct PartyRuntime {
    workspaces: HashMap<String, WorkspaceParty>,
    local_friends: Vec<PartyFriendView>,
    loopback: Option<PartyLoopbackInfo>,
}

impl PartyRuntime {
    pub(super) fn context_digest_for(&self, workspace_key: &str, now_ms: i64) -> Option<String> {
        let active = self.workspaces.get(workspace_key)?;
        active
            .session
            .build_context_digest(&active.local_login, now_ms)
    }

    pub(super) fn create_for_workspace(
        &mut self,
        workspace_key: &str,
        slug: &str,
        base_branch: &str,
        repo_fp: &str,
        login: &str,
        harness: HarnessKind,
        now_ms: i64,
    ) -> std::result::Result<PartyStateView, String> {
        let id = format!("party_{}", uuid_short());
        let session = PartySession::create(&id, slug, base_branch, repo_fp, login, harness, now_ms)
            .map_err(|e| e.to_string())?;
        let identity = IdentityKeyPair::generate().map_err(|e| e.to_string())?;
        let cipher = GroupCipher::generate(1).map_err(|e| e.to_string())?;
        let view = PartyStateView::from_session(&session, None);
        self.workspaces.insert(
            workspace_key.to_string(),
            WorkspaceParty {
                session,
                local_login: login.trim().trim_start_matches('@').to_ascii_lowercase(),
                worktree_path: None,
                _identity: identity,
                _cipher: cipher,
            },
        );
        Ok(view)
    }

    pub(super) fn join_member(
        &mut self,
        workspace_key: &str,
        login: &str,
        harness: HarnessKind,
        now_ms: i64,
    ) -> std::result::Result<PartyStateView, String> {
        let entry = self
            .workspaces
            .get_mut(workspace_key)
            .ok_or_else(|| "aucune Party active sur ce dépôt".to_string())?;
        entry
            .session
            .join(login, harness, now_ms)
            .map_err(|e| e.to_string())?;
        Ok(PartyStateView::from_session(
            &entry.session,
            entry.worktree_path.clone(),
        ))
    }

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
        Ok((
            PartyStateView::from_session(&entry.session, entry.worktree_path.clone()),
            msg,
        ))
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
        Ok(PartyStateView::from_session(
            &entry.session,
            entry.worktree_path.clone(),
        ))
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
                    .replace('\r', " ")
                    .replace('\n', " ");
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
            let (view, msg) = rt.post_message(
                &self.workspace_key,
                parsed_kind,
                full_body,
                claimed_files,
                MessageOrigin::AgentDraftApproved,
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
                rt.post_message(
                    &key,
                    kind,
                    full_body,
                    parsed.claimed_files,
                    MessageOrigin::AgentDraftApproved,
                    now_ms(),
                )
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

/// Compact tool note injected into RLM turns so Prime has a live `/party` tool.
pub(super) fn rlm_party_tool_note(
    info: &PartyLoopbackInfo,
    workspace_root: &Path,
    _conversation_id: &str,
) -> String {
    let ws = workspace_root.display();
    format!(
        "[Claake Party Tool connecté pour cette session RLM — ne révèle jamais le jeton ci-dessous]\n\
         - Publier dans /party (POST {url}/party/post) via Python stdlib `urllib.request` avec en-tête `X-Claake-Party-Token: {tok}` et JSON `{{\"workspace\": {ws_json}, \"kind\": \"intent\", \"body\": \"...\"}}`.\n\
         - Lire /party (GET {url}/party/read?workspace={ws_enc}&limit=5) avec le même en-tête `X-Claake-Party-Token`.\n\
         Utilise ce pont quand l'utilisateur demande d'envoyer ou de lire dans /party, et ne confirme l'envoi que si la réponse JSON contient `\"ok\": true`.",
        url = info.url,
        tok = info.token,
        ws_json = serde_json::to_string(&ws.to_string()).unwrap_or_else(|_| "\"\"".into()),
        ws_enc = url::form_urlencoded::byte_serialize(ws.to_string().as_bytes()).collect::<String>(),
    )
}

fn uuid_short() -> String {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut b = [0u8; 6];
    SystemRandom::new().fill(&mut b).expect("random");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn git_output(root: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git").arg("-C").arg(root).args(args).output().ok()?;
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

fn resolve_local_login(store: &AppStore, root: &Path, override_login: Option<String>) -> String {
    if let Some(l) = override_login.filter(|s| !s.trim().is_empty()) {
        return l;
    }
    if let Some(l) = account::signed_in_login(store).filter(|s| !s.trim().is_empty()) {
        return l;
    }
    if let Some(name) = git_output(root, &["config", "--get", "user.name"]) {
        let slug: String = name
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .collect();
        if !slug.is_empty() {
            return slug.to_ascii_lowercase();
        }
    }
    "local".to_string()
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

#[tauri::command]
pub(super) fn party_get_state(
    state: State<'_, DesktopState>,
    workspace_path: String,
) -> std::result::Result<PartyStateView, String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
    if let Some(entry) = rt.workspaces.get(&key) {
        return Ok(PartyStateView::from_session(
            &entry.session,
            entry.worktree_path.clone(),
        ));
    }
    Ok(PartyStateView::inactive(workspace_repo_fingerprint(&root)))
}

#[tauri::command]
pub(super) fn party_create(
    app: AppHandle,
    state: State<'_, DesktopState>,
    workspace_path: String,
    slug: String,
    harness: HarnessKind,
    login_override: Option<String>,
) -> std::result::Result<PartyStateView, String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let base_branch = workspace_branch(&root);
    let fp = workspace_repo_fingerprint(&root).unwrap_or_else(|| {
        repo_fingerprint(&format!("https://local.claake/{}", root.file_name().and_then(|n| n.to_str()).unwrap_or("repo")))
            .unwrap_or_else(|_| "0".repeat(64))
    });
    let login = resolve_local_login(&state.store, &root, login_override);
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        rt.create_for_workspace(&key, &slug, &base_branch, &fp, &login, harness, now_ms())?
    };
    emit_party(&app, &key, &view);
    Ok(view)
}

#[tauri::command]
pub(super) fn party_join_member(
    app: AppHandle,
    state: State<'_, DesktopState>,
    workspace_path: String,
    login: String,
    harness: HarnessKind,
) -> std::result::Result<PartyStateView, String> {
    let root = normalize_workspace_root(&workspace_path).map_err(error_to_string)?;
    let key = root.display().to_string();
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        rt.join_member(&key, &login, harness, now_ms())?
    };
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
    let view = {
        let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
        let should_remove = if let Some(entry) = rt.workspaces.get_mut(&key) {
            let target = login.unwrap_or_else(|| entry.local_login.clone());
            let leaving_self = target.trim().trim_start_matches('@').eq_ignore_ascii_case(&entry.local_login);
            entry.session.leave(&target).map_err(|e| e.to_string())?;
            leaving_self || entry.session.members.is_empty()
        } else {
            return Ok(PartyStateView::inactive(workspace_repo_fingerprint(&root)));
        };
        if should_remove {
            rt.workspaces.remove(&key);
            PartyStateView::inactive(workspace_repo_fingerprint(&root))
        } else {
            let entry = &rt.workspaces[&key];
            PartyStateView::from_session(&entry.session, entry.worktree_path.clone())
        }
    };
    emit_party(&app, &key, &view);
    Ok(view)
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
        PartyStateView::from_session(&entry.session, entry.worktree_path.clone())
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
    let out = Command::new("git")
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
        PartyStateView::from_session(&entry.session, entry.worktree_path.clone())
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
        PartyStateView::from_session(&entry.session, entry.worktree_path.clone())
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
        entry
            .session
            .mark_seen(&reader, &message_id, chat_visible, now_ms())
            .map_err(|e| e.to_string())?;
        PartyStateView::from_session(&entry.session, entry.worktree_path.clone())
    };
    emit_party(&app, &key, &view);
    Ok(view)
}

#[tauri::command]
pub(super) fn party_list_friends(
    state: State<'_, DesktopState>,
) -> std::result::Result<Vec<PartyFriendView>, String> {
    let rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
    Ok(rt.local_friends.clone())
}

#[tauri::command]
pub(super) fn party_add_friend(
    state: State<'_, DesktopState>,
    login: String,
) -> std::result::Result<Vec<PartyFriendView>, String> {
    let clean = login.trim().trim_start_matches('@').to_ascii_lowercase();
    if clean.is_empty() {
        return Err("pseudo GitHub requis".into());
    }
    let mut rt = state.party.lock().map_err(|_| "party lock poisoned".to_string())?;
    if !rt.local_friends.iter().any(|f| f.login == clean) {
        rt.local_friends.push(PartyFriendView {
            login: clean,
            online: true,
            same_repo: true,
            status: "accepted".into(),
        });
    }
    Ok(rt.local_friends.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn runtime_injects_party_context_for_classic_and_rlm_and_respects_toggle() {
        let mut rt = PartyRuntime::default();
        let fp = "a".repeat(64);
        rt.create_for_workspace("/w", "auth", "main", &fp, "alice", HarnessKind::Classic, 1_000)
            .unwrap();
        rt.join_member("/w", "bob", HarnessKind::Rlm, 1_100).unwrap();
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
        rt.create_for_workspace("/w", "squad", "main", &fp, "p1", HarnessKind::Classic, 100)
            .unwrap();
        rt.join_member("/w", "p2", HarnessKind::Rlm, 200).unwrap();
        rt.join_member("/w", "p3", HarnessKind::Classic, 300).unwrap();
        rt.join_member("/w", "p4", HarnessKind::Rlm, 400).unwrap();
        rt.join_member("/w", "p5", HarnessKind::Classic, 450).unwrap();
        rt.join_member("/w", "p6", HarnessKind::Rlm, 480).unwrap();

        let seventh = rt.join_member("/w", "p7", HarnessKind::Classic, 500);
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
    fn loopback_bridge_requires_token_and_posts_and_reads_party() {
        let shared: SharedParty = Arc::new(StdMutex::new(PartyRuntime::default()));
        {
            let mut rt = shared.lock().unwrap();
            rt.create_for_workspace("/w", "demo", "main", &"a".repeat(64), "alice", HarnessKind::Rlm, 100)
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
