use crate::*;

use base64::engine::general_purpose::{STANDARD as B64, URL_SAFE_NO_PAD};
use futures_util::{SinkExt, StreamExt};
use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM},
    agreement, digest,
    rand::{SecureRandom, SystemRandom},
};
use serde::de::DeserializeOwned;
use std::time::Instant;
use tokio_tungstenite::{connect_async, tungstenite::Message};

const REMOTE_SETTINGS_KEY: &str = "remote_settings_v1";
pub(super) const REMOTE_STATUS_EVENT_NAME: &str = "remote-status-changed";
pub(super) const CONVERSATIONS_CHANGED_EVENT_NAME: &str = "conversations-changed";
const DEFAULT_RELAY_WS_URL: &str = "wss://claake-remote.claakecode.workers.dev/ws";
/// Points the Mac at a self-hosted or local relay, e.g. `ws://localhost:8787/ws`.
const RELAY_URL_ENV: &str = "CLAAKE_REMOTE_RELAY_URL";
/// The relay answers each ping; a relay silent past the limit is treated as gone.
const RELAY_PING_INTERVAL: Duration = Duration::from_secs(25);
const RELAY_SILENCE_LIMIT: Duration = Duration::from_secs(70);
/// Phones show summaries: long tool output and big diffs stay on the Mac.
const PHONE_TEXT_LIMIT: usize = 4_000;
const PHONE_DIFF_LINES: usize = 300;
const PAIRING_CODE_TTL_MS: i64 = 5 * 60 * 1000;
const PAIRING_CODE_LEN: usize = 8;
/// No 0/O, 1/I/L: the code is read off a screen and typed on a phone.
const PAIRING_CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKMNPQRSTUVWXYZ";
/// How long the user has to approve a phone on this computer.
const PAIRING_APPROVAL_TIMEOUT: Duration = Duration::from_secs(60);
const PAIRING_MAX_ATTEMPTS: u32 = 5;
const PAIRING_LOCK_MS: i64 = 60 * 1000;
const REMOTE_PROTOCOL_VERSION: u32 = 1;
const REMOTE_AEAD_AAD: &[u8] = b"sinew-remote-v1";
const REMOTE_ATTACHMENT_MAX_BYTES: usize = 15 * 1024 * 1024;
const ASK_CHUNK_BYTES: usize = 12 * 1024;
const ASK_CONCURRENT_CALLS: usize = 4;
const ASK_CALL_LIMIT: Duration = Duration::from_secs(300);

