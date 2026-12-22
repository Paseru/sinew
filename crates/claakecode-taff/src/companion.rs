//! Claaky, the assistant that follows the user: one conversation that never ends, a summary in the morning, and a
//! look at the connected applications every few hours. It speaks only when something matters.
//!
//! A look is a short conversation of its own, thrown away afterwards: the long conversation is not read again, so a
//! look costs little. Only what deserves the user's attention is added to the long conversation.
//!
//! Everything here is pure; the runner is `src-tauri/src/taff/companion.rs`. State: `<root>/.claaky.json`.

use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use anyhow::{bail, Context, Result};
use chrono::{DateTime, TimeZone, Timelike};
use serde::{Deserialize, Serialize};

const FILE: &str = ".claaky.json";
const HOUR_MS: u64 = 3_600_000;
/// Looks happen between these hours, local time.
const DAY: std::ops::Range<u32> = 8 * 60..20 * 60;
/// A computer switched on late still gets the morning summary, up to this many minutes after its time.
const MORNING_LASTS: u32 = 5 * 60;
const RETRY_MS: u64 = 10 * 60_000;
const MAX_TRIES: u32 = 3;
const TOLD_KEPT: usize = 6;
const TOLD_CHARS: usize = 300;

/// Added to the everyday instructions in the conversation of Claaky.
pub const PROMPT: &str = "\
This conversation is the one the user keeps with you: it never ends, and you also write in it by yourself, for the \
morning summary and when something matters. You are their assistant for everything: use the connected applications \
(calendar, mail, tasks) to answer with facts. Propose the next step, and do it once the user agrees. When they ask \
for something later or regularly, use `plan_request`. Their habits, the people around them and their priorities go in \
`AGENTS.md` under `## À retenir`, when they tell you to remember or say something that lasts.";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// Time of the morning summary, in minutes after midnight. `None`: no summary.
    pub morning: Option<u32>,
    /// Hours between two looks at the applications. 0: never.
    pub every_hours: u8,
    /// What matters to the user, in their own words.
    pub follow: String,
    #[serde(default)]
    pub english: bool,
}

