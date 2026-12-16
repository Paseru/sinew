//! Host integration for Claake Party (up to 4 members, shared chat, bounded context digest
//! shared by BOTH Classic chat (`turns.rs`) and RLM chat (`rlm.rs`), and isolated worktrees).

use crate::*;
use claakecode_party::{
    build_conflict_packet, integration_branch_name, member_branch_name, repo_fingerprint,
    ConflictPacket, GroupCipher, HarnessKind, IdentityKeyPair, MessageKind, MessageOrigin,
    OutboundDraft, PartyMember, PartyMessage, PartySession, PublishMode, MAX_AUTO_REPLIES,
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
            members: session.members.clone(),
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

#[derive(Default)]
pub(super) struct PartyRuntime {
    workspaces: HashMap<String, WorkspaceParty>,
    local_friends: Vec<PartyFriendView>,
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
    fn runtime_enforces_four_member_cap_and_manual_publish_gate() {
        let mut rt = PartyRuntime::default();
        let fp = "b".repeat(64);
        rt.create_for_workspace("/w", "squad", "main", &fp, "p1", HarnessKind::Classic, 100)
            .unwrap();
        rt.join_member("/w", "p2", HarnessKind::Rlm, 200).unwrap();
        rt.join_member("/w", "p3", HarnessKind::Classic, 300).unwrap();
        rt.join_member("/w", "p4", HarnessKind::Rlm, 400).unwrap();

        let fifth = rt.join_member("/w", "p5", HarnessKind::Classic, 500);
        assert!(fifth.is_err());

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
    }
}
