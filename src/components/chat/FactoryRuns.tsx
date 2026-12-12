import { useFactoryRuns, visibleRuns } from "../../lib/factory";
import { FactoryRunCard } from "./FactoryRunCard";

/** Factory runs of the open project, shown under the RLM banner. */
export function FactoryRuns({ workspacePath }: { workspacePath: string }) {
  const runs = visibleRuns(useFactoryRuns(workspacePath));
  if (!runs.length) return null;
  return (
    <div className="factory-runs">
      {runs.map((run) => <FactoryRunCard key={run.id} run={run} />)}
    </div>
  );
}
