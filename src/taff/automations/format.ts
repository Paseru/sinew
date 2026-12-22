import type { Schedule } from "./api";

type Lang = "fr" | "en";

const pad = (n: number) => String(n).padStart(2, "0");

/** Monday is 1, Sunday is 7. 2026-01-05 is a Monday. */
export function weekdayName(lang: Lang, day: number, style: "long" | "short" = "long"): string {
  return new Date(2026, 0, 4 + day).toLocaleDateString(lang, { weekday: style });
}

function ordinal(lang: Lang, day: number): string {
  if (lang === "fr") return day === 1 ? "1er" : String(day);
  const suffixes: Partial<Record<Intl.LDMLPluralRule, string>> = { one: "st", two: "nd", few: "rd" };
  return `${day}${suffixes[new Intl.PluralRules("en", { type: "ordinal" }).select(day)] ?? "th"}`;
}

export const timeText = (schedule: Schedule) => `${pad(schedule.hour)}:${pad(schedule.minute)}`;

/** "Chaque lundi à 08:00", "Every day at 08:00". */
export function describeSchedule(schedule: Schedule, lang: Lang): string {
  const time = timeText(schedule);
  const { repeat } = schedule;
  if (repeat.kind === "once") {
    const day = new Date(`${repeat.date}T12:00`).toLocaleDateString(lang, { weekday: "long", day: "numeric", month: "long" });
    return lang === "fr" ? `Une fois, ${day} à ${time}` : `Once, ${day} at ${time}`;
  }
  if (repeat.kind === "daily") return lang === "fr" ? `Chaque jour à ${time}` : `Every day at ${time}`;
  if (repeat.kind === "monthly") {
    return lang === "fr"
      ? `Le ${ordinal(lang, repeat.day)} de chaque mois à ${time}`
      : `On the ${ordinal(lang, repeat.day)} of each month at ${time}`;
  }
  const days = [...repeat.days].sort((a, b) => a - b).map((day) => weekdayName(lang, day));
  const list = new Intl.ListFormat(lang, { type: "conjunction" }).format(days);
  return lang === "fr" ? `Chaque ${list} à ${time}` : `Every ${list} at ${time}`;
}

export function describeMoment(ms: number, lang: Lang, withWeekday = true): string {
  return new Date(ms).toLocaleString(lang, {
    ...(withWeekday && { weekday: "long" }),
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  });
}
