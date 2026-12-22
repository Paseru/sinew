import { useCallback, useEffect, useState } from "react";
import { ConfirmDialog } from "../spaces/SpaceDialogs";
import type { SliceProps } from "../slices";
import { useLanguage } from "../../lib/i18n";
import { useText } from "../useText";
import { methodsApi, type Draft, type Method, type MethodsView, type Pack } from "./api";
import { MethodDialog } from "./MethodDialog";
import { METHODS_TEXT } from "./text";
import "./methods.css";

type Open = { kind: "form"; draft: Draft } | { kind: "remove"; method: Method };

/** Sidebar page: the ways of working Claaky follows, and the templates by job. */
export function MethodsPage({ projectId, startChat }: SliceProps) {
  const t = useText(METHODS_TEXT);
  const lang = useLanguage();
  const [view, setView] = useState<MethodsView | null>(null);
  const [packs, setPacks] = useState<Pack[]>([]);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<Open | null>(null);

  const load = useCallback(async () => {
    try {
      const [next, nextPacks] = await Promise.all([methodsApi.list(projectId), methodsApi.packs(lang, null)]);
      setView(next);
      setPacks(nextPacks);
      setFailed(false);
    } catch (err) {
      console.error(err);
      setFailed(true);
    }
  }, [lang, projectId]);
  useEffect(() => void load(), [load]);

  const act = (action: Promise<unknown>) => action.then(load).catch((err) => {
    console.error(err);
    setFailed(true);
  });
  const close = () => setOpen(null);
  const newDraft: Draft = { title: "", when: "", how: "", projectId: null };
  const skipped = view?.methods.filter((method) => view.leftOut.includes(method.id)).map((method) => method.title) ?? [];

  return (
    <section className="taff-methods">
      <header>
        <h1>{t.page}</h1>
        <p>{t.intro}</p>
      </header>
      {failed && (
        <div className="taff-failed" role="alert">
          <p>{t.loadFailed}</p>
          <button type="button" className="taff-btn" onClick={() => void load()}>{t.retry}</button>
        </div>
      )}
      {view && (
        <>
          <div className="taff-methods__head">
            <h2>{t.mine}</h2>
            <button type="button" className="taff-btn" onClick={() => setOpen({ kind: "form", draft: newDraft })}>{t.add}</button>
          </div>
          {skipped.length > 0 && <p className="taff-methods__warning" role="status">{t.leftOut(skipped)}</p>}
          {view.methods.length === 0 && <p className="taff-methods__empty">{t.empty}</p>}
          <ul className="taff-methods__list">
            {view.methods.map((method) => (
              <li key={method.id} data-off={!method.enabled || undefined}>
                <div className="taff-methods__text">
                  <strong>{method.title}</strong>
                  {method.projectId && <span className="taff-methods__badge">{t.onlyHere}</span>}
                  {method.when && <p>{method.when}</p>}
                </div>
                <label className="taff-methods__switch">
                  <input type="checkbox" role="switch" checked={method.enabled} aria-label={t.onFor(method.title)}
                    onChange={(e) => void act(methodsApi.setEnabled(method.id, e.target.checked))} />
                  {t.on}
                </label>
                <div className="taff-methods__actions">
                  {method.enabled && (
                    <button type="button" className="taff-btn" onClick={() => startChat(t.useSentence(method.title))}>{t.use}</button>
                  )}
                  <button type="button" className="taff-btn" aria-label={`${t.edit} : ${method.title}`}
                    onClick={() => setOpen({ kind: "form", draft: method })}>{t.edit}</button>
                  <button type="button" className="taff-btn" aria-label={`${t.remove} : ${method.title}`}
                    onClick={() => setOpen({ kind: "remove", method })}>{t.remove}</button>
                </div>
              </li>
            ))}
          </ul>

          <div className="taff-methods__head">
            <h2>{t.packs}</h2>
          </div>
          <p className="taff-methods__empty">{t.packsIntro}</p>
          <ul className="taff-methods__list">
            {packs.map((pack) => (
              <li key={pack.id}>
                <div className="taff-methods__text">
                  <strong>{pack.title}</strong>
                  <p>{pack.methodTitles.join(" · ")}</p>
                </div>
                <div className="taff-methods__actions">
                  <button type="button" className="taff-btn" disabled={pack.installed} aria-label={`${pack.installed ? t.installed : t.install} : ${pack.title}`}
                    onClick={() => void act(methodsApi.installPack(pack.id, lang, null))}>
                    {pack.installed ? t.installed : t.install}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      {open?.kind === "form" && view && (
        <MethodDialog
          initial={open.draft}
          title={open.draft.id ? t.editTitle : t.newTitle}
          projectId={projectId}
          maxChars={view.maxMethodChars}
          onClose={close}
          onSave={(draft) => methodsApi.save(draft).then(load).then(close)}
        />
      )}
      {open?.kind === "remove" && (
        <ConfirmDialog title={t.removeTitle} message={t.removeConfirm(open.method.title)} confirm={t.remove} onClose={close}
          onConfirm={() => methodsApi.remove(open.method.id).then(load).then(close)} />
      )}
    </section>
  );
}
