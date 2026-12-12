use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context};

use crate::junit::{parse_junit, CaseStatus, Junit};
use crate::policy::{Ecosystem, Policy};
use crate::runner::CommandRunner;

const RUST_CODES: &[&str] = &["E0425", "E0432", "E0433", "E0412", "E0599", "E0609"];
const TS_CODES: &[&str] = &["TS2304", "TS2305", "TS2307", "TS2339", "TS2551"];
const SYNTAX: &[&str] = &["SyntaxError", "IndentationError", "TabError"];
const COMMAND_TIMEOUT: Duration = Duration::from_secs(900);

fn missing_code(eco: Ecosystem) -> &'static [&'static str] {
    match eco {
        Ecosystem::Python => &["ImportError", "ModuleNotFoundError", "AttributeError", "NameError", "NotImplementedError"],
        Ecosystem::Node => &["ReferenceError", "ERR_MODULE_NOT_FOUND", "Cannot find module", "is not a function", "is not defined"],
        Ecosystem::Rust => &["not implemented", "not yet implemented"],
    }
}

/// Dossier temporaire du rapport JUnit, supprimé à la sortie.
pub(crate) struct JunitDir(PathBuf);

impl JunitDir {
    pub(crate) fn new() -> anyhow::Result<Self> {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_nanos();
        let dir = std::env::temp_dir().join(format!("claake-factory-{}-{nanos}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }
    pub(crate) fn path(&self) -> PathBuf {
        self.0.join("junit.xml")
    }
    pub(crate) fn read(&self) -> Option<anyhow::Result<Junit>> {
        let xml = std::fs::read_to_string(self.path()).ok()?;
        Some(parse_junit(&xml))
    }
}

impl Drop for JunitDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn classify(eco: Ecosystem, status: &CaseStatus) -> Result<(), String> {
    let (kind, text) = match status {
        CaseStatus::Pass => return Err("test en succès".into()),
        CaseStatus::Skipped => return Err("test ignoré (skipped)".into()),
        CaseStatus::Failure { kind, text } | CaseStatus::Error { kind, text } => (kind, text),
    };
    let all = format!("{kind} {text}");
    if let Some(s) = SYNTAX.iter().find(|s| all.contains(**s)) {
        return Err(format!("erreur de syntaxe ({s})"));
    }
    if missing_code(eco).iter().any(|m| all.contains(m)) {
        return Ok(());
    }
    let lower = all.to_lowercase();
    if lower.contains("assert") {
        return Ok(());
    }
    let first = text.trim().lines().next().unwrap_or("").chars().take(120).collect::<String>();
    Err(format!("échec qui n'est ni une assertion ni du code manquant : {first}"))
}

fn check_compile(policy: &Policy, output: &str) -> anyhow::Result<()> {
    let accept = &policy.contract.acceptance_paths;
    let mut errors = 0;
    let mut bad = Vec::new();
    for line in output.lines() {
        let line = line.trim();
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            let Some(msg) = v.get("message") else { continue };
            if msg.get("level").and_then(|l| l.as_str()) != Some("error") {
                continue;
            }
            let code = msg.pointer("/code/code").and_then(|c| c.as_str()).unwrap_or("");
            let text = msg.get("message").and_then(|m| m.as_str()).unwrap_or("");
            if code.is_empty() && (text.starts_with("aborting due to") || text.starts_with("could not compile")) {
                continue;
            }
            errors += 1;
            let file = msg
                .get("spans")
                .and_then(|s| s.as_array())
                .and_then(|s| s.iter().find(|s| s["is_primary"] == true).or_else(|| s.first()))
                .and_then(|s| s["file_name"].as_str())
                .unwrap_or("");
            judge(&mut bad, code, file, accept, RUST_CODES, text);
        } else if let Some(i) = line.find("error TS") {
            errors += 1;
            let code: String = line[i + 6..].chars().take_while(|c| c.is_ascii_alphanumeric()).collect();
            let file = line[..i].split(['(', ':']).next().unwrap_or("").trim();
            judge(&mut bad, &code, file, accept, TS_CODES, line);
        }
    }
    if errors == 0 {
        bail!("la compilation échoue sans diagnostic lisible");
    }
    if !bad.is_empty() {
        bail!("erreurs de compilation qui ne disent pas « le code n'existe pas » :\n{}", bad.join("\n"));
    }
    Ok(())
}

fn judge(bad: &mut Vec<String>, code: &str, file: &str, accept: &[String], allowed: &[&str], text: &str) {
    let file = file.trim_start_matches("./");
    if !accept.iter().any(|a| file.starts_with(a.trim_start_matches("./"))) {
        bad.push(format!("{code} hors de acceptance_paths ({file}) : {text}"));
    } else if !allowed.contains(&code) {
        bad.push(format!("{code} non autorisé : {text}"));
    }
}

/// Garde red : renvoie le nombre de cas (0 quand seule la compilation échoue).
pub async fn red(policy: &Policy, root: &Path, runner: &dyn CommandRunner) -> anyhow::Result<usize> {
    let c = &policy.contract;
    if let Some(compile) = &c.compile_cmd {
        let res = runner.run(compile, root, COMMAND_TIMEOUT).await?;
        if res.exit_code != 0 {
            check_compile(policy, &res.output)?;
            return Ok(0);
        }
    }
    let dir = JunitDir::new()?;
    let cmd = c.acceptance_cmd.replace("{junit}", &dir.path().to_string_lossy());
    let res = runner.run(&cmd, root, COMMAND_TIMEOUT).await?;
    if res.exit_code == 0 {
        bail!("garde red : les tests d'acceptation passent déjà");
    }
    let junit = dir
        .read()
        .context("garde red : aucun rapport JUnit produit")?
        .context("garde red : rapport JUnit illisible")?;
    if junit.cases.is_empty() {
        bail!("garde red : aucun cas de test dans le rapport");
    }
    let reasons: Vec<String> = junit
        .cases
        .iter()
        .filter_map(|case| classify(c.ecosystem, &case.status).err().map(|e| format!("{} : {e}", case.name)))
        .collect();
    if !reasons.is_empty() {
        bail!("garde red : les tests ne sont pas rouges pour la bonne raison :\n{}", reasons.join("\n"));
    }
    Ok(junit.cases.len())
}
