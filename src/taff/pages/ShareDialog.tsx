import { useCallback, useEffect, useState } from "react";
import type { TaffDocument } from "../documents/api";
import { stem } from "../documents/format";
import { Dialog } from "../ui/Dialog";
import { useText } from "../useText";
import { linksApi, type Links } from "./api";
import { PAGES_TEXT } from "./text";
import "./pages.css";

/** Creates, copies, updates and stops the link of a creation. */
export function ShareDialog({ spacePath, doc, onClose }: { spacePath: string; doc: TaffDocument; onClose: () => void }) {
  const t = useText(PAGES_TEXT);
  const [links, setLinks] = useState<Links | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; failed?: boolean } | null>(null);

  const load = useCallback(() => linksApi.get(spacePath, doc.path).then(setLinks), [spacePath, doc.path]);
  const attempt = async (action: () => Promise<string | null>) => {
    setBusy(true);
    setNotice(null);
    try {
      const text = await action();
      await load();
      if (text) setNotice({ text });
    } catch (err) {
      console.error(err);
      setNotice({ text: t.errors[String(err)] ?? t.errors.failed, failed: true });
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => void attempt(async () => null), [load]);

  // Copying is a click of its own: Safari refuses it after a wait for the network.
  const copy = (url: string) => navigator.clipboard.writeText(url).then(() => t.copied);
  const send = () => attempt(() => linksApi.share(spacePath, doc.path).then(() => null));
  const stop = (id: string) => attempt(() => linksApi.stop(id).then(() => t.stopped));
  const link = links?.current;

  return (
    <Dialog title={t.shareTitle(stem(doc.name))} onClose={onClose}>
      <div className="taff-share">
        {link ? (
          <>
            <input readOnly value={link.url} aria-label={t.copy} onFocus={(event) => event.target.select()} />
            {!link.upToDate && <p>{t.changed}</p>}
          </>
        ) : <p>{t.before}</p>}
        <p className="taff-share__note">{t.privacy}</p>
        {notice && <p role={notice.failed ? "alert" : "status"}>{notice.text}</p>}
        <div className="taff-dialog__actions">
          {link ? (
            <>
              <button type="button" className="taff-btn" disabled={busy} onClick={() => void stop(link.id)}>{t.stop}</button>
              {!link.upToDate && <button type="button" className="taff-btn" disabled={busy} onClick={() => void send()}>{t.update}</button>}
              <button type="button" className="taff-btn taff-btn--main" disabled={busy} onClick={() => void attempt(() => copy(link.url))}>{t.copy}</button>
            </>
          ) : (
            <>
              <button type="button" className="taff-btn" onClick={onClose}>{t.close}</button>
              <button type="button" className="taff-btn taff-btn--main" disabled={busy || !links} onClick={() => void send()}>
                {busy && links ? t.creating : t.create}
              </button>
            </>
          )}
        </div>
        {!!links?.others.length && (
          <details>
            <summary>{t.others} ({links.others.length})</summary>
            <ul>
              {links.others.map((other) => (
                <li key={other.id}>
                  <span title={other.name}>{stem(other.name)}</span>
                  <button type="button" className="taff-btn" disabled={busy} onClick={() => void stop(other.id)}>{t.stopOne}</button>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </Dialog>
  );
}
