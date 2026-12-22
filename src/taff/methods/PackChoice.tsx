import { useEffect, useState } from "react";
import { useLanguage } from "../../lib/i18n";
import { useText } from "../useText";
import { methodsApi, type Pack } from "./api";
import { METHODS_TEXT } from "./text";
import "./methods.css";

/** Optional starting template in the new-project dialog. Shows nothing while the list is not there. */
export function PackChoice({ value, onChange }: { value: string; onChange: (packId: string) => void }) {
  const t = useText(METHODS_TEXT);
  const lang = useLanguage();
  const [packs, setPacks] = useState<Pack[]>([]);
  useEffect(() => void methodsApi.packs(lang, null).then(setPacks, console.error), [lang]);
  if (packs.length === 0) return null;
  return (
    <label>
      {t.packChoice}
      <select className="taff-methods-select" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t.noPack}</option>
        {packs.map((pack) => <option key={pack.id} value={pack.id}>{pack.title}</option>)}
      </select>
      <small>{t.packHint}</small>
    </label>
  );
}
