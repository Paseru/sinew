import { useEffect, useState } from "react";
import { Icon } from "@iconify/react";
import { PageFrame } from "../pages/PageFrame";
import { PageViewer } from "../pages/PageViewer";
import { ShareDialog } from "../pages/ShareDialog";
import { PAGES_TEXT } from "../pages/text";
import { useText } from "../useText";
import { documentsApi, type TaffDocument } from "./api";
import { KIND_ICON, stem } from "./format";
import { DOCUMENTS_TEXT } from "./text";
import "./documents.css";

/** After a turn: the files Claaky created or changed in `Creations/` since the turn started. */
export function TurnFiles({ spacePath, startedAtMs }: { spacePath: string; startedAtMs: number }) {
  const t = useText(DOCUMENTS_TEXT);
  const pages = useText(PAGES_TEXT);
  const [docs, setDocs] = useState<TaffDocument[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [opened, setOpened] = useState<{ kind: "page" | "share"; doc: TaffDocument } | null>(null);
  useEffect(() => {
    documentsApi.list(spacePath, "Creations", startedAtMs).then(setDocs).catch(console.error);
  }, [spacePath, startedAtMs]);
  if (docs.length === 0) return null;
  const attempt = (action: Promise<unknown>, sentence: string) =>
    action.then(() => setNotice(null), (err) => {
      console.error(err);
      setNotice(sentence);
    });
  const openOutside = (doc: TaffDocument) => void attempt(documentsApi.open(spacePath, doc.path), t.openFailed);
  const share = (doc: TaffDocument) => (
    <button type="button" className="taff-btn" onClick={() => setOpened({ kind: "share", doc })}>{pages.share}</button>
  );
  return (
    <div className="taff-docs-cards">
      <p>{t.madeForYou}</p>
      {docs.map((doc) => doc.kind === "page" ? (
        <div key={doc.path} className="taff-page-card">
          <div className="taff-page-card__view"><PageFrame doc={doc} still /></div>
          <div className="taff-page-card__bar">
            <span className="taff-docs__name" title={doc.name}>{stem(doc.name)}</span>
            <button type="button" className="taff-btn taff-btn--main" onClick={() => setOpened({ kind: "page", doc })}>{t.open}</button>
            {share(doc)}
          </div>
        </div>
      ) : (
        <div key={doc.path} className="taff-docs-cards__card">
          <Icon icon={KIND_ICON[doc.kind]} width={22} height={22} />
          <span className="taff-docs__name" title={doc.name}>{doc.name}</span>
          <button type="button" className="taff-btn taff-btn--main" onClick={() => openOutside(doc)}>{t.open}</button>
          {share(doc)}
          <button type="button" className="taff-btn" onClick={() => void attempt(documentsApi.reveal(spacePath, doc.path), t.revealFailed)}>
            {t.reveal}
          </button>
        </div>
      ))}
      {notice && <p role="alert" className="taff-docs__notice">{notice}</p>}
      {opened?.kind === "page" && (
        <PageViewer spacePath={spacePath} doc={opened.doc} onBrowser={() => openOutside(opened.doc)} onClose={() => setOpened(null)} />
      )}
      {opened?.kind === "share" && <ShareDialog spacePath={spacePath} doc={opened.doc} onClose={() => setOpened(null)} />}
    </div>
  );
}
