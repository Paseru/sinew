import { useMemo } from "react";
import { fencedPython, pythonCodeOf } from "../../lib/pythonCell";
import { Markdown } from "./Markdown";

/** Highlighted source of an RLM Python cell, shown in the expanded tool card. */
export function PythonCellCode({
  argsPretty,
  onOpenFile,
}: {
  argsPretty?: string;
  onOpenFile: (path: string) => void;
}) {
  const code = useMemo(() => pythonCodeOf(argsPretty), [argsPretty]);
  if (code === null) return null;
  return (
    <div className="tool-card__python">
      <Markdown text={fencedPython(code)} onOpenFile={onOpenFile} />
    </div>
  );
}
