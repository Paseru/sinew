use std::path::PathBuf;
use std::process::ExitCode;

use claakecode_factory::{verify, Policy, ShellRunner};

const USAGE: &str = "usage : claake-factory verify [--policy FICHIER] [--all] [--json] | policy-check [--policy FICHIER]";

struct Args {
    command: String,
    policy: PathBuf,
    all: bool,
    json: bool,
}

fn parse_args() -> Result<Args, String> {
    let mut it = std::env::args().skip(1);
    let command = it.next().ok_or(USAGE)?;
    if command != "verify" && command != "policy-check" {
        return Err(USAGE.into());
    }
    let mut args = Args { command, policy: PathBuf::from(".claake/factory.toml"), all: false, json: false };
    while let Some(a) = it.next() {
        match a.as_str() {
            "--policy" => args.policy = it.next().ok_or("--policy demande un fichier")?.into(),
            "--all" => args.all = true,
            "--json" => args.json = true,
            _ => return Err(format!("argument inconnu : {a}\n{USAGE}")),
        }
    }
    Ok(args)
}

#[tokio::main]
async fn main() -> ExitCode {
    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    let policy = match std::fs::read_to_string(&args.policy)
        .map_err(anyhow::Error::from)
        .and_then(|t| Policy::parse(&t))
    {
        Ok(p) => p,
        Err(e) => {
            eprintln!("{}: {e:#}", args.policy.display());
            return ExitCode::from(2);
        }
    };
    if args.command == "policy-check" {
        println!("politique valide");
        return ExitCode::SUCCESS;
    }
    // La racine du dépôt est le dossier qui contient `.claake/`.
    let root = args
        .policy
        .canonicalize()
        .ok()
        .and_then(|p| p.parent().and_then(|d| d.parent()).map(|r| r.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."));
    match verify(&policy, &root, None, &ShellRunner, args.all).await {
        Ok(v) => {
            if args.json {
                println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
            } else {
                for r in &v.results {
                    println!("{} {}", if r.ok { "ok  " } else { "FAIL" }, r.name);
                    if !r.ok {
                        println!("{}", r.summary);
                    }
                }
            }
            ExitCode::from(if v.ok { 0 } else { 1 })
        }
        Err(e) => {
            eprintln!("{e:#}");
            ExitCode::from(2)
        }
    }
}
