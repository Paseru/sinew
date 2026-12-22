import { useState } from "react";
import { api } from "../../lib/ipc";
import { appsApi } from "./api";
import { errorText, type AppsText } from "./text";

/** Creates a key that only works for the Google account of the person who creates it. */
const GOOGLE_KEY_PAGE = "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true";

/** Shown once, before the first Google application. */
export function GoogleKeyForm({ t, onSaved, onCancel }: { t: AppsText; onSaved: () => void; onCancel: () => void }) {
  const [id, setId] = useState("");
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setError(null);
    try {
      await appsApi.saveGoogleKey(id, secret);
      onSaved();
    } catch (err) {
      setError(errorText(t, err));
    }
  };

  return (
    <form className="taff-apps__form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <p>{t.keyIntro}</p>
      <ol>{t.keySteps.map((step) => <li key={step}>{step}</li>)}</ol>
      <button type="button" className="taff-btn" onClick={() => void api.openExternalUrl(GOOGLE_KEY_PAGE)}>{t.keyOpen}</button>
      <label>{t.keyId}<input value={id} onChange={(e) => setId(e.target.value)} spellCheck={false} autoComplete="off" /></label>
      <label>{t.keySecret}<input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="off" /></label>
      {error && <p role="alert">{error}</p>}
      <div className="taff-dialog__actions">
        <button type="button" className="taff-btn" onClick={onCancel}>{t.cancel}</button>
        <button type="submit" className="taff-btn taff-btn--main" disabled={!id.trim() || !secret.trim()}>{t.keyNext}</button>
      </div>
    </form>
  );
}
