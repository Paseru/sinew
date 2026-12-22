import { useEffect, useState } from "react";
import { Icon } from "@iconify/react";
import { useText } from "../useText";
import { documentsApi, type TaffDocument } from "./api";
import { KIND_ICON } from "./format";
import { DOCUMENTS_TEXT } from "./text";
import "./documents.css";

/** After a turn: the files Claaky created or changed in `Creations/` since the turn started. */
export function TurnFiles({ spacePath, startedAtMs }: { spacePath: string; startedAtMs: number }) {
  const t = useText(DOCUMENTS_TEXT);
  const [docs, setDocs] = useState<TaffDocument[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    documentsApi.list(spacePath, "Creations", startedAtMs).then(setDocs).catch(console.error);
  }, [spacePath, startedAtMs]);
  if (docs.length === 0) return null;
  const attempt = (action: Promise<unknown>, sentence: string) =>
    action.then(() => setNotice(null), (err) => {
      console.error(err);
      setNotice(sentence);
    });
  return (
    <div className="taff-docs-cards">
      <p>{t.madeForYou}</p>
      {docs.map((doc) => (
        <div key={doc.path} className="taff-docs-cards__card">
          <Icon icon={KIND_ICON[doc.kind]} width={22} height={22} />
          <span className="taff-docs__name" title={doc.name}>{doc.name}</span>
          <button type="button" className="taff-btn taff-btn--main" onClick={() => void attempt(documentsApi.open(spacePath, doc.path), t.openFailed)}>
            {t.open}
          </button>
          <button type="button" className="taff-btn" onClick={() => void attempt(documentsApi.reveal(spacePath, doc.path), t.revealFailed)}>
            {t.reveal}
          </button>
        </div>
      ))}
      {notice && <p role="alert" className="taff-docs__notice">{notice}</p>}
    </div>
  );
}
