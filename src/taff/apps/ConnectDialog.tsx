import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/ipc";
import { Dialog } from "../ui/Dialog";
import { useText } from "../useText";
import { AccessChoice } from "./AccessChoice";
import { GoogleKeyForm } from "./GoogleKeyForm";
import { appsApi, type Access, type ConnectInput, type SpaceChoice } from "./api";
import { APPS_TEXT, errorText } from "./text";

/** What the dialog connects: a catalogue application, an address typed by the user, or an app to sign in again. */
export type Target =
  | { kind: "catalogue"; appId: string; name: string; needsKey?: boolean }
  | { kind: "custom" }
  | { kind: "again"; id: string; name: string };

type Phase = "key" | "choose" | "waiting" | "cancelled" | "failed" | "interrupted";

/** Choose where it is allowed, sign in with the browser, done. */
export function ConnectDialog({ target, spaces, initialAccess, onDone, onClose }: {
  target: Target;
  spaces: SpaceChoice[];
  initialAccess: Access;
  onDone: () => void;
  onClose: () => void;
}) {
  const t = useText(APPS_TEXT);
  const [phase, setPhase] = useState<Phase>(target.kind === "catalogue" && target.needsKey ? "key" : "choose");
  const [access, setAccess] = useState(initialAccess);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Id of the server being signed in, and whether this dialog created it (then it removes it on failure).
  const server = useRef<{ id: string; created: boolean } | null>(null);

  const leave = async (next: Phase) => {
    const current = server.current;
    server.current = null;
    setPhase(next);
    if (!current) return;
    await api.cancelMcpOAuthLogin(current.id).catch(console.error);
    if (current.created) await appsApi.remove(current.id).catch(console.error);
  };

  const start = async () => {
    setError(null);
    const input: ConnectInput = target.kind === "catalogue" ? { appId: target.appId } : { name, url };
    try {
      const created = target.kind !== "again";
      const id = target.kind === "again" ? target.id : await appsApi.prepare(input);
      server.current = { id, created };
      setPhase("waiting");
      if (!(await api.getMcpOAuthStatus(id)).connected) {
        const login = await api.startMcpOAuthLogin(id);
        await api.openExternalUrl(login.authUrl);
      }
    } catch (err) {
      console.error(err);
      if (target.kind === "custom" && !server.current) setError(errorText(t, err));
      else await leave("failed");
    }
  };

  useEffect(() => {
    if (phase !== "waiting") return;
    const timer = window.setInterval(async () => {
      const current = server.current;
      if (!current) return;
      try {
        const status = await api.getMcpOAuthStatus(current.id);
        if (status.connected) {
          window.clearInterval(timer);
          await appsApi.allow(current.id, access);
          server.current = null;
          onDone();
        } else if (status.connectionState === "error") {
          window.clearInterval(timer);
          await leave("failed");
        } else if (status.connectionState !== "connecting") {
          window.clearInterval(timer);
          await leave("interrupted");
        }
      } catch (err) {
        console.error(err);
        window.clearInterval(timer);
        await leave("failed");
      }
    }, 1300);
    return () => window.clearInterval(timer);
  }, [phase]);

  const close = async () => {
    if (server.current) await leave("cancelled");
    onClose();
  };

  const title = phase === "key" ? t.keyTitle
    : phase === "choose" ? (target.kind === "custom" ? t.customTitle : t.connectTitle(target.name))
    : phase === "waiting" ? t.waitingTitle
    : phase === "cancelled" ? t.cancelledTitle
    : phase === "failed" ? t.failedTitle
    : t.interruptedTitle;
  const message = { waiting: t.waiting, cancelled: t.cancelled, failed: t.failed, interrupted: t.interrupted, choose: "", key: "" }[phase];
  const ready = access.everywhere || access.spaces.length > 0;
  const customReady = target.kind !== "custom" || (name.trim() !== "" && url.trim() !== "");

  return (
    <Dialog title={title} onClose={() => void close()}>
      {phase === "key" ? (
        <GoogleKeyForm t={t} onSaved={() => setPhase("choose")} onCancel={onClose} />
      ) : phase === "choose" ? (
        <form className="taff-apps__form" onSubmit={(event) => { event.preventDefault(); void start(); }}>
          {target.kind === "custom" && (
            <>
              <p>{t.customHint}</p>
              <label>{t.nameLabel}<input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} autoFocus /></label>
              <label>{t.addressLabel}<input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" inputMode="url" /></label>
            </>
          )}
          <AccessChoice t={t} spaces={spaces} value={access} onChange={setAccess} />
          {error && <p role="alert">{error}</p>}
          <div className="taff-dialog__actions">
            <button type="button" className="taff-btn" onClick={() => void close()}>{t.cancel}</button>
            <button type="submit" className="taff-btn taff-btn--main" disabled={!ready || !customReady}>{t.signIn}</button>
          </div>
        </form>
      ) : (
        <div className="taff-apps__form">
          <p role={phase === "waiting" ? "status" : "alert"}>{message}</p>
          <div className="taff-dialog__actions">
            {phase === "waiting" ? (
              <button type="button" className="taff-btn" onClick={() => void leave("cancelled")}>{t.cancel}</button>
            ) : (
              <>
                <button type="button" className="taff-btn" onClick={onClose}>{t.close}</button>
                <button type="button" className="taff-btn taff-btn--main" onClick={() => setPhase("choose")}>{t.retry}</button>
              </>
            )}
          </div>
        </div>
      )}
    </Dialog>
  );
}
