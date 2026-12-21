import { useGameLayer } from "../lib/gameLayer";
import { useT } from "../lib/i18n";
import { type GradeCounts, totalGrades } from "../lib/turnGrade";

/** One line under the period filters: how many verified turns got each grade. */
export function GradeDistribution({ grades }: { grades?: GradeCounts }) {
  const t = useT().sections.modelStats;
  const enabled = useGameLayer();
  if (!enabled || !grades || totalGrades(grades) === 0) return null;
  const n = (value: number) => new Intl.NumberFormat().format(value);
  return (
    <p className="python-runtime__muted grade-distribution">
      {t.gradeLine(n(grades.s), n(grades.a), n(grades.b), n(grades.c))}
    </p>
  );
}
