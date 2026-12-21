import type { Lesson } from "./ipc";

export type Rarity = "common" | "rare" | "epic";

/** Bench scores are pass rates in [0, 1]; the gain is shown, and thresholded, in whole points. */
export const RARE_POINTS = 20;
export const EPIC_POINTS = 40;

type Measured = Pick<Lesson, "scoreWith" | "scoreWithout" | "benchRuns">;

/** Measured gain at the bench (score_with - score_without) in points, or null when never measured. */
export function lessonGainPoints(lesson: Measured): number | null {
  if (lesson.benchRuns <= 0 || lesson.scoreWith === null || lesson.scoreWithout === null) return null;
  return Math.round((lesson.scoreWith - lesson.scoreWithout) * 100);
}

/** Only a validated lesson with a positive measured gain has a rarity; nothing else ever does. */
export function lessonRarity(lesson: Measured & Pick<Lesson, "status">): Rarity | null {
  if (lesson.status !== "validated") return null;
  const points = lessonGainPoints(lesson);
  if (points === null || points <= 0) return null;
  if (points >= EPIC_POINTS) return "epic";
  if (points >= RARE_POINTS) return "rare";
  return "common";
}
