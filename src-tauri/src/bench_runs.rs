//! Agent bench and SQL lesson commands. The bundled corpus runs with an explicitly selected
//! classic or native Prime RLM engine and spends model quota. Native memories are not validated.
use crate::*;
use claakecode_app::bench::{self, BenchHarness, BenchTask, BundledTasks, TaskOutcome};
use claakecode_app::lessons::{Lesson, NewLesson};
use claakecode_app::prime::CompactionProfile;
use serde::{Deserialize, Serialize};
use std::sync::Mutex;

const MAX_REPETITIONS: u32 = 5;
/// Runs per targeted task and per series (without, then with the lesson).
const VALIDATION_REPETITIONS: u32 = 5;
/// Tasks outside the lesson's tags, run without and with it to catch regressions elsewhere.
const CONTROL_TASKS: usize = 3;
const CONTROL_REPETITIONS: u32 = 2;
const BASE_SYSTEM: &str = "You are a coding agent working in the current directory. Complete the task with your tools, verify your work, then stop.";

/// One bench at a time: the cancel handle of the running task, if any.
static ACTIVE: Mutex<Option<TurnCancel>> = Mutex::new(None);

struct ActiveGuard;
impl Drop for ActiveGuard {
    fn drop(&mut self) {
        if let Ok(mut active) = ACTIVE.lock() {
            *active = None;
        }
    }
}

fn begin() -> Result<ActiveGuard, String> {
    let mut active = ACTIVE.lock().map_err(error_to_string)?;
    if active.is_some() {
        return Err(crate::i18n::tr(
            "un bench est déjà en cours",
            "a bench run is already active",
        )
        .into());
    }
    *active = Some(TurnCancel::empty());
    Ok(ActiveGuard)
}

fn stopped() -> bool {
    ACTIVE
        .lock()
        .ok()
        .and_then(|active| active.as_ref().map(TurnCancel::is_cancelled))
        .unwrap_or(true)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StartBenchRunInput {
    provider_id: String,
    model_id: String,
    tags: Vec<String>,
    repetitions: u32,
    harness: BenchHarness,
    /// RLM only; the default keeps today's compaction.
    #[serde(default)]
    engine: CompactionProfile,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BenchRunReport {
    provider: String,
    model: String,
    #[serde(default)]
    harness: BenchHarness,
    #[serde(default)]
    engine: CompactionProfile,
    tags: Vec<String>,
    started_at_ms: i64,
    outcomes: Vec<TaskOutcome>,
    stopped: bool,
    /// Tokens × API list price (your price, else the catalog). Upper bound: the corpus
    /// reports no cache split, so cached input is billed at the full input rate.
    #[serde(default)]
    api_cost_usd: Option<f64>,
}

fn api_cost(state: &DesktopState, provider: &str, model: &str, outcomes: &[TaskOutcome]) -> Option<f64> {
    let prices = state.store.model_prices().ok()?;
    let rates = claakecode_app::model_turns::effective_pricing(&prices, provider, model)?.0.rates;
    Some(outcomes.iter().map(|o| (o.input_tokens as f64 * rates.input + o.output_tokens as f64 * rates.output) / 1_000_000.0).sum())
}

/// Runs `tasks` x `repetitions` in sequence; stops between tasks (and inside one) on cancel.
async fn run_series(
    app: &AppHandle,
    state: &DesktopState,
    provider: Option<&Arc<dyn Provider>>,
    model: &ModelRef,
    harness: BenchHarness,
    engine: CompactionProfile,
    corpus: &BundledTasks,
    tasks: &[&BenchTask],
    repetitions: u32,
    extra_system: Option<&str>,
    label: &str,
) -> Vec<TaskOutcome> {
    let total = tasks.len() as u32 * repetitions;
    let mut outcomes = Vec::new();
    for task in tasks {
        for _ in 0..repetitions {
            if stopped() {
                return outcomes;
            }
            let (cmd_tx, cmd_rx) = tokio::sync::mpsc::unbounded_channel();
            let cancel = match ACTIVE.lock().ok().and_then(|active| active.clone()) {
                Some(cancel) => cancel,
                None => return outcomes,
            };
            cancel.register(cmd_tx);
            let task_dir = corpus.task_dir(task);
            let outcome = match harness {
                BenchHarness::Classic => {
                    bench::run_task(
                        provider
                            .expect("classic provider resolved before starting")
                            .clone(),
                        model.clone(),
                        task,
                        &task_dir,
                        state.store.clone(),
                        BASE_SYSTEM,
                        extra_system,
                        Some((cancel, cmd_rx)),
                    )
                    .await
                }
                BenchHarness::Rlm => {
                    bench::run_rlm_task(
                        task,
                        &task_dir,
                        BASE_SYSTEM,
                        extra_system,
                        cancel,
                        cmd_rx,
                        |data_root, workspace, prompt| async move {
                            crate::rlm::create_bench_rlm_session(
                                state,
                                &data_root,
                                &workspace,
                                &model.provider,
                                &model.name,
                                &prompt,
                                engine,
                            )
                            .await
                            .map_err(anyhow::Error::msg)
                        },
                    )
                    .await
                }
            };
            let failed_to_run = outcome.error.is_some();
            outcomes.push(outcome.clone());
            let _ = app.emit(
                "bench-run-progress",
                json!({ "harness": harness, "label": label, "completed": outcomes.len(), "total": total, "outcome": outcome }),
            );
            if failed_to_run {
                return outcomes;
            }
        }
    }
    outcomes
}

fn tasks_with_any_tag<'a>(corpus: &'a BundledTasks, tags: &[String]) -> Vec<&'a BenchTask> {
    corpus.tasks.iter().filter(|task| task.tags.iter().any(|tag| tags.contains(tag))).collect()
}

