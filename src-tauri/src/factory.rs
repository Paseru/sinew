use crate::{factory_git as git, rlm, AppHandle, AppStore, DesktopState, Emitter, Manager, State};
use anyhow::{bail, ensure, Result};
use claakecode_app::factory_host::SandboxRunner;
use claakecode_factory::{
    self as core,
    machine::{
        Event,
        Stage::{self, *},
    },
    CommandRunner, FrozenContract, Policy,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
static BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn err(e: anyhow::Error) -> String {
    format!("{e:#}")
}
#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Settings {
    spec: String,
    implement: String,
    review: String,
    idle_seconds: u64,
}
fn settings(db: &AppStore) -> Result<Settings> {
    Ok(db
        .load_json_setting("factory.settings")?
        .unwrap_or(Settings {
            idle_seconds: 600,
            ..Default::default()
        }))
}
#[tauri::command]
pub(super) fn factory_get_settings(state: State<'_, DesktopState>) -> Result<Settings, String> {
    settings(&state.store).map_err(err)
}
#[tauri::command]
pub(super) fn factory_set_settings(
    state: State<'_, DesktopState>,
    settings: Settings,
) -> Result<Settings, String> {
    if !(60..=3600).contains(&settings.idle_seconds) {
        return Err("60–3600 s".into());
    }
    state
        .store
        .save_json_setting("factory.settings", &settings)
        .map_err(err)?;
    Ok(settings)
}
const POLICY: &str = ".claake/factory.toml";
fn root(ws: &str) -> Result<PathBuf> {
    let p = Path::new(ws).canonicalize()?;
    ensure!(
        p.is_dir() && !p.join(".claake").is_symlink() && !p.join(POLICY).is_symlink(),
        "Invalid workspace"
    );
    Ok(p)
}
fn key(p: &Path) -> String {
    format!("factory.policy:{}", p.display())
}
#[derive(Serialize, Default)]
pub(super) struct Info {
    exists: bool,
    approved: bool,
    sha256: String,
    content: String,
    error: String,
}
fn info(db: &AppStore, p: &Path) -> Result<Info> {
    if !p.join(POLICY).try_exists()? {
        return Ok(Info::default());
    }
    let content = fs::read_to_string(p.join(POLICY))?;
    let sha256 = core::sha256(content.as_bytes());
    let error = Policy::parse(&content).err().map(err).unwrap_or_default();
    let approved =
        error.is_empty() && db.load_json_setting::<String>(&key(p))?.as_ref() == Some(&sha256);
    Ok(Info {
        exists: true,
        approved,
        sha256,
        content,
        error,
    })
}
#[tauri::command]
pub(super) fn factory_policy(
    state: State<'_, DesktopState>,
    workspace: String,
) -> Result<Info, String> {
    info(&state.store, &root(&workspace).map_err(err)?).map_err(err)
}
#[tauri::command]
pub(super) fn factory_revoke_policy(
    state: State<'_, DesktopState>,
    workspace: String,
) -> Result<Info, String> {
    let p = root(&workspace).map_err(err)?;
    state.store.save_json_setting(&key(&p), &"").map_err(err)?;
    info(&state.store, &p).map_err(err)
}
fn template(eco: &str) -> Result<String> {
    let (cmd,extra,tests)=match eco{
"python"=>("uv run pytest tests/acceptance --junitxml={junit}","setup = 'uv sync --frozen'","uv run pytest"),
"node"=>("node --test --test-reporter=junit --test-reporter-destination={junit} tests/acceptance/*.test.mjs","setup = 'npm ci'","npm test"),
"rust"=>("rm -f target/nextest/ci/junit.xml; cargo nextest run --profile ci --test acceptance; rc=$?; cp target/nextest/ci/junit.xml {junit} || exit 2; exit $rc","compile_cmd = 'cargo test --test acceptance --no-run --message-format=json'","cargo test"),_=>bail!("Unknown ecosystem")};
    let path = if eco == "rust" {
        "tests/acceptance.rs"
    } else {
        "tests/acceptance"
    };
    Ok(format!(
        r#"version = 1
[contract]
ecosystem = "{eco}"
acceptance_paths = ["{path}"]
acceptance_cmd = "{cmd}"
{extra}
frozen = []
watched = []
[[guard]]
name = "tests"
run = "{tests}"
timeout = 600
[budget]
max_attempts = 4
max_review_rounds = 2
[models]
spec = ""
implement = ""
review = ""
"#
    ))
}
#[tauri::command]
pub(super) fn factory_init_policy(
    state: State<'_, DesktopState>,
    workspace: String,
    ecosystem: String,
) -> Result<Info, String> {
    (move || -> Result<_> {
        use std::io::Write;
        let p = root(&workspace)?;
        let text = template(&ecosystem)?;
        Policy::parse(&text)?;
        fs::create_dir_all(p.join(".claake"))?;
        fs::File::create_new(p.join(POLICY))?.write_all(text.as_bytes())?;
        info(&state.store, &p)
    })()
    .map_err(err)
}
#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct View {
    id: String,
    workspace: String,
    mode: String,
    intent: String,
    state: Stage,
    activity: String,
    attempt: u32,
    review_rounds: u32,
    artifact: String,
    question: String,
    error: String,
    verdict: String,
    branch: String,
    worktree: String,
    proof: String,
    policy_sha256: String,
}
#[derive(Default, Serialize, Deserialize)]
struct Run {
    v: View,
    policy: String,
    config: Settings,
    base: String,
    head: String,
    spec: Value,
    feedback: String,
    contract: Option<FrozenContract>,
    cases: usize,
    infra: String,
    review: Value,
    approvals: Vec<Value>,
    sessions: BTreeMap<String, String>,
    usage: Vec<Value>,
    resume: Stage,
    started: u64,
}
fn list(db: &AppStore, ws: Option<&str>, id: Option<&str>) -> Result<Vec<Run>> {
    db.factory_runs(ws, id)?
        .iter()
        .map(|s| Ok(serde_json::from_str(s)?))
        .collect()
}
fn get(db: &AppStore, id: &str) -> Result<Run> {
    list(db, None, Some(id))?
        .pop()
        .ok_or_else(|| anyhow::anyhow!("Unknown Factory run"))
}
fn save(app: &AppHandle, r: &Run) -> Result<View> {
    app.state::<DesktopState>().store.save_factory_run(
        &r.v.id,
        &r.v.workspace,
        &serde_json::to_string(r)?,
    )?;
    let _ = app.emit("factory-updated", &r.v);
    Ok(r.v.clone())
}
#[tauri::command]
pub(super) fn factory_list(app: AppHandle, workspace: String) -> Result<Vec<View>, String> {
    (move || -> Result<_> {
        let _guard = LOCK.lock().unwrap();
        let state = app.state::<DesktopState>();
        let mut out = vec![];
        for mut r in list(
            &state.store,
            Some(&root(&workspace)?.to_string_lossy()),
            None,
        )? {
            if r.v.state.active() && !BUSY.load(std::sync::atomic::Ordering::SeqCst) {
                r.stop("Interrupted. Check the worktree before resuming.".into());
                save(&app, &r)?;
            }
            out.push(r.v)
        }
        Ok(out)
    })()
    .map_err(err)
}
#[tauri::command]
pub(super) fn factory_status(
    state: State<'_, DesktopState>,
    run_id: String,
) -> Result<View, String> {
    get(&state.store, &run_id).map(|r| r.v).map_err(err)
}
#[tauri::command]
pub(super) fn factory_start(
    app: AppHandle,
    workspace: String,
    mode: String,
    intent: String,
) -> Result<View, String> {
    (move || -> Result<_> {
        let _guard = LOCK.lock().unwrap();
        ensure!(
            !cfg!(windows)
                && matches!(mode.as_str(), "feature" | "bug")
                && !intent.trim().is_empty(),
            "Unsupported Factory request"
        );
        let state = app.state::<DesktopState>();
        let db = &state.store;
        let p = root(&workspace)?;
        let workspace = p.display().to_string();
        let i = info(db, &p)?;
        ensure!(
            i.exists && i.error.is_empty(),
            "Settings → Factory: {POLICY} {}",
            i.error
        );
        ensure!(
            !BUSY.load(std::sync::atomic::Ordering::SeqCst)
                && list(db, Some(&workspace), None)?
                    .iter()
                    .all(|r| r.v.state.terminal()),
            "Factory already running"
        );
        ensure!(
            git::git(&p, &["show", "HEAD:.claake/factory.toml"])?.trim() == i.content.trim(),
            "Commit .claake/factory.toml before starting Factory"
        );
        let id = now().to_string();
        let path = git::create(&p, &id)?;
        let base = git::git(&path, &["rev-parse", "HEAD"])?;
        let mut r = Run {
            base: base.clone(),
            head: base,
            config: settings(db)?,
            started: now(),
            policy: i.content.clone(),
            v: View {
                branch: format!("factory/{id}"),
                id,
                workspace,
                mode,
                intent,
                policy_sha256: i.sha256,
                artifact: i.content,
                worktree: path.display().to_string(),
                ..Default::default()
            },
            ..Default::default()
        };
        if i.approved {
            r.v.state = Spec;
        }
        dispatch(&app, r)
    })()
    .map_err(err)
}
#[tauri::command]
pub(super) fn factory_approve_policy(
    app: AppHandle,
    workspace: String,
    sha256: String,
) -> Result<Info, String> {
    (move || -> Result<_> {
        let _guard = LOCK.lock().unwrap();
        let state = app.state::<DesktopState>();
        let db = &state.store;
        let p = root(&workspace)?;
        let i = info(db, &p)?;
        ensure!(
            i.exists && i.error.is_empty() && i.sha256 == sha256,
            "Policy changed"
        );
        db.save_json_setting(&key(&p), &sha256)?;
        for mut r in list(db, Some(&p.to_string_lossy()), None)? {
            if r.v.state == AwaitingPolicyApproval && r.v.policy_sha256 == sha256 {
                r.approvals.push(json!([now(), sha256]));
                r.v.state = Spec;
                dispatch(&app, r)?;
            }
        }
        info(db, &p)
    })()
    .map_err(err)
}

