use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex as StdMutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine as _};
use claakecode_anthropic::{
    delete_default_auth as delete_default_anthropic_auth,
    exchange_oauth_code as exchange_anthropic_oauth_code, generate_pkce as generate_anthropic_pkce,
    generate_state as generate_anthropic_state,
    load_default_auth_status as load_default_anthropic_auth_status,
    oauth_authorize_url as anthropic_oauth_authorize_url, AnthropicAuthStatus, AnthropicProvider,
    PkceCodes as AnthropicPkceCodes, MODEL_ID as ANTHROPIC_MODEL_ID,
};
use claakecode_app::{
    checkpoint_from_snapshots, clean_context_descriptor, compact_conversation_history,
    copy_workspace_entries, create_workspace_directory, create_workspace_file,
    delete_workspace_entry, import_workspace_paths, list_installed_skills, list_workspace_entries,
    list_workspace_files, normalize_workspace_root, probe_mcp_servers, read_external_file,
    read_workspace_file, redact_prod_secret_text, rename_workspace_entry, resolve_terminal_path,
    restore_turn_checkpoints, restore_workspace_deleted_entries, run_turn, search_workspace_files,
    shell_system_prompt, snapshot_workspace_for_checkpoint, subagent_system_prompt,
    system_prompt_for_mode_with_plan_prompt, system_prompt_with_todo,
    test_database_source_connection, todo_list_from_history, tool_settings_view,
    trash_workspace_entry, validate_turn_checkpoints_restorable, write_workspace_file,
    delete_mcp_oauth, discover_mcp_oauth, exchange_mcp_oauth_code,
    mcp_oauth_connected, start_mcp_oauth_login, AgentEvent,
    AgentMode, AppStore, BashTool, ConversationEvent, ConversationSummary, CreateImageTool,
    DatabaseActivityEntry, DatabaseConnectionStatus, DatabaseConnectionTestResult,
    DatabaseSettings, DatabaseSourceConfig, DatabaseTool, EditFileTool, GlobTool,
    GoalWorkflowState, GrepTool, ImportedEntry, InstalledSkill, McpOAuthLoginPlan, McpOAuthOutcome,
    McpOAuthStatus, McpSettings, McpToolRegistry, StartMcpOAuthLoginOutput,
    ModeModelSettings, OpenRouterModelRecord, MistralModelRecord, PlanArtifactState, PlanWorkflowState,
    ProdProviderCachedStatus, ProdProviderConnectionState, ProdProviderSettings, PythonTool,
    QuestionTool, ReadTool, SavedConversation, SkillSettings, SkillTool, SubAgentConfig, SubAgentSettings,
    SubAgentTool, TeamRuntime, TeamTool, TerminalPathResolution, ToDoListTool, TodoListState,
    ToolSettings, ToolSettingsView, TurnCancel, TurnContext, WebFetchTool,
    WebSearchTool,
    WorkspaceBootstrap, WorkspaceCopyOperation, WorkspaceDeletedEntry, WorkspaceFileChangeEvent,
    WorkspaceSearchResult, WriteFileTool, MCP_OAUTH_CALLBACK_PATH, MCP_OAUTH_REDIRECT_PORT,
};
use claakecode_core::{
    ChatMessage, Effort, ModelCapabilities, ModelRef, Part, Provider, ProviderRequest, Role,
    ServiceTier, ToolDescriptor,
};
use claakecode_google::{
    delete_default_auth as delete_default_google_auth,
    exchange_oauth_code as exchange_google_oauth_code, generate_pkce as generate_google_pkce,
    generate_state as generate_google_state,
    load_default_auth_status as load_default_google_auth_status,
    oauth_authorize_url as google_oauth_authorize_url,
    purge_legacy_oauth_if_needed as purge_legacy_google_oauth, GoogleAuthStatus, GoogleProvider,
    PkceCodes as GooglePkceCodes, MODEL_ID as GOOGLE_MODEL_ID,
    gemini_api::{GeminiApiProvider, MODEL_ID as GEMINI_API_MODEL_ID, PROVIDER_ID as GEMINI_API_PROVIDER_ID},
    gemini_auth,
};
use claakecode_kimi::{
    delete_default_auth as delete_default_kimi_auth, generate_state as generate_kimi_state,
    load_default_auth_status as load_default_kimi_auth_status,
    request_device_authorization as request_kimi_device_authorization,
    wait_for_device_token as wait_for_kimi_device_token,
    DeviceAuthorization as KimiDeviceAuthorization, KimiAuthStatus, KimiProvider,
    MODEL_ID as KIMI_MODEL_ID,
};
use claakecode_mistral::{
    delete_default_auth as delete_default_mistral_auth,
    exchange_oauth_code as exchange_mistral_oauth_code,
    fetch_model_catalog as fetch_mistral_model_catalog, generate_pkce as generate_mistral_pkce,
    generate_state as generate_mistral_state,
    load_default_api_key as load_default_mistral_api_key,
    load_default_auth_status as load_default_mistral_auth_status,
    oauth_authorize_url as mistral_oauth_authorize_url,
    save_default_api_key as save_default_mistral_api_key,
    touch_default_auth_validation as touch_default_mistral_auth_validation,
    validate_api_key as validate_mistral_api_key_remote, MistralAuthStatus, MistralCatalogModel,
    MistralProvider, PkceCodes as MistralPkceCodes, MODEL_ID as MISTRAL_MODEL_ID,
};
use claakecode_openai::{
    delete_default_auth, exchange_oauth_code, generate_pkce, generate_state,
    load_default_auth_status, oauth_authorize_url, OpenAiAuthStatus, OpenAiProvider, PkceCodes,
    MODEL_ID as OPENAI_MODEL_ID,
};
use claakecode_openrouter::{
    delete_default_auth as delete_default_openrouter_auth,
    fetch_model_catalog as fetch_openrouter_model_catalog,
    load_default_api_key as load_default_openrouter_api_key,
    load_default_auth_status as load_default_openrouter_auth_status,
    save_default_api_key as save_default_openrouter_api_key,
    touch_default_auth_validation as touch_default_openrouter_auth_validation,
    validate_api_key as validate_openrouter_api_key_remote, OpenRouterAuthStatus,
    OpenRouterCatalogModel, OpenRouterProvider, PROVIDER_ID as OPENROUTER_PROVIDER_ID,
};
use claakecode_xai::{
    delete_default_auth as delete_default_xai_auth,
    exchange_oauth_code as exchange_xai_oauth_code,
    generate_pkce as generate_xai_pkce,
    generate_state as generate_xai_state,
    load_default_auth_status as load_default_xai_auth_status,
    oauth_authorize_url as xai_oauth_authorize_url,
    PkceCodes as XaiPkceCodes,
    XaiAuthStatus, XaiProvider,
    MODEL_ID as XAI_MODEL_ID,
    PROVIDER_ID as XAI_PROVIDER_ID,
};
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
#[cfg(target_os = "macos")]
use objc2::{
    ffi::class_addMethod,
    rc::Retained,
    runtime::{AnyClass, AnyObject, Imp, Sel},
    MainThreadMarker,
};
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSApplication, NSMenu, NSMenuItem};
#[cfg(target_os = "macos")]
use objc2_foundation::NSString;
use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{mpsc, Mutex, Notify, RwLock},
};

