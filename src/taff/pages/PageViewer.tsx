import { useEffect, useRef, useState } from "react";
import type { TaffDocument } from "../documents/api";
import { stem } from "../documents/format";
import { useText } from "../useText";
import { PageFrame } from "./PageFrame";
import { ShareDialog } from "./ShareDialog";
import { PAGES_TEXT } from "./text";

/** A page over the whole window. */
export function PageViewer({ spacePath, doc, onBrowser, onClose }: {
  spacePath: string;
  doc: TaffDocument;
  onBrowser: () => void;
  onClose: () => void;
}) {
  const t = useText(PAGES_TEXT);
  const [sharing, setSharing] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);
  return (
    <dialog ref={ref} className="taff-viewer" aria-label={doc.name} onClose={onClose}>
      <header>
        <h2 title={doc.name}>{stem(doc.name)}</h2>
        <button type="button" className="taff-btn" onClick={onBrowser}>{t.browser}</button>
        <button type="button" className="taff-btn taff-btn--main" onClick={() => setSharing(true)}>{t.share}</button>
        <button type="button" className="taff-btn" onClick={() => ref.current?.close()}>{t.close}</button>
      </header>
      <PageFrame doc={doc} />
      {sharing && <ShareDialog spacePath={spacePath} doc={doc} onClose={() => setSharing(false)} />}
    </dialog>
  );
}