#[derive(Clone)]
pub(super) struct RemoteRuntime {
    inner: Arc<Mutex<RemoteRuntimeInner>>,
    relay_tx: Arc<Mutex<Option<mpsc::UnboundedSender<RelayClientFrame>>>>,
    approval_tx: Arc<Mutex<Option<tokio::sync::oneshot::Sender<bool>>>>,
    ask_slots: Arc<tokio::sync::Semaphore>,
    ask_calls: Arc<Mutex<HashMap<String, Arc<Notify>>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSettings {
    enabled: bool,
    pc_id: String,
    devices: Vec<RemoteDeviceRecord>,
}

impl Default for RemoteSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            pc_id: random_id("pc", 18),
            devices: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteDeviceRecord {
    id: String,
    name: String,
    token_hash: String,
    secret_b64: String,
    paired_at_ms: i64,
    last_seen_at_ms: Option<i64>,
    revoked_at_ms: Option<i64>,
    #[serde(default)]
    push_subscriptions: Vec<RemotePushSubscription>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemotePushSubscription {
    endpoint: String,
    keys: RemotePushKeys,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemotePushKeys {
    p256dh: String,
    auth: String,
}

#[derive(Debug, Clone)]
struct PairingWindow {
    code: String,
    expires_at_ms: i64,
    attempts: u32,
    locked_until_ms: Option<i64>,
}

/// A phone that sent the right code and waits for the user's approval on this computer.
#[derive(Debug, Clone)]
struct PendingApproval {
    phone_conn_id: String,
    device_name: String,
    /// Digits derived from both public keys; the phone shows the same ones.
    verification: String,
    expires_at_ms: i64,
}

#[derive(Debug, Clone)]
struct RemoteRuntimeInner {
    settings: RemoteSettings,
    relay_connected: bool,
    connected_devices: HashSet<String>,
    /// Phones showing the app; the others get push notifications.
    visible_devices: HashSet<String>,
    seen_request_ids: HashSet<String>,
    pairing: Option<PairingWindow>,
    pending_approval: Option<PendingApproval>,
    current_workspace: Option<String>,
    open_workspaces: HashMap<String, String>,
    connect_generation: u64,
}

impl RemoteRuntime {
    pub(super) fn from_store(store: &AppStore) -> Self {
        let settings = store
            .load_json_setting::<RemoteSettings>(REMOTE_SETTINGS_KEY)
            .ok()
            .flatten()
            .unwrap_or_default()
            .normalized();
        Self {
            inner: Arc::new(Mutex::new(RemoteRuntimeInner {
                settings,
                relay_connected: false,
                connected_devices: HashSet::new(),
                visible_devices: HashSet::new(),
                seen_request_ids: HashSet::new(),
                pairing: None,
                pending_approval: None,
                current_workspace: None,
                open_workspaces: HashMap::new(),
                connect_generation: 0,
            })),
            relay_tx: Arc::new(Mutex::new(None)),
            approval_tx: Arc::new(Mutex::new(None)),
            ask_slots: Arc::new(tokio::sync::Semaphore::new(ASK_CONCURRENT_CALLS)),
            ask_calls: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    async fn status(&self) -> RemoteStatus {
        let inner = self.inner.lock().await;
        status_from_inner(&inner)
    }

    async fn set_enabled(
        &self,
        app: &AppHandle,
        store: &AppStore,
        enabled: bool,
    ) -> Result<RemoteStatus> {
        let should_start = {
            let mut inner = self.inner.lock().await;
            inner.settings.enabled = enabled;
            if !enabled {
                inner.relay_connected = false;
                inner.connected_devices.clear();
                inner.visible_devices.clear();
                inner.seen_request_ids.clear();
                inner.pairing = None;
                inner.connect_generation = inner.connect_generation.saturating_add(1);
            }
            store.save_json_setting(REMOTE_SETTINGS_KEY, &inner.settings)?;
            enabled
        };
        if !should_start {
            self.relay_tx.lock().await.take();
        } else {
            self.ensure_connection(app.clone());
        }
        self.emit_status(app).await;
        Ok(self.status().await)
    }

    async fn start_pairing(&self, app: &AppHandle, store: &AppStore) -> Result<RemoteStatus> {
        let (pc_id, code, expires_at_ms) = {
            let mut inner = self.inner.lock().await;
            inner.settings.enabled = true;
            let code = generate_pairing_code()?;
            let expires_at_ms = now_ms().saturating_add(PAIRING_CODE_TTL_MS);
            inner.pairing = Some(PairingWindow {
                code: code.clone(),
                expires_at_ms,
                attempts: 0,
                locked_until_ms: None,
            });
            store.save_json_setting(REMOTE_SETTINGS_KEY, &inner.settings)?;
            (inner.settings.pc_id.clone(), code, expires_at_ms)
        };
        self.ensure_connection(app.clone());
        let _ = self
            .send_relay(RelayClientFrame::PcPairingCode {
                pc_id,
                code,
                expires_at_ms,
            })
            .await;
        self.emit_status(app).await;
        Ok(self.status().await)
    }

    async fn stop_pairing(&self, app: &AppHandle) -> RemoteStatus {
        {
            let mut inner = self.inner.lock().await;
            inner.pairing = None;
        }
        self.emit_status(app).await;
        self.status().await
    }

    async fn revoke_device(
        &self,
        app: &AppHandle,
        store: &AppStore,
        device_id: &str,
    ) -> Result<RemoteStatus> {
        let secret = {
            let mut inner = self.inner.lock().await;
            let Some(device) = inner
                .settings
                .devices
                .iter_mut()
                .find(|device| device.id == device_id)
            else {
                return Err(anyhow::anyhow!("remote device not found"));
            };
            device.revoked_at_ms = Some(now_ms());
            let secret = device.secret_b64.clone();
            inner.connected_devices.remove(device_id);
            store.save_json_setting(REMOTE_SETTINGS_KEY, &inner.settings)?;
            secret
        };

        if let Ok(key) = B64.decode(secret) {
            let _ = self
                .send_encrypted_to_device_with_key(device_id, &key, &RemotePcPayload::DeviceRevoked)
                .await;
        }
        let _ = self
            .send_relay(RelayClientFrame::PcRevokeDevice {
                device_id: device_id.to_string(),
            })
            .await;
        self.emit_status(app).await;
        Ok(self.status().await)
    }

    fn ensure_connection(&self, app: AppHandle) {
        let runtime = self.clone();
        tauri::async_runtime::spawn(async move {
            runtime.connection_loop(app).await;
        });
    }

    async fn connection_loop(self, app: AppHandle) {
        let generation = {
            let mut inner = self.inner.lock().await;
            if !inner.settings.enabled {
                return;
            }
            inner.connect_generation = inner.connect_generation.saturating_add(1);
            inner.connect_generation
        };

        loop {
            let relay_url = relay_ws_url();
            let (enabled, pc_id, current_generation) = {
                let inner = self.inner.lock().await;
                (
                    inner.settings.enabled,
                    inner.settings.pc_id.clone(),
                    inner.connect_generation,
                )
            };
            if !enabled || current_generation != generation {
                break;
            }

            match connect_async(&relay_url).await {
                Ok((ws, _)) => {
                    let (mut write, mut read) = ws.split();
                    let (tx, mut rx) = mpsc::unbounded_channel::<RelayClientFrame>();
                    {
                        let mut relay_tx = self.relay_tx.lock().await;
                        *relay_tx = Some(tx.clone());
                    }
                    {
                        let mut inner = self.inner.lock().await;
                        inner.relay_connected = true;
                        inner.connected_devices.clear();
                        inner.visible_devices.clear();
                    }
                    self.emit_status(&app).await;

                    let _ = tx.send(RelayClientFrame::PcHello {
                        pc_id: pc_id.clone(),
                        protocol_version: REMOTE_PROTOCOL_VERSION,
                    });
                    if let Some((code, expires_at_ms)) = self.current_pairing_code().await {
                        let _ = tx.send(RelayClientFrame::PcPairingCode {
                            pc_id: pc_id.clone(),
                            code,
                            expires_at_ms,
                        });
                    }

                    let writer = tauri::async_runtime::spawn(async move {
                        let mut keepalive = tokio::time::interval(RELAY_PING_INTERVAL);
                        loop {
                            let frame = tokio::select! {
                                frame = rx.recv() => match frame {
                                    Some(frame) => frame,
                                    None => break,
                                },
                                _ = keepalive.tick() => RelayClientFrame::Ping,
                            };
                            let Ok(text) = serde_json::to_string(&frame) else {
                                continue;
                            };
                            if write.send(Message::Text(text.into())).await.is_err() {
                                break;
                            }
                        }
                    });

                    let mut last_heard = Instant::now();
                    loop {
                        let still_current = self.connection_is_current(generation).await;
                        if !still_current || last_heard.elapsed() > RELAY_SILENCE_LIMIT {
                            break;
                        }
                        let next_message = tokio::select! {
                            message = read.next() => message,
                            _ = tokio::time::sleep(Duration::from_millis(250)) => continue,
                        };
                        if !self.connection_is_current(generation).await {
                            break;
                        }
                        last_heard = Instant::now();
                        match next_message {
                            Some(Ok(Message::Text(text))) => {
                                match serde_json::from_str::<RelayServerFrame>(&text) {
                                    Ok(frame) => self.handle_relay_frame(&app, frame).await,
                                    Err(err) => {
                                        tracing::warn!(error = %err, "bad remote relay frame")
                                    }
                                }
                            }
                            Some(Ok(Message::Binary(bytes))) => {
                                match serde_json::from_slice::<RelayServerFrame>(&bytes) {
                                    Ok(frame) => self.handle_relay_frame(&app, frame).await,
                                    Err(err) => {
                                        tracing::warn!(error = %err, "bad binary remote relay frame")
                                    }
                                }
                            }
                            Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => {}
                            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                            _ => {}
                        }
                    }
                    writer.abort();
                }
                Err(err) => {
                    tracing::warn!(error = %err, relay_url = %relay_url, "remote relay connect failed");
                }
            }

            let (still_current, should_reconnect) = {
                let mut inner = self.inner.lock().await;
                if inner.connect_generation != generation {
                    (false, false)
                } else {
                    inner.relay_connected = false;
                    inner.connected_devices.clear();
                    inner.visible_devices.clear();
                    (true, inner.settings.enabled)
                }
            };
            if !still_current {
                break;
            }
            {
                let mut relay_tx = self.relay_tx.lock().await;
                relay_tx.take();
            }
            self.emit_status(&app).await;
            if !should_reconnect {
                break;
            }
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    }

    async fn connection_is_current(&self, generation: u64) -> bool {
        let inner = self.inner.lock().await;
        inner.settings.enabled && inner.connect_generation == generation
    }

    async fn handle_relay_frame(&self, app: &AppHandle, frame: RelayServerFrame) {
        match frame {
            RelayServerFrame::PcRegistered { pc_id } => {
                tracing::debug!(pc_id = %pc_id, "remote PC registered with relay");
                let mut inner = self.inner.lock().await;
                inner.relay_connected = true;
                drop(inner);
                self.emit_status(app).await;
            }
            RelayServerFrame::PairingRequest {
                phone_conn_id,
                code,
                device_name,
                phone_public_key,
            } => {
                // Waiting for the user's approval must not stall the relay loop.
                let runtime = self.clone();
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(err) = runtime
                        .handle_pairing_request(&app, phone_conn_id, code, device_name, phone_public_key)
                        .await
                    {
                        tracing::warn!(error = %err, "remote pairing request failed");
                    }
                });
            }
            RelayServerFrame::PhoneCipher {
                device_id,
                envelope,
            } => {
                if let Err(err) = self.handle_phone_cipher(app, &device_id, envelope).await {
                    tracing::warn!(error = %err, device_id = %device_id, "remote command failed");
                    let _ = self
                        .send_error_to_device(&device_id, None, err.to_string())
                        .await;
                }
            }
            RelayServerFrame::PhoneConnected { device_id } => {
                let mut inner = self.inner.lock().await;
                inner.connected_devices.insert(device_id);
                drop(inner);
                self.emit_status(app).await;
            }
            RelayServerFrame::PhoneDisconnected { device_id } => {
                let mut inner = self.inner.lock().await;
                inner.connected_devices.remove(&device_id);
                inner.visible_devices.remove(&device_id);
                drop(inner);
                self.emit_status(app).await;
            }
            RelayServerFrame::Error { message } => {
                tracing::warn!(message = %message, "remote relay error");
            }
            RelayServerFrame::Pong => {}
        }
    }

    async fn current_pairing_code(&self) -> Option<(String, i64)> {
        let mut inner = self.inner.lock().await;
        expire_pairing_if_needed(&mut inner);
        inner
            .pairing
            .as_ref()
            .map(|pairing| (pairing.code.clone(), pairing.expires_at_ms))
    }

    async fn handle_pairing_request(
        &self,
        app: &AppHandle,
        phone_conn_id: String,
        code: String,
        device_name: String,
        phone_public_key_b64: String,
    ) -> Result<()> {
        let pc_id = {
            let mut inner = self.inner.lock().await;
            expire_pairing_if_needed(&mut inner);
            let now = now_ms();
            if inner.pending_approval.is_some() {
                return self
                    .reject_pairing(phone_conn_id, "another pairing awaits approval")
                    .await;
            }
            let Some(pairing) = inner.pairing.as_mut() else {
                return self
                    .reject_pairing(phone_conn_id, "pairing is not open")
                    .await;
            };
            if pairing.locked_until_ms.is_some_and(|until| until > now) {
                return self
                    .reject_pairing(phone_conn_id, "pairing is temporarily locked")
                    .await;
            }
            if pairing.code != code || pairing.expires_at_ms <= now {
                pairing.attempts = pairing.attempts.saturating_add(1);
                if pairing.attempts >= PAIRING_MAX_ATTEMPTS {
                    pairing.locked_until_ms = Some(now.saturating_add(PAIRING_LOCK_MS));
                }
                drop(inner);
                self.emit_status(app).await;
                return self
                    .reject_pairing(phone_conn_id, "invalid pairing code")
                    .await;
            }
            // The code is single-use: it is spent by the first phone that presents it.
            inner.pairing = None;
            inner.settings.pc_id.clone()
        };

        let phone_public_key = B64
            .decode(phone_public_key_b64.as_bytes())
            .context("invalid phone public key")?;
        let rng = SystemRandom::new();
        let pc_private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng)
            .map_err(|_| anyhow::anyhow!("unable to generate pairing key"))?;
        let pc_public_key = pc_private
            .compute_public_key()
            .map_err(|_| anyhow::anyhow!("unable to compute pairing public key"))?;
        let pc_public_key_bytes = pc_public_key.as_ref().to_vec();
        let peer =
            agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, phone_public_key.as_slice());
        let pairing_key = agreement::agree_ephemeral(pc_private, &peer, |shared| {
            derive_pairing_key(shared, &pc_public_key_bytes, &phone_public_key, &code)
        })
        .map_err(|_| anyhow::anyhow!("unable to establish pairing key"))?;

        let name = sanitize_device_name(&device_name);
        let verification = pairing_verification(&pc_public_key_bytes, &phone_public_key);
        if !self
            .await_pairing_approval(
                app,
                &phone_conn_id,
                &name,
                &verification,
                B64.encode(&pc_public_key_bytes),
            )
            .await?
        {
            return Ok(());
        }

        let mut secret = [0u8; 32];
        rng.fill(&mut secret)
            .map_err(|_| anyhow::anyhow!("unable to generate device secret"))?;
        let device_id = random_id("dev", 18);
        let device_token = random_id("tok", 32);
        let paired_at_ms = now_ms();
        let grant = RemotePairingGrant {
            pc_id: pc_id.clone(),
            relay_url: public_relay_url_for_ws(&relay_ws_url()),
            device_id: device_id.clone(),
            device_name: name.clone(),
            device_token: device_token.clone(),
            device_secret: B64.encode(secret),
        };
        let encrypted = encrypt_json(&pairing_key, &grant)?;

        {
            let app_state = app.state::<DesktopState>();
            let mut inner = self.inner.lock().await;
            inner
                .settings
                .devices
                .retain(|device| device.id != device_id);
            inner.settings.devices.push(RemoteDeviceRecord {
                id: device_id,
                name,
                token_hash: token_hash(&device_token),
                secret_b64: grant.device_secret.clone(),
                paired_at_ms,
                last_seen_at_ms: None,
                revoked_at_ms: None,
                push_subscriptions: Vec::new(),
            });
            app_state
                .store
                .save_json_setting(REMOTE_SETTINGS_KEY, &inner.settings)?;
        }

        self.send_relay(RelayClientFrame::PcPairResponse {
            phone_conn_id,
            accepted: true,
            pc_public_key: Some(B64.encode(pc_public_key_bytes)),
            encrypted: Some(encrypted),
            error: None,
        })
        .await?;
        self.emit_status(app).await;
        Ok(())
    }

    /// Shows the phone on this computer and waits for Approve / Reject. Rejects the phone and
    /// returns `false` unless the user approves within `PAIRING_APPROVAL_TIMEOUT`.
    async fn await_pairing_approval(
        &self,
        app: &AppHandle,
        phone_conn_id: &str,
        device_name: &str,
        verification: &str,
        pc_public_key_b64: String,
    ) -> Result<bool> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        *self.approval_tx.lock().await = Some(tx);
        {
            let mut inner = self.inner.lock().await;
            inner.pending_approval = Some(PendingApproval {
                phone_conn_id: phone_conn_id.to_string(),
                device_name: device_name.to_string(),
                verification: verification.to_string(),
                expires_at_ms: now_ms()
                    .saturating_add(PAIRING_APPROVAL_TIMEOUT.as_millis() as i64),
            });
        }
        self.send_relay(RelayClientFrame::PcPairPending {
            phone_conn_id: phone_conn_id.to_string(),
            pc_public_key: pc_public_key_b64,
        })
        .await?;
        self.emit_status(app).await;

        let decision = tokio::time::timeout(PAIRING_APPROVAL_TIMEOUT, rx).await;
        self.approval_tx.lock().await.take();
        self.inner.lock().await.pending_approval = None;
        self.emit_status(app).await;

        match decision {
            Ok(Ok(true)) => Ok(true),
            Ok(_) => {
                self.reject_pairing(phone_conn_id.to_string(), "pairing was declined")
                    .await?;
                Ok(false)
            }
            Err(_) => {
                self.reject_pairing(phone_conn_id.to_string(), "pairing approval timed out")
                    .await?;
                Ok(false)
            }
        }
    }

    async fn resolve_pairing_approval(
        &self,
        phone_conn_id: &str,
        approve: bool,
    ) -> RemoteStatus {
        let is_pending = {
            let inner = self.inner.lock().await;
            inner
                .pending_approval
                .as_ref()
                .is_some_and(|pending| pending.phone_conn_id == phone_conn_id)
        };
        if is_pending {
            if let Some(tx) = self.approval_tx.lock().await.take() {
                let _ = tx.send(approve);
            }
        }
        self.status().await
    }

    async fn reject_pairing(&self, phone_conn_id: String, error: &str) -> Result<()> {
        self.send_relay(RelayClientFrame::PcPairResponse {
            phone_conn_id,
            accepted: false,
            pc_public_key: None,
            encrypted: None,
            error: Some(error.to_string()),
        })
        .await
    }

    async fn handle_phone_cipher(
        &self,
        app: &AppHandle,
        device_id: &str,
        envelope: CipherEnvelope,
    ) -> Result<()> {
        let (device, key) = self.device_for_command(device_id).await?;
        let command_envelope: RemotePhoneEnvelope = decrypt_json(&key, envelope)?;
        if token_hash(&command_envelope.token) != device.token_hash {
            return Err(anyhow::anyhow!("remote device token rejected"));
        }
        if command_envelope.request_id.is_empty() || command_envelope.request_id.len() > 200 {
            return Err(anyhow::anyhow!("Identifiant de demande invalide."));
        }
        self.touch_device_seen(app, device_id).await?;
        let request_id = command_envelope.request_id.clone();
        self.remember_request_id(device_id, &request_id).await?;
        // Ask and presence are account-level commands: no workspace needs to be open.
        if let RemotePhoneCommand::AskProviderCall { provider, body } = &command_envelope.command {
            self.start_ask_call(app, device_id, request_id, provider.clone(), body.clone()).await;
            return Ok(());
        }
        if let RemotePhoneCommand::AskProviderCancel { request_id: target } = &command_envelope.command {
            if let Some(cancel) = self.ask_calls.lock().await.get(&format!("{device_id}:{target}")) {
                cancel.notify_one();
            }
            return self.send_response_to_device(device_id, request_id, true, Some(json!({"cancelled": true})), None).await;
        }
        let result = if let RemotePhoneCommand::Presence { visible } = &command_envelope.command {
            let mut inner = self.inner.lock().await;
            if *visible { inner.visible_devices.insert(device_id.to_string()); }
            else { inner.visible_devices.remove(device_id); }
            drop(inner);
            let state = app.state::<DesktopState>();
            Ok(json!({"visible": visible, "askProviders": ask_providers(&state)}))
        } else {
            self.execute_phone_command(app, device_id, command_envelope).await
        };
        match result {
            Ok(mut data) => {
                trim_for_phone(&mut data);
                self.send_response_to_device(device_id, request_id, true, Some(data), None)
                    .await?;
            }
            Err(err) => {
                self.send_response_to_device(
                    device_id,
                    request_id,
                    false,
                    None,
                    Some(err.to_string()),
                )
                .await?;
            }
        }
        Ok(())
    }

    async fn send_ask_frame(&self, device_id: &str, request_id: &str, chunk: Option<String>, error: Option<Value>) -> Result<()> {
        self.send_encrypted_to_device(device_id, &RemotePcPayload::AskProviderStream {
            request_id: request_id.to_string(),
            done: if chunk.is_none() && error.is_none() { Some(true) } else { None },
            chunk,
            error,
        }).await
    }

    async fn start_ask_call(&self, app: &AppHandle, device_id: &str, request_id: String, provider: String, body: Value) {
        let slot = self.ask_slots.clone().try_acquire_owned();
        let state = app.state::<DesktopState>();
        let installed = ask_provider(&state, &provider);
        let (slot, installed) = match (slot, installed) {
            (Ok(slot), Ok(installed)) => (slot, installed),
            (_, result) => {
                let message = result.err().unwrap_or_else(|| "Trop de réponses en cours sur ton Mac. Réessaie dans un instant.".into());
                let _ = self.send_ask_frame(device_id, &request_id, None, Some(json!({"code": "provider_unavailable", "message": message}))).await;
                return;
            }
        };
        let cancel = Arc::new(Notify::new());
        let call_key = format!("{device_id}:{request_id}");
        self.ask_calls.lock().await.insert(call_key.clone(), cancel.clone());
        let runtime = self.clone();
        let device_id = device_id.to_string();
        let generation = self.inner.lock().await.connect_generation;
        tauri::async_runtime::spawn(async move {
            let _slot = slot;
            let stream_call = async {
                let mut stream = installed.stream_subscription(body).await.map_err(ask_error)?;
                while let Some(bytes) = stream.next().await {
                    for chunk in ask_chunks(&bytes.map_err(ask_error)?) {
                        runtime.send_ask_frame(&device_id, &request_id, Some(chunk), None).await?;
                    }
                }
                Ok::<(), anyhow::Error>(())
            };
            let disconnected = async {
                let mut interval = tokio::time::interval(Duration::from_secs(1));
                loop {
                    interval.tick().await;
                    let inner = runtime.inner.lock().await;
                    if !inner.settings.enabled || inner.connect_generation != generation
                        || !inner.connected_devices.contains(&device_id)
                        || inner.settings.devices.iter().any(|d| d.id == device_id && d.revoked_at_ms.is_some()) {
                        break;
                    }
                }
            };
            let result = tokio::select! {
                result = stream_call => result,
                _ = cancel.notified() => Err(anyhow::anyhow!("Tu as arrêté la réponse.")),
                _ = disconnected => Err(anyhow::anyhow!("La connexion avec ton Mac a été coupée.")),
                _ = tokio::time::sleep(ASK_CALL_LIMIT) => Err(anyhow::anyhow!("ChatGPT met trop de temps à répondre sur ton Mac. Réessaie.")),
            };
            let error = result.err().map(|e| json!({"code": "provider_error", "message": e.to_string()}));
            let _ = runtime.send_ask_frame(&device_id, &request_id, None, error).await;
            runtime.ask_calls.lock().await.remove(&call_key);
        });
    }

    async fn remember_request_id(&self, device_id: &str, request_id: &str) -> Result<()> {
        let key = format!("{device_id}:{request_id}");
        let mut inner = self.inner.lock().await;
        if inner.seen_request_ids.contains(&key) {
            return Err(anyhow::anyhow!("duplicate remote request rejected"));
        }
        if inner.seen_request_ids.len() > 4_000 {
            inner.seen_request_ids.clear();
        }
        inner.seen_request_ids.insert(key);
        Ok(())
    }

    async fn device_for_command(&self, device_id: &str) -> Result<(RemoteDeviceRecord, Vec<u8>)> {
        let inner = self.inner.lock().await;
        if !inner.settings.enabled {
            return Err(anyhow::anyhow!("remote access is disabled"));
        }
        let Some(device) = inner
            .settings
            .devices
            .iter()
            .find(|device| device.id == device_id)
            .cloned()
        else {
            return Err(anyhow::anyhow!("remote device is not paired"));
        };
        if device.revoked_at_ms.is_some() {
            return Err(anyhow::anyhow!("remote device was revoked"));
        }
        let key = B64
            .decode(device.secret_b64.as_bytes())
            .context("stored remote device key is invalid")?;
        Ok((device, key))
    }

    async fn touch_device_seen(&self, app: &AppHandle, device_id: &str) -> Result<()> {
        let app_state = app.state::<DesktopState>();
        let mut inner = self.inner.lock().await;
        if let Some(device) = inner
            .settings
            .devices
            .iter_mut()
            .find(|device| device.id == device_id)
        {
            device.last_seen_at_ms = Some(now_ms());
            app_state
                .store
                .save_json_setting(REMOTE_SETTINGS_KEY, &inner.settings)?;
        }
        Ok(())
    }

    async fn execute_phone_command(
        &self,
        app: &AppHandle,
        device_id: &str,
        envelope: RemotePhoneEnvelope,
    ) -> Result<Value> {
        let state = app.state::<DesktopState>();
        let (current_workspace, mut open_workspaces) = self.workspace_view().await;
        let workspace_path = match envelope.workspace.as_deref() {
            Some(requested) if !requested.is_empty() => {
                if open_workspaces.iter().any(|id| id == requested)
                    || current_workspace.as_deref() == Some(requested)
                    || crate::taff::is_space(Path::new(requested))
                {
                    requested.to_string()
                } else {
                    return Err(anyhow::anyhow!(
                        "this workspace is no longer open on the PC"
                    ));
                }
            }
            _ => current_workspace
                .clone()
                .or_else(|| open_workspaces.first().cloned())
                .ok_or_else(|| anyhow::anyhow!("no workspace is open on this PC"))?,
        };
        if open_workspaces.is_empty() {
            open_workspaces.push(workspace_path.clone());
        }

        match envelope.command {
            RemotePhoneCommand::Bootstrap => {
                let bootstrap = remote_bootstrap(&state, &workspace_path)?;
                let active_turns = turns::list_active_turns(state)
                    .await
                    .map_err(|err| anyhow::anyhow!(err))?;
                let workspaces: Vec<Value> = open_workspaces
                    .iter()
                    .map(|id| {
                        json!({
                            "path": id,
                            "name": workspace_display_name(id),
                        })
                    })
                    .collect();
                Ok(json!({
                    "workspacePath": workspace_path,
                    "workspaces": workspaces,
                    "bootstrap": bootstrap,
                    "activeTurns": active_turns,
                    "rlmAvailable": cfg!(not(target_os = "windows")),
                }))
            }
            RemotePhoneCommand::ListConversations => {
                let conversations = conversations::list_conversations(
                    state,
                    WorkspaceInput {
                        workspace_path: workspace_path.clone(),
                    },
                )
                .await
                .map_err(|err| anyhow::anyhow!(err))?;
                Ok(serde_json::to_value(conversations)?)
            }
            RemotePhoneCommand::CreateConversation { harness } => {
                let input = WorkspaceInput {
                    workspace_path: workspace_path.clone(),
                };
                // An empty conversation is used before another one is made, as on the desktop.
                let latest = remote_bootstrap(&state, &workspace_path)?;
                let bootstrap = if harness.as_deref() == Some("rlm") {
                    rlm::create_rlm_conversation(state, input).await
                } else if latest.active_conversation.history.is_empty()
                    && crate::taff::is_space(Path::new(&workspace_path))
                {
                    Ok(latest)
                } else {
                    conversations::create_conversation(state, input).await
                }
                .map_err(|err: String| anyhow::anyhow!(err))?;
                emit_conversations_changed(app, &workspace_path);
                Ok(serde_json::to_value(bootstrap)?)
            }
            RemotePhoneCommand::LoadConversation { conversation_id } => {
                let conversation = conversations::load_conversation(
                    state,
                    ConversationInput {
                        workspace_path: workspace_path.clone(),
                        conversation_id,
                    },
                )
                .await
                .map_err(|err| anyhow::anyhow!(err))?;
                Ok(serde_json::to_value(conversation)?)
            }
            RemotePhoneCommand::DeleteConversation { conversation_id } => {
                let bootstrap = conversations::delete_conversation(
                    state,
                    ConversationInput {
                        workspace_path: workspace_path.clone(),
                        conversation_id,
                    },
                )
                .await
                .map_err(|err| anyhow::anyhow!(err))?;
                emit_conversations_changed(app, &workspace_path);
                Ok(serde_json::to_value(bootstrap)?)
            }
            RemotePhoneCommand::SetConversationMode {
                conversation_id,
                mode,
            } => {
                let conversation = conversations::set_conversation_mode(
                    state,
                    ConversationModeInput {
                        workspace_path: workspace_path.clone(),
                        conversation_id,
                        mode,
                    },
                )
                .await
                .map_err(|err| anyhow::anyhow!(err))?;
                Ok(serde_json::to_value(conversation)?)
            }
            RemotePhoneCommand::ListModels => {
                let providers = providers::list_configured_model_providers(state)
                    .map_err(|err| anyhow::anyhow!(err))?;
                let openrouter_models = if providers.iter().any(|p| p == "openrouter") {
                    providers::list_openrouter_models(app.state::<DesktopState>())
                        .map_err(|err| anyhow::anyhow!(err))?
                } else {
                    Vec::new()
                };
                Ok(json!({
                    "providers": providers,
                    "openrouterModels": openrouter_models,
                    "modelCatalog": claakecode_core::catalog::current().models,
                }))
            }
            RemotePhoneCommand::SetConversationModel {
                conversation_id,
                mode,
                model,
                thinking,
            } => {
                let settings = conversations::set_conversation_model_preference(
                    state,
                    ConversationModelPreferenceInput {
                        workspace_path: workspace_path.clone(),
                        conversation_id,
                        mode,
                        model,
                        thinking,
                        use_1m_context: None,
                    },
                )
                .await
                .map_err(|err| anyhow::anyhow!(err))?;
                Ok(serde_json::to_value(settings)?)
            }
            RemotePhoneCommand::SendMessage {
                conversation_id,
                text,
                attachments,
                model,
                thinking,
                mode,
                service_tier,
                plan_control,
                message_visibility,
                voice,
            } => {
                if state
                    .store
                    .conversation_harness(&conversation_id)?
                    .as_deref()
                    == Some("rlm")
                {
                    if !attachments.is_empty() {
                        return Err(anyhow::anyhow!("RLM chats do not take attachments yet."));
                    }
                    rlm::send_rlm_message(
                        app.clone(),
                        state,
                        RlmMessageInput {
                            workspace_path: workspace_path.clone(),
                            conversation_id,
                            text,
                            model,
                            thinking,
                            mode,
                            voice,
                        },
                    )
                    .await
                    .map_err(|err| anyhow::anyhow!(err))?;
                    return Ok(json!({ "accepted": true }));
                }
                let attachments = materialize_remote_attachments(&attachments).await?;
                turns::send_message(
                    app.clone(),
                    state,
                    SendMessageInput {
                        workspace_path: workspace_path.clone(),
                        conversation_id,
                        text,
                        attachments,
                        model,
                        thinking,
                        mode,
                        service_tier,
                        plan_control,
                        message_visibility,
                        verify_command: None,
                        rewrite_from_history_index: None,
                        revert_workspace_changes: false,
                        use_1m_context: None,
                        voice,
                        unattended: false,
                    },
                )
                .await
                .map_err(|err| anyhow::anyhow!(err))?;
                Ok(json!({ "accepted": true }))
            }
            RemotePhoneCommand::CancelTurn { conversation_id } => {
                let rlm_chat = state
                    .store
                    .conversation_harness(&conversation_id)?
                    .as_deref()
                    == Some("rlm");
                let input = ConversationInput {
                    workspace_path: workspace_path.clone(),
                    conversation_id,
                };
                let cancelled = if rlm_chat {
                    rlm::stop_rlm_turn(app.clone(), state, input).await.map(|()| true)
                } else {
                    turns::cancel_turn(state, input).await
                }
                .map_err(|err| anyhow::anyhow!(err))?;
                Ok(json!({ "cancelled": cancelled }))
            }
            RemotePhoneCommand::CompactConversation {
                conversation_id,
                model,
                thinking,
                service_tier,
                instruction,
            } => {
                turns::compact_conversation(
                    app.clone(),
                    state,
                    CompactConversationInput {
                        workspace_path: workspace_path.clone(),
                        conversation_id,
                        model,
                        thinking,
                        service_tier,
                        instruction,
                        use_1m_context: None,
                    },
                )
                .await
                .map_err(|err| anyhow::anyhow!(err))?;
                Ok(json!({ "compacted": true }))
            }
            RemotePhoneCommand::AnswerQuestion {
                conversation_id,
                tool_call_id,
                answers,
                stop_questions,
            } => {
                let ok = turns::answer_question(
                    state,
                    AnswerQuestionInput {
                        workspace_path: workspace_path.clone(),
                        conversation_id,
                        tool_call_id,
                        answers,
                        stop_questions,
                    },
                )
                .await
                .map_err(|err| anyhow::anyhow!(err))?;
                Ok(json!({ "accepted": ok }))
            }
            RemotePhoneCommand::RejectQuestion {
                conversation_id,
                tool_call_id,
            } => {
                let ok = turns::reject_question(
                    state,
                    RejectQuestionInput {
                        workspace_path: workspace_path.clone(),
                        conversation_id,
                        tool_call_id,
                    },
                )
                .await
                .map_err(|err| anyhow::anyhow!(err))?;
                Ok(json!({ "accepted": ok }))
            }
            RemotePhoneCommand::ReplayActiveTurnEvents {
                conversation_id,
                after_sequence,
            } => {
                let replay = turns::replay_active_turn_events(
                    state,
                    ActiveTurnReplayInput {
                        workspace_path: workspace_path.clone(),
                        conversation_id,
                        after_sequence,
                    },
                )
                .await
                .map_err(|err| anyhow::anyhow!(err))?;
                Ok(serde_json::to_value(replay)?)
            }
            RemotePhoneCommand::SubscribePush { subscription } => {
                self.save_push_subscription(app, device_id, subscription)
                    .await?;
                Ok(json!({ "subscribed": true }))
            }
            RemotePhoneCommand::UnsubscribePush { endpoint } => {
                self.remove_push_subscription(app, device_id, &endpoint)
                    .await?;
                Ok(json!({ "subscribed": false }))
            }
            RemotePhoneCommand::AskProviderCall { .. } | RemotePhoneCommand::AskProviderCancel { .. }
            | RemotePhoneCommand::Presence { .. } => {
                Err(anyhow::anyhow!("Commande Ask inattendue."))
            }
            RemotePhoneCommand::TaffHome => {
                let home = crate::taff::spaces::taff_home().await.map_err(anyhow::Error::msg)?;
                let companion = crate::taff::companion::taff_companion(app.clone()).await.map_err(anyhow::Error::msg)?;
                let rooms = crate::taff::rooms::taff_rooms().await.map_err(anyhow::Error::msg)?;
                Ok(json!({ "home": home, "companion": companion, "rooms": rooms }))
            }
            RemotePhoneCommand::TaffSeen => {
                crate::taff::companion::taff_companion_seen(app.clone()).await.map_err(anyhow::Error::msg)?;
                Ok(Value::Null)
            }
            RemotePhoneCommand::TaffCreations => {
                let creations = crate::taff::documents::taff_list_documents(workspace_path, "Creations".into(), None);
                Ok(serde_json::to_value(creations.await.map_err(anyhow::Error::msg)?)?)
            }
            RemotePhoneCommand::TaffShare { path } => {
                let link = crate::taff::pages::taff_share(workspace_path, path).await.map_err(anyhow::Error::msg)?;
                Ok(serde_json::to_value(link)?)
            }
            RemotePhoneCommand::Ping => Ok(json!({ "pong": true, "nowMs": now_ms() })),
        }
    }

    async fn save_push_subscription(
        &self,
        app: &AppHandle,
        device_id: &str,
        subscription: RemotePushSubscription,
    ) -> Result<()> {
        let state = app.state::<DesktopState>();
        let mut inner = self.inner.lock().await;
        let Some(device) = inner
            .settings
            .devices
            .iter_mut()
            .find(|device| device.id == device_id)
        else {
            return Err(anyhow::anyhow!("remote device is not paired"));
        };
        device
            .push_subscriptions
            .retain(|existing| existing.endpoint != subscription.endpoint);
        device.push_subscriptions.push(subscription);
        state
            .store
            .save_json_setting(REMOTE_SETTINGS_KEY, &inner.settings)?;
        Ok(())
    }

    async fn remove_push_subscription(
        &self,
        app: &AppHandle,
        device_id: &str,
        endpoint: &str,
    ) -> Result<()> {
        let state = app.state::<DesktopState>();
        let mut inner = self.inner.lock().await;
        if let Some(device) = inner
            .settings
            .devices
            .iter_mut()
            .find(|device| device.id == device_id)
        {
            device
                .push_subscriptions
                .retain(|subscription| subscription.endpoint != endpoint);
            state
                .store
                .save_json_setting(REMOTE_SETTINGS_KEY, &inner.settings)?;
        }
        Ok(())
    }

    async fn send_response_to_device(
        &self,
        device_id: &str,
        request_id: String,
        ok: bool,
        data: Option<Value>,
        error: Option<String>,
    ) -> Result<()> {
        self.send_encrypted_to_device(
            device_id,
            &RemotePcPayload::Response {
                request_id,
                ok,
                data,
                error,
            },
        )
        .await
    }

    async fn send_error_to_device(
        &self,
        device_id: &str,
        request_id: Option<String>,
        error: String,
    ) -> Result<()> {
        self.send_encrypted_to_device(
            device_id,
            &RemotePcPayload::Response {
                request_id: request_id.unwrap_or_else(|| "unknown".to_string()),
                ok: false,
                data: None,
                error: Some(error),
            },
        )
        .await
    }

    async fn send_encrypted_to_device<T: Serialize>(
        &self,
        device_id: &str,
        payload: &T,
    ) -> Result<()> {
        let (_device, key) = self.device_for_command(device_id).await?;
        self.send_encrypted_to_device_with_key(device_id, &key, payload)
            .await
    }

    async fn send_encrypted_to_device_with_key<T: Serialize>(
        &self,
        device_id: &str,
        key: &[u8],
        payload: &T,
    ) -> Result<()> {
        let envelope = encrypt_json(key, payload)?;
        self.send_relay(RelayClientFrame::PcCipher {
            device_id: device_id.to_string(),
            envelope,
        })
        .await
    }

    async fn has_connected_devices(&self) -> bool {
        let inner = self.inner.lock().await;
        !inner.connected_devices.is_empty()
    }

    async fn broadcast_payload<T: Serialize>(&self, payload: &T) -> Result<()> {
        let devices = {
            let inner = self.inner.lock().await;
            inner
                .settings
                .devices
                .iter()
                .filter(|device| device.revoked_at_ms.is_none())
                .map(|device| (device.id.clone(), device.secret_b64.clone()))
                .collect::<Vec<_>>()
        };
        for (device_id, secret) in devices {
            let Ok(key) = B64.decode(secret.as_bytes()) else {
                continue;
            };
            let _ = self
                .send_encrypted_to_device_with_key(&device_id, &key, payload)
                .await;
        }
        Ok(())
    }

    /// Notifies the phones that are not looking at the app (closed, hidden or locked).
    async fn notify_away_devices(
        &self,
        workspace_id: &str,
        conversation_id: &str,
        title: String,
        body: &str,
    ) {
        let subscriptions = {
            let inner = self.inner.lock().await;
            if !inner.settings.enabled {
                return;
            }
            inner
                .settings
                .devices
                .iter()
                .filter(|device| {
                    device.revoked_at_ms.is_none() && !inner.visible_devices.contains(&device.id)
                })
                .flat_map(|device| device.push_subscriptions.iter().cloned())
                .collect::<Vec<_>>()
        };
        for subscription in subscriptions {
            let _ = self
                .send_relay(RelayClientFrame::PcPush {
                    subscription,
                    payload: RemotePushPayload {
                        title: title.clone(),
                        body: body.to_string(),
                        workspace_id: workspace_id.to_string(),
                        conversation_id: conversation_id.to_string(),
                    },
                })
                .await;
        }
    }

    async fn send_relay(&self, frame: RelayClientFrame) -> Result<()> {
        let tx = self.relay_tx.lock().await.clone();
        let Some(tx) = tx else {
            return Err(anyhow::anyhow!("remote relay is offline"));
        };
        tx.send(frame)
            .map_err(|_| anyhow::anyhow!("remote relay connection is closed"))
    }

    async fn emit_status(&self, app: &AppHandle) {
        let status = self.status().await;
        let _ = app.emit(REMOTE_STATUS_EVENT_NAME, status);
    }

    pub(super) async fn set_window_workspace(&self, window_label: String, workspace_id: String) {
        let mut inner = self.inner.lock().await;
        inner
            .open_workspaces
            .insert(window_label, workspace_id.clone());
        inner.current_workspace = Some(workspace_id);
    }

    pub(super) async fn remove_window_workspace(&self, window_label: &str) {
        let mut inner = self.inner.lock().await;
        inner.open_workspaces.remove(window_label);
        let current_still_open = inner
            .current_workspace
            .as_ref()
            .is_some_and(|current| inner.open_workspaces.values().any(|id| id == current));
        if !current_still_open {
            inner.current_workspace = inner.open_workspaces.values().next().cloned();
        }
    }

    pub(super) async fn focus_window_workspace(&self, window_label: &str) {
        let mut inner = self.inner.lock().await;
        if let Some(workspace) = inner.open_workspaces.get(window_label).cloned() {
            inner.current_workspace = Some(workspace);
        }
    }

    async fn workspace_view(&self) -> (Option<String>, Vec<String>) {
        let inner = self.inner.lock().await;
        let mut list: Vec<String> = inner.open_workspaces.values().cloned().collect();
        list.sort();
        list.dedup();
        (inner.current_workspace.clone(), list)
    }
}

impl RemoteSettings {
    fn normalized(mut self) -> Self {
        if self.pc_id.trim().is_empty() {
            self.pc_id = random_id("pc", 18);
        }
        self.devices.retain(|device| {
            !device.id.trim().is_empty()
                && !device.secret_b64.trim().is_empty()
                && !device.token_hash.trim().is_empty()
        });
        self
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemoteStatus {
    enabled: bool,
    relay_url: String,
    pc_id: String,
    relay_connected: bool,
    reachable: bool,
    pairing: Option<RemotePairingStatus>,
    pending_approval: Option<RemotePendingApproval>,
    devices: Vec<RemoteDeviceView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemotePendingApproval {
    phone_conn_id: String,
    device_name: String,
    verification: String,
    expires_at_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemotePairingStatus {
    code: String,
    expires_at_ms: i64,
    qr_url: String,
    attempts_remaining: u32,
    locked_until_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemoteDeviceView {
    id: String,
    name: String,
    paired_at_ms: i64,
    last_seen_at_ms: Option<i64>,
    revoked_at_ms: Option<i64>,
    connected: bool,
    push_enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemoteSetEnabledInput {
    enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemoteDeviceInput {
    device_id: String,
}

#[tauri::command]
pub(super) async fn remote_get_status(
    state: State<'_, DesktopState>,
) -> std::result::Result<RemoteStatus, String> {
    Ok(state.remote.status().await)
}

#[tauri::command]
pub(super) async fn remote_set_enabled(
    app: AppHandle,
    state: State<'_, DesktopState>,
    input: RemoteSetEnabledInput,
) -> std::result::Result<RemoteStatus, String> {
    state
        .remote
        .set_enabled(&app, &state.store, input.enabled)
        .await
        .map_err(error_to_string)
}

#[tauri::command]
pub(super) async fn remote_start_pairing(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> std::result::Result<RemoteStatus, String> {
    state
        .remote
        .start_pairing(&app, &state.store)
        .await
        .map_err(error_to_string)
}

#[tauri::command]
pub(super) async fn remote_stop_pairing(
    app: AppHandle,
    state: State<'_, DesktopState>,
) -> std::result::Result<RemoteStatus, String> {
    Ok(state.remote.stop_pairing(&app).await)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemotePairingDecisionInput {
    phone_conn_id: String,
    approve: bool,
}

#[tauri::command]
pub(super) async fn remote_resolve_pairing(
    state: State<'_, DesktopState>,
    input: RemotePairingDecisionInput,
) -> std::result::Result<RemoteStatus, String> {
    Ok(state
        .remote
        .resolve_pairing_approval(&input.phone_conn_id, input.approve)
        .await)
}

#[tauri::command]
pub(super) async fn remote_revoke_device(
    app: AppHandle,
    state: State<'_, DesktopState>,
    input: RemoteDeviceInput,
) -> std::result::Result<RemoteStatus, String> {
    state
        .remote
        .revoke_device(&app, &state.store, &input.device_id)
        .await
        .map_err(error_to_string)
}

pub(super) fn start_remote_if_enabled(app: &AppHandle) {
    let Some(state) = app.try_state::<DesktopState>() else {
        return;
    };
    let runtime = state.remote.clone();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if runtime.status().await.enabled {
            runtime.ensure_connection(app);
        }
    });
}

pub(super) fn update_current_workspace(
    app: &AppHandle,
    window_label: String,
    workspace_id: String,
) {
    let Some(state) = app.try_state::<DesktopState>() else {
        return;
    };
    let runtime = state.remote.clone();
    tauri::async_runtime::spawn(async move {
        runtime
            .set_window_workspace(window_label, workspace_id)
            .await;
    });
}

pub(super) fn remove_window_workspace(app: &AppHandle, window_label: String) {
    let Some(state) = app.try_state::<DesktopState>() else {
        return;
    };
    let runtime = state.remote.clone();
    tauri::async_runtime::spawn(async move {
        runtime.remove_window_workspace(&window_label).await;
    });
}

pub(super) fn focus_window_workspace(app: &AppHandle, window_label: String) {
    let Some(state) = app.try_state::<DesktopState>() else {
        return;
    };
    let runtime = state.remote.clone();
    tauri::async_runtime::spawn(async move {
        runtime.focus_window_workspace(&window_label).await;
    });
}

fn emit_conversations_changed(app: &AppHandle, workspace_id: &str) {
    let _ = app.emit(
        CONVERSATIONS_CHANGED_EVENT_NAME,
        json!({ "workspaceId": workspace_id }),
    );
}

fn workspace_display_name(workspace_id: &str) -> String {
    Path::new(workspace_id)
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| workspace_id.to_string())
}

/// What phones are not told about a conversation that nobody opened.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Quiet {
    Always,
    /// What waits for the user is still told.
    AtTheEnd,
}

static QUIET: StdMutex<Vec<(String, Quiet)>> = StdMutex::new(Vec::new());

pub(super) fn keep_quiet(conversation_id: &str, quiet: Quiet) {
    QUIET.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push((conversation_id.to_string(), quiet));
}

fn is_quiet(conversation_id: &str, event: &AgentEvent) -> bool {
    let ends = matches!(event, AgentEvent::TurnFinished { .. });
    let quiet = QUIET.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    quiet.iter().any(|(id, quiet)| id == conversation_id && (ends || *quiet == Quiet::Always))
}

/// Shows a new message on the phones, and notifies the ones that are not showing the app. The relay can read `body`:
/// nothing private in it.
pub(super) fn notify_phones(app: &AppHandle, workspace_id: &str, conversation_id: &str, title: &str, body: &'static str) {
    let Some(state) = app.try_state::<DesktopState>() else {
        return;
    };
    let runtime = state.remote.clone();
    let (workspace_id, conversation_id, title) =
        (workspace_id.to_string(), conversation_id.to_string(), title.to_string());
    tauri::async_runtime::spawn(async move {
        let payload = RemotePcPayload::ConversationChanged {
            workspace_id: workspace_id.clone(),
            conversation_id: conversation_id.clone(),
        };
        let _ = runtime.broadcast_payload(&payload).await;
        runtime.notify_away_devices(&workspace_id, &conversation_id, title, body).await;
    });
}

pub(super) fn forward_agent_events(
    app: &AppHandle,
    workspace_id: &str,
    conversation_id: &str,
    events: Vec<(Option<u64>, AgentEvent)>,
) {
    let Some(state) = app.try_state::<DesktopState>() else {
        return;
    };
    if events.is_empty() {
        return;
    }
    let runtime = state.remote.clone();
    // The notification title names the conversation, so the user knows which task it is about.
    let told = events.iter().find(|(_, event)| push_body(event, false).is_some() && !is_quiet(conversation_id, event));
    let push = told.and_then(|(_, event)| push_body(event, crate::taff::is_space(Path::new(workspace_id)))).map(|body| {
        let title = state
            .store
            .list_conversations(workspace_id)
            .ok()
            .and_then(|list| list.into_iter().find(|c| c.id == conversation_id))
            .map(|c| c.title)
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| "Claake Code".to_string());
        (title, body)
    });
    let workspace_id = workspace_id.to_string();
    let conversation_id = conversation_id.to_string();
    // One task per batch; it ends at once when no phone is connected and nothing needs a notification.
    tauri::async_runtime::spawn(async move {
        if runtime.has_connected_devices().await {
            for (sequence, event) in events {
                let Ok(mut event) = serde_json::to_value(event) else {
                    continue;
                };
                trim_for_phone(&mut event);
                let payload = RemotePcPayload::AgentEvent {
                    workspace_id: workspace_id.clone(),
                    conversation_id: conversation_id.clone(),
                    sequence,
                    event,
                };
                let _ = runtime.broadcast_payload(&payload).await;
            }
        }
        if let Some((title, body)) = push {
            runtime
                .notify_away_devices(&workspace_id, &conversation_id, title, body)
                .await;
        }
    });
}

/// Moments worth a notification on a phone that is not looking. `everyday`: in Claake Taff, nobody says "agent".
fn push_body(event: &AgentEvent, everyday: bool) -> Option<&'static str> {
    let [ended, asks, waits] = if everyday {
        ["Claaky a terminé.", "Claaky te pose une question.", "Claaky attend ton accord."]
    } else {
        ["L'agent a terminé.", "L'agent te pose une question.", "L'agent attend ton accord."]
    };
    match event {
        AgentEvent::TurnFinished { .. } => Some(ended),
        AgentEvent::ToolStarted { name, .. } if name == "question" => Some(asks),
        AgentEvent::ApprovalRequested { .. } => Some(waits),
        _ => None,
    }
}

/// Phones show summaries: long tool output, images and big diffs stay on the Mac.
fn trim_for_phone(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(trim_for_phone),
        Value::Object(map) => {
            match map.get("type").and_then(Value::as_str) {
                Some("tool_result" | "tool_finished") => {
                    for key in ["content", "output"] {
                        if let Some(Value::String(text)) = map.get_mut(key) {
                            truncate_text(text, PHONE_TEXT_LIMIT);
                        }
                    }
                    if let Some(Value::Array(images)) = map.get_mut("images") {
                        images.clear();
                    }
                }
                Some("image") => {
                    if let Some(Value::String(data)) = map.get_mut("data") {
                        data.clear();
                    }
                }
                _ => {}
            }
            let long_diff = matches!(map.get("lines"), Some(Value::Array(lines)) if lines.len() > PHONE_DIFF_LINES);
            if long_diff {
                if let Some(Value::Array(lines)) = map.get_mut("lines") {
                    lines.truncate(PHONE_DIFF_LINES);
                }
                map.insert("truncated".into(), Value::Bool(true));
            }
            map.values_mut().for_each(trim_for_phone);
        }
        _ => {}
    }
}

fn truncate_text(text: &mut String, limit: usize) {
    if text.len() <= limit {
        return;
    }
    let mut cut = limit;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    text.truncate(cut);
    text.push_str("\n…");
}

pub(super) fn forward_agent_event(
    app: &AppHandle,
    workspace_id: &str,
    conversation_id: &str,
    sequence: Option<u64>,
    event: &AgentEvent,
) {
    forward_agent_events(
        app,
        workspace_id,
        conversation_id,
        vec![(sequence, event.clone())],
    );
}

pub(super) fn forward_active_turns(app: &AppHandle, active_turns: Vec<ActiveTurnSummary>) {
    let Some(state) = app.try_state::<DesktopState>() else {
        return;
    };
    let runtime = state.remote.clone();
    tauri::async_runtime::spawn(async move {
        let _ = runtime
            .broadcast_payload(&RemotePcPayload::ActiveTurnsChanged { active_turns })
            .await;
    });
}

fn status_from_inner(inner: &RemoteRuntimeInner) -> RemoteStatus {
    let now = now_ms();
    let pairing = inner.pairing.as_ref().and_then(|pairing| {
        (pairing.expires_at_ms > now).then(|| RemotePairingStatus {
            code: pairing.code.clone(),
            expires_at_ms: pairing.expires_at_ms,
            qr_url: format!(
                "{}?code={}",
                public_relay_url_for_ws(&relay_ws_url()),
                pairing.code
            ),
            attempts_remaining: PAIRING_MAX_ATTEMPTS.saturating_sub(pairing.attempts),
            locked_until_ms: pairing.locked_until_ms.filter(|until| *until > now),
        })
    });
    RemoteStatus {
        enabled: inner.settings.enabled,
        relay_url: relay_ws_url(),
        pc_id: inner.settings.pc_id.clone(),
        relay_connected: inner.relay_connected,
        reachable: inner.settings.enabled && inner.relay_connected,
        pairing,
        pending_approval: inner.pending_approval.as_ref().map(|pending| RemotePendingApproval {
            phone_conn_id: pending.phone_conn_id.clone(),
            device_name: pending.device_name.clone(),
            verification: pending.verification.clone(),
            expires_at_ms: pending.expires_at_ms,
        }),
        devices: inner
            .settings
            .devices
            .iter()
            .map(|device| RemoteDeviceView {
                id: device.id.clone(),
                name: device.name.clone(),
                paired_at_ms: device.paired_at_ms,
                last_seen_at_ms: device.last_seen_at_ms,
                revoked_at_ms: device.revoked_at_ms,
                connected: inner.connected_devices.contains(&device.id),
                push_enabled: !device.push_subscriptions.is_empty(),
            })
            .collect(),
    }
}

fn expire_pairing_if_needed(inner: &mut RemoteRuntimeInner) {
    let now = now_ms();
    if inner
        .pairing
        .as_ref()
        .is_some_and(|pairing| pairing.expires_at_ms <= now)
    {
        inner.pairing = None;
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum RelayClientFrame {
    PcHello {
        pc_id: String,
        protocol_version: u32,
    },
    PcPairingCode {
        pc_id: String,
        code: String,
        expires_at_ms: i64,
    },
    PcPairPending {
        phone_conn_id: String,
        pc_public_key: String,
    },
    PcPairResponse {
        phone_conn_id: String,
        accepted: bool,
        pc_public_key: Option<String>,
        encrypted: Option<CipherEnvelope>,
        error: Option<String>,
    },
    PcCipher {
        device_id: String,
        envelope: CipherEnvelope,
    },
    PcPush {
        subscription: RemotePushSubscription,
        payload: RemotePushPayload,
    },
    PcRevokeDevice {
        device_id: String,
    },
    Ping,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum RelayServerFrame {
    PcRegistered {
        pc_id: String,
    },
    PairingRequest {
        phone_conn_id: String,
        code: String,
        device_name: String,
        phone_public_key: String,
    },
    PhoneCipher {
        device_id: String,
        envelope: CipherEnvelope,
    },
    PhoneConnected {
        device_id: String,
    },
    PhoneDisconnected {
        device_id: String,
    },
    Error {
        message: String,
    },
    Pong,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CipherEnvelope {
    nonce: String,
    ciphertext: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemotePairingGrant {
    pc_id: String,
    relay_url: String,
    device_id: String,
    device_name: String,
    device_token: String,
    device_secret: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemotePushPayload {
    title: String,
    body: String,
    workspace_id: String,
    conversation_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemotePhoneEnvelope {
    request_id: String,
    token: String,
    #[serde(default)]
    workspace: Option<String>,
    command: RemotePhoneCommand,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum RemotePhoneCommand {
    AskProviderCall { provider: String, body: Value },
    AskProviderCancel { request_id: String },
    Bootstrap,
    ListConversations,
    CreateConversation {
        /// "rlm" creates an RLM chat; anything else a classic one.
        #[serde(default)]
        harness: Option<String>,
    },
    LoadConversation {
        conversation_id: String,
    },
    DeleteConversation {
        conversation_id: String,
    },
    SetConversationMode {
        conversation_id: String,
        mode: AgentModeInput,
    },
    ListModels,
    SetConversationModel {
        conversation_id: String,
        mode: AgentModeInput,
        model: Option<ModelInput>,
        thinking: Option<ThinkingLevelInput>,
    },
    SendMessage {
        conversation_id: String,
        text: String,
        #[serde(default)]
        attachments: Vec<RemoteAttachmentInput>,
        model: Option<ModelInput>,
        thinking: Option<ThinkingLevelInput>,
        mode: Option<AgentModeInput>,
        service_tier: Option<ServiceTierInput>,
        plan_control: Option<PlanControlInput>,
        message_visibility: Option<MessageVisibilityInput>,
        /// Asks for a short <spoken> report at the end, like the desktop voice mode.
        #[serde(default)]
        voice: bool,
    },
    CancelTurn {
        conversation_id: String,
    },
    /// The phone shows or hides the app, so it only gets notifications when away.
    Presence {
        visible: bool,
    },
    CompactConversation {
        conversation_id: String,
        model: Option<ModelInput>,
        thinking: Option<ThinkingLevelInput>,
        service_tier: Option<ServiceTierInput>,
        instruction: Option<String>,
    },
    AnswerQuestion {
        conversation_id: String,
        tool_call_id: String,
        #[serde(default)]
        answers: Vec<Vec<String>>,
        #[serde(default)]
        stop_questions: bool,
    },
    RejectQuestion {
        conversation_id: String,
        tool_call_id: String,
    },
    ReplayActiveTurnEvents {
        conversation_id: String,
        after_sequence: Option<u64>,
    },
    SubscribePush {
        subscription: RemotePushSubscription,
    },
    UnsubscribePush {
        endpoint: String,
    },
    /// Projects, the conversation with Claaky and the discussions.
    TaffHome,
    /// The user read what Claaky wrote.
    TaffSeen,
    /// What Claaky made in the current space.
    TaffCreations,
    /// Makes the link of a creation, which is how a phone opens it.
    TaffShare {
        path: String,
    },
    Ping,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteAttachmentInput {
    path: Option<String>,
    name: Option<String>,
    media_type: Option<String>,
    data: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum RemotePcPayload {
    AskProviderStream {
        request_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        chunk: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        done: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<Value>,
    },
    Response {
        request_id: String,
        ok: bool,
        data: Option<Value>,
        error: Option<String>,
    },
    AgentEvent {
        workspace_id: String,
        conversation_id: String,
        sequence: Option<u64>,
        event: Value,
    },
    ActiveTurnsChanged {
        active_turns: Vec<ActiveTurnSummary>,
    },
    /// Something was added to a conversation outside of a turn.
    ConversationChanged {
        workspace_id: String,
        conversation_id: String,
    },
    DeviceRevoked,
}

fn ask_provider(state: &DesktopState, provider: &str) -> std::result::Result<Arc<dyn Provider>, String> {
    validate_ask_provider(provider)?;
    let installed = providers::provider_from_registry(state, provider)
        .map_err(|_| "Connecte ChatGPT dans les réglages de ton Mac.".to_string())?;
    if !installed.supports_subscription_relay() {
        return Err("Connecte ton abonnement ChatGPT dans les réglages de ton Mac.".into());
    }
    Ok(installed)
}

fn ask_error(error: claakecode_core::AppError) -> anyhow::Error {
    use claakecode_core::AppError;
    let message = match error {
        AppError::Auth(message) | AppError::InvalidRequest(message) | AppError::Network(message)
        | AppError::Provider(message) => message,
        _ => "La réponse de ChatGPT sur ton Mac a échoué. Réessaie.".into(),
    };
    anyhow::anyhow!(message)
}

fn validate_ask_provider(provider: &str) -> std::result::Result<(), String> {
    if provider == "openai" { Ok(()) }
    else { Err("Ce fournisseur n'est pas disponible via ton Mac.".into()) }
}

fn ask_providers(state: &DesktopState) -> Vec<&'static str> {
    if ask_provider(state, "openai").is_ok() { vec!["openai"] } else { Vec::new() }
}

// 12 KiB raw => 16 KiB base64, well below the relay's WebSocket message limit,
// including JSON and AES-GCM overhead. Base64 preserves split UTF-8 bytes exactly.
fn ask_chunks(bytes: &[u8]) -> Vec<String> {
    bytes.chunks(ASK_CHUNK_BYTES).map(|chunk| B64.encode(chunk)).collect()
}

fn remote_bootstrap(state: &DesktopState, workspace_path: &str) -> Result<WorkspaceBootstrap> {
    let workspace_root = normalize_workspace_root(workspace_path)?;
    let mut bootstrap = state.store.bootstrap_workspace(
        &workspace_root,
        &state.default_model,
        &state.system_prompt,
    )?;
    let workspace_id = workspace_root.display().to_string();
    let active_conversation_id = state.active_turn_details.lock().ok().and_then(|active| {
        active
            .values()
            .filter(|record| record.workspace_id == workspace_id)
            .max_by_key(|record| record.started_at_ms)
            .map(|record| record.conversation_id.clone())
    });
    if let Some(conversation_id) = active_conversation_id {
        if let Some(active_conversation) = state
            .store
            .load_conversation(&workspace_id, &conversation_id)?
        {
            bootstrap.active_conversation = active_conversation;
        }
    }
    Ok(bootstrap)
}

async fn materialize_remote_attachments(
    attachments: &[RemoteAttachmentInput],
) -> Result<Vec<AttachmentInput>> {
    let mut out = Vec::new();
    for attachment in attachments.iter().take(8) {
        if let Some(path) = attachment
            .path
            .as_ref()
            .filter(|path| !path.trim().is_empty())
        {
            out.push(AttachmentInput {
                path: path.clone(),
                name: attachment.name.clone(),
            });
            continue;
        }
        let Some(data) = attachment.data.as_ref() else {
            continue;
        };
        let raw = data
            .split_once(',')
            .map(|(_, data)| data)
            .unwrap_or(data.as_str())
            .trim();
        let bytes = B64.decode(raw).context("invalid attachment data")?;
        if bytes.is_empty() {
            continue;
        }
        if bytes.len() > REMOTE_ATTACHMENT_MAX_BYTES {
            return Err(anyhow::anyhow!("attachment is too large"));
        }
        let name =
            remote_attachment_name(attachment.name.as_deref(), attachment.media_type.as_deref());
        let path = write_remote_attachment(&name, &bytes).await?;
        out.push(AttachmentInput {
            path: path.display().to_string(),
            name: Some(name),
        });
    }
    Ok(out)
}

async fn write_remote_attachment(name: &str, bytes: &[u8]) -> Result<PathBuf> {
    let dir = std::env::temp_dir().join("sinew-remote-attachments");
    tokio::fs::create_dir_all(&dir).await?;
    let stem = Path::new(name)
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("remote-attachment");
    let ext = Path::new(name)
        .extension()
        .and_then(|value| value.to_str())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("bin");
    let file_name = format!(
        "{}-{}-{}.{}",
        safe_temp_file_stem(stem),
        std::process::id(),
        now_ms(),
        ext
    );
    let path = dir.join(file_name);
    tokio::fs::write(&path, bytes).await?;
    Ok(path)
}

fn remote_attachment_name(name: Option<&str>, media_type: Option<&str>) -> String {
    let raw = name
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("remote-attachment");
    let path = Path::new(raw);
    if path.extension().is_some() {
        return path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("remote-attachment")
            .to_string();
    }
    let extension = media_type
        .and_then(|media_type| clipboard_image_type(media_type, None).map(|(_, ext)| ext))
        .unwrap_or("bin");
    format!("{}.{}", safe_temp_file_stem(raw), extension)
}

fn encrypt_json<T: Serialize>(key_bytes: &[u8], value: &T) -> Result<CipherEnvelope> {
    if key_bytes.len() != 32 {
        return Err(anyhow::anyhow!("remote encryption key has invalid length"));
    }
    let rng = SystemRandom::new();
    let mut nonce = [0u8; 12];
    rng.fill(&mut nonce)
        .map_err(|_| anyhow::anyhow!("unable to generate remote nonce"))?;
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| anyhow::anyhow!("unable to initialize remote encryption key"))?;
    let key = LessSafeKey::new(unbound);
    let mut plaintext = serde_json::to_vec(value)?;
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce),
        Aad::from(REMOTE_AEAD_AAD),
        &mut plaintext,
    )
    .map_err(|_| anyhow::anyhow!("unable to encrypt remote payload"))?;
    Ok(CipherEnvelope {
        nonce: B64.encode(nonce),
        ciphertext: B64.encode(plaintext),
    })
}

fn decrypt_json<T: DeserializeOwned>(key_bytes: &[u8], envelope: CipherEnvelope) -> Result<T> {
    if key_bytes.len() != 32 {
        return Err(anyhow::anyhow!("remote decryption key has invalid length"));
    }
    let nonce_bytes = B64.decode(envelope.nonce.as_bytes())?;
    let nonce: [u8; 12] = nonce_bytes
        .try_into()
        .map_err(|_| anyhow::anyhow!("remote nonce has invalid length"))?;
    let mut ciphertext = B64.decode(envelope.ciphertext.as_bytes())?;
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| anyhow::anyhow!("unable to initialize remote decryption key"))?;
    let key = LessSafeKey::new(unbound);
    let plaintext = key
        .open_in_place(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(REMOTE_AEAD_AAD),
            &mut ciphertext,
        )
        .map_err(|_| anyhow::anyhow!("remote payload authentication failed"))?;
    Ok(serde_json::from_slice(plaintext)?)
}

fn derive_pairing_key(
    shared: &[u8],
    pc_public_key: &[u8],
    phone_public_key: &[u8],
    code: &str,
) -> [u8; 32] {
    let mut ctx = digest::Context::new(&digest::SHA256);
    ctx.update(b"sinew-remote-pairing-v1");
    ctx.update(shared);
    ctx.update(pc_public_key);
    ctx.update(phone_public_key);
    ctx.update(code.as_bytes());
    let digest = ctx.finish();
    let mut key = [0u8; 32];
    key.copy_from_slice(digest.as_ref());
    key
}

fn token_hash(token: &str) -> String {
    B64.encode(digest::digest(&digest::SHA256, token.as_bytes()).as_ref())
}

fn random_id(prefix: &str, byte_len: usize) -> String {
    let rng = SystemRandom::new();
    let mut bytes = vec![0u8; byte_len];
    if rng.fill(&mut bytes).is_err() {
        let fallback = now_ms().to_string();
        return format!("{prefix}_{fallback}");
    }
    format!("{prefix}_{}", URL_SAFE_NO_PAD.encode(bytes))
}

fn generate_pairing_code() -> Result<String> {
    let rng = SystemRandom::new();
    // Rejecting bytes above the largest multiple of the alphabet size keeps every character equally likely.
    let limit = 256 - 256 % PAIRING_CODE_ALPHABET.len();
    let mut code = String::with_capacity(PAIRING_CODE_LEN);
    while code.len() < PAIRING_CODE_LEN {
        let mut byte = [0u8; 1];
        rng.fill(&mut byte)
            .map_err(|_| anyhow::anyhow!("unable to generate pairing code"))?;
        if (byte[0] as usize) < limit {
            code.push(PAIRING_CODE_ALPHABET[byte[0] as usize % PAIRING_CODE_ALPHABET.len()] as char);
        }
    }
    Ok(code)
}

/// 8 digits ("1234 5678") that both screens show; a relay swapping a public key changes them.
fn pairing_verification(pc_public_key: &[u8], phone_public_key: &[u8]) -> String {
    let mut ctx = digest::Context::new(&digest::SHA256);
    ctx.update(b"sinew-remote-pairing-verify-v1");
    ctx.update(pc_public_key);
    ctx.update(phone_public_key);
    let digest = ctx.finish();
    let value = u32::from_be_bytes([
        digest.as_ref()[0],
        digest.as_ref()[1],
        digest.as_ref()[2],
        digest.as_ref()[3],
    ]) % 100_000_000;
    format!("{:04} {:04}", value / 10_000, value % 10_000)
}

fn sanitize_device_name(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        "Phone".to_string()
    } else {
        trimmed.chars().take(80).collect()
    }
}

pub(super) fn relay_ws_url() -> String {
    std::env::var(RELAY_URL_ENV)
        .map(|value| normalize_relay_url(&value))
        .unwrap_or_else(|_| DEFAULT_RELAY_WS_URL.to_string())
}

fn normalize_relay_url(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return DEFAULT_RELAY_WS_URL.to_string();
    }
    if trimmed.starts_with("ws://") || trimmed.starts_with("wss://") {
        return trimmed.to_string();
    }
    if let Some(rest) = trimmed.strip_prefix("https://") {
        return format!("wss://{}/ws", rest.trim_end_matches('/'));
    }
    if let Some(rest) = trimmed.strip_prefix("http://") {
        return format!("ws://{}/ws", rest.trim_end_matches('/'));
    }
    format!("wss://{}/ws", trimmed.trim_end_matches('/'))
}

pub(super) fn public_relay_url_for_ws(ws_url: &str) -> String {
    let mut url = ws_url.to_string();
    if let Some(rest) = url.strip_prefix("wss://") {
        url = format!("https://{rest}");
    } else if let Some(rest) = url.strip_prefix("ws://") {
        url = format!("http://{rest}");
    }
    if let Some(stripped) = url.strip_suffix("/ws") {
        stripped.to_string()
    } else {
        url.trim_end_matches('/').to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phones_hear_about_what_waits_and_not_about_what_claaky_tells() {
        let ended = AgentEvent::TurnFinished { duration_ms: None };
        let asks = AgentEvent::ToolStarted { id: "1".into(), name: "question".into() };
        keep_quiet("look", Quiet::Always);
        keep_quiet("reminder", Quiet::AtTheEnd);
        let quiet = |id: &str| (is_quiet(id, &ended), is_quiet(id, &asks));
        assert_eq!(quiet("look"), (true, true));
        assert_eq!(quiet("reminder"), (true, false));
        assert_eq!(quiet("other"), (false, false));
        assert_eq!(push_body(&ended, true), Some("Claaky a terminé."));
        assert_eq!(push_body(&ended, false), Some("L'agent a terminé."));
    }

    #[test]
    fn ask_provider_allowlist_and_frames() {
        assert!(validate_ask_provider("openai").is_ok());
        for provider in ["anthropic", "google", "http://localhost", "openai/../google", ""] {
            assert!(validate_ask_provider(provider).is_err());
        }
        let command: RemotePhoneCommand = serde_json::from_value(json!({
            "type": "ask_provider_call", "provider": "openai", "body": {"model": "gpt-6"}
        })).unwrap();
        assert!(matches!(command, RemotePhoneCommand::AskProviderCall { provider, .. } if provider == "openai"));
        let bytes = "🍀é\n".repeat(10000).into_bytes();
        let mut restored = Vec::new();
        for chunk in ask_chunks(&bytes) {
            let raw = B64.decode(&chunk).unwrap();
            assert!(raw.len() <= 12 * 1024);
            restored.extend(raw);
            let payload = RemotePcPayload::AskProviderStream {
                request_id: "req-test".into(), chunk: Some(chunk), done: None, error: None,
            };
            let envelope = encrypt_json(&[1; 32], &payload).unwrap();
            assert!(serde_json::to_vec(&envelope).unwrap().len() < 32 * 1024);
        }
        assert_eq!(restored, bytes);
        assert!(ask_chunks(&[]).is_empty());
    }

    #[test]
    fn phone_commands_parse() {
        let parse = |raw: &str| serde_json::from_str::<RemotePhoneCommand>(raw).unwrap();
        assert!(matches!(
            parse(r#"{"type":"create_conversation"}"#),
            RemotePhoneCommand::CreateConversation { harness: None }
        ));
        assert!(matches!(
            parse(r#"{"type":"create_conversation","harness":"rlm"}"#),
            RemotePhoneCommand::CreateConversation { harness: Some(h) } if h == "rlm"
        ));
        assert!(matches!(
            parse(r#"{"type":"cancel_turn","conversation_id":"c1"}"#),
            RemotePhoneCommand::CancelTurn { conversation_id } if conversation_id == "c1"
        ));
        assert!(matches!(
            parse(r#"{"type":"presence","visible":false}"#),
            RemotePhoneCommand::Presence { visible: false }
        ));
        assert!(matches!(
            parse(r#"{"type":"send_message","conversation_id":"c1","text":"hi"}"#),
            RemotePhoneCommand::SendMessage { voice: false, .. }
        ));
    }

    #[test]
    fn pairing_code_uses_the_unambiguous_alphabet() {
        let code = generate_pairing_code().unwrap();
        assert_eq!(code.len(), PAIRING_CODE_LEN);
        assert!(code.bytes().all(|byte| PAIRING_CODE_ALPHABET.contains(&byte)));
    }

    #[test]
    fn pairing_verification_depends_on_both_keys() {
        let verification = pairing_verification(b"pc-key", b"phone-key");
        // Same vector as remote/app/src/protocol/crypto.ts pairingVerification.
        assert_eq!(verification, "4262 4788");
        assert_eq!(verification, pairing_verification(b"pc-key", b"phone-key"));
        assert_ne!(verification, pairing_verification(b"other-key", b"phone-key"));
        assert_ne!(verification, pairing_verification(b"pc-key", b"other-key"));
    }

    #[test]
    fn keepalive_matches_the_relay_auto_response() {
        // The relay answers this exact text without waking up.
        assert_eq!(
            serde_json::to_string(&RelayClientFrame::Ping).unwrap(),
            r#"{"kind":"ping"}"#
        );
        assert!(matches!(
            serde_json::from_str::<RelayServerFrame>(r#"{"kind":"pong"}"#).unwrap(),
            RelayServerFrame::Pong
        ));
    }

    #[test]
    fn trim_for_phone_keeps_summaries_only() {
        let mut value = json!({
            "history": [{"role": "assistant", "parts": [
                {"type": "image", "media_type": "image/png", "data": "AAAA"},
                {"type": "tool_result", "tool_call_id": "t1", "content": "x".repeat(PHONE_TEXT_LIMIT + 10),
                 "images": [{"media_type": "image/png", "data": "AAAA"}],
                 "meta": {"file_changes": [{"relativePath": "a.rs", "truncated": false,
                   "lines": vec![json!({"kind": "added", "text": "l"}); PHONE_DIFF_LINES + 1]}]}}
            ]}]
        });
        trim_for_phone(&mut value);
        let parts = &value["history"][0]["parts"];
        assert_eq!(parts[0]["data"], "");
        assert!(parts[1]["content"].as_str().unwrap().len() < PHONE_TEXT_LIMIT + 10);
        assert_eq!(parts[1]["images"], json!([]));
        let change = &parts[1]["meta"]["file_changes"][0];
        assert_eq!(change["lines"].as_array().unwrap().len(), PHONE_DIFF_LINES);
        assert_eq!(change["truncated"], true);
    }
}
