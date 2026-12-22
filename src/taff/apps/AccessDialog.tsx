import { useState } from "react";
import { Dialog } from "../ui/Dialog";
import { useText } from "../useText";
import { AccessChoice } from "./AccessChoice";
import { appsApi, type Access, type ConnectedApp, type SpaceChoice } from "./api";
import { APPS_TEXT, errorText } from "./text";

/** Changes where a connected application is allowed. */
export function AccessDialog({ app, spaces, onSaved, onClose }: {
  app: ConnectedApp;
  spaces: SpaceChoice[];
  onSaved: () => void;
  onClose: () => void;
}) {
  const t = useText(APPS_TEXT);
  const [access, setAccess] = useState<Access>(app.access);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    try {
      await appsApi.allow(app.id, access);
      onSaved();
    } catch (err) {
      console.error(err);
      setError(errorText(t, err));
    }
  };
  return (
    <Dialog title={t.accessTitle(app.name)} onClose={onClose}>
      <form className="taff-apps__form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <AccessChoice t={t} spaces={spaces} value={access} onChange={setAccess} />
        {error && <p role="alert">{error}</p>}
        <div className="taff-dialog__actions">
          <button type="button" className="taff-btn" onClick={onClose}>{t.cancel}</button>
          <button type="submit" className="taff-btn taff-btn--main" disabled={!access.everywhere && access.spaces.length === 0}>{t.save}</button>
        </div>
      </form>
    </Dialog>
  );
}
