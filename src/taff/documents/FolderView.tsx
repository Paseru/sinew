import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import { open as pickFiles } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useLanguage } from "../../lib/i18n";
import { ConfirmDialog, RenameDialog } from "../spaces/SpaceDialogs";
import type { SliceProps } from "../slices";
import { useText } from "../useText";
import { documentsApi, type Folder, type TaffDocument } from "./api";
import { formatDate, KIND_ICON, stem, shownName } from "./format";
import { Preview } from "./Preview";
import { PageViewer } from "../pages/PageViewer";
import { ShareDialog } from "../pages/ShareDialog";
import { PAGES_TEXT } from "../pages/text";
import { DOCUMENTS_TEXT } from "./text";
import "./documents.css";

/** True while files from the desktop are dragged over the window. */
function useDesktopDrop(onDrop: (paths: string[]) => void): boolean {
  const [over, setOver] = useState(false);
  const handler = useRef(onDrop);
  handler.current = onDrop;
  useEffect(() => {
    let stop: (() => void) | undefined;
    let gone = false;
    getCurrentWebview()
      .onDragDropEvent(({ payload }) => {
        setOver(payload.type === "enter" || payload.type === "over");
        if (payload.type === "drop") handler.current(payload.paths);
      })
      .then((unlisten) => (gone ? unlisten() : (stop = unlisten)))
      .catch(console.warn);
    return () => {
      gone = true;
      stop?.();
    };
  }, []);
  return over;
}

type Dialog = { kind: "rename" | "remove" | "share" | "page"; doc: TaffDocument };

function FolderView({ spacePath, folder }: { spacePath: string; folder: Folder }) {
  const t = useText(DOCUMENTS_TEXT);
  const pages = useText(PAGES_TEXT);
  const language = useLanguage();
  const given = folder === "Documents";
  const [docs, setDocs] = useState<TaffDocument[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);

  const load = useCallback(async () => {
    try {
      setDocs(await documentsApi.list(spacePath, folder));
      setFailed(false);
    } catch (err) {
      console.error(err);
      setFailed(true);
    }
  }, [spacePath, folder]);
  useEffect(() => {
    void load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [load]);

  const attempt = (action: Promise<unknown>, sentence: string) =>
    action.then(() => setNotice(null), (err) => {
      console.error(err);
      setNotice(sentence);
    });
  const importFiles = async (paths: string[]) => {
    if (!given || paths.length === 0) return;
    await attempt(documentsApi.import(spacePath, paths).then((added) => setSelected(added[0]?.path ?? null)), t.importFailed);
    await load();
  };
  const add = async () => {
    const picked = await pickFiles({ multiple: true });
    if (picked) await importFiles(Array.isArray(picked) ? picked : [picked]);
  };
  const dropping = useDesktopDrop((paths) => void importFiles(paths));

  const doc = docs?.find((entry) => entry.path === selected) ?? null;
  const openOutside = (target: TaffDocument) => void attempt(documentsApi.open(spacePath, target.path), t.openFailed);
  const openDoc = (target: TaffDocument) => (target.kind === "page" ? setDialog({ kind: "page", doc: target }) : openOutside(target));
  const sentence = (text: string): Promise<never> => Promise.reject(text);

  return (
    <section className="taff-docs" data-drop={(given && dropping) || undefined}>
      <div className="taff-docs__list">
        <header>
          <p>{given ? t.addHint : t.creationsHint}</p>
          {given && (
            <button type="button" className="taff-btn taff-btn--main" onClick={() => void add()}>
              <Icon icon="solar:add-circle-linear" width={16} height={16} />
              {t.add}
            </button>
          )}
        </header>
        {notice && <p className="taff-docs__notice" role="alert">{notice}</p>}
        {failed && (
          <div className="taff-failed" role="alert">
            <p>{t.failed}</p>
            <button type="button" className="taff-btn" onClick={() => void load()}>{t.retry}</button>
          </div>
        )}
        {docs?.length === 0 && <p className="taff-docs__empty">{given ? t.emptyDocuments : t.emptyCreations}</p>}
        <ul>
          {docs?.map((entry) => (
            <li key={entry.path} className="taff-docs__row" data-selected={entry.path === selected || undefined}>
              <button type="button" className="taff-docs__main" title={t.kinds[entry.kind]} onClick={() => setSelected(entry.path)}>
                <Icon icon={KIND_ICON[entry.kind]} width={20} height={20} />
                <span className="taff-docs__name">{shownName(entry)}</span>
                <span className="taff-docs__meta">{formatDate(entry.modifiedMs, language)} · {t.size(entry.size)}</span>
              </button>
              <button type="button" className="taff-btn" onClick={() => openDoc(entry)}>{t.open}</button>
              {[
                ...(given ? [] : [{ icon: "solar:share-linear", label: pages.share, run: () => setDialog({ kind: "share", doc: entry }) }]),
                { icon: "solar:folder-open-linear", label: t.reveal, run: () => void attempt(documentsApi.reveal(spacePath, entry.path), t.revealFailed) },
                { icon: "solar:pen-linear", label: t.rename, run: () => setDialog({ kind: "rename", doc: entry }) },
                { icon: "solar:trash-bin-trash-linear", label: t.remove, run: () => setDialog({ kind: "remove", doc: entry }) },
              ].map((action) => (
                <button key={action.label} type="button" className="taff-docs__icon" title={action.label}
                  aria-label={`${action.label} : ${entry.name}`} onClick={action.run}>
                  <Icon icon={action.icon} width={17} height={17} />
                </button>
              ))}
            </li>
          ))}
        </ul>
      </div>
      {doc && <Preview doc={doc} onOpen={() => openDoc(doc)} onClose={() => setSelected(null)} />}
      {given && dropping && <div className="taff-docs__drop" aria-hidden="true">{t.dropHere}</div>}
      {dialog?.kind === "rename" && (
        <RenameDialog title={t.renameTitle} current={stem(dialog.doc.name)} onClose={() => setDialog(null)}
          onRename={async (name) => {
            await documentsApi.rename(spacePath, dialog.doc.path, name).catch(() => sentence(t.renameFailed));
            if (selected === dialog.doc.path) setSelected(null);
            await load();
            setDialog(null);
          }} />
      )}
      {dialog?.kind === "remove" && (
        <ConfirmDialog title={t.removeTitle} message={t.removeConfirm(dialog.doc.name)} confirm={t.remove}
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await documentsApi.trash(spacePath, dialog.doc.path).catch((err) => sentence(err === "offline" ? t.removeShared : t.removeFailed));
            if (selected === dialog.doc.path) setSelected(null);
            await load();
            setDialog(null);
          }} />
      )}
      {dialog?.kind === "share" && <ShareDialog spacePath={spacePath} doc={dialog.doc} onClose={() => setDialog(null)} />}
      {dialog?.kind === "page" && (
        <PageViewer spacePath={spacePath} doc={dialog.doc} onBrowser={() => openOutside(dialog.doc)} onClose={() => setDialog(null)} />
      )}
    </section>
  );
}

export const DocumentsTab = ({ spacePath }: SliceProps) => <FolderView spacePath={spacePath} folder="Documents" />;
export const CreationsTab = ({ spacePath }: SliceProps) => <FolderView spacePath={spacePath} folder="Creations" />;
