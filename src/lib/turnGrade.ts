import type { AgentEvent } from "../types";

export type TurnGradeEvent = Extract<AgentEvent, { type: "turn_grade" }>;
export type TurnVerificationEvent = Extract<AgentEvent, { type: "turn_verification" }>;

/** Earlier verified turns a size bucket needs before it gives a grade. */
export const CALIBRATION_TURNS = 5;

/** "0.8x": two digits below 1, one digit up to 10, none above. */
export function formatRatio(ratio: number): string {
  const digits = ratio < 1 ? 2 : ratio < 10 ? 1 : 0;
  return `${Number(ratio.toFixed(digits))}x`;
}

export type GradeCounts = { s: number; a: number; b: number; c: number };

export const GRADE_LETTERS = ["S", "A", "B", "C"] as const;

export function gradeCount(counts: GradeCounts, letter: (typeof GRADE_LETTERS)[number]): number {
  return counts[letter.toLowerCase() as keyof GradeCounts];
}

export function totalGrades(counts: GradeCounts): number {
  return counts.s + counts.a + counts.b + counts.c;
}