/// How many bundled tasks a run on these tags covers, so the UI can show the number of agent
/// runs before anything starts.
#[tauri::command]
pub(super) fn count_bench_tasks(tags: Vec<String>) -> Result<usize, String> {
    let corpus = BundledTasks::load().map_err(error_to_string)?;
    Ok(tasks_with_any_tag(&corpus, &tags).len())
}

#[tauri::command]
pub(super) async fn start_bench_run(
    app: AppHandle,
    state: State<'_, DesktopState>,
    input: StartBenchRunInput,
) -> Result<BenchRunReport, String> {
    if input.tags.is_empty() {
        return Err(crate::i18n::tr(
            "au moins un tag est requis : chaque tâche consomme du quota du modèle",
            "at least one tag is required: each task spends model quota",
        )
        .into());
    }
    if input.repetitions == 0 || input.repetitions > MAX_REPETITIONS {
        return Err(format!(
            "repetitions must be between 1 and {MAX_REPETITIONS}"
        ));
    }
    let provider = match input.harness {
        BenchHarness::Classic => Some(provider_from_registry(&state, &input.provider_id)?),
        BenchHarness::Rlm => None,
    };
    let model = ModelRef::new(&input.provider_id, &input.model_id);
    let corpus = BundledTasks::load().map_err(error_to_string)?;
    let selected = tasks_with_any_tag(&corpus, &input.tags);
    if selected.is_empty() {
        return Err(crate::i18n::tr(
            "aucune tâche de bench n'a l'un de ces tags",
            "no bench task has one of these tags",
        )
        .into());
    }
    let _active = begin()?;
    let started_at_ms = chrono_now_ms();
    let outcomes = run_series(
        &app,
        &state,
        provider.as_ref(),
        &model,
        input.harness,
        input.engine,
        &corpus,
        &selected,
        input.repetitions,
        None,
        "bench",
    )
    .await;
    let api_cost_usd = api_cost(&state, &input.provider_id, &input.model_id, &outcomes);
    let report = BenchRunReport {
        api_cost_usd,
        provider: input.provider_id,
        model: input.model_id,
        harness: input.harness,
        engine: input.engine,
        tags: input.tags,
        started_at_ms,
        stopped: stopped(),
        outcomes,
    };
    let mut history: Vec<BenchRunReport> = state
        .store
        .load_json_setting("bench_runs")
        .ok()
        .flatten()
        .unwrap_or_default();
    history.push(report.clone());
    let keep = history.len().saturating_sub(20);
    state
        .store
        .save_json_setting("bench_runs", &history[keep..].to_vec())
        .map_err(error_to_string)?;
    Ok(report)
}

#[tauri::command]
pub(super) fn stop_bench_run() -> Result<(), String> {
    match ACTIVE.lock().map_err(error_to_string)?.as_ref() {
        Some(cancel) => {
            cancel.cancel_all();
            Ok(())
        }
        None => Err(crate::i18n::tr("aucun bench en cours", "no bench run is active").into()),
    }
}

