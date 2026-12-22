//! Grade of a verified turn. Deterministic, local, no model call.
//!
//! It rewards a verified result and thrift: the cost of a turn is compared with the median cost of
//! the user's earlier verified turns of the same harness and the same size bucket. Time spent and
//! tokens spent never raise a grade; a red or unverified turn has no grade and no penalty.
use anyhow::Result;
use rusqlite::params;
use serde::Serialize;

use crate::model_turns::{median, ModelTurn};
use crate::run_engine::{judge, Guard, GuardVerdict};
use crate::store::AppStore;
use crate::AgentEvent;

/// Earlier verified turns needed in a bucket before a grade is given.
pub const CALIBRATION_TURNS: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Grade { S, A, B, C }

impl Grade {
    pub fn as_str(self) -> &'static str {
        match self { Grade::S => "S", Grade::A => "A", Grade::B => "B", Grade::C => "C" }
    }
}

/// Size bucket of a turn by changed lines: 1-20, 21-100, 101-400, more.
pub fn size_bucket(changed_lines: u64) -> usize {
    match changed_lines { 0..=20 => 0, 21..=100 => 1, 101..=400 => 2, _ => 3 }
}

/// Inclusive changed-line range of a bucket.
fn bucket_range(bucket: usize) -> (i64, i64) {
    [(0, 20), (21, 100), (101, 400), (401, i64::MAX)][bucket.min(3)]
}

/// Tokens of a turn by kind of cost.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct CostParts { pub input: f64, pub cache_read: f64, pub cache_creation: f64, pub output: f64 }

/// What weighed most in the cost of a turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Weight { CacheMisses, Output, LargeContext }

impl CostParts {
    /// `None` when the turn has no measured usage.
    pub fn of(turn: &ModelTurn) -> Option<Self> {
        let output = turn.output_tokens? as f64;
        let read = |value: Option<u64>| value.unwrap_or(0) as f64;
        Some(Self { input: read(turn.input_tokens), cache_read: read(turn.cache_read_tokens),
            cache_creation: read(turn.cache_creation_tokens), output })
    }

    pub fn plus(self, other: Self) -> Self {
        Self { input: self.input + other.input, cache_read: self.cache_read + other.cache_read,
            cache_creation: self.cache_creation + other.cache_creation, output: self.output + other.output }
    }

    fn misses(&self) -> f64 { self.input + 1.25 * self.cache_creation }
    fn context(&self) -> f64 { 0.1 * self.cache_read }
    fn written(&self) -> f64 { 5.0 * self.output }

    /// input + 0.1 * cache read + 1.25 * cache creation + 5 * output.
    pub fn units(&self) -> f64 { self.misses() + self.context() + self.written() }

