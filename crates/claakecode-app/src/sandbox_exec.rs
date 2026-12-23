//! `claakecode sandbox-exec --home H --data D [--writable DIR]... -- program args...`
//!
//! Runs a program under the same sandbox as the agent's `bash` tool and replaces this process
//! with it, so the pid is kept. Prime puts it in front of every Python kernel it starts (see
//! `prime::sidecar_env`): the kernel and the commands it spawns cannot read credentials and can
//! only write to their workspace. The kernel's own `$HOME` is Prime's private root, so the real
//! home and data directories come from the arguments.

use crate::{sandbox, store::AppStore};
use anyhow::{bail, Context, Result};
use std::path::{Path, PathBuf};

pub const SUBCOMMAND: &str = "sandbox-exec";

#[derive(Debug, PartialEq)]
pub struct ExecArgs {
    pub home: PathBuf,
    pub data: PathBuf,
    pub writable: Vec<PathBuf>,
    pub command: Vec<String>,
}

/// Arguments after the subcommand name.
pub fn parse(args: &[String]) -> Result<ExecArgs> {
    let (mut home, mut data, mut writable) = (None, None, Vec::new());
    let mut iter = args.iter();
    while let Some(flag) = iter.next() {
        let mut dir = |name: &str| -> Result<PathBuf> {
            let value = iter
                .next()
                .with_context(|| format!("{name} needs a directory"))?;
            let path = PathBuf::from(value);
            if !path.is_absolute() {
                bail!("{name} must be an absolute path, got `{value}`");
            }
            Ok(path)
        };
        match flag.as_str() {
            "--home" => home = Some(dir("--home")?),
            "--data" => data = Some(dir("--data")?),
            "--writable" => writable.push(dir("--writable")?),
            "--" => {
                let command: Vec<String> = iter.cloned().collect();
                if command.is_empty() {
                    bail!("no program after `--`");
                }
                return Ok(ExecArgs {
                    home: home.context("--home is required")?,
                    data: data.context("--data is required")?,
                    writable,
                    command,
                });
            }
            other => bail!("unknown argument `{other}`"),
        }
    }
    bail!("missing `--` before the program")
}