#[tauri::command]
pub(super) fn get_bench_runs(
    state: State<'_, DesktopState>,
) -> Result<Vec<BenchRunReport>, String> {
    state
        .store
        .load_json_setting("bench_runs")
        .map_err(error_to_string)
        .map(|runs| runs.unwrap_or_default())
}

/// Verdict for two saved runs of the same tasks: `second` against the baseline `first`.
#[tauri::command]
pub(super) fn compare_bench_runs(first: BenchRunReport, second: BenchRunReport) -> bench::ArmComparison {
    bench::compare_arms(&first.outcomes, &second.outcomes, first.stopped || second.stopped)
}

/// Runs one validation series and refuses partial or failed series: a verdict on missing runs
/// would be meaningless, so the lesson then keeps its status.
async fn validation_series(
    app: &AppHandle,
    state: &DesktopState,
    provider: Option<&Arc<dyn Provider>>,
    model: &ModelRef,
    harness: BenchHarness,
    corpus: &BundledTasks,
    tasks: &[&BenchTask],
    repetitions: u32,
    extra_system: Option<&str>,
    label: &str,
) -> Result<Vec<bool>, String> {
    let outcomes = run_series(
        app, state, provider, model, harness, CompactionProfile::Standard, corpus, tasks, repetitions,
        extra_system, label,
    )
    .await;
    if let Some(error) = outcomes.iter().find_map(|outcome| outcome.error.as_ref()) {
        return Err(format!(
            "validation failed to run a task ({error}): the lesson keeps its status"
        ));
    }
    if stopped() || outcomes.len() != tasks.len() * repetitions as usize {
        return Err(crate::i18n::tr(
            "validation arrêtée : la leçon garde son statut",
            "validation stopped: the lesson keeps its status",
        )
        .into());
    }
    Ok(outcomes.iter().map(|outcome| outcome.passed).collect())
}

/// Lot D5, hardened: 5 runs without the lesson and 5 with it on each task sharing its tags,
/// plus 2 + 2 runs on up to 3 control tasks outside its tags; then `bench::promotion_verdict`.
#[tauri::command]
pub(super) async fn validate_lesson(
    app: AppHandle,
    state: State<'_, DesktopState>,
    lesson_id: String,
    provider_id: String,
    model_id: String,
    harness: BenchHarness,
) -> Result<Lesson, String> {
    let find = |state: &DesktopState| -> Result<Lesson, String> {
        state
            .store
            .list_lessons(None)
            .map_err(error_to_string)?
            .into_iter()
            .find(|lesson| lesson.id == lesson_id)
            .ok_or_else(|| "lesson not found".to_string())
    };
    let lesson = find(&state)?;
    let provider = match harness {
        BenchHarness::Classic => Some(provider_from_registry(&state, &provider_id)?),
        BenchHarness::Rlm => None,
    };
    let model = ModelRef::new(&provider_id, &model_id);
    let corpus = BundledTasks::load().map_err(error_to_string)?;
    let selected = bench::tasks_for_tags(&corpus.tasks, &lesson.tags);
    if selected.is_empty() {
        return Err(crate::i18n::tr(
            "aucune tâche de bench ne valide cette leçon",
            "no bench task to validate this lesson",
        )
        .into());
    }
    let _active = begin()?;
    let extra = format!(
        "<lesson_under_test>\n{}: {}\n</lesson_under_test>",
        lesson.title, lesson.content
    );
    let controls = bench::control_tasks(&corpus.tasks, &selected, CONTROL_TASKS);
    let provider = provider.as_ref();
    let (target_reps, control_reps) = (VALIDATION_REPETITIONS, CONTROL_REPETITIONS);
    let lesson_block = Some(extra.as_str());
    let without = validation_series(
        &app, &state, provider, &model, harness, &corpus, &selected, target_reps, None, "without",
    )
    .await?;
    let with = validation_series(
        &app, &state, provider, &model, harness, &corpus, &selected, target_reps, lesson_block, "with",
    )
    .await?;
    let control_without = validation_series(
        &app, &state, provider, &model, harness, &corpus, &controls, control_reps, None,
        "control-without",
    )
    .await?;
    let control_with = validation_series(
        &app, &state, provider, &model, harness, &corpus, &controls, control_reps, lesson_block,
        "control-with",
    )
    .await?;
    let expected = selected.len() * VALIDATION_REPETITIONS as usize;
    let verdict = bench::promotion_verdict(&without, &with, &control_without, &control_with);
    let current = find(&state)?;
    if current.title != lesson.title
        || current.content != lesson.content
        || current.tags != lesson.tags
    {
        return Err(crate::i18n::tr(
            "la leçon a changé pendant la validation : relancez le bench pour son texte actuel",
            "lesson changed during validation: rerun the bench for its current text",
        )
        .into());
    }
    state
        .store
        .set_lesson_status(
            &lesson.id,
            verdict.status,
            Some(verdict.score_without),
            Some(verdict.score_with),
            expected as u32,
        )
        .map_err(error_to_string)?;
    find(&state)
}