/// Something Claaky says by itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Said {
    pub label: String,
    pub text: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Companion {
    pub settings: Settings,
    /// The conversation that never ends.
    pub conversation: Option<String>,
    /// Something new was said since the user last opened it.
    pub unread: bool,
    /// Said, and not written in the conversation yet: the end of a running turn would erase it.
    #[serde(default)]
    pub to_write: Vec<Said>,
    pub last_look_ms: Option<u64>,
    #[serde(default)]
    morning_day: String,
    #[serde(default)]
    wait_until_ms: u64,
    #[serde(default)]
    failures: u32,
    /// What was said lately, so that it is not said twice.
    #[serde(default)]
    told: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Look {
    Morning,
    Check,
}

impl Companion {
    pub fn load(root: &Path) -> Result<Companion> {
        match fs::read_to_string(root.join(FILE)) {
            Ok(text) => serde_json::from_str(&text).context("the file of Claaky is damaged"),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(Companion::default()),
            Err(err) => Err(err).context("unable to read the file of Claaky"),
        }
    }

    pub fn save(&self, root: &Path) -> Result<()> {
        let tmp = root.join(format!("{FILE}.tmp"));
        fs::write(&tmp, serde_json::to_vec_pretty(self)?).context("unable to save")?;
        fs::rename(&tmp, root.join(FILE)).context("unable to save")
    }

    /// New settings. The next look is counted from now.
    pub fn set(&mut self, settings: Settings, now_ms: u64) -> Result<()> {
        if settings.morning.is_some_and(|minutes| minutes >= 24 * 60)
            || !(settings.every_hours == 0 || (2..=12).contains(&settings.every_hours))
        {
            bail!("these settings are not valid");
        }
        self.settings = settings;
        self.last_look_ms = Some(now_ms);
        self.failures = 0;
        self.wait_until_ms = 0;
        Ok(())
    }

    pub fn due<Tz: TimeZone>(&self, now_ms: u64, tz: &Tz) -> Option<Look> {
        if now_ms < self.wait_until_ms {
            return None;
        }
        let now = local(now_ms, tz)?;
        let minutes = now.hour() * 60 + now.minute();
        if let Some(at) = self.settings.morning {
            if (at..at + MORNING_LASTS).contains(&minutes) && self.morning_day != day(&now) {
                return Some(Look::Morning);
            }
        }
        let every = u64::from(self.settings.every_hours) * HOUR_MS;
        let rested = now_ms.saturating_sub(self.last_look_ms.unwrap_or(0)) >= every;
        (every > 0 && rested && DAY.contains(&minutes)).then_some(Look::Check)
    }

    /// Records a look. `answer` is `None` when Claaky could not answer. Returns what to tell the user.
    pub fn looked<Tz: TimeZone>(
        &mut self,
        look: Look,
        now_ms: u64,
        tz: &Tz,
        answer: Option<&str>,
    ) -> Option<String> {
        if answer.is_none() {
            self.failures += 1;
            // No connection when the computer wakes up, for example. After a few tries, the next look will do.
            if self.failures < MAX_TRIES {
                self.wait_until_ms = now_ms + RETRY_MS;
                return None;
            }
        }
        self.failures = 0;
        self.wait_until_ms = 0;
        self.last_look_ms = Some(now_ms);
        if look == Look::Morning {
            self.morning_day = local(now_ms, tz).map(|now| day(&now)).unwrap_or_default();
        }
        let text = answer?.trim();
        if text.is_empty() || (look == Look::Check && is_nothing(text)) {
            return None;
        }
        self.told.insert(0, text.chars().take(TOLD_CHARS).collect());
        self.told.truncate(TOLD_KEPT);
        Some(text.to_string())
    }

    /// Hands over what waits, once. When `append` fails, nothing is lost.
    pub fn write(&mut self, append: impl FnOnce(&[Said]) -> Result<()>) -> Result<()> {
        append(&self.to_write)?;
        self.to_write.clear();
        self.unread = true;
        Ok(())
    }

    /// For a reminder whose request could not be done: the user must hear about it anyway.
    pub fn not_done(&self, title: &str) -> String {
        if self.settings.english {
            format!("It is time: {title}. I could not do the rest. Tell me if you want me to try again.")
        } else {
            format!("C'est l'heure : {title}. Je n'ai pas réussi à faire la suite. Dis-moi si tu veux que je réessaie.")
        }
    }

    /// What Claaky is asked for a look, in the language of the user.
    pub fn request<Tz: TimeZone>(&self, look: Look, now_ms: u64, tz: &Tz) -> String {
        let french = !self.settings.english;
        let clock = |ms: Option<u64>| {
            let at = ms.and_then(|ms| local(ms, tz))?;
            Some(format!("{} {:02}:{:02}", day(&at), at.hour(), at.minute()))
        };
        let follow = match (self.settings.follow.trim(), french) {
            ("", _) => String::new(),
            (follow, true) => format!("\nCe qui compte pour moi : {follow}"),
            (follow, false) => format!("\nWhat matters to me: {follow}"),
        };
        let now = clock(Some(now_ms)).unwrap_or_default();
        if look == Look::Morning {
            return if french {
                format!(
                    "Prépare mon point du matin. Nous sommes le {now}. Regarde les applications connectées (agenda, \
e-mails, tâches) sans rien modifier. En moins de dix lignes, sans introduction : ce qui est prévu aujourd'hui ; ce qui \
attend une réponse ou une action de ma part ; une chose à préparer, si elle compte. Si aucune application n'est \
connectée, dis-le en une phrase et propose d'en connecter une dans « Applications ».{follow}"
                )
            } else {
                format!(
                    "Prepare my morning summary. It is {now}. Look at the connected applications (calendar, mail, \
tasks) without changing anything. In less than ten lines, without introduction: what is planned today; what waits for \
an answer or an action from me; one thing to prepare, if it matters. If no application is connected, say so in one \
sentence and suggest connecting one in \"Applications\".{follow}"
                )
            };
        }
        let since = clock(self.last_look_ms).unwrap_or_default();
        let told: String = self
            .told
            .iter()
            .map(|text| format!("\n- {}", text.replace('\n', " ")))
            .collect();
        if french {
            let told = if told.is_empty() {
                told
            } else {
                format!("\nDéjà signalé, à ne pas répéter :{told}")
            };
            format!(
                "Regarde ce qui est arrivé depuis le {since} dans les applications connectées (e-mails, agenda, tâches), \
sans rien modifier. Nous sommes le {now}. Ne me dérange que si cela compte : quelqu'un attend une réponse aujourd'hui, \
un rendez-vous change ou en chevauche un autre, une échéance approche, ou un sujet qui compte pour moi avance. Si rien \
ne le mérite, réponds seulement RIEN. Sinon, trois phrases au plus : ce qui se passe, et ce que tu proposes.{follow}{told}"
            )
        } else {
            let told = if told.is_empty() {
                told
            } else {
                format!("\nAlready told, do not repeat:{told}")
            };
            format!(
                "Look at what happened since {since} in the connected applications (mail, calendar, tasks), without \
changing anything. It is {now}. Only disturb me if it matters: someone waits for an answer today, an appointment \
changes or overlaps another one, a deadline is close, or a topic that matters to me moves. If nothing deserves it, \
answer only NOTHING. Otherwise three sentences at most: what happens, and what you suggest.{follow}{told}"
            )
        }
    }
}

fn local<Tz: TimeZone>(ms: u64, tz: &Tz) -> Option<DateTime<Tz>> {
    tz.timestamp_millis_opt(i64::try_from(ms).ok()?).single()
}

fn day<Tz: TimeZone>(at: &DateTime<Tz>) -> String {
    at.date_naive().to_string()
}

fn is_nothing(text: &str) -> bool {
    let word = text
        .trim_matches(|c: char| !c.is_alphanumeric())
        .to_lowercase();
    word == "rien" || word == "nothing"
}

#[cfg(test)]
mod tests {
    use chrono::Utc;

    use super::*;

    fn at(day: u32, hour: u32, minute: u32) -> u64 {
        Utc.with_ymd_and_hms(2026, 12, day, hour, minute, 0)
            .unwrap()
            .timestamp_millis() as u64
    }

    fn companion(morning: Option<u32>, every_hours: u8) -> Companion {
        let mut companion = Companion::default();
        let settings = Settings {
            morning,
            every_hours,
            follow: "la sortie de juin".into(),
            english: false,
        };
        companion.set(settings, at(22, 7, 0)).unwrap();
        companion
    }

    #[test]
    fn nothing_happens_until_the_user_asks_for_it() {
        assert_eq!(Companion::default().due(at(22, 9, 0), &Utc), None);
        for wrong in [
            Settings {
                every_hours: 1,
                ..Default::default()
            },
            Settings {
                morning: Some(1440),
                ..Default::default()
            },
        ] {
            assert!(Companion::default().set(wrong, 0).is_err());
        }
    }

    #[test]
    fn the_morning_summary_comes_once_a_day_even_a_little_late() {
        let mut claaky = companion(Some(8 * 60), 0);
        assert_eq!(claaky.due(at(22, 7, 59), &Utc), None);
        assert_eq!(claaky.due(at(22, 10, 30), &Utc), Some(Look::Morning));
        assert_eq!(claaky.due(at(22, 13, 0), &Utc), None);
        let said = claaky.looked(
            Look::Morning,
            at(22, 10, 30),
            &Utc,
            Some("Deux rendez-vous."),
        );
        assert_eq!(said.as_deref(), Some("Deux rendez-vous."));
        // Nothing is new for the user until it is written in the conversation.
        assert!(!claaky.unread);
        assert_eq!(claaky.due(at(22, 10, 31), &Utc), None);
        assert_eq!(claaky.due(at(23, 8, 0), &Utc), Some(Look::Morning));
    }

    #[test]
    fn looks_are_spaced_stay_in_the_day_and_are_silent_when_nothing_matters() {
        let mut claaky = companion(None, 4);
        assert_eq!(claaky.due(at(22, 10, 59), &Utc), None);
        assert_eq!(claaky.due(at(22, 11, 0), &Utc), Some(Look::Check));
        assert_eq!(
            claaky.looked(Look::Check, at(22, 11, 0), &Utc, Some("**RIEN.**")),
            None
        );
        assert!(!claaky.unread);
        assert_eq!(claaky.due(at(22, 14, 0), &Utc), None);
        assert!(claaky
            .looked(
                Look::Check,
                at(22, 15, 0),
                &Utc,
                Some("Rien ne va : Paul attend.")
            )
            .is_some());
        assert_eq!(claaky.due(at(22, 20, 0), &Utc), None);
        assert_eq!(claaky.due(at(23, 8, 0), &Utc), Some(Look::Check));
        let request = claaky.request(Look::Check, at(23, 8, 0), &Utc);
        assert!(
            request.contains("depuis le 2026-12-22 15:00") && request.contains("la sortie de juin")
        );
        assert!(request.contains("à ne pas répéter") && request.contains("Paul attend"));
    }

    #[test]
    fn what_claaky_says_waits_until_it_is_written() {
        let root = std::env::temp_dir().join(format!("claaky-says-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let mut claaky = companion(None, 0);
        claaky.to_write.push(Said { label: "Rappel".into(), text: "Appelle Paul.".into() });
        assert!(claaky.write(|_| bail!("busy")).is_err());
        claaky.save(&root).unwrap();

        // The application was closed in the meantime.
        let mut claaky = Companion::load(&root).unwrap();
        assert!(!claaky.unread);
        let mut written = Vec::new();
        for _ in 0..2 {
            claaky
                .write(|said| {
                    written.extend(said.iter().map(|said| said.text.clone()));
                    Ok(())
                })
                .unwrap();
        }
        assert_eq!(written, ["Appelle Paul."]);
        assert!(claaky.unread);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_failed_look_is_tried_again_then_left_for_the_next_time() {
        let mut claaky = companion(Some(8 * 60), 0);
        for minute in [0, 10] {
            assert_eq!(claaky.due(at(22, 8, minute), &Utc), Some(Look::Morning));
            claaky.looked(Look::Morning, at(22, 8, minute), &Utc, None);
            assert_eq!(claaky.due(at(22, 8, minute + 5), &Utc), None);
        }
        claaky.looked(Look::Morning, at(22, 8, 20), &Utc, None);
        assert_eq!(claaky.due(at(22, 9, 0), &Utc), None);
        assert_eq!(claaky.due(at(23, 8, 0), &Utc), Some(Look::Morning));
    }
}
