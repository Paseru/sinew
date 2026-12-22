//! Agent tool `plan_request`, offered in Taff spaces only: a reminder or a regular request, kept with the automations.

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use chrono::{Local, NaiveDate, TimeZone};
use claakecode_core::ToolDescriptor;
use claakecode_taff::automations::{plan, Draft, Repeat, Schedule};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::tool_names;
use crate::tool_run::ToolRunResult;

#[derive(Deserialize)]
struct PlanInput {
    title: String,
    request: String,
    repeat: String,
    date: Option<NaiveDate>,
    #[serde(default)]
    days: Vec<u8>,
    day: Option<u8>,
    time: String,
}

pub fn descriptor() -> ToolDescriptor {
    ToolDescriptor {
        name: tool_names::PLAN_REQUEST.into(),
        description: "Plan a request that you will carry out by yourself later, once or regularly: a reminder, a weekly \
summary. It runs while the app is open. The user sees it, changes it and stops it in the page \"Automatisations\" \
(\"Automations\" in English)."
            .into(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "title": { "type": "string", "description": "A few words, in the user's language." },
                "request": { "type": "string", "description": "What you will have to do, complete on its own: you will not see this conversation." },
                "repeat": { "type": "string", "enum": ["once", "daily", "weekly", "monthly"] },
                "date": { "type": "string", "description": "For once: YYYY-MM-DD." },
                "days": { "type": "array", "items": { "type": "integer", "minimum": 1, "maximum": 7 }, "description": "For weekly: 1 is Monday, 7 is Sunday." },
                "day": { "type": "integer", "minimum": 1, "maximum": 31, "description": "For monthly." },
                "time": { "type": "string", "description": "Local time, HH:MM." }
            },
            "required": ["title", "request", "repeat", "time"],
            "additionalProperties": false
        }),
    }
}

pub fn run(workspace: &Path, input: Value) -> ToolRunResult {
    match plan_request(workspace, input) {
        Ok(text) => ToolRunResult::ok(text, Vec::new()),
        Err(err) => ToolRunResult::err(format!("{err:#}. It is {} now.", Local::now().format("%Y-%m-%d %H:%M")), Vec::new()),
    }
}

fn plan_request(workspace: &Path, input: Value) -> Result<String> {
    let input: PlanInput = serde_json::from_value(input)?;
    let schedule = schedule(&input)?;
    let home = crate::sensitive::real_home().context("home folder not found")?;
    let now_ms = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as u64;
    let draft = Draft { title: input.title, request: input.request, space_path: workspace.to_path_buf(), schedule };
    let planned = plan(&claakecode_taff::spaces::root_in(&home), draft, now_ms, &Local)?;
    let next = planned.next_run(&Local).and_then(|ms| Local.timestamp_millis_opt(ms as i64).single());
    let next = next.map(|at| at.format("%A %Y-%m-%d at %H:%M").to_string()).unwrap_or_default();
    Ok(format!("Planned: \"{}\". First time: {next}.", planned.title))
}

fn schedule(input: &PlanInput) -> Result<Schedule> {
    let (hour, minute) = input.time.split_once(':').context("`time` must be HH:MM")?;
    let repeat = match input.repeat.as_str() {
        "once" => Repeat::Once { date: input.date.context("`date` is missing")? },
        "daily" => Repeat::Daily,
        "weekly" => Repeat::Weekly { days: input.days.clone() },
        "monthly" => Repeat::Monthly { day: input.day.context("`day` is missing")? },
        other => bail!("unknown repeat: {other}"),
    };
    Ok(Schedule {
        repeat,
        hour: hour.parse().context("`time` must be HH:MM")?,
        minute: minute.parse().context("`time` must be HH:MM")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_words_of_the_agent_become_a_schedule() {
        let read = |value: Value| schedule(&serde_json::from_value(value).unwrap());
        let base = |repeat: &str, time: &str| json!({ "title": "t", "request": "r", "repeat": repeat, "time": time });
        assert_eq!(read(base("daily", "08:05")).unwrap(), Schedule { repeat: Repeat::Daily, hour: 8, minute: 5 });
        let mut once = base("once", "17:30");
        assert!(read(once.clone()).is_err());
        once["date"] = json!("2027-01-04");
        let date = NaiveDate::from_ymd_opt(2027, 1, 4).unwrap();
        assert_eq!(read(once).unwrap().repeat, Repeat::Once { date });
        assert!(read(base("daily", "8h")).is_err() && read(base("yearly", "08:00")).is_err());
    }
}