mod account;
mod bench_runs;
mod benchmark;
mod quotas;
mod companion_chat;
mod companion_entry;
mod companion_window;
mod context;
mod conversations;
mod diagnostics;
mod dictation;
mod speech;
mod event_pump;
mod git;
mod i18n;
mod ide_hooks;
mod ide_process;
mod models;
mod platform;
mod prod;
mod providers;
mod redact;
mod remote;
mod factory;
mod factory_git;
mod party;
mod party_net;
mod rlm;
mod rlm_verify;
mod state;
mod stats;
mod swarm;
mod taff;
mod terminal;
#[cfg(test)]
mod tests;
mod ticket_events;
mod ticket_git;
mod turns;
mod updater;
mod voice;
mod workflow;
mod workspace;

use context::*;
use models::*;
use platform::*;
use providers::*;
use remote::*;
use state::*;
use event_pump::*;
use swarm::*;
use turns::*;
use workflow::*;

/// Tells the user why the app cannot start, then exits. The database is left untouched.
fn show_startup_failure(context: tauri::Context, error: &anyhow::Error) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let database = AppStore::default_db_path().ok();
    let backup = database.as_deref().and_then(AppStore::latest_backup);
    let show_path = |path: Option<&std::path::Path>| {
        path.map_or_else(|| "none".to_string(), |path| path.display().to_string())
    };
    let message = format!(
        "Claake Code could not open its database, so it cannot start.\n\n\
         Database: {}\nError: {error:#}\nLatest backup: {}\n\n\
         Your data was not changed. Close other copies of Claake Code and try again. \
         If the file is damaged, restore the latest backup by copying it over the database.",
        show_path(database.as_deref()),
        show_path(backup.as_deref()),
    );
    let started = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let handle = app.handle().clone();
            app.dialog()
                .message(message)
                .title("Claake Code cannot start")
                .kind(MessageDialogKind::Error)
                .show(move |_| handle.exit(1));
            Ok(())
        })
        .run(context);
    if let Err(error) = started {
        tracing::error!("unable to show the startup failure dialog: {error}");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Ok(data_dir) = AppStore::default_data_dir() {
        redact::init_diagnostics(&data_dir, env!("CARGO_PKG_VERSION"));
    }
    let _ = tracing_subscriber::fmt()
        .with_writer(redact::LogTee)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn")),
        )
        .try_init();

    let mut context = tauri::generate_context!();
    let store = match AppStore::open_default() {
        Ok(store) => store,
        Err(error) => {
            tracing::error!("unable to open app store: {error:#}");
            context.config_mut().app.windows.clear();
            show_startup_failure(context, &error);
            return;
        }
    };
    claakecode_app::sandbox::set_enabled(store.sandbox_enabled());
    claakecode_app::model_catalog::load_cached(&store);
    let openrouter_models = store.load_openrouter_models().unwrap_or_default();
    let mistral_models = store.load_mistral_models().unwrap_or_default();
    let mut providers: HashMap<String, Arc<dyn Provider>> = HashMap::new();
    if let Ok(provider) = AnthropicProvider::from_default_sources() {
        providers.insert("anthropic".into(), Arc::new(provider) as Arc<dyn Provider>);
    }
    if let Ok(provider) = OpenAiProvider::from_default_sources() {
        providers.insert("openai".into(), Arc::new(provider) as Arc<dyn Provider>);
    }
    if let Ok(provider) = GoogleProvider::from_default_sources() {
        providers.insert("google".into(), Arc::new(provider) as Arc<dyn Provider>);
    }
    if let Ok(provider) = GeminiApiProvider::from_default_sources() {
        providers.insert(GEMINI_API_PROVIDER_ID.into(), Arc::new(provider) as Arc<dyn Provider>);
    }
    if let Ok(provider) = KimiProvider::from_default_sources() {
        providers.insert("kimi".into(), Arc::new(provider) as Arc<dyn Provider>);
    }
    if let Ok(provider) =
        MistralProvider::from_default_sources_with(mistral_capabilities(&mistral_models))
    {
        providers.insert("mistral".into(), Arc::new(provider) as Arc<dyn Provider>);
    }
    if let Ok(provider) =
        OpenRouterProvider::from_default_sources(openrouter_capabilities(&openrouter_models))
    {
        providers.insert(
            OPENROUTER_PROVIDER_ID.into(),
            Arc::new(provider) as Arc<dyn Provider>,
        );
    }
    if let Ok(provider) = XaiProvider::from_default_sources() {
        providers.insert(XAI_PROVIDER_ID.into(), Arc::new(provider) as Arc<dyn Provider>);
    }

    let default_model = if providers.contains_key("anthropic") {
        ModelRef::new("anthropic", ANTHROPIC_MODEL_ID).with_effort(Effort::Max)
    } else if providers.contains_key("openai") {
        ModelRef::new("openai", OPENAI_MODEL_ID).with_effort(Effort::Medium)
    } else if providers.contains_key("kimi") {
        ModelRef::new("kimi", KIMI_MODEL_ID).with_effort(Effort::High)
    } else if providers.contains_key("mistral") {
        ModelRef::new("mistral", MISTRAL_MODEL_ID).with_effort(Effort::None)
    } else if providers.contains_key(XAI_PROVIDER_ID) {
        ModelRef::new(XAI_PROVIDER_ID, XAI_MODEL_ID).with_effort(Effort::High)
    } else if providers.contains_key(GEMINI_API_PROVIDER_ID) {
        ModelRef::new(GEMINI_API_PROVIDER_ID, GEMINI_API_MODEL_ID).with_effort(Effort::High)
    } else if providers.contains_key(OPENROUTER_PROVIDER_ID) {
        openrouter_models
            .first()
            .map(default_openrouter_model_ref)
            .unwrap_or_else(|| ModelRef::new("google", GOOGLE_MODEL_ID).with_effort(Effort::Medium))
    } else {
        ModelRef::new("google", GOOGLE_MODEL_ID).with_effort(Effort::Medium)
    };

    let remote = RemoteRuntime::from_store(&store);

    let state = DesktopState {
        providers: Arc::new(StdMutex::new(providers)),
        anthropic_quota: Arc::new(StdMutex::new(None)),
        store,
        default_model,
        system_prompt: DEFAULT_SYSTEM_PROMPT.into(),
        max_tool_rounds: 2000,
        active_turns: Arc::new(Mutex::new(HashMap::new())),
        active_turn_details: Arc::new(StdMutex::new(HashMap::new())),
        team_runtime: Arc::new(RwLock::new(TeamRuntime::default())),
        remote,
        file_watchers: Arc::new(Mutex::new(HashMap::new())),
        terminal_sessions: Arc::new(Mutex::new(HashMap::new())),
        openai_login: Arc::new(Mutex::new(None)),
        anthropic_login: Arc::new(Mutex::new(None)),
        google_login: Arc::new(Mutex::new(None)),
        kimi_login: Arc::new(Mutex::new(None)),
        mistral_login: Arc::new(Mutex::new(None)),
        xai_login: Arc::new(Mutex::new(None)),
        mcp_login: Arc::new(Mutex::new(None)),
        rlm: Arc::new(Mutex::new(rlm::RlmRuntime::default())),
        party: Arc::new(StdMutex::new(party::PartyRuntime::default())),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(companion_entry::shortcut_plugin())
        .plugin(companion_entry::autostart_plugin())
        .register_asynchronous_uri_scheme_protocol(taff::pages::SCHEME, |_, request, responder| {
            std::thread::spawn(move || responder.respond(taff::pages::serve(&request)));
        })
        // Updater plugin is desktop-only (no iOS / Android support upstream).
        .plugin({
            #[cfg(desktop)]
            {
                tauri_plugin_updater::Builder::new().build()
            }
            #[cfg(not(desktop))]
            {
                // No-op plugin so the chain stays uniform on mobile builds.
                tauri::plugin::Builder::new("updater-stub").build()
            }
        })
        .setup(|app| {
            #[cfg(target_os = "windows")]
            let _ = app;

            turns::spawn_database_activity_events(app.handle().clone());

            #[cfg(target_os = "linux")]
            if let Some(main) = app.get_webview_window("main") {
                dictation::allow_microphone(&main);
            }

            // One-shot purge of legacy Google OAuth tokens so users coming from
            // pre-0.1.14 builds reconnect against the fixed Antigravity flow.
            match purge_legacy_google_oauth() {
                Ok(true) => {
                    tracing::info!("purged legacy Google OAuth state (forced re-login)");
                }
                Ok(false) => {}
                Err(err) => {
                    tracing::warn!(error = %err, "google auth migration check failed");
                }
            }

            // Install the skills shipped with the app (once per skill, never overwriting).
            if let Ok(resources) = app.path().resource_dir() {
                let bundled = resources.join("bundled-skills");
                std::thread::spawn(move || {
                    match claakecode_app::bundled_skills::seed_bundled_skills(&bundled) {
                        Ok(report) if !report.installed.is_empty() => {
                            tracing::info!(installed = ?report.installed, "installed bundled skills");
                        }
                        Ok(_) => {}
                        Err(err) => tracing::warn!(error = %err, "bundled skills setup failed"),
                    }
                });
            }

            #[cfg(target_os = "macos")]
            {
                install_macos_dock_menu(app.handle());
            }

            #[cfg(not(target_os = "windows"))]
            {
                install_desktop_menu(app.handle())?;
            }
            start_remote_if_enabled(app.handle());
            account::spawn_ticket_watcher(app.handle().clone());
            ticket_events::spawn(app.handle().clone());
            taff::automations::spawn(app.handle().clone());
            taff::rooms::spawn(app.handle());
            conversations::spawn_skill_repository_auto_update(app.handle().clone());
            companion_entry::setup(app.handle())?;

            // Once per launch, off the startup path: fetch models.json, then tell the windows.
            let handle = app.handle().clone();
            let store = handle.state::<DesktopState>().store.clone();
            tauri::async_runtime::spawn(async move {
                if claakecode_app::model_catalog::refresh(&store).await {
                    let _ = handle.emit("model-catalog-updated", claakecode_core::catalog::current());
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| match event {
            _ if window.label() == companion_window::COMPANION_WINDOW_LABEL => {
                companion_window::on_window_event(window, event);
            }
            tauri::WindowEvent::Destroyed => {
                remove_window_workspace(&window.app_handle(), window.label().to_string());
            }
            tauri::WindowEvent::Focused(true) => {
                focus_window_workspace(&window.app_handle(), window.label().to_string());
            }
            _ => {}
        })
        .on_menu_event(|app, event| {
            if event.id() == CLOSE_ACTIVE_TAB_MENU_ID {
                let windows = app.webview_windows();
                let target = windows
                    .values()
                    .find(|window| window.is_focused().unwrap_or(false))
                    .or_else(|| windows.values().next());
                if let Some(window) = target {
                    let _ = window.emit(CLOSE_ACTIVE_TAB_EVENT_NAME, ());
                }
            } else if event.id() == NEW_WINDOW_MENU_ID {
                create_new_window_detached(app);
            } else if event.id() == TERMINAL_OPEN_MENU_ID {
                let focused = app
                    .webview_windows()
                    .into_values()
                    .find(|window| window.is_focused().unwrap_or(false));
                if let Some(window) = focused {
                    let _ = window.emit(TERMINAL_OPEN_EVENT_NAME, ());
                } else {
                    let _ = app.emit(TERMINAL_OPEN_EVENT_NAME, ());
                }
            }
        })
        .manage(state)
        .manage(diagnostics::DiagnosticsState::default())
        .manage(ide_hooks::HookRuntime::default())
        .manage(updater::UpdaterState::new())
        .invoke_handler(tauri::generate_handler![
            dictation::dictation_models,
            dictation::dictation_download_model,
            dictation::dictation_delete_model,
            dictation::gemini_transcribe_audio,
            dictation::transcribe_audio,
            i18n::system_language,
            i18n::set_ui_language,
            speech::speech_supported,
            speech::speech_start,
            speech::speech_push,
            speech::speech_finish,
            speech::speech_cancel,
            speech::speech_open_settings,
            taff::spaces::taff_home,
            taff::spaces::taff_create_project,
            taff::spaces::taff_rename_project,
            taff::spaces::taff_archive_project,
            taff::apps::taff_apps_list,
            taff::apps::taff_apps_prepare,
            taff::apps::taff_apps_save_google_key,
            taff::apps::taff_apps_allow,
            taff::apps::taff_apps_remove,
            taff::automations::taff_automations,
            taff::automations::taff_create_automation,
            taff::automations::taff_update_automation,
            taff::automations::taff_delete_automation,
            taff::automations::taff_enable_automation,
            taff::automations::taff_run_automation,
            taff::methods::taff_methods,
            taff::methods::taff_save_method,
            taff::methods::taff_set_method_enabled,
            taff::methods::taff_delete_method,
            taff::methods::taff_method_packs,
            taff::methods::taff_install_pack,
            taff::methods::taff_method_from_reply,
            taff::documents::taff_list_documents,
            taff::documents::taff_import_documents,
            taff::documents::taff_rename_document,
            taff::documents::taff_trash_document,
            taff::documents::taff_open_document,
            taff::documents::taff_reveal_document,
            taff::companion::taff_companion,
            taff::companion::taff_companion_set,
            taff::companion::taff_companion_seen,
            taff::companion::taff_companion_look,
            taff::news::taff_news,
            taff::rooms::taff_rooms,
            taff::rooms::taff_room_messages,
            taff::rooms::taff_room_create,
            taff::rooms::taff_room_join,
            taff::rooms::taff_room_send,
            taff::rooms::taff_room_seen,
            taff::rooms::taff_room_leave,
            taff::research::taff_sources,
            taff::research::taff_remove_source,
            taff::pages::taff_links,
            taff::pages::taff_share,
            taff::pages::taff_unshare,
            taff::memory::taff_project_memory,
            taff::memory::taff_save_project_memory,
            taff::memory::taff_personal_memory,
            taff::memory::taff_save_personal_memory,
            workspace::open_workspace,
            workspace::open_new_window,
            workspace::reset_window_title,
            workspace::watch_workspace_command,
            workspace::unwatch_workspace_command,
            workspace::list_workspace_entries_command,
            workspace::list_workspace_files_command,
            workspace::search_workspace_files_command,
            workspace::read_workspace_file_command,
            workspace::write_workspace_file_command,
            workspace::create_workspace_file_command,
            workspace::create_workspace_directory_command,
            workspace::rename_workspace_entry_command,
            workspace::delete_workspace_entry_command,
            workspace::trash_workspace_entry_command,
            workspace::restore_workspace_deleted_entries_command,
            workspace::reveal_workspace_entry_command,
            workspace::reveal_absolute_path_command,
            workspace::resolve_terminal_path_command,
            workspace::read_external_file_command,
            workspace::delete_skill_command,
            workspace::create_skill_command,
            workspace::update_skill_command,
            workspace::open_external_url_command,
            workspace::open_path_with_default_app_command,
            workspace::copy_file_to_path_command,
            workspace::copy_workspace_entries_command,
            workspace::import_workspace_paths_command,
            workspace::save_clipboard_image_attachment_command,
            workspace::read_clipboard_file_paths_command,
            conversations::list_conversations,
            conversations::create_conversation,
            conversations::load_conversation,
            conversations::rename_conversation,
            conversations::delete_conversation,
            conversations::set_conversation_mode,
            conversations::set_conversation_model_preference,
            conversations::list_mcp_settings,
            conversations::save_mcp_settings,
            conversations::list_tool_settings,
            conversations::save_tool_settings,
            conversations::list_sub_agent_settings,
            conversations::save_sub_agent_settings,
            conversations::list_database_settings,
            conversations::save_database_settings,
            conversations::test_database_connection,
            conversations::list_database_source_activity,
            conversations::clear_database_source_activity,
            prod::prod_providers,
            prod::prod_get_settings,
            prod::prod_save_token,
            prod::prod_clear_token,
            prod::prod_refresh_status,
            prod::prod_connect,
            prod::prod_disconnect,
            prod::prod_install_cli,
            account::account_status,
            account::account_sign_in,
            account::account_sign_out,
            account::ticket_logs_preview,
            account::ticket_create,
            account::tickets_mine,
            account::ticket_messages,
            account::ticket_reply,
            account::admin_tickets_list,
            account::admin_ticket_get,
            account::admin_ticket_update,
            account::admin_ticket_reply,
            account::admin_ticket_fix,
            account::admin_tickets_snapshot,
            ticket_git::ticket_branch_status,
            ticket_git::ticket_branch_diff,
            ticket_git::ticket_branch_merge,
            remote::remote_get_status,
            remote::remote_set_enabled,
            remote::remote_start_pairing,
            remote::remote_stop_pairing,
            remote::remote_resolve_pairing,
            remote::remote_revoke_device,
            providers::list_configured_model_providers,
            providers::get_provider_quota_remaining,
            providers::get_openai_provider_status,
            providers::start_openai_oauth_login,
            providers::cancel_openai_oauth_login,
            providers::disconnect_openai_provider,
            providers::get_xai_provider_status,
            providers::start_xai_oauth_login,
            providers::cancel_xai_oauth_login,
            providers::disconnect_xai_provider,
            providers::get_anthropic_provider_status,
            providers::start_anthropic_oauth_login,
            providers::cancel_anthropic_oauth_login,
            providers::disconnect_anthropic_provider,
            providers::get_google_provider_status,
            providers::start_google_oauth_login,
            providers::cancel_google_oauth_login,
            providers::disconnect_google_provider,
            providers::get_gemini_api_provider_status,
            providers::validate_gemini_api_key,
            providers::disconnect_gemini_api_provider,
            providers::get_kimi_provider_status,
            providers::start_kimi_oauth_login,
            providers::cancel_kimi_oauth_login,
            providers::disconnect_kimi_provider,
            providers::get_mistral_provider_status,
            providers::start_mistral_oauth_login,
            providers::cancel_mistral_oauth_login,
            providers::validate_mistral_api_key,
            providers::disconnect_mistral_provider,
            providers::list_mistral_models,
            providers::list_model_catalog,
            providers::refresh_mistral_models,
            providers::get_openrouter_provider_status,
            providers::validate_openrouter_api_key,
            providers::disconnect_openrouter_provider,
            providers::list_openrouter_models,
            providers::search_openrouter_models,
            providers::add_openrouter_model,
            providers::remove_openrouter_model,
            conversations::probe_mcp_tools,
            conversations::get_mcp_oauth_status,
            conversations::start_mcp_oauth_login_command,
            conversations::cancel_mcp_oauth_login,
            conversations::disconnect_mcp_oauth,
            conversations::list_installed_skills_command,
            conversations::list_skill_repositories_command,
            conversations::add_skill_repository_command,
            conversations::update_skill_repository_command,
            conversations::update_all_skill_repositories_command,
            conversations::set_skill_repository_auto_update_command,
            conversations::check_skill_repository_upstream_command,
            conversations::set_skill_repository_enabled_command,
            conversations::remove_skill_repository_command,
            conversations::accept_skill_repository_update_command,
            conversations::discard_skill_repository_update_command,
            conversations::save_skill_settings,
            turns::check_rewrite_workspace_restore,
            turns::send_message,
            factory::factory_start,
            factory::factory_approve,
            factory::factory_amend,
            factory::factory_abort,
            factory::factory_status,
            factory::factory_list,
            factory::factory_get_settings,
            factory::factory_set_settings,
            factory::factory_policy,
            factory::factory_init_policy,
            factory::factory_approve_policy,
            factory::factory_revoke_policy,
            party::party_get_state,
            party::party_create,
            party::party_invite,
            party::party_list_invites,
            party::party_respond_invite,
            party::party_leave,
            party::party_post_message,
            party::party_set_policy,
            party::party_reset_auto_budget,
            party::party_create_worktree,
            party::party_post_conflict,
            party::party_update_presence,
            party::party_mark_seen,
            party::party_list_friends,
            party::party_add_friend,
            party::party_accept_friend,
            rlm::create_rlm_conversation,
            rlm::send_rlm_message,
            rlm::stop_rlm_turn,
            rlm::get_rlm_binding,
            rlm::get_python_runtime_status,
            rlm::restart_python_runtime,
            rlm::list_rlm_memories,
            rlm::get_compaction_reasoning,
            rlm::set_compaction_reasoning,
            rlm::get_claaky_enabled,
            rlm::set_claaky_enabled,
            rlm::get_verify_command,
            rlm::set_verify_command,
            rlm::get_sandbox_enabled,
            rlm::set_sandbox_enabled,
            rlm::get_learning_enabled,
            rlm::set_learning_enabled,
            rlm::get_conversation_learning,
            rlm::set_conversation_learning,
            companion_window::companion_get_position,
            companion_window::companion_set_bubble_open,
            companion_window::companion_toggle_bubble,
            companion_window::companion_set_bubble_height,
            companion_window::companion_hide,
            companion_chat::companion_ask,
            companion_chat::companion_cancel,
            companion_chat::companion_history_list,
            companion_chat::companion_history_load,
            companion_chat::companion_history_delete,
            companion_chat::companion_capture_region,
            companion_entry::companion_get_settings,
            companion_entry::companion_save_settings,
            companion_entry::companion_forward_to_claake_code,
            companion_entry::companion_take_pending_forward,
            companion_entry::companion_open_claake_code,
            companion_entry::companion_continue_in_app,
            companion_entry::companion_report_state,
            rlm::edit_rlm_memory,
            rlm::delete_rlm_memory,
            stats::get_model_stats,
            stats::get_model_usage_series,
            bench_runs::start_bench_run,
            bench_runs::stop_bench_run,
            bench_runs::get_bench_runs,
            bench_runs::compare_bench_runs,
            bench_runs::count_bench_tasks,
            bench_runs::validate_lesson,
            bench_runs::list_lessons,
            bench_runs::update_lesson,
            bench_runs::delete_lesson,
            bench_runs::clear_lessons,
            bench_runs::add_lesson,
            bench_runs::import_prime_memory,
            bench_runs::import_seed_lessons,
            benchmark::start_active_benchmark,
            benchmark::stop_active_benchmark,
            benchmark::get_active_benchmark_runs,
            quotas::get_subscription_quotas,
            stats::clear_model_stats,
            stats::list_verified_turns,
            stats::save_model_prices,
            stats::export_model_stats_csv,
            turns::answer_question,
            turns::reject_question,
            turns::compact_conversation,
            turns::list_active_turns,
            turns::replay_active_turn_events,
            context::estimate_context,
            context::estimate_sub_agent_context,
            turns::cancel_turn,
            swarm::stop_agent_swarm_command,
            terminal::run_terminal_command,
            terminal::spawn_terminal,
            terminal::write_terminal,
            terminal::resize_terminal,
            terminal::kill_terminal,
            diagnostics::diagnostics_snapshot,
            diagnostics::diagnostics_set_enabled,
            diagnostics::diagnostics_rerun,
            ide_hooks::ide_hooks_list,
            ide_hooks::ide_hooks_save,
            ide_hooks::ide_hooks_runs,
            ide_hooks::ide_hooks_cancel,
            git::git_repository_snapshot_command,
            git::git_init_command,
            git::git_create_worktree_command,
            git::git_remove_worktree_command,
            git::git_create_branch_command,
            git::git_delete_branch_command,
            git::git_rename_branch_command,
            git::git_commit_command,
            git::git_file_diff_command,
            git::git_push_command,
            git::git_pull_command,
            git::git_create_pull_request_command,
            updater::updater_check,
            updater::updater_download_and_install,
            updater::updater_restart,
            updater::updater_current_version,
        ])
        .build(context)
        .expect("error while building claakecode desktop")
        .run(|app, event| {
            // No Prime daemon may outlive the app.
            companion_entry::keep_alive_without_windows(&event);
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app.try_state::<DesktopState>() {
                    let rlm = state.rlm.clone();
                    tauri::async_runtime::block_on(rlm::shutdown_rlm(&rlm));
                }
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (&app, &event);

            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                if !focus_existing_window(app) {
                    create_new_window_detached(app);
                }
            }
        })
}
