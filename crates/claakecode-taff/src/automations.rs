//! Automations: requests that Claaky does by itself at a chosen time, while the app is open.
//!
//! Everything here is pure: the clock and the time zone are parameters, so the schedule, the catch-up
//! and the limits are tested without waiting. The runner that starts the conversations lives in the app.
//!
//! ```text
//! <root>/.automatisations.json   the automations and today's run count, written atomically
//! ```
//! An automation never runs twice to catch up: after a run, or after a run was skipped, the next
//! one is computed from that moment, so a closed or sleeping app leads to at most one run at start.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{bail, Context, Result};
use chrono::{Datelike, Duration, NaiveDate, TimeZone};
use serde::{Deserialize, Serialize};

use crate::files;
use crate::spaces;

pub const FILE: &str = ".automatisations.json";
/// Runs per day over all automations, to protect the subscription of the user.
pub const DAILY_LIMIT: u32 = 10;
/// Failures in a row after which an automation turns itself off.
pub const MAX_FAILURES: u32 = 3;
const MAX_TITLE_CHARS: usize = 80;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Repeat {
    /// Only on this day; the automation is removed afterwards.
    Once {
        date: NaiveDate,
    },
    Daily,
    /// Days of the week, 1 = Monday … 7 = Sunday.
    Weekly {
        days: Vec<u8>,
    },
    /// Day of the month. In a shorter month the run happens on the last day.
    Monthly {
        day: u8,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    pub repeat: Repeat,
    /// Local time of the user.
    pub hour: u8,
    pub minute: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunResult {
    Done,
    Failed,
    /// The run was skipped because the daily limit was reached.
    Missed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OffReason {
    /// Too many failures in a row.
    Failures,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    pub id: String,
    pub title: String,
    pub request: String,
    pub space_path: PathBuf,
    pub schedule: Schedule,
    pub enabled: bool,
    /// Runs are computed from this moment: creation, last edit, last switch on, or last run.
    pub armed_at_ms: u64,
    pub last_run_ms: Option<u64>,
    pub last_result: Option<RunResult>,
    pub last_conversation: Option<String>,
    pub failures_in_a_row: u32,
    pub off_reason: Option<OffReason>,
    /// A run is going. Still true at launch: the app closed in the middle of it.
    #[serde(default)]
    pub running: bool,
}

impl Automation {
    /// Made for one day, like a reminder.
    pub fn is_reminder(&self) -> bool {
        matches!(self.schedule.repeat, Repeat::Once { .. })
    }
}

/// What the user fills in the form.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub title: String,
    pub request: String,
    pub space_path: PathBuf,
    pub schedule: Schedule,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct DayCount {
    day: String,
    runs: u32,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Store {
    pub automations: Vec<Automation>,
    today: DayCount,
}

/// Changes of the file, one at a time: the screen, the runner and the agent all write it.
static CHANGES: Mutex<()> = Mutex::new(());

/// Loads the file, applies `edit` and saves it. Nothing is saved when `edit` fails.
pub fn change<T>(root: &Path, edit: impl FnOnce(&mut Store) -> Result<T>) -> Result<T> {
    let _guard = CHANGES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut store = Store::load(root)?;
    let value = edit(&mut store)?;
    store.save(root)?;
    Ok(value)
}

/// Adds an automation. Fails when its moment is already past.
pub fn plan<Tz: TimeZone>(root: &Path, draft: Draft, now_ms: u64, tz: &Tz) -> Result<Automation> {
    change(root, |store| {
        let added = store.add(root, draft, now_ms)?.clone();
        added.next_run(tz).context("this moment is already past")?;
        Ok(added)
    })
}

impl Schedule {
    fn validate(&self) -> Result<()> {
        let day_ok = match &self.repeat {
            Repeat::Daily | Repeat::Once { .. } => true,
            Repeat::Weekly { days } => {
                !days.is_empty() && days.iter().all(|day| (1..=7).contains(day))
            }
            Repeat::Monthly { day } => (1..=31).contains(day),
        };
        if !day_ok || self.hour > 23 || self.minute > 59 {
            bail!("the schedule is not valid");
        }
        Ok(())
    }

    fn matches(&self, date: NaiveDate) -> bool {
        match &self.repeat {
            Repeat::Once { date: day } => date == *day,
            Repeat::Daily => true,
            Repeat::Weekly { days } => days.contains(&(date.weekday().number_from_monday() as u8)),
            Repeat::Monthly { day } => date.day() == u32::from(*day).min(days_in_month(date)),
        }
    }
}

fn days_in_month(date: NaiveDate) -> u32 {
    let (year, month) = if date.month() == 12 {
        (date.year() + 1, 1)
    } else {
        (date.year(), date.month() + 1)
    };
    NaiveDate::from_ymd_opt(year, month, 1)
        .and_then(|first| first.pred_opt())
        .map_or(28, |last| last.day())
}

/// First run strictly after `after_ms`. A time skipped by the clock going forward happens an hour
/// later; a time that happens twice when the clock goes back counts once, the first time.
pub fn next_run<Tz: TimeZone>(schedule: &Schedule, after_ms: u64, tz: &Tz) -> Option<u64> {
    let after = tz
        .timestamp_millis_opt(i64::try_from(after_ms).ok()?)
        .single()?;
    let first_day = match schedule.repeat {
        Repeat::Once { date } => date.max(after.date_naive()),
        _ => after.date_naive(),
    };
    (0..=32).find_map(|offset| {
        let date = first_day + Duration::days(offset);
        if !schedule.matches(date) {
            return None;
        }
        let naive = date.and_hms_opt(schedule.hour.into(), schedule.minute.into(), 0)?;
        let at = tz.from_local_datetime(&naive).earliest().or_else(|| {
            tz.from_local_datetime(&(naive + Duration::hours(1)))
                .earliest()
        })?;
        let at = u64::try_from(at.timestamp_millis()).ok()?;
        (at > after_ms).then_some(at)
    })
}

fn day_key<Tz: TimeZone>(now_ms: u64, tz: &Tz) -> String {
    let now = i64::try_from(now_ms)
        .ok()
        .and_then(|ms| tz.timestamp_millis_opt(ms).single());
    now.map_or_else(String::new, |now| now.date_naive().to_string())
}

impl Automation {
    /// Next scheduled run, or `None` while the automation is off.
    pub fn next_run<Tz: TimeZone>(&self, tz: &Tz) -> Option<u64> {
        self.enabled
            .then(|| next_run(&self.schedule, self.armed_at_ms, tz))
            .flatten()
    }
}

impl Store {
    pub fn load(root: &Path) -> Result<Store> {
        match fs::read_to_string(root.join(FILE)) {
            Ok(text) => serde_json::from_str(&text).context("the automations file is damaged"),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(Store::default()),
            Err(err) => Err(err).context("unable to read the automations"),
        }
    }

    pub fn save(&self, root: &Path) -> Result<()> {
        fs::create_dir_all(root).context("unable to create the Claake folder")?;
        files::save(&root.join(FILE), serde_json::to_string_pretty(self)?)
            .context("unable to save the automations")
    }

    pub fn find(&self, id: &str) -> Option<&Automation> {
        self.automations
            .iter()
            .find(|automation| automation.id == id)
    }

    fn find_mut(&mut self, id: &str) -> Result<&mut Automation> {
        self.automations
            .iter_mut()
            .find(|automation| automation.id == id)
            .context("automation not found")
    }

    pub fn add(&mut self, root: &Path, draft: Draft, now_ms: u64) -> Result<&Automation> {
        let draft = clean(root, draft)?;
        self.automations.push(Automation {
            id: uuid::Uuid::new_v4().to_string(),
            title: draft.title,
            request: draft.request,
            space_path: draft.space_path,
            schedule: draft.schedule,
            enabled: true,
            armed_at_ms: now_ms,
            last_run_ms: None,
            last_result: None,
            last_conversation: None,
            failures_in_a_row: 0,
            off_reason: None,
            running: false,
        });
        Ok(self.automations.last().expect("just pushed"))
    }

    /// An edit starts the schedule again from now: no catch-up for the old one.
    pub fn edit(&mut self, root: &Path, id: &str, draft: Draft, now_ms: u64) -> Result<()> {
        let draft = clean(root, draft)?;
        let automation = self.find_mut(id)?;
        automation.title = draft.title;
        automation.request = draft.request;
        automation.space_path = draft.space_path;
        automation.schedule = draft.schedule;
        automation.armed_at_ms = now_ms;
        Ok(())
    }

    pub fn remove(&mut self, id: &str) {
        self.automations.retain(|automation| automation.id != id);
    }

    /// Switching on forgets the failures and starts the schedule again from now.
    pub fn set_enabled(&mut self, id: &str, enabled: bool, now_ms: u64) -> Result<()> {
        let automation = self.find_mut(id)?;
        automation.enabled = enabled;
        if enabled {
            automation.armed_at_ms = now_ms;
            automation.failures_in_a_row = 0;
            automation.off_reason = None;
        }
        Ok(())
    }

    /// The automation to run now, if any: the one whose time passed first. However many times
    /// it passed while the app was closed, it comes up once.
    pub fn due<Tz: TimeZone>(&self, now_ms: u64, tz: &Tz) -> Option<&Automation> {
        self.automations
            .iter()
            .filter_map(|automation| {
                Some((
                    automation.next_run(tz).filter(|at| *at <= now_ms)?,
                    automation,
                ))
            })
            .min_by_key(|(at, _)| *at)
            .map(|(_, automation)| automation)
    }

    pub fn limit_reached<Tz: TimeZone>(&self, now_ms: u64, tz: &Tz) -> bool {
        self.today.day == day_key(now_ms, tz) && self.today.runs >= DAILY_LIMIT
    }

    /// Counts a run for today. The caller checked `limit_reached` first.
    pub fn start<Tz: TimeZone>(&mut self, id: &str, now_ms: u64, tz: &Tz) -> Result<()> {
        let day = day_key(now_ms, tz);
        let automation = self.find_mut(id)?;
        automation.armed_at_ms = now_ms;
        automation.last_run_ms = Some(now_ms);
        automation.running = true;
        if self.today.day != day {
            self.today = DayCount { day, runs: 0 };
        }
        self.today.runs += 1;
        Ok(())
    }

    /// A scheduled run that the daily limit refused.
    pub fn skip(&mut self, id: &str, now_ms: u64) -> Result<()> {
        let automation = self.find_mut(id)?;
        automation.armed_at_ms = now_ms;
        automation.last_run_ms = Some(now_ms);
        automation.last_result = Some(RunResult::Missed);
        automation.last_conversation = None;
        Ok(())
    }

    /// A request made for one day leaves the list once it is done. Tried before its day, it stays.
    pub fn finish<Tz: TimeZone>(
        &mut self,
        id: &str,
        done: bool,
        conversation: Option<String>,
        tz: &Tz,
    ) -> Result<()> {
        let automation = self.find_mut(id)?;
        automation.running = false;
        if done
            && automation.is_reminder()
            && next_run(&automation.schedule, automation.armed_at_ms, tz).is_none()
        {
            self.remove(id);
            return Ok(());
        }
        automation.last_conversation = conversation;
        if done {
            automation.last_result = Some(RunResult::Done);
            automation.failures_in_a_row = 0;
            return Ok(());
        }
        automation.last_result = Some(RunResult::Failed);
        automation.failures_in_a_row += 1;
        if automation.failures_in_a_row >= MAX_FAILURES {
            automation.enabled = false;
            automation.off_reason = Some(OffReason::Failures);
        }
        Ok(())
    }

    /// To call at launch: runs that the closing of the app cut short. This is not counted as a failure. The
    /// reminders whose time passed are returned and leave the list: the user must hear about them.
    pub fn cut_short<Tz: TimeZone>(&mut self, tz: &Tz) -> Vec<Automation> {
        for automation in self
            .automations
            .iter_mut()
            .filter(|automation| automation.running)
        {
            automation.last_result = Some(RunResult::Failed);
            automation.last_conversation = None;
        }
        let lost = |automation: &Automation| {
            automation.running
                && automation.is_reminder()
                && next_run(&automation.schedule, automation.armed_at_ms, tz).is_none()
        };
        let reminders = self
            .automations
            .iter()
            .filter(|automation| lost(automation))
            .cloned()
            .collect();
        self.automations.retain(|automation| !lost(automation));
        for automation in &mut self.automations {
            automation.running = false;
        }
        reminders
    }
}

/// Trims the texts and keeps only a path that is a space of Taff, in its canonical form.
fn clean(root: &Path, draft: Draft) -> Result<Draft> {
    let title = draft.title.split_whitespace().collect::<Vec<_>>().join(" ");
    let request = draft.request.trim().to_string();
    if title.is_empty() || request.is_empty() {
        bail!("the automation needs a title and a request");
    }
    draft.schedule.validate()?;
    if !spaces::is_space(root, &draft.space_path) {
        bail!("the project does not exist");
    }
    Ok(Draft {
        title: title.chars().take(MAX_TITLE_CHARS).collect(),
        request,
        space_path: draft
            .space_path
            .canonicalize()
            .context("the project does not exist")?,
        schedule: draft.schedule,
    })
}

#[cfg(test)]
mod tests {
    use chrono::{FixedOffset, LocalResult, NaiveDateTime, Utc};

    use super::*;

    /// Paris: UTC+1, and UTC+2 from the last Sunday of March to the last Sunday of October, at 01:00 UTC.
    #[derive(Clone, Copy, Debug)]
    struct Paris;

    fn last_sunday(year: i32, month: u32) -> NaiveDate {
        let mut day = days_in_month(NaiveDate::from_ymd_opt(year, month, 1).unwrap());
        loop {
            let date = NaiveDate::from_ymd_opt(year, month, day).unwrap();
            if date.weekday() == chrono::Weekday::Sun {
                return date;
            }
            day -= 1;
        }
    }

    impl Paris {
        fn at_utc(utc: &NaiveDateTime) -> FixedOffset {
            let year = utc.year();
            let start = last_sunday(year, 3).and_hms_opt(1, 0, 0).unwrap();
            let end = last_sunday(year, 10).and_hms_opt(1, 0, 0).unwrap();
            FixedOffset::east_opt(if *utc >= start && *utc < end {
                7200
            } else {
                3600
            })
            .unwrap()
        }
    }

    impl TimeZone for Paris {
        type Offset = FixedOffset;
        fn from_offset(_: &FixedOffset) -> Self {
            Paris
        }
        fn offset_from_local_date(&self, date: &NaiveDate) -> LocalResult<FixedOffset> {
            self.offset_from_local_datetime(&date.and_hms_opt(12, 0, 0).unwrap())
        }
        fn offset_from_local_datetime(&self, local: &NaiveDateTime) -> LocalResult<FixedOffset> {
            let winter = FixedOffset::east_opt(3600).unwrap();
            let summer = FixedOffset::east_opt(7200).unwrap();
            let is_winter = Paris::at_utc(&(*local - Duration::hours(1))) == winter;
            let is_summer = Paris::at_utc(&(*local - Duration::hours(2))) == summer;
            match (is_winter, is_summer) {
                (true, true) => LocalResult::Ambiguous(summer, winter),
                (true, false) => LocalResult::Single(winter),
                (false, true) => LocalResult::Single(summer),
                (false, false) => LocalResult::None,
            }
        }
        fn offset_from_utc_date(&self, date: &NaiveDate) -> FixedOffset {
            Paris::at_utc(&date.and_hms_opt(12, 0, 0).unwrap())
        }
        fn offset_from_utc_datetime(&self, utc: &NaiveDateTime) -> FixedOffset {
            Paris::at_utc(utc)
        }
    }

    fn utc(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> u64 {
        Utc.with_ymd_and_hms(year, month, day, hour, minute, 0)
            .unwrap()
            .timestamp_millis() as u64
    }

    fn schedule(repeat: Repeat, hour: u8, minute: u8) -> Schedule {
        Schedule {
            repeat,
            hour,
            minute,
        }
    }

    #[test]
    fn spring_clock_change_keeps_the_local_time() {
        let eight = schedule(Repeat::Daily, 8, 0);
        // Saturday 08:00 is UTC+1, Sunday 08:00 is UTC+2.
        assert_eq!(
            next_run(&eight, utc(2026, 3, 28, 7, 0), &Paris),
            Some(utc(2026, 3, 29, 6, 0))
        );
        // 02:30 does not exist on that Sunday: the run happens an hour later.
        let night = schedule(Repeat::Daily, 2, 30);
        assert_eq!(
            next_run(&night, utc(2026, 3, 28, 12, 0), &Paris),
            Some(utc(2026, 3, 29, 1, 30))
        );
    }

    #[test]
    fn autumn_clock_change_runs_once() {
        let night = schedule(Repeat::Daily, 2, 30);
        let first = next_run(&night, utc(2026, 10, 24, 12, 0), &Paris).unwrap();
        assert_eq!(first, utc(2026, 10, 25, 0, 30));
        // The second 02:30 of that Sunday (01:30 UTC) is not a run.
        assert_eq!(
            next_run(&night, first, &Paris),
            Some(utc(2026, 10, 26, 1, 30))
        );
    }

    #[test]
    fn monthly_runs_on_the_last_day_of_short_months() {
        let monthly = schedule(Repeat::Monthly { day: 31 }, 8, 0);
        let january = next_run(&monthly, utc(2026, 1, 15, 0, 0), &Utc).unwrap();
        assert_eq!(january, utc(2026, 1, 31, 8, 0));
        let february = next_run(&monthly, january, &Utc).unwrap();
        assert_eq!(february, utc(2026, 2, 28, 8, 0));
        assert_eq!(
            next_run(&monthly, february, &Utc),
            Some(utc(2026, 3, 31, 8, 0))
        );
    }

    #[test]
    fn a_reminder_happens_once_then_leaves_the_list() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let space_path = spaces::free_space(root).unwrap();
        let draft = |month, day| Draft {
            title: "Appeler Paul".into(),
            request: "Rappelle-moi d'appeler Paul.".into(),
            space_path: space_path.clone(),
            schedule: schedule(
                Repeat::Once {
                    date: NaiveDate::from_ymd_opt(2027, month, day).unwrap(),
                },
                10,
                0,
            ),
        };
        let now = utc(2027, 1, 10, 10, 0);
        // Further than a month away; and already past, by a minute or by a day.
        let far = plan(root, draft(6, 3), now, &Utc).unwrap();
        assert_eq!(far.next_run(&Utc), Some(utc(2027, 6, 3, 10, 0)));
        assert!(
            plan(root, draft(1, 10), now, &Utc).is_err()
                && plan(root, draft(1, 9), now, &Utc).is_err()
        );
        assert_eq!(Store::load(root).unwrap().automations.len(), 1);

        let then = utc(2027, 6, 3, 10, 1);
        change(root, |store| {
            assert_eq!(
                store.due(then, &Utc).map(|due| due.id.clone()),
                Some(far.id.clone())
            );
            store.start(&far.id, then, &Utc)?;
            assert!(store.due(then + 1000, &Utc).is_none());
            store.finish(&far.id, true, None, &Utc)
        })
        .unwrap();
        assert!(Store::load(root).unwrap().automations.is_empty());
    }

    #[test]
    fn a_reminder_tried_before_its_day_still_comes() {
        let (dir, free) = space_root();
        let once = schedule(
            Repeat::Once {
                date: NaiveDate::from_ymd_opt(2027, 6, 3).unwrap(),
            },
            10,
            0,
        );
        let now = utc(2027, 1, 10, 10, 0);
        let mut store = Store::default();
        let id = store
            .add(
                dir.path(),
                Draft {
                    schedule: once,
                    ..draft(&free)
                },
                now,
            )
            .unwrap()
            .id
            .clone();
        store.start(&id, now + 60_000, &Utc).unwrap();
        store.finish(&id, true, None, &Utc).unwrap();
        assert_eq!(
            store.find(&id).unwrap().next_run(&Utc),
            Some(utc(2027, 6, 3, 10, 0))
        );
    }

    #[test]
    fn a_run_cut_short_by_a_closed_app_is_not_forgotten() {
        let (dir, free) = space_root();
        let once = schedule(
            Repeat::Once {
                date: NaiveDate::from_ymd_opt(2027, 6, 3).unwrap(),
            },
            10,
            0,
        );
        let (now, then) = (utc(2027, 6, 1, 10, 0), utc(2027, 6, 3, 10, 0));
        change(dir.path(), |store| {
            let daily = store.add(dir.path(), draft(&free), now)?.id.clone();
            let reminder = store
                .add(
                    dir.path(),
                    Draft {
                        schedule: once,
                        ..draft(&free)
                    },
                    now,
                )?
                .id
                .clone();
            store.start(&daily, then, &Utc)?;
            store.start(&reminder, then, &Utc)
        })
        .unwrap();

        // The app starts again: the reminder is given back once, the other one goes on.
        let mut store = Store::load(dir.path()).unwrap();
        let lost = store.cut_short(&Utc);
        assert!(lost.len() == 1 && lost[0].is_reminder());
        assert!(store.cut_short(&Utc).is_empty());
        let [daily] = &store.automations[..] else {
            panic!("only the daily one stays")
        };
        assert_eq!(
            (daily.last_result, daily.failures_in_a_row, daily.running),
            (Some(RunResult::Failed), 0, false)
        );
        assert!(daily.next_run(&Utc).is_some());
    }

    #[test]
    fn weekly_runs_on_the_chosen_days_only() {
        // 2026-12-22 is a Tuesday.
        let weekly = schedule(Repeat::Weekly { days: vec![1, 5] }, 8, 0);
        assert_eq!(
            next_run(&weekly, utc(2026, 12, 22, 9, 0), &Utc),
            Some(utc(2026, 12, 25, 8, 0))
        );
        assert_eq!(
            next_run(&weekly, utc(2026, 12, 25, 8, 0), &Utc),
            Some(utc(2026, 12, 28, 8, 0))
        );
    }

    fn space_root() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let free = spaces::free_space(dir.path()).unwrap();
        (dir, free)
    }

    fn draft(space: &Path) -> Draft {
        Draft {
            title: "Courriels".into(),
            request: "Résume mes courriels".into(),
            space_path: space.into(),
            schedule: schedule(Repeat::Daily, 8, 0),
        }
    }

    fn store_with(count: usize, now: u64) -> (tempfile::TempDir, Store, Vec<String>) {
        let (dir, free) = space_root();
        let mut store = Store::default();
        let ids = (0..count)
            .map(|_| store.add(dir.path(), draft(&free), now).unwrap().id.clone())
            .collect();
        (dir, store, ids)
    }

    #[test]
    fn a_closed_app_catches_up_once() {
        let (_dir, mut store, ids) = store_with(1, utc(2026, 12, 1, 12, 0));
        let back = utc(2026, 12, 20, 9, 0);
        assert_eq!(
            store.due(back, &Utc).map(|a| a.id.clone()),
            Some(ids[0].clone())
        );
        store.start(&ids[0], back, &Utc).unwrap();
        assert!(store.due(back, &Utc).is_none());
        assert_eq!(
            store.find(&ids[0]).unwrap().next_run(&Utc),
            Some(utc(2026, 12, 21, 8, 0))
        );
    }

    #[test]
    fn the_daily_limit_skips_runs_until_tomorrow() {
        let (_dir, mut store, ids) = store_with(2, utc(2026, 12, 1, 12, 0));
        let now = utc(2026, 12, 20, 9, 0);
        for _ in 0..DAILY_LIMIT {
            assert!(!store.limit_reached(now, &Utc));
            store.start(&ids[0], now, &Utc).unwrap();
        }
        assert!(store.limit_reached(now, &Utc));
        store.skip(&ids[1], now).unwrap();
        assert_eq!(
            store.find(&ids[1]).unwrap().last_result,
            Some(RunResult::Missed)
        );
        assert!(store.due(now, &Utc).is_none());
        assert!(!store.limit_reached(utc(2026, 12, 21, 9, 0), &Utc));
    }

    #[test]
    fn three_failures_in_a_row_turn_it_off_with_a_reason() {
        let (_dir, mut store, ids) = store_with(1, 0);
        let id = &ids[0];
        store.finish(id, false, None, &Utc).unwrap();
        store.finish(id, false, None, &Utc).unwrap();
        store.finish(id, true, Some("c1".into()), &Utc).unwrap();
        assert_eq!(store.find(id).unwrap().failures_in_a_row, 0);
        for _ in 0..MAX_FAILURES {
            store.finish(id, false, None, &Utc).unwrap();
        }
        let off = store.find(id).unwrap();
        assert!(!off.enabled);
        assert_eq!(off.off_reason, Some(OffReason::Failures));
        assert!(off.next_run(&Utc).is_none());
        store.set_enabled(id, true, 5).unwrap();
        let on = store.find(id).unwrap();
        assert!(on.enabled && on.off_reason.is_none() && on.failures_in_a_row == 0);
    }

    #[test]
    fn the_file_round_trips_and_refuses_a_path_outside_the_spaces() {
        let (dir, mut store, ids) = store_with(1, 10);
        store.save(dir.path()).unwrap();
        let loaded = Store::load(dir.path()).unwrap();
        assert_eq!(loaded.find(&ids[0]), store.find(&ids[0]));
        assert!(!dir.path().join(format!("{FILE}.tmp")).exists());
        let outside = tempfile::tempdir().unwrap();
        assert!(store.add(dir.path(), draft(outside.path()), 10).is_err());
        let empty = Store::load(outside.path()).unwrap();
        assert!(empty.automations.is_empty());
    }
}
