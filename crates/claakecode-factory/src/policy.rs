use anyhow::{bail, Context};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Ecosystem {
    Python,
    Node,
    Rust,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Contract {
    pub ecosystem: Ecosystem,
    pub acceptance_paths: Vec<String>,
    pub acceptance_cmd: String,
    #[serde(default)]
    pub compile_cmd: Option<String>,
    #[serde(default)]
    pub frozen: Vec<String>,
    #[serde(default)]
    pub watched: Vec<String>,
    #[serde(default)]
    pub setup: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Guard {
    pub name: String,
    pub run: String,
    pub timeout: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Budget {
    pub max_attempts: u32,
    pub max_review_rounds: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Models {
    pub spec: String,
    pub implement: String,
    pub review: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub version: u32,
    pub contract: Contract,
    #[serde(rename = "guard", default)]
    pub guards: Vec<Guard>,
    pub budget: Budget,
    pub models: Models,
}

impl Policy {
    pub fn parse(text: &str) -> anyhow::Result<Self> {
        let policy: Policy = toml::from_str(text).context("politique invalide")?;
        policy.validate()?;
        Ok(policy)
    }

    pub fn validate(&self) -> anyhow::Result<()> {
        if self.version != 1 {
            bail!("politique : version {} non prise en charge (attendu 1)", self.version);
        }
        let c = &self.contract;
        if c.acceptance_paths.is_empty() {
            bail!("politique : contract.acceptance_paths est vide");
        }
        if c.acceptance_cmd.trim().is_empty() {
            bail!("politique : contract.acceptance_cmd est vide");
        }
        if c.ecosystem == Ecosystem::Rust && c.compile_cmd.is_none() {
            bail!("politique : contract.compile_cmd est obligatoire en rust");
        }
        let mut seen = std::collections::HashSet::new();
        for g in &self.guards {
            if g.name.trim().is_empty() || g.run.trim().is_empty() {
                bail!("politique : la garde « {} » a un nom ou un run vide", g.name);
            }
            if !(1..=900).contains(&g.timeout) {
                bail!("politique : timeout de la garde « {} » hors de 1 à 900 s", g.name);
            }
            if !seen.insert(g.name.as_str()) {
                bail!("politique : nom de garde en double « {} »", g.name);
            }
        }
        Ok(())
    }
}
