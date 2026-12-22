import { useEffect, useState } from "react";
import { Icon } from "@iconify/react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { useText } from "../useText";
import type { TaffDocument } from "./api";
import { PageFrame } from "../pages/PageFrame";
import { KIND_ICON, shownName } from "./format";
import { DOCUMENTS_TEXT } from "./text";

const MAX_TEXT_BYTES = 1_000_000;

/** Side panel: the file itself for images, PDF and text; a button to open it for the rest. */
export function Preview({ doc, onOpen, onClose }: { doc: TaffDocument; onOpen: () => void; onClose: () => void }) {
  const t = useText(DOCUMENTS_TEXT);
  return (
    <aside className="taff-docs__preview" aria-label={t.preview}>
      <header>
        <h2 title={shownName(doc)}>{shownName(doc)}</h2>
        <button type="button" className="taff-docs__icon" title={t.close} aria-label={t.close} onClick={onClose}>
          <Icon icon="solar:close-circle-linear" width={18} height={18} />
        </button>
      </header>
      <div className="taff-docs__content">
        <Content doc={doc} />
      </div>
      <footer>
        <button type="button" className="taff-btn taff-btn--main" onClick={onOpen}>{t.open}</button>
      </footer>
    </aside>
  );
}

function Content({ doc }: { doc: TaffDocument }) {
  const t = useText(DOCUMENTS_TEXT);
  const src = convertFileSrc(doc.fullPath);
  if (doc.kind === "image") return <img src={src} alt={doc.name} />;
  if (doc.kind === "page") return <PageFrame doc={doc} />;
  if (doc.kind === "pdf") return <PdfContent key={doc.path} src={src} name={doc.name} />;
  if (doc.kind === "text") {
    return doc.size > MAX_TEXT_BYTES ? <p className="taff-docs__none">{t.tooBig}</p> : <TextContent key={doc.path} src={src} />;
  }
  return (
    <div className="taff-docs__none">
      <Icon icon={KIND_ICON[doc.kind]} width={40} height={40} />
      <p>{t.noPreview}</p>
    </div>
  );
}

/** Shown as a PDF whatever the file holds: a web page named `.pdf` must not run in the app. */
function PdfContent({ src, name }: { src: string; name: string }) {
  const t = useText(DOCUMENTS_TEXT);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    let made: string | null = null;
    fetch(src)
      .then((response) => (response.ok ? response.arrayBuffer() : Promise.reject(new Error(String(response.status)))))
      .then((bytes) => {
        if (!current) return;
        made = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
        setUrl(made);
      })
      .catch(() => current && setFailed(true));
    return () => {
      current = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [src]);
  if (failed) return <p className="taff-docs__none">{t.previewFailed}</p>;
  return url && <iframe src={url} title={name} />;
}

function TextContent({ src }: { src: string }) {
  const t = useText(DOCUMENTS_TEXT);
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    fetch(src)
      .then((response) => (response.ok ? response.text() : Promise.reject(new Error(String(response.status)))))
      .then((body) => current && setText(body))
      .catch(() => current && setFailed(true));
    return () => {
      current = false;
    };
  }, [src]);
  if (failed) return <p className="taff-docs__none">{t.previewFailed}</p>;
  return <pre>{text}</pre>;
}
