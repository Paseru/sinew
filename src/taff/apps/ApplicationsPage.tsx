import { useCallback, useEffect, useState } from "react";
import { BlobAvatar } from "../../components/BlobAvatar";
import type { SliceProps } from "../slices";
import { ConfirmDialog } from "../spaces/SpaceDialogs";
import { useText } from "../useText";
import { AccessDialog } from "./AccessDialog";
import { defaultAccess } from "./AccessChoice";
import { accessLabel } from "./access";
import { appsApi, type AppsView, type ConnectedApp } from "./api";
import { ConnectDialog, type Target } from "./ConnectDialog";
import { findApps } from "./search";
import { APPS_TEXT } from "./text";
import "./apps.css";

type OpenDialog =
  | { kind: "connect"; target: Target; access?: ConnectedApp["access"] }
  | { kind: "access"; app: ConnectedApp }
  | { kind: "disconnect"; app: ConnectedApp };

/** Sidebar page: connected applications first, then the catalogue. */
export function ApplicationsPage({ projectId }: SliceProps) {
  const t = useText(APPS_TEXT);
  const [view, setView] = useState<AppsView | null>(null);
  const [failed, setFailed] = useState(false);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [typed, setTyped] = useState("");

  const load = useCallback(async () => {
    try {
      setView(await appsApi.list());
      setFailed(false);
    } catch (err) {
      console.error(err);
      setFailed(true);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const close = () => setDialog(null);
  const done = () => {
    close();
    void load();
  };
  const toConnect = view?.catalogue.filter((app) => !app.connected) ?? [];
  const found = findApps(toConnect, typed);
  const categories = [...new Set(found.map((app) => app.category))];

  return (
    <section className="taff-apps">
      <div className="taff-apps__page">
        <h1>{t.title}</h1>
        <p className="taff-apps__intro">{t.intro}</p>
        {failed && (
          <p role="alert">
            {t.loadFailed} <button type="button" className="taff-btn" onClick={() => void load()}>{t.retry}</button>
          </p>
        )}
        {view && view.connected.length > 0 && (
          <>
            <h2>{t.connectedTitle}</h2>
            <ul className="taff-apps__list">
              {view.connected.map((app) => (
                <li key={app.id}>
                  <BlobAvatar seed={app.id} size={26} />
                  <div>
                    <strong>{app.name}</strong>
                    <span data-warn={!app.signedIn || undefined}>
                      {app.signedIn ? accessLabel(t, app.access, view.spaces) : t.signedOut}
                    </span>
                  </div>
                  {!app.signedIn && (
                    <button type="button" className="taff-btn taff-btn--main"
                      onClick={() => setDialog({ kind: "connect", target: { kind: "again", id: app.id, name: app.name }, access: app.access })}>
                      {t.reconnect}
                    </button>
                  )}
                  <button type="button" className="taff-btn" onClick={() => setDialog({ kind: "access", app })}>{t.changeAccess}</button>
                  <button type="button" className="taff-btn" onClick={() => setDialog({ kind: "disconnect", app })}>{t.disconnect}</button>
                </li>
              ))}
            </ul>
          </>
        )}
        {toConnect.length > 0 && (
          <>
            <h2>{t.catalogueTitle}</h2>
            <input type="search" className="taff-apps__search" value={typed} placeholder={t.search} aria-label={t.search}
              onChange={(event) => setTyped(event.target.value)} />
            {found.length === 0 && <p role="status">{t.nothingFound(typed.trim())}</p>}
          </>
        )}
        {categories.map((category) => (
          <div key={category}>
            <h3>{t.categories[category]}</h3>
            <ul className="taff-apps__list">
              {found.filter((app) => app.category === category).map((app) => (
                <li key={app.id}>
                  <BlobAvatar seed={app.serverId} size={26} />
                  <div>
                    <strong>{app.name}</strong>
                    <BenefitText fr={app.benefitFr} en={app.benefitEn} />
                  </div>
                  <button type="button" className="taff-btn"
                    onClick={() => setDialog({ kind: "connect", target: { kind: "catalogue", appId: app.id, name: app.name, needsKey: app.needsKey } })}>
                    {t.connect}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
        {view && (
          <button type="button" className="taff-apps__other" onClick={() => setDialog({ kind: "connect", target: { kind: "custom" } })}>
            {t.addOther}
          </button>
        )}
      </div>

      {view && dialog?.kind === "connect" && (
        <ConnectDialog target={dialog.target} spaces={view.spaces} initialAccess={dialog.access ?? defaultAccess(projectId)} onDone={done} onClose={close} />
      )}
      {view && dialog?.kind === "access" && <AccessDialog app={dialog.app} spaces={view.spaces} onSaved={done} onClose={close} />}
      {dialog?.kind === "disconnect" && (
        <ConfirmDialog title={t.disconnectTitle} message={t.disconnectConfirm(dialog.app.name)} confirm={t.disconnect} onClose={close}
          onConfirm={async () => {
            await appsApi.remove(dialog.app.id);
            done();
          }} />
      )}
    </section>
  );
}

function BenefitText({ fr, en }: { fr: string; en: string }) {
  return <span>{useText({ fr, en })}</span>;
}