#[tauri::command]
pub(super) fn factory_approve(app: AppHandle, run_id: String) -> Result<View, String> {
    action(app, run_id, Event::Approve, String::new()).map_err(err)
}
#[tauri::command]
pub(super) fn factory_amend(app: AppHandle, run_id: String, text: String) -> Result<View, String> {
    action(app, run_id, Event::Amend, text).map_err(err)
}
#[tauri::command]
pub(super) fn factory_abort(app: AppHandle, run_id: String) -> Result<View, String> {
    action(app, run_id, Event::Abort, String::new()).map_err(err)
}
fn action(app: AppHandle, id: String, e: Event, text: String) -> Result<View> {
    let _guard = LOCK.lock().unwrap();
    let state = app.state::<DesktopState>();
    let mut r = get(&state.store, &id)?;
    let stage = r.v.state;
    if matches!(e, Event::Abort) {
        ensure!(stage != Integrate, "Final verification in progress");
        r.v.state = stage.step(e)?;
        r.v.activity.clear();
        return save(&app, &r);
    }
    ensure!(
        !BUSY.load(std::sync::atomic::Ordering::SeqCst) && stage != AwaitingPolicyApproval,
        "Busy or policy not approved"
    );
    r.trust(&state.store)?;
    if matches!(e, Event::Amend) {
        ensure!(!text.trim().is_empty(), "Empty response");
        r.feedback = text;
    } else {
        r.approvals
            .push(json!([now(), stage, core::sha256(r.v.artifact.as_bytes())]));
    }
    if stage == Escalated && matches!(e, Event::Amend) {
        r.v.state = r.resume;
        r.v.review_rounds = 0;
        r.sessions.clear();
    } else {
        r.v.state = stage.step(e)?;
        if stage == AwaitingContractApproval && r.v.state == Implement {
            let path = Path::new(&r.v.worktree);
            let p = Policy::parse(&r.policy)?;
            git::zone(path, &p.contract.acceptance_paths)?;
            ensure!(
                git::diff(path)? == r.v.artifact,
                "Tests changed after review"
            );
            let frozen = core::freeze(&p, path, "", r.cases)?;
            let hash = git::commit(path, "test: freeze Factory acceptance contract")?;
            r.head = hash.clone();
            r.contract = Some(FrozenContract {
                commit: hash,
                ..frozen
            });
        }
    }
    r.v.attempt = 0;
    r.v.question.clear();
    r.v.error.clear();
    dispatch(&app, r)
}
fn dispatch(app: &AppHandle, mut r: Run) -> Result<View> {
    if !r.v.state.active() {
        return save(app, &r);
    }
    use std::sync::atomic::Ordering::SeqCst;
    ensure!(!BUSY.swap(true, SeqCst), "Factory busy");
    r.v.activity = format!("{:?}", r.v.state);
    let v = save(app, &r);
    if v.is_err() {
        BUSY.store(false, SeqCst);
        return v;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<DesktopState>();
        loop {
            let stage = r.v.state;
            let result = r.advance(&state).await;
            let _guard = LOCK.lock().unwrap();
            if !matches!(get(&state.store,&r.v.id),Ok(s) if s.v.state==stage) {
                break;
            }
            if let Err(error) = result {
                r.stop(err(error));
            }
            r.v.activity = if r.v.state.active() {
                format!("{:?}", r.v.state)
            } else {
                String::new()
            };
            if save(&app, &r).is_err() || !r.v.state.active() {
                break;
            }
        }
        BUSY.store(false, SeqCst);
    });
    v
}
impl Run {
    fn stop(&mut self, reason: String) {
        self.resume = self.v.state;
        self.v.state = Escalated;
        self.v.error = reason.clone();
        self.v.question = reason;
        self.v.activity.clear();
    }
    fn trust(&self, db: &AppStore) -> Result<()> {
        let i = info(db, &root(&self.v.workspace)?)?;
        let path = root(&self.v.worktree)?;
        ensure!(
            i.approved
                && i.sha256 == self.v.policy_sha256
                && fs::read_to_string(path.join(POLICY))? == self.policy,
            "Policy changed or revoked"
        );
        ensure!(
            git::git(&path, &["rev-parse", "HEAD"])? == self.head
                && git::git(&path, &["branch", "--show-current"])? == self.v.branch,
            "Factory branch changed"
        );
        Ok(())
    }
    async fn advance(&mut self, state: &DesktopState) -> Result<()> {
        self.trust(&state.store)?;
        let p = Policy::parse(&self.policy)?;
        let path = PathBuf::from(&self.v.worktree);
        let s = self.v.state;
        if s == Integrate {
            return self.integrate(&path, &p).await;
        }
        let role = format!("{s:?}");
        let (selector, fallback) = match s {
            Implement => (&p.models.implement, &self.config.implement),
            Review => (&p.models.review, &self.config.review),
            _ => (&p.models.spec, &self.config.spec),
        };
        let mut model = if selector.is_empty() {
            fallback
        } else {
            selector
        }
        .clone();
        if model.is_empty() {
            let m = state
                .store
                .load_mode_model_settings(&state.default_model)?
                .act;
            model = format!("{}/{}", m.provider, m.name);
        }
        let scratch = format!(".claake/factory/{}", self.v.id);
        let out = format!("{scratch}/out/{role}-{}.json", now());
        let input = format!("{scratch}/input.json");
        fs::create_dir_all(path.join(&scratch).join("out"))?;
        let before = git::diff(&path)?;
        let data = json!({"intent":self.v.intent,"mode":self.v.mode,"policy":self.policy,"spec":self.spec,"feedback":self.feedback,"verdict":self.v.verdict,"diff":before});
        fs::write(path.join(&input), serde_json::to_vec_pretty(&data)?)?;
        let prompt = core::prompts::task(s, &input, &out);
        let snapshot = git::snapshot(&path)?;
        let session = if s == Review {
            None
        } else {
            self.sessions.get(&role).cloned()
        };
        let (sid, usage) = rlm::factory_prompt(
            state,
            &path,
            &role,
            session,
            &model,
            &prompt,
            self.config.idle_seconds,
        )
        .await
        .map_err(anyhow::Error::msg)?;
        self.sessions.insert(role.clone(), sid);
        self.usage
            .push(json!({"role":role,"model":model,"usage":usage}));
        self.trust(&state.store)?;
        ensure!(git::snapshot(&path)? == snapshot, "Git refs changed");
        ensure!(get(&state.store, &self.v.id)?.v.state == s, "Stopped");
        let patch = git::diff(&path)?;
        if matches!(s, Spec | Review) {
            ensure!(before == patch, "Unexpected edits");
        }
        if s == Contract {
            git::zone(&path, &p.contract.acceptance_paths)?;
        }
        let output = fs::read_to_string(path.join(out))
            .ok()
            .and_then(|v| serde_json::from_str::<Value>(&v).ok());
        let Some(value) = output.filter(|v| valid(s, v)) else {
            self.retry(2, "Invalid worker JSON".into());
            return Ok(());
        };
        self.feedback.clear();
        let event = match s {
            Spec => {
                self.v.artifact = serde_json::to_string_pretty(&value)?;
                self.spec = value;
                Event::Output
            }
            Contract => {
                ensure!(!patch.is_empty(), "No acceptance tests");
                match core::red(&p, &path, &SandboxRunner).await {
                    Ok(n) => self.cases = n,
                    Err(e) => {
                        self.retry(p.budget.max_attempts, err(e));
                        return Ok(());
                    }
                }
                ensure!(patch == git::diff(&path)?, "Tests changed during execution");
                self.v.artifact = patch;
                Event::Output
            }
            Implement => {
                let frozen = self.contract.as_ref().unwrap();
                let v = core::verify(&p, &path, Some(frozen), &SandboxRunner, false).await?;
                self.v.verdict = serde_json::to_string_pretty(&v)?;
                if !v.ok {
                    self.retry(p.budget.max_attempts, self.v.verdict.clone());
                    return Ok(());
                }
                ensure!(patch == git::diff(&path)?, "Changes during verification");
                let diff = core::watched_diff(&p, &path, frozen)?;
                self.v.artifact = diff.clone();
                if !diff.is_empty() && diff != self.infra {
                    self.infra = diff;
                    Event::Changed
                } else {
                    Event::Output
                }
            }
            Review => {
                self.review = value;
                self.v.artifact = serde_json::to_string_pretty(&self.review)?;
                if !approved(&self.review) {
                    self.v.review_rounds += 1;
                    self.feedback = self.v.artifact.clone();
                    if self.v.review_rounds >= p.budget.max_review_rounds {
                        self.v.state = Implement;
                        self.stop(self.feedback.clone());
                        return Ok(());
                    }
                    Event::Reject
                } else {
                    self.feedback = core::sha256(patch.as_bytes());
                    Event::Output
                }
            }
            _ => bail!("Invalid stage"),
        };
        ensure!(snapshot == git::snapshot(&path)?, "Guard modified Git refs");
        self.v.state = s.step(event)?;
        Ok(())
    }
    fn retry(&mut self, max: u32, reason: String) {
        self.v.attempt += 1;
        self.feedback = reason.clone();
        if self.v.attempt >= max {
            self.stop(reason)
        }
    }
    async fn integrate(&mut self, path: &Path, p: &Policy) -> Result<()> {
        ensure!(
            approved(&self.review) && self.feedback == core::sha256(git::diff(path)?.as_bytes()),
            "Reviewed changes no longer match"
        );
        let prefix = if self.v.mode == "bug" { "fix" } else { "feat" };
        let sha = git::commit(path, &format!("{prefix}: {}", self.v.intent))?;
        let result = async {
            let copy = git::clean_copy(path, &sha)?;
            let check = async {
                let snapshot = git::snapshot(&copy)?;
                if let Some(cmd) = &p.contract.setup {
                    let setup = SandboxRunner
                        .run(cmd, &copy, Duration::from_secs(900))
                        .await?;
                    ensure!(setup.exit_code == 0, "{}", setup.output)
                }
                let v =
                    core::verify(p, &copy, self.contract.as_ref(), &SandboxRunner, false).await?;
                self.v.verdict = serde_json::to_string_pretty(&v)?;
                ensure!(
                    v.ok && snapshot == git::snapshot(&copy)? && git::diff(&copy)?.is_empty(),
                    "Clean verification failed: {}",
                    self.v.verdict
                );
                Ok::<_, anyhow::Error>(())
            }
            .await;
            git::remove_copy(path, &copy)?;
            check
        }
        .await;
        if let Err(e) = result {
            ensure!(
                git::git(path, &["rev-parse", "HEAD"])? == sha,
                "HEAD changed"
            );
            git::rollback(path, &self.head)?;
            self.v.state = Implement;
            self.retry(p.budget.max_attempts, err(e));
            return Ok(());
        }
        self.head = sha.clone();
        self.v.proof = serde_json::to_string_pretty(
            &json!({"run_id":self.v.id,"intent":self.v.intent,"mode":self.v.mode,"spec_sha256":core::sha256(self.spec.to_string().as_bytes()),"oracle":self.contract,"commit":sha,"base":self.base,"usage":self.usage,"final_verdict":self.v.verdict,"review":self.review,"approvals":self.approvals,"infra_changes":self.infra,"started_at":self.started,"finished_at":now(),"review_rounds":self.v.review_rounds,"attempts":self.v.attempt}),
        )?;
        fs::write(
            path.join(format!(".claake/factory/{}/proof.json", self.v.id)),
            &self.v.proof,
        )?;
        self.v.state = Integrate.step(Event::Output)?;
        Ok(())
    }
}
fn valid(s: Stage, v: &Value) -> bool {
    let Some(obj) = v.as_object() else {
        return false;
    };
    match s {
        Spec => {
            obj.len() == 4
                && v["objective"].is_string()
                && v["behaviors"].as_array().is_some_and(|a| !a.is_empty())
                && ["behaviors", "out_of_scope", "questions"].iter().all(|k| {
                    v[*k]
                        .as_array()
                        .is_some_and(|a| a.iter().all(Value::is_string))
                })
        }
        Review => {
            obj.len() == 2
                && v["approve"].is_boolean()
                && v["findings"].as_array().is_some_and(|a| {
                    a.iter().all(|f| {
                        f["file"].is_string()
                            && f["line"].is_u64()
                            && matches!(f["severity"].as_str(), Some("blocking" | "minor"))
                            && f["reason"].is_string()
                    })
                })
        }
        Implement | Contract => obj.len() == 1 && v["summary"].is_string(),
        _ => false,
    }
}
fn approved(v: &Value) -> bool {
    valid(Review, v)
        && v["approve"] == true
        && v["findings"]
            .as_array()
            .unwrap()
            .iter()
            .all(|f| f["severity"] != "blocking")
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn starter_policies() {
        for eco in ["node", "python", "rust"] {
            Policy::parse(&template(eco).unwrap()).unwrap();
        }
    }
    #[test]
    fn blocking_overrides_approve() {
        assert!(!approved(
            &json!({"approve":true,"findings":[{"file":"a","line":1,"severity":"blocking","reason":"bug"}]})
        ));
        assert!(!valid(Implement, &json!({"summary":"ok","done":true})));
    }
}