    pub fn heaviest(&self) -> Weight {
        let (misses, context, written) = (self.misses(), self.context(), self.written());
        if written >= misses && written >= context { Weight::Output }
        else if misses >= context { Weight::CacheMisses }
        else { Weight::LargeContext }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Assessment {
    /// Fewer than `CALIBRATION_TURNS` earlier verified turns in the bucket.
    Calibrating { turns: usize },
    Graded { grade: Grade, ratio: f64 },
}

/// Compares a cost with the costs of the earlier verified turns of its bucket.
pub fn assess(cost: f64, earlier: &[f64]) -> Assessment {
    if earlier.len() < CALIBRATION_TURNS {
        return Assessment::Calibrating { turns: earlier.len() };
    }
    let mut sorted = earlier.to_vec();
    let ratio = cost / median(&mut sorted).unwrap_or(1.0).max(1.0);
    let grade = if ratio <= 0.5 { Grade::S } else if ratio <= 1.0 { Grade::A } else if ratio <= 2.0 { Grade::B } else { Grade::C };
    Assessment::Graded { grade, ratio }
}

/// A turn is graded when it changed files, passed its verify command and has a measured cost.
pub fn gradable(turn: &ModelTurn) -> bool {
    turn.verified && !turn.is_subagent && turn.status == "ok"
        && turn.changed_lines.is_some_and(|lines| lines > 0) && turn.cost_units.is_some()
}

/// What the chat shows at the end of a graded or calibrating turn.
#[derive(Debug, Clone, PartialEq)]
pub struct TurnGrade { pub assessment: Assessment, pub weight: Weight }

impl TurnGrade {
    pub fn event(&self) -> AgentEvent {
        let (grade, ratio, calibration) = match self.assessment {
            Assessment::Graded { grade, ratio } => (Some(grade.as_str().to_string()), Some(ratio), None),
            Assessment::Calibrating { turns } => (None, None, Some(turns as u32)),
        };
        AgentEvent::TurnGrade { grade, ratio, calibration, weight: self.weight }
    }
}

/// Where the verify command of a turn stands, for the chat.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VerifyState { Running, Passed, Failed, Cancelled }

/// Bound of the check classic chats run after an edit, and RLM chats after a turn.
pub const VERIFY_TIMEOUT_SECS: u64 = 120;

/// The verify command to run at the end of an RLM turn: only a turn that ended normally and
/// changed files, in a project that has a command.
pub fn command_to_verify(command: Option<&str>, changed: bool, ended_normally: bool) -> Option<&str> {
    command.map(str::trim).filter(|command| !command.is_empty() && changed && ended_normally)
}

/// Runs the command like a classic chat does after an edit: same sandbox, timeout and output cap.
/// `Err` holds the end of its output. Dropping the future kills the command.
pub async fn run_verify(command: &str, workspace_root: &std::path::Path) -> std::result::Result<(), String> {
    let guard = Guard::Command { run: command.to_string(), timeout_secs: VERIFY_TIMEOUT_SECS };
    match judge(&guard, workspace_root, None).await {
        GuardVerdict::Pass => Ok(()),
        GuardVerdict::Fail(reasons) => Err(reasons.join("\n")),
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct GradeCounts { pub s: u64, pub a: u64, pub b: u64, pub c: u64 }

fn git_text(root: &std::path::Path, index: Option<&std::path::Path>, args: &[&str]) -> Option<String> {
    let mut command = crate::git_guard::command();
    command.arg("-C").arg(root).args(args).env("GIT_TERMINAL_PROMPT", "0").stdin(std::process::Stdio::null());
    if let Some(index) = index {
        command.env("GIT_INDEX_FILE", index);
    }
    let output = command.output().ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Git tree of everything in the worktree that git does not ignore, committed or not. It is built
/// in a temporary copy of the index, so the repository's index and status are left alone.
pub fn worktree_tree(root: &std::path::Path) -> Option<String> {
    let index = root.join(git_text(root, None, &["rev-parse", "--git-path", "index"])?);
    let temporary = std::env::temp_dir().join(format!(
        "claake-grade-{}-{}", std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos())));
    // Seeded with the real index so that unchanged files are not hashed again.
    let _ = std::fs::copy(&index, &temporary);
    let tree = git_text(root, Some(&temporary), &["add", "-A"])
        .and_then(|_| git_text(root, Some(&temporary), &["write-tree"]));
    let _ = std::fs::remove_file(&temporary);
    tree
}

/// Lines added plus removed between the tree taken before a turn and the worktree now. 0 when
/// nothing changed; a change without countable lines (binary, rename) counts as 1.
pub fn changed_lines_since(root: &std::path::Path, before: &str) -> u64 {
    let Some(after) = worktree_tree(root) else { return 0 };
    if after == before { return 0; }
    let Some(stat) = git_text(root, None, &["diff", "--numstat", before, &after]) else { return 0 };
    let lines: u64 = stat.lines().filter_map(|line| {
        let mut columns = line.split('\t');
        let count = |column: Option<&str>| column.and_then(|n| n.parse::<u64>().ok()).unwrap_or(0);
        Some(count(columns.next()) + count(columns.next()))
    }).sum();
    lines.max(1)
}

/// Sets the cost fields of a finished turn. `extra` is the measured cost of its sub-agents.
/// `None` when the turn has no measured usage.
pub fn fill_cost(record: &mut ModelTurn, changed_lines: Option<u64>, extra: CostParts) -> Option<CostParts> {
    record.changed_lines = changed_lines.map(|lines| lines.max(1));
    let parts = CostParts::of(record)?.plus(extra);
    record.cost_units = Some(parts.units());
    Some(parts)
}

impl AppStore {
    /// Costs of the verified turns of a harness and size bucket stored before `before_id`.
    pub fn earlier_verified_costs(&self, harness: &str, bucket: usize, before_id: i64) -> Result<Vec<f64>> {
        let (low, high) = bucket_range(bucket);
        let conn = self.connection()?;
        let mut statement = conn.prepare(
            "select json_extract(record_json, '$.costUnits') from model_turns
             where id < ?1 and json_extract(record_json, '$.harness') = ?2
               and json_extract(record_json, '$.verified') = 1
               and json_extract(record_json, '$.isSubagent') = 0
               and json_extract(record_json, '$.changedLines') between ?3 and ?4
               and json_extract(record_json, '$.costUnits') is not null")?;
        let costs = statement.query_map(params![before_id, harness, low, high], |row| row.get::<_, f64>(0))?;
        Ok(costs.collect::<rusqlite::Result<_>>()?)
    }

    /// Saves the verified record of the stored turn `id`, with its grade once the bucket is calibrated;
    /// `None` when the turn is not gradable.
    /// `parts` is the cost of the turn: the main session plus the sub-agents that were measured.
    pub fn grade_model_turn(&self, id: i64, record: &mut ModelTurn, parts: CostParts) -> Result<Option<TurnGrade>> {
        if !gradable(record) { return Ok(None); }
        let bucket = size_bucket(record.changed_lines.unwrap_or(0));
        let earlier = self.earlier_verified_costs(&record.harness, bucket, id)?;
        let assessment = assess(parts.units(), &earlier);
        if let Assessment::Graded { grade, .. } = assessment {
            record.grade = Some(grade.as_str().into());
        }
        self.save_model_turn(id, record)?;
        Ok(Some(TurnGrade { assessment, weight: parts.heaviest() }))
    }

    /// Replaces the stored record of turn `id`.
    pub fn save_model_turn(&self, id: i64, record: &ModelTurn) -> Result<()> {
        self.connection()?.execute("update model_turns set record_json = ?1 where id = ?2",
            params![serde_json::to_string(record)?, id])?;
        Ok(())
    }

    /// Grade (`None` while calibrating) of each verified turn of a conversation, oldest first.
    /// This is what the Dungeon rebuilds its rooms from.
    pub fn verified_turn_grades(&self, conversation_id: &str) -> Result<Vec<Option<String>>> {
        let conn = self.connection()?;
        let mut statement = conn.prepare(
            "select json_extract(record_json, '$.grade') from model_turns
             where conversation_id = ?1 and rewritten = 0
               and json_extract(record_json, '$.verified') = 1
               and json_extract(record_json, '$.isSubagent') = 0
             order by id")?;
        let grades = statement.query_map(params![conversation_id], |row| row.get::<_, Option<String>>(0))?;
        Ok(grades.collect::<rusqlite::Result<_>>()?)
    }

    /// Cost of the sub-agent turns started since `since_ms` for the given tool calls of the parent turn.
    pub fn subagent_cost_parts(&self, since_ms: i64, tool_call_ids: &[String]) -> Result<CostParts> {
        if tool_call_ids.is_empty() { return Ok(CostParts::default()); }
        let conn = self.connection()?;
        let mut statement = conn.prepare(
            "select conversation_id, record_json from model_turns where started_at_ms >= ?1 and conversation_id like 'subagent:%'")?;
        let rows = statement.query_map(params![since_ms], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
        let mut total = CostParts::default();
        for row in rows {
            let (conversation, json) = row?;
            if !tool_call_ids.iter().any(|id| conversation.ends_with(&format!(":{id}"))) { continue; }
            if let Some(parts) = CostParts::of(&serde_json::from_str::<ModelTurn>(&json)?) { total = total.plus(parts); }
        }
        Ok(total)
    }

    /// Graded turns of a period (UTC epoch milliseconds, `[since, until)`) by grade.
    pub fn grade_counts(&self, since: Option<i64>, until: Option<i64>, harness: Option<&str>) -> Result<GradeCounts> {
        let conn = self.connection()?;
        let mut statement = conn.prepare(
            "select json_extract(record_json, '$.grade'), count(*) from model_turns
             where started_at_ms >= ?1 and (?2 is null or started_at_ms < ?2)
               and (?3 is null or json_extract(record_json, '$.harness') = ?3)
               and json_extract(record_json, '$.grade') is not null group by 1")?;
        let rows = statement.query_map(params![since.unwrap_or(i64::MIN), until, harness],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64)))?;
        let mut counts = GradeCounts::default();
        for row in rows {
            let (grade, n) = row?;
            match grade.as_str() { "S" => counts.s = n, "A" => counts.a = n, "B" => counts.b = n, "C" => counts.c = n, _ => {} }
        }
        Ok(counts)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(harness: &str, lines: u64, output: u64) -> ModelTurn {
        ModelTurn { harness: harness.into(), status: "ok".into(), verified: true, changed_lines: Some(lines),
            output_tokens: Some(output), input_tokens: Some(0), ..Default::default() }
    }

    /// Stores a turn like a finished one: cost filled, then graded.
    fn finish(store: &AppStore, mut record: ModelTurn) -> Option<TurnGrade> {
        let lines = record.changed_lines;
        let parts = fill_cost(&mut record, lines, CostParts::default()).unwrap();
        let id = store.record_model_turn(&record).unwrap();
        store.grade_model_turn(id, &mut record, parts).unwrap()
    }

    fn graded(grade: Option<TurnGrade>) -> Option<Grade> {
        match grade?.assessment { Assessment::Graded { grade, .. } => Some(grade), Assessment::Calibrating { .. } => None }
    }

    #[test]
    fn size_buckets_end_at_20_100_and_400_lines() {
        let buckets: Vec<_> = [1, 20, 21, 100, 101, 400, 401, 5000].into_iter().map(size_bucket).collect();
        assert_eq!(buckets, [0, 0, 1, 1, 2, 2, 3, 3]);
    }

    #[test]
    fn cost_units_weigh_cache_and_output_and_name_the_heaviest_part() {
        let parts = CostParts { input: 100.0, cache_read: 1000.0, cache_creation: 80.0, output: 10.0 };
        assert_eq!(parts.units(), 100.0 + 100.0 + 100.0 + 50.0);
        assert_eq!(CostParts { input: 10.0, output: 100.0, ..Default::default() }.heaviest(), Weight::Output);
        assert_eq!(CostParts { input: 600.0, cache_read: 1000.0, output: 10.0, ..Default::default() }.heaviest(), Weight::CacheMisses);
        assert_eq!(CostParts { input: 5.0, cache_read: 90_000.0, output: 10.0, ..Default::default() }.heaviest(), Weight::LargeContext);
        assert!(CostParts::of(&ModelTurn::default()).is_none());
    }

    #[test]
    fn thresholds_are_half_one_and_two_times_the_median() {
        let earlier = [900.0, 1000.0, 1000.0, 1000.0, 1100.0];
        let grade = |cost| match assess(cost, &earlier) { Assessment::Graded { grade, .. } => grade, other => panic!("{other:?}") };
        assert_eq!([grade(500.0), grade(501.0), grade(1000.0), grade(1001.0), grade(2000.0), grade(2001.0)],
            [Grade::S, Grade::A, Grade::A, Grade::B, Grade::B, Grade::C]);
        assert!(matches!(assess(800.0, &earlier), Assessment::Graded { ratio, .. } if (ratio - 0.8).abs() < 1e-9));
    }

    #[test]
    fn a_bucket_is_calibrating_until_five_earlier_verified_turns() {
        let earlier = [10.0; 4];
        assert_eq!(assess(10.0, &[]), Assessment::Calibrating { turns: 0 });
        assert_eq!(assess(10.0, &earlier), Assessment::Calibrating { turns: 4 });
        assert!(matches!(assess(10.0, &[10.0; 5]), Assessment::Graded { .. }));
    }

    #[test]
    fn only_a_verified_turn_that_changed_files_is_graded() {
        assert!(gradable(&ModelTurn { cost_units: Some(1.0), ..turn("rlm", 3, 1) }));
        let base = ModelTurn { cost_units: Some(1.0), ..turn("rlm", 3, 1) };
        assert!(!gradable(&ModelTurn { verified: false, ..base.clone() }));
        assert!(!gradable(&ModelTurn { changed_lines: None, ..base.clone() }));
        assert!(!gradable(&ModelTurn { changed_lines: Some(0), ..base.clone() }));
        assert!(!gradable(&ModelTurn { cost_units: None, ..base.clone() }));
        assert!(!gradable(&ModelTurn { status: "interrupted".into(), ..base.clone() }));
        assert!(!gradable(&ModelTurn { is_subagent: true, ..base }));
    }

    #[test]
    fn a_conversation_lists_its_verified_turns_with_their_grade() {
        let store = AppStore::in_memory().unwrap();
        let mine = |verified: bool, sub: bool| ModelTurn {
            conversation_id: "c".into(), verified, is_subagent: sub, ..turn("rlm", 3, 1) };
        store.record_model_turn(&mine(true, false)).unwrap();
        // Not listed: red turn, other conversation, sub-agent.
        store.record_model_turn(&mine(false, false)).unwrap();
        store.record_model_turn(&ModelTurn { conversation_id: "other".into(), ..mine(true, false) }).unwrap();
        store.record_model_turn(&mine(true, true)).unwrap();
        let retried = store.record_model_turn(&mine(false, false)).unwrap();
        store.save_model_turn(retried, &ModelTurn { grade: Some("A".into()), ..mine(true, false) }).unwrap();
        assert_eq!(store.verified_turn_grades("c").unwrap(), vec![None, Some("A".to_string())]);
        assert!(store.verified_turn_grades("none").unwrap().is_empty());
        let _ = std::fs::remove_file(store.path());
    }

    #[test]
    fn records_stored_before_the_game_layer_still_load() {
        let old = r#"{"conversationId":"c","provider":"p","model":"m","harness":"classic","isSubagent":false,
            "historyIndex":null,"startedAtMs":1,"durationMs":2,"firstTokenMs":null,"inputTokens":5,"outputTokens":6,
            "promptTokens":5,"reasoningTokens":0,"cacheReadTokens":0,"cacheCreationTokens":0,"responses":1,
            "toolCalls":0,"toolErrors":0,"status":"ok"}"#;
        let turn: ModelTurn = serde_json::from_str(old).unwrap();
        assert!(!turn.verified && turn.changed_lines.is_none() && turn.cost_units.is_none() && turn.grade.is_none());
        let store = AppStore::in_memory().unwrap();
        store.record_model_turn(&turn).unwrap();
        assert_eq!(store.grade_counts(None, None, None).unwrap(), GradeCounts::default());
        assert_eq!(store.measured_model_stats(None, None).unwrap()[0].turns, 1);
        let _ = std::fs::remove_file(store.path());
    }

    #[test]
    fn grades_compare_with_earlier_verified_turns_of_the_same_harness_and_bucket() {
        let store = AppStore::in_memory().unwrap();
        for n in 0..5 {
            assert!(graded(finish(&store, turn("rlm", 10, 100))).is_none(), "turn {n} is still calibrating");
        }
        // Not in the median: other harness, other bucket, not verified, sub-agent.
        finish(&store, turn("classic", 10, 1_000_000));
        finish(&store, turn("rlm", 50, 1_000_000));
        finish(&store, ModelTurn { verified: false, ..turn("rlm", 10, 1_000_000) });
        finish(&store, ModelTurn { is_subagent: true, ..turn("rlm", 10, 1_000_000) });
        assert_eq!(graded(finish(&store, turn("rlm", 10, 40))), Some(Grade::S));
        assert_eq!(graded(finish(&store, turn("rlm", 10, 100))), Some(Grade::A));
        assert_eq!(graded(finish(&store, turn("rlm", 20, 180))), Some(Grade::B));
        assert_eq!(graded(finish(&store, turn("rlm", 1, 5000))), Some(Grade::C));
        // The other buckets and harness are still calibrating, and a calibrating turn counts later.
        assert!(matches!(finish(&store, turn("classic", 10, 5)).unwrap().assessment, Assessment::Calibrating { turns: 1 }));
        assert!(matches!(finish(&store, turn("rlm", 50, 5)).unwrap().assessment, Assessment::Calibrating { turns: 1 }));
        assert!(finish(&store, ModelTurn { verified: false, ..turn("rlm", 10, 1) }).is_none());
        assert_eq!(store.grade_counts(None, None, Some("rlm")).unwrap(), GradeCounts { s: 1, a: 1, b: 1, c: 1 });
        assert_eq!(store.grade_counts(None, None, Some("classic")).unwrap(), GradeCounts::default());
        assert_eq!(store.grade_counts(Some(i64::MAX), None, None).unwrap(), GradeCounts::default());
        let _ = std::fs::remove_file(store.path());
    }

    #[test]
    fn sub_agents_of_the_turn_add_to_its_cost() {
        let store = AppStore::in_memory().unwrap();
        let sub = |conversation: &str, output: u64| ModelTurn { conversation_id: conversation.into(), is_subagent: true,
            output_tokens: Some(output), started_at_ms: 10, ..Default::default() };
        store.record_model_turn(&sub("subagent:a:call-1", 10)).unwrap();
        store.record_model_turn(&sub("subagent:b:call-2", 20)).unwrap();
        store.record_model_turn(&sub("subagent:c:call-3", 40)).unwrap();
        store.record_model_turn(&ModelTurn { started_at_ms: 1, ..sub("subagent:a:call-1", 80) }).unwrap();
        let parts = store.subagent_cost_parts(5, &["call-1".into(), "call-2".into()]).unwrap();
        assert_eq!(parts.output, 30.0);
        assert_eq!(store.subagent_cost_parts(5, &[]).unwrap(), CostParts::default());
        let _ = std::fs::remove_file(store.path());
    }

    #[test]
    fn verify_runs_only_for_a_normal_turn_that_changed_files_in_a_project_with_a_command() {
        assert_eq!(command_to_verify(Some(" cargo check "), true, true), Some("cargo check"));
        assert_eq!(command_to_verify(Some("cargo check"), false, true), None);
        assert_eq!(command_to_verify(Some("cargo check"), true, false), None);
        assert_eq!(command_to_verify(None, true, true), None);
        assert_eq!(command_to_verify(Some("  "), true, true), None);
    }

    #[tokio::test]
    async fn a_failing_verify_command_returns_the_end_of_its_output() {
        let dir = std::env::temp_dir().join(format!("claake-verify-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(run_verify("echo fine", &dir).await, Ok(()));
        let failure = run_verify("echo BROKEN-BUILD; exit 1", &dir).await.unwrap_err();
        assert!(failure.contains("BROKEN-BUILD"), "{failure}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn changed_lines_count_what_a_turn_did_to_the_worktree_even_when_committed() {
        let dir = std::env::temp_dir().join(format!("claake-tree-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let git = |args: &[&str]| {
            let status = std::process::Command::new("git").arg("-C").arg(&dir).args(args).output().unwrap().status;
            assert!(status.success(), "git {args:?}");
        };
        git(&["init", "-q"]);
        std::fs::write(dir.join(".gitignore"), "out/\n").unwrap();
        std::fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        let before = worktree_tree(&dir).unwrap();
        assert_eq!(changed_lines_since(&dir, &before), 0);
        std::fs::create_dir_all(dir.join("out")).unwrap();
        std::fs::write(dir.join("out/ignored.txt"), "x\n".repeat(50)).unwrap();
        assert_eq!(changed_lines_since(&dir, &before), 0);
        std::fs::write(dir.join("a.txt"), "one\n2\nthree\nfour\n").unwrap();
        std::fs::write(dir.join("b.txt"), "new\n").unwrap();
        assert_eq!(changed_lines_since(&dir, &before), 4);
        git(&["add", "-A"]);
        git(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]);
        assert_eq!(changed_lines_since(&dir, &before), 4);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