fn chrono_now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// --- Lot E1: lessons ---

#[tauri::command]
pub(super) fn list_lessons(state: State<'_, DesktopState>, status: Option<String>) -> Result<Vec<Lesson>, String> {
    state.store.list_lessons(status.as_deref()).map_err(error_to_string)
}

/// Editing a lesson sends it back to `candidate` and clears its scores.
#[tauri::command]
pub(super) fn update_lesson(state: State<'_, DesktopState>, id: String, title: String, content: String) -> Result<(), String> {
    state.store.update_lesson_text(&id, &title, &content).map_err(error_to_string)
}

#[tauri::command]
pub(super) fn delete_lesson(state: State<'_, DesktopState>, id: String) -> Result<(), String> {
    state.store.delete_lesson(&id).map_err(error_to_string)
}

#[tauri::command]
pub(super) fn clear_lessons(state: State<'_, DesktopState>) -> Result<(), String> {
    state.store.clear_lessons().map_err(error_to_string)
}

#[tauri::command]
pub(super) fn add_lesson(state: State<'_, DesktopState>, title: String, content: String, evidence: String) -> Result<Lesson, String> {
    state
        .store
        .insert_lesson(NewLesson { title, content, evidence, source_kind: "user".into(), ..Default::default() })
        .map_err(error_to_string)
}

/// Base lessons shipped with the app, added as candidates. Returns how many were new.
#[tauri::command]
pub(super) fn import_seed_lessons(state: State<'_, DesktopState>) -> Result<usize, String> {
    state.store.import_seed_lessons().map_err(error_to_string)
}

#[tauri::command]
pub(super) fn import_prime_memory(state: State<'_, DesktopState>, title: String, content: String) -> Result<Lesson, String> {
    state
        .store
        .insert_lesson(NewLesson {
            title,
            content,
            evidence: "imported from RLM memory".into(),
            source_kind: "prime_import".into(),
            ..Default::default()
        })
        .map_err(error_to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn old_report() -> serde_json::Value {
        json!({"provider": "anthropic", "model": "m", "harness": "rlm", "tags": ["bug"], "startedAtMs": 1,
            "stopped": false, "outcomes": [{"taskId": "a", "passed": true, "toolRounds": 1, "inputTokens": 1,
            "outputTokens": 1, "durationMs": 1, "error": null}]})
    }

    #[test]
    fn saved_reports_load_with_and_without_the_engine_fields() {
        let old: BenchRunReport = serde_json::from_value(old_report()).unwrap();
        assert_eq!(old.engine, CompactionProfile::Standard);
        assert_eq!(old.outcomes[0].compactions, None);
        let mut document = old_report();
        document["engine"] = json!("earlyDropReasoning");
        document["outcomes"][0]["compactions"] = json!(2);
        let new: BenchRunReport = serde_json::from_value(document).unwrap();
        assert_eq!(new.engine, CompactionProfile::EarlyDropReasoning);
        assert_eq!(new.outcomes[0].compactions, Some(2));
        let input: StartBenchRunInput = serde_json::from_value(json!({"providerId": "p", "modelId": "m",
            "tags": ["bug"], "repetitions": 1, "harness": "rlm"})).unwrap();
        assert_eq!(input.engine, CompactionProfile::Standard);
    }

    #[test]
    fn comparing_old_reports_says_the_compactions_were_not_measured() {
        let old: BenchRunReport = serde_json::from_value(old_report()).unwrap();
        let comparison = compare_bench_runs(old.clone(), old);
        assert_eq!(comparison.verdict, bench::ArmVerdict::Incomplete);
    }
}
