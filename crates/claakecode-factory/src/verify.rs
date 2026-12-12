use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::junit::CaseStatus;
use crate::oracle::{changed_oracle, git_changed_names, FrozenContract};
use crate::policy::Policy;
use crate::red::JunitDir;
use crate::runner::CommandRunner;

const TAIL_LINES: usize = 4000;

#[derive(Debug, Clone, Serialize)]
pub struct GuardResult {
    pub name: String,
    pub ok: bool,
    pub duration_ms: u64,
    pub exit_code: i32,
    pub summary: String,
    pub log_path: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Verdict {
    pub ok: bool,
    pub results: Vec<GuardResult>,
}

fn tail(output: &str) -> String {
    let lines: Vec<&str> = output.lines().collect();
    lines[lines.len().saturating_sub(TAIL_LINES)..].join("\n")
}

fn result(name: &str, started: Instant, exit_code: i32, ok: bool, summary: String, log: Option<PathBuf>) -> GuardResult {
    GuardResult {
        name: name.to_string(),
        ok,
        duration_ms: started.elapsed().as_millis() as u64,
        exit_code,
        summary,
        log_path: log,
    }
}

fn write_log(dir: &Path, name: &str, output: &str) -> Option<PathBuf> {
    let path = dir.join(format!("{name}.log"));
    std::fs::write(&path, output).ok().map(|_| path)
}

fn contract_guard(policy: &Policy, root: &Path, frozen: &FrozenContract) -> anyhow::Result<GuardResult> {
    let started = Instant::now();
    let mut problems: Vec<String> = changed_oracle(policy, root, frozen)?
        .into_iter()
        .map(|p| format!("empreinte modifiée : {p}"))
        .collect();
    let git = git_changed_names(root, &frozen.commit)?;
    problems.extend(
        git.into_iter().filter(|f| frozen.files.contains_key(f)).map(|f| format!("modifié depuis le gel : {f}")),
    );
    problems.sort();
    problems.dedup();
    let ok = problems.is_empty();
    Ok(result("contract", started, i32::from(!ok), ok, problems.join("\n"), None))
}

async fn acceptance_guard(
    policy: &Policy,
    root: &Path,
    frozen: &FrozenContract,
    runner: &dyn CommandRunner,
    logs: &Path,
) -> anyhow::Result<GuardResult> {
    let started = Instant::now();
    let dir = JunitDir::new()?;
    let cmd = policy.contract.acceptance_cmd.replace("{junit}", &dir.path().to_string_lossy());
    let res = runner.run(&cmd, root, Duration::from_secs(900)).await?;
    let log = write_log(logs, "acceptance", &res.output);
    let mut problems = Vec::new();
    if res.exit_code != 0 {
        problems.push(format!("acceptance_cmd a rendu le code {}", res.exit_code));
    }
    match dir.read() {
        None => problems.push("aucun rapport JUnit produit".to_string()),
        Some(Err(e)) => problems.push(format!("rapport JUnit illisible : {e}")),
        Some(Ok(j)) => {
            let n = j.cases.len();
            if n == 0 || (frozen.cases > 0 && n != frozen.cases) {
                problems.push(format!("{n} cas de test, {} au gel", frozen.cases));
            }
            for case in &j.cases {
                match &case.status {
                    CaseStatus::Pass => {}
                    CaseStatus::Skipped => problems.push(format!("{} : ignoré (skipped)", case.name)),
                    _ => problems.push(format!("{} : en échec", case.name)),
                }
            }
        }
    }
    let ok = problems.is_empty();
    let summary = if ok { tail(&res.output) } else { format!("{}\n{}", problems.join("\n"), tail(&res.output)) };
    Ok(result("acceptance", started, res.exit_code, ok, summary, log))
}

pub async fn verify(
    policy: &Policy,
    root: &Path,
    frozen: Option<&FrozenContract>,
    runner: &dyn CommandRunner,
    all: bool,
) -> anyhow::Result<Verdict> {
    let logs = std::env::temp_dir().join(format!(
        "claake-factory-logs-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_nanos()
    ));
    std::fs::create_dir_all(&logs)?;
    let mut results = Vec::new();

    let started = Instant::now();
    let policy_check = policy.validate();
    let ok = policy_check.is_ok();
    let summary = policy_check.err().map(|e| e.to_string()).unwrap_or_default();
    results.push(result("policy", started, i32::from(!ok), ok, summary, None));

    if let Some(frozen) = frozen {
        if results.iter().all(|r| r.ok) || all {
            results.push(contract_guard(policy, root, frozen)?);
        }
        if results.iter().all(|r| r.ok) || all {
            results.push(acceptance_guard(policy, root, frozen, runner, &logs).await?);
        }
    }
    for g in &policy.guards {
        if !all && results.iter().any(|r| !r.ok) {
            break;
        }
        let started = Instant::now();
        let res = runner.run(&g.run, root, Duration::from_secs(g.timeout)).await?;
        let log = write_log(&logs, &g.name, &res.output);
        results.push(result(&g.name, started, res.exit_code, res.exit_code == 0, tail(&res.output), log));
    }
    Ok(Verdict { ok: results.iter().all(|r| r.ok), results })
}