/// Program and arguments to exec for `args` in `workspace`. The sandbox setting is read from the
/// store in `--data` on every call, so the toggle applies to the next kernel.
pub fn plan(args: &ExecArgs, workspace: &Path) -> Result<(String, Vec<String>)> {
    let (program, rest) = args.command.split_first().context("no program")?;
    if !AppStore::sandbox_enabled_in(&args.data) {
        return Ok((program.clone(), rest.to_vec()));
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let scope = sandbox::Scope {
            home: Some(args.home.clone()),
            data: Some(args.data.clone()),
            writable: args.writable.clone(),
            kernel: true,
            confined: None,
        };
        if sandbox::covers_home(workspace, &scope) {
            eprintln!(
                "claakecode {SUBCOMMAND}: workspace {} covers your home folder, so it is not writable (only the extra writable folders and temp are)",
                workspace.display()
            );
        }
        #[cfg(target_os = "macos")]
        {
            if !Path::new(sandbox::SANDBOX_EXEC).is_file() {
                bail!("{} is missing", sandbox::SANDBOX_EXEC);
            }
            let mut wrapped = vec![
                "-p".to_string(),
                sandbox::profile_in(workspace, &scope),
                program.clone(),
            ];
            wrapped.extend(rest.iter().cloned());
            Ok((sandbox::SANDBOX_EXEC.to_string(), wrapped))
        }
        #[cfg(target_os = "linux")]
        {
            let bwrap = sandbox::bwrap_path()
                .context("`bwrap` is missing or refused by this system: install or allow bubblewrap, or turn the sandbox off")?;
            Ok((
                bwrap,
                sandbox::bwrap_args_in(workspace, &scope, program, rest),
            ))
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = workspace;
        Ok((program.clone(), rest.to_vec()))
    }
}

/// Entry point of the subcommand: never returns. Exits non-zero, with a message, when the
/// arguments are bad or the sandbox cannot be set up: a kernel never starts unsandboxed by accident.
pub fn run(args: &[String]) -> ! {
    let fail = |error: anyhow::Error| -> ! {
        eprintln!("claakecode {SUBCOMMAND}: {error:#}");
        std::process::exit(2)
    };
    let parsed = parse(args).unwrap_or_else(|error| fail(error));
    let workspace = std::env::current_dir()
        .context("cannot read the current directory")
        .unwrap_or_else(|error| fail(error));
    let (program, rest) = plan(&parsed, &workspace).unwrap_or_else(|error| fail(error));
    let mut command = std::process::Command::new(&program);
    command.args(&rest);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let error = command.exec();
        fail(anyhow::anyhow!("cannot run {program}: {error}"))
    }
    #[cfg(not(unix))]
    match command.status() {
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(error) => fail(anyhow::anyhow!("cannot run {program}: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|part| part.to_string()).collect()
    }

    #[test]
    fn parses_home_data_writable_and_the_command() {
        let args = parse(&strings(&[
            "--home",
            "/h",
            "--data",
            "/d",
            "--writable",
            "/a",
            "--writable",
            "/b",
            "--",
            "py",
            "-m",
            "x",
        ]))
        .unwrap();
        assert_eq!(args.home, PathBuf::from("/h"));
        assert_eq!(args.data, PathBuf::from("/d"));
        assert_eq!(
            args.writable,
            vec![PathBuf::from("/a"), PathBuf::from("/b")]
        );
        assert_eq!(args.command, strings(&["py", "-m", "x"]));
    }

    #[test]
    fn rejects_bad_arguments() {
        for bad in [
            vec!["--data", "/d", "--", "py"],
            vec!["--home", "/h", "--", "py"],
            vec!["--home", "/h", "--data", "/d"],
            vec!["--home", "/h", "--data", "/d", "--"],
            vec!["--home", "relative", "--data", "/d", "--", "py"],
            vec!["--home", "/h", "--data", "/d", "--oops", "--", "py"],
            vec!["--home"],
        ] {
            assert!(parse(&strings(&bad)).is_err(), "{bad:?} was accepted");
        }
    }

    #[test]
    fn a_disabled_setting_execs_the_program_directly() {
        let data =
            std::env::temp_dir().join(format!("claakecode-exec-data-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&data).unwrap();
        let store = AppStore::in_memory().unwrap();
        store.set_sandbox_enabled(false).unwrap();
        std::fs::copy(store.path(), data.join("desktop-state.sqlite3")).unwrap();
        let args = ExecArgs {
            home: "/h".into(),
            data: data.clone(),
            writable: vec![],
            command: strings(&["/bin/sh", "-c", "true"]),
        };
        let (program, rest) = plan(&args, Path::new("/tmp")).unwrap();
        assert_eq!(
            (program.as_str(), rest),
            ("/bin/sh", strings(&["-c", "true"]))
        );
        std::fs::remove_dir_all(&data).unwrap();
    }

    /// A workspace that is the home folder itself: only the extra writable folders are open.
    /// Uses the real home, because temp folders are always writable.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_workspace_covering_home_is_not_writable() {
        let home = std::fs::canonicalize(std::env::var("HOME").unwrap()).unwrap();
        let base = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("claakecode-exec-cover-{}", uuid::Uuid::new_v4()));
        let data = base.join("data");
        std::fs::create_dir_all(data.join("prime")).unwrap();
        let run = |script: &str| {
            let args = ExecArgs {
                home: home.clone(),
                data: data.clone(),
                writable: vec![data.join("prime")],
                command: strings(&["/bin/sh", "-c", script]),
            };
            let (program, rest) = plan(&args, &home).unwrap();
            std::process::Command::new(program)
                .args(rest)
                .current_dir(&home)
                .output()
                .unwrap()
                .status
                .success()
        };
        if run("true") {
            let probe = home.join(format!("claakecode-cover-{}", uuid::Uuid::new_v4()));
            let blocked = !run(&format!("echo x > '{}'", probe.display()));
            let _ = std::fs::remove_file(&probe);
            assert!(blocked, "the home folder is writable");
            assert!(run(&format!(
                "echo x > '{}'",
                data.join("prime/ok.txt").display()
            )));
        }
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// Runs the wrapper's plan for real on `/bin/sh -c`. Skipped where `sandbox-exec` is not allowed.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_planned_command_hides_credentials_and_limits_writes() {
        let base = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("claakecode-exec-{}", uuid::Uuid::new_v4()));
        let (home, data, workspace) = (base.join("home"), base.join("data"), base.join("work"));
        let prime = data.join("prime");
        for dir in [home.join(".ssh"), prime.join("agent"), workspace.clone()] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(home.join(".ssh/id_ed25519"), "secret").unwrap();
        std::fs::write(prime.join("agent/auth.json"), "{}").unwrap();
        let run = |script: &str| {
            let args = ExecArgs {
                home: home.clone(),
                data: data.clone(),
                writable: vec![prime.clone()],
                command: strings(&["/bin/sh", "-c", script]),
            };
            let (program, rest) = plan(&args, &workspace).unwrap();
            std::process::Command::new(program)
                .args(rest)
                .current_dir(&workspace)
                .output()
                .unwrap()
                .status
                .success()
        };
        if run("true") {
            let outside = std::path::PathBuf::from(std::env::var("HOME").unwrap())
                .join(format!("claakecode-exec-{}", uuid::Uuid::new_v4()));
            assert!(!run(&format!(
                "cat '{}'",
                home.join(".ssh/id_ed25519").display()
            )));
            assert!(run("echo x > inside.txt") && workspace.join("inside.txt").exists());
            assert!(run(&format!(
                "echo x > '{}'",
                prime.join("note.txt").display()
            )));
            assert!(!run(&format!(
                "echo x > '{}'",
                prime.join("agent/auth.json").display()
            )));
            assert!(!run(&format!(
                "cat '{}'",
                prime.join("agent/auth.json").display()
            )));
            std::fs::create_dir_all(prime.join("agent/harness")).unwrap();
            for name in ["settings.json", "models.json"] {
                std::fs::write(prime.join("agent").join(name), "{}").unwrap();
            }
            for name in ["settings.json", "models.json"] {
                assert!(
                    !run(&format!(
                        "echo x > '{}'",
                        prime.join("agent").join(name).display()
                    )),
                    "{name} is writable"
                );
                assert!(!run(&format!(
                    "rm -f '{}'",
                    prime.join("agent").join(name).display()
                )));
            }
            assert!(run(&format!(
                "echo x > '{}'",
                prime.join("agent/harness/memory.json").display()
            )));
            assert!(!run(&format!("echo x > '{}'", outside.display())));
            assert!(!outside.exists());
            let _ = std::fs::remove_file(&outside);
        }
        std::fs::remove_dir_all(&base).unwrap();
    }
}
