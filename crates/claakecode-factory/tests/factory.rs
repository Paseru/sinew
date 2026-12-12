use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use claakecode_factory::*;

const PY: &str = r#"
version = 1
[contract]
ecosystem = "python"
acceptance_paths = ["tests/acceptance"]
acceptance_cmd = "pytest --junitxml={junit}"
frozen = ["pyrightconfig.json"]
[[guard]]
name = "lint"
run = "lint"
timeout = 10
[[guard]]
name = "types"
run = "types"
timeout = 10
[budget]
max_attempts = 4
max_review_rounds = 2
[models]
spec = ""
implement = ""
review = ""
"#;

const RS: &str = r#"
version = 1
[contract]
ecosystem = "rust"
acceptance_paths = ["tests"]
acceptance_cmd = "nextest --junit {junit}"
compile_cmd = "cargo test --no-run"
[budget]
max_attempts = 4
max_review_rounds = 2
[models]
spec = ""
implement = ""
review = ""
"#;

/// Faux exécuteur : répond selon le début de la commande ; écrit le JUnit donné quand la commande en reçoit un.
struct Fake {
    replies: Vec<(&'static str, i32, String, Option<String>)>,
}

#[async_trait::async_trait]
impl CommandRunner for Fake {
    async fn run(&self, cmd: &str, _cwd: &Path, _t: Duration) -> anyhow::Result<CommandResult> {
        let (_, code, out, junit) = self.replies.iter().find(|r| cmd.starts_with(r.0)).expect("commande inattendue");
        if let Some(xml) = junit {
            let path = cmd.split_whitespace().last().unwrap().rsplit('=').next().unwrap();
            std::fs::write(path, xml)?;
        }
        Ok(CommandResult { exit_code: *code, output: out.clone() })
    }
}

fn fake(replies: Vec<(&'static str, i32, &str, Option<&str>)>) -> Fake {
    Fake { replies: replies.into_iter().map(|(a, b, c, d)| (a, b, c.to_string(), d.map(String::from))).collect() }
}

fn junit(cases: &str) -> String {
    format!("<?xml version=\"1.0\"?><testsuites><testsuite>{cases}</testsuite></testsuites>")
}

fn git(root: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(root)
        .args(["-c", "user.email=a@b.c", "-c", "user.name=t"])
        .args(args)
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn repo(policy: &str) -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    git(&root, &["init", "-q"]);
    std::fs::create_dir_all(root.join(".claake")).unwrap();
    std::fs::create_dir_all(root.join("tests/acceptance")).unwrap();
    std::fs::write(root.join(".claake/factory.toml"), policy).unwrap();
    std::fs::write(root.join("tests/acceptance/test_a.py"), "def test_a(): pass\n").unwrap();
    std::fs::write(root.join("pyproject.toml"), "[project]\nname='x'\n").unwrap();
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-qm", "gel"]);
    (dir, root)
}

fn head(root: &Path) -> String {
    git(root, &["rev-parse", "HEAD"])
}

#[test]
fn policy_rules() {
    assert!(Policy::parse(PY).is_ok());
    let p = Policy::parse(PY).unwrap();
    assert_eq!(p.budget.max_attempts, 4);
    assert!(p.contract.setup.is_none());
    for (from, to) in [
        ("version = 1", "version = 2"),
        ("ecosystem = \"python\"", "ecosystem = \"cobol\""),
        ("timeout = 10\n[[guard]]\nname = \"types\"", "timeout = 901\n[[guard]]\nname = \"types\""),
        ("name = \"types\"", "name = \"lint\""),
        ("[budget]", "extra = 1\n[budget]"),
    ] {
        assert!(Policy::parse(&PY.replacen(from, to, 1)).is_err(), "{to}");
    }
    assert!(Policy::parse(&PY.replace("ecosystem = \"python\"\n", "")).is_err());
    assert!(Policy::parse(&RS.replace("compile_cmd = \"cargo test --no-run\"\n", "")).is_err());
    assert!(Policy::parse(&PY.replace("run = \"lint\"\n", "")).is_err());
}

#[test]
fn junit_parses_pytest_and_node() {
    let j = parse_junit(&junit(
        r#"<testcase classname="t" name="a"><failure message="assert 1 == 2">trace</failure></testcase>
           <testcase classname="t" name="b"/>
           <testcase name="c"><skipped message="x"/></testcase>
           <testcase name="d"><error message="collection failure">ModuleNotFoundError: x</error></testcase>"#,
    ))
    .unwrap();
    assert_eq!(j.cases.len(), 4);
    assert!(matches!(&j.cases[0].status, CaseStatus::Failure { text, .. } if text.contains("assert 1 == 2")));
    assert_eq!(j.cases[1].status, CaseStatus::Pass);
    assert_eq!(j.cases[2].status, CaseStatus::Skipped);
    assert!(matches!(&j.cases[3].status, CaseStatus::Error { text, .. } if text.contains("ModuleNotFoundError")));
    let node = parse_junit(&junit(
        r#"<testcase name="n"><failure type="testCodeFailure" message="boom"><![CDATA[AssertionError [ERR_ASSERTION]]]></failure></testcase>"#,
    ))
    .unwrap();
    assert!(matches!(&node.cases[0].status, CaseStatus::Failure { kind, text } if kind == "testCodeFailure" && text.contains("AssertionError")));
}

#[tokio::test]
async fn red_python() {
    let (_d, root) = repo(PY);
    let policy = Policy::parse(PY).unwrap();
    let good = junit(
        r#"<testcase name="a"><failure message="assert 0 == 1">t</failure></testcase>
           <testcase name="b"><error message="collection failure">ModuleNotFoundError: No module named 'app'</error></testcase>"#,
    );
    let r = fake(vec![("pytest", 1, "", Some(&good))]);
    assert_eq!(red(&policy, &root, &r).await.unwrap(), 2);

    for bad in [
        r#"<testcase name="a"/>"#,
        r#"<testcase name="a"><skipped message="s"/></testcase>"#,
        r#"<testcase name="a"><error message="collection failure">SyntaxError: invalid</error></testcase>"#,
        r#"<testcase name="a"><error message="ZeroDivisionError: x">t</error></testcase>"#,
        "",
    ] {
        let r = fake(vec![("pytest", 1, "", Some(&junit(bad)))]);
        assert!(red(&policy, &root, &r).await.is_err(), "{bad}");
    }
    let r = fake(vec![("pytest", 0, "", Some(&junit(r#"<testcase name="a"/>"#)))]);
    assert!(red(&policy, &root, &r).await.is_err());
    let r = fake(vec![("pytest", 2, "crash", None)]);
    assert!(red(&policy, &root, &r).await.is_err());
}

fn cargo_err(code: &str, file: &str) -> String {
    format!(
        r#"{{"reason":"compiler-message","message":{{"level":"error","message":"m","code":{{"code":"{code}"}},"spans":[{{"file_name":"{file}","is_primary":true}}]}}}}
{{"reason":"compiler-message","message":{{"level":"error","message":"aborting due to 1 previous error","code":null,"spans":[]}}}}"#
    )
}

#[tokio::test]
async fn red_rust_compile_diagnostics() {
    let (_d, root) = repo(PY);
    let policy = Policy::parse(RS).unwrap();
    let r = fake(vec![("cargo", 101, &cargo_err("E0425", "tests/a.rs"), None)]);
    assert_eq!(red(&policy, &root, &r).await.unwrap(), 0);
    let r = fake(vec![("cargo", 101, &cargo_err("E0308", "tests/a.rs"), None)]);
    assert!(red(&policy, &root, &r).await.is_err());
    let r = fake(vec![("cargo", 101, &cargo_err("E0425", "src/lib.rs"), None)]);
    assert!(red(&policy, &root, &r).await.is_err());
    let r = fake(vec![("cargo", 101, "pas du json", None)]);
    assert!(red(&policy, &root, &r).await.is_err());
    // La compilation passe : on lit alors le JUnit.
    let ok = junit(r#"<testcase name="a"><failure message="assertion `left == right` failed">t</failure></testcase>"#);
    let r = fake(vec![("cargo", 0, "", None), ("nextest", 1, "", Some(&ok))]);
    assert_eq!(red(&policy, &root, &r).await.unwrap(), 1);
}

#[test]
fn freeze_detects_oracle_changes() {
    let (_d, root) = repo(PY);
    let policy = Policy::parse(PY).unwrap();
    let frozen = freeze(&policy, &root, &head(&root), 1).unwrap();
    assert!(frozen.files.contains_key("tests/acceptance/test_a.py"));
    assert!(frozen.files.contains_key(".claake/factory.toml"));
    assert!(!frozen.files.contains_key("pyproject.toml"));
    assert!(frozen.watched.contains_key("pyproject.toml"));
    assert_eq!(freeze(&policy, &root, &head(&root), 1).unwrap(), frozen);
    assert_eq!(watched_diff(&policy, &root, &frozen).unwrap(), "");
    std::fs::write(root.join("pyproject.toml"), "[project]\nname='y'\n").unwrap();
    assert!(watched_diff(&policy, &root, &frozen).unwrap().contains("pyproject.toml"));
    assert_eq!(freeze(&policy, &root, &head(&root), 1).unwrap().files, frozen.files);
}

const GREEN: &str = r#"<testcase name="a"/>"#;

#[tokio::test]
async fn verify_contract_and_guards() {
    let (_d, root) = repo(PY);
    let policy = Policy::parse(PY).unwrap();
    let frozen = freeze(&policy, &root, &head(&root), 1).unwrap();
    let green = junit(GREEN);
    let run = fake(vec![("pytest", 0, "ok", Some(&green)), ("lint", 0, "", None), ("types", 0, "", None)]);
    let v = verify(&policy, &root, Some(&frozen), &run, false).await.unwrap();
    assert!(v.ok, "{:?}", v.results);
    assert_eq!(v.results.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(), ["policy", "contract", "acceptance", "lint", "types"]);

    // Un conftest.py créé après le gel fait échouer `contract`, et on s'arrête là.
    std::fs::write(root.join("tests/acceptance/conftest.py"), "").unwrap();
    let v = verify(&policy, &root, Some(&frozen), &run, false).await.unwrap();
    assert!(!v.ok);
    assert_eq!(v.results.last().unwrap().name, "contract");
    let v = verify(&policy, &root, Some(&frozen), &run, true).await.unwrap();
    assert_eq!(v.results.len(), 5);
    std::fs::remove_file(root.join("tests/acceptance/conftest.py")).unwrap();

    // Un test d'acceptation modifié (même en commit) échoue.
    std::fs::write(root.join("tests/acceptance/test_a.py"), "def test_a(): assert True\n").unwrap();
    git(&root, &["commit", "-qam", "triche"]);
    let v = verify(&policy, &root, Some(&frozen), &run, false).await.unwrap();
    assert!(!v.ok && v.results.last().unwrap().name == "contract");
}

#[tokio::test]
async fn verify_acceptance_and_guard_failures() {
    let (_d, root) = repo(PY);
    let policy = Policy::parse(PY).unwrap();
    let frozen = freeze(&policy, &root, &head(&root), 1).unwrap();
    for (xml, label) in [
        (junit(r#"<testcase name="a"><skipped message="s"/></testcase>"#), "skipped"),
        (junit(r#"<testcase name="a"/><testcase name="b"/>"#), "nombre"),
        (junit(r#"<testcase name="a"><failure message="x"/></testcase>"#), "échec"),
    ] {
        let run = fake(vec![("pytest", 0, "", Some(&xml)), ("lint", 0, "", None), ("types", 0, "", None)]);
        let v = verify(&policy, &root, Some(&frozen), &run, false).await.unwrap();
        assert!(!v.ok, "{label}");
        assert_eq!(v.results.last().unwrap().name, "acceptance", "{label}");
    }
    // Sans gel (CI) : seules les gardes ; la première rouge arrête, --all continue.
    let run = fake(vec![("lint", 1, "oups", None), ("types", 0, "", None)]);
    let v = verify(&policy, &root, None, &run, false).await.unwrap();
    assert!(!v.ok);
    assert_eq!(v.results.len(), 2);
    assert!(v.results[1].summary.contains("oups"));
    let v = verify(&policy, &root, None, &run, true).await.unwrap();
    assert_eq!(v.results.len(), 3);
}

#[tokio::test]
async fn shell_runner_runs_and_times_out() {
    let dir = tempfile::tempdir().unwrap();
    let r = ShellRunner.run("echo hi; echo err >&2; exit 3", dir.path(), Duration::from_secs(5)).await.unwrap();
    assert_eq!(r.exit_code, 3);
    assert!(r.output.contains("hi") && r.output.contains("err"));
    let r = ShellRunner.run("sleep 5", dir.path(), Duration::from_millis(100)).await.unwrap();
    assert_eq!(r.exit_code, 124);
}

#[test]
fn sha256_known_value() {
    assert_eq!(sha256(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
}
