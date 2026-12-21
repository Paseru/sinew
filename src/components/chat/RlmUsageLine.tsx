import { useEffect, useState } from "react";
import { api, type ModelPrice } from "../../lib/ipc";
import { useT } from "../../lib/i18n";
import { catalogPricing, useModelCatalogVersion } from "../../lib/models";
import { compact, percent, usd } from "../../lib/usageFormat";
import { cacheHitShare, effectiveRates, turnCostUsd, type TurnUsage } from "../../lib/turnUsage";

/** Tokens, estimated cost and cache share of the current RLM turn. */
export function RlmUsageLine({ usage }: { usage?: TurnUsage }) {
  const t = useT();
  useModelCatalogVersion();
  const [userPrices, setUserPrices] = useState<ModelPrice[]>([]);
  useEffect(() => {
    let live = true;
    const load = () =>
      void api
        .getModelStats({ periodDays: 1, harness: "rlm" })
        .then((report) => live && setUserPrices(report.prices ?? []))
        .catch(() => {});
    load();
    window.addEventListener("claakecode:model-stats-changed", load);
    return () => {
      live = false;
      window.removeEventListener("claakecode:model-stats-changed", load);
    };
  }, []);
  if (!usage) return null;
  const share = cacheHitShare(usage);
  const rates = effectiveRates(userPrices, catalogPricing(usage.provider, usage.model), usage.provider, usage.model);
  const cost = turnCostUsd(usage, rates);
  const prompt = usage.input + usage.cacheRead + usage.cacheCreation;
  const u = t.chat.rlmUsage;
  return (
    <div className="rlm-usage" role="status">
      <strong>{u.turn}</strong>
      <span>{u.input(compact(prompt))}</span>
      <span>{u.output(compact(usage.output))}</span>
      {share !== null && <span>{u.cached(percent(share * 100))}</span>}
      {cost !== null && <span title={u.costTitle}>{u.cost(cost < 0.01 ? `<${usd(0.01)}` : usd(cost))}</span>}
    </div>
  );
}
