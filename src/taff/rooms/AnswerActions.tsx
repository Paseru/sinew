import { useState, type FormEvent } from "react";
import { Icon } from "@iconify/react";
import { Dialog } from "../ui/Dialog";
import { useText } from "../useText";
import { roomsApi, useRooms } from "./api";
import { savedName, saveName } from "./EnterDialog";
import { roomError, ROOMS_TEXT } from "./text";
import "./rooms.css";

/** Under an answer of Claaky: copy it, or pass it on to a colleague. */
export function AnswerActions({ text, last }: { text: string; last: boolean }) {
  const t = useText(ROOMS_TEXT);
  const [copied, setCopied] = useState(false);
  const [sending, setSending] = useState(false);
  const copy = () =>
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    }, console.error);
  return (
    <div className="taff-answer" data-last={last || undefined}>
      <button type="button" onClick={() => void copy()}>
        <Icon icon={copied ? "solar:check-circle-linear" : "solar:copy-linear"} width={15} height={15} />
        {copied ? t.copyDone : t.copy}
      </button>
      <button type="button" onClick={() => setSending(true)}>
        <Icon icon="solar:user-speak-linear" width={15} height={15} />
        {t.share}
      </button>
      {sending && <SendDialog text={text} onClose={() => setSending(false)} />}
    </div>
  );
}

const NEW = "";

function SendDialog({ text, onClose }: { text: string; onClose: () => void }) {
  const t = useText(ROOMS_TEXT);
  const rooms = useRooms()?.filter((room) => room.line !== "closed");
  const [picked, setPicked] = useState<string | null>(null);
  const [topic, setTopic] = useState("");
  const [name, setName] = useState(savedName);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ id: string; opened: boolean } | null>(null);
  if (!rooms) return null;
  const target = picked ?? rooms[0]?.id ?? NEW;
  const room = rooms.find((entry) => entry.id === (done?.id ?? target));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const id = target || await roomsApi.create(topic, name);
      if (!target) saveName(name);
      await sendWhenReady(id, text, note.trim() || null);
      setDone({ id, opened: !target });
    } catch (err) {
      console.error(err);
      setError(roomError(t, err));
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <Dialog title={t.shareTitle} onClose={onClose}>
        <p role="status">{done.opened ? t.sentNew : t.sent(room?.name ?? "")}</p>
        <div className="taff-dialog__actions">
          {room && done.opened && <CopyLink link={room.link} label={t.invite} done={t.copyDone} />}
          <button type="button" className="taff-btn" onClick={onClose}>OK</button>
        </div>
      </Dialog>
    );
  }
  return (
    <Dialog title={t.shareTitle} onClose={onClose}>
      <form onSubmit={submit}>
        {rooms.length > 0 && (
          <label>
            {t.where}
            <select value={target} onChange={(e) => setPicked(e.target.value)}>
              {rooms.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
              <option value={NEW}>{t.newRoom}</option>
            </select>
          </label>
        )}
        {!target && (
          <>
            <label>{t.name}<input value={topic} onChange={(e) => setTopic(e.target.value)} placeholder={t.namePlaceholder} maxLength={60} autoFocus /></label>
            <label>{t.myName}<input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} /></label>
          </>
        )}
        <label>{t.note}<textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t.notePlaceholder} /></label>
        {error && <p role="alert">{error}</p>}
        <div className="taff-dialog__actions">
          <button type="button" className="taff-btn" onClick={onClose}>{t.cancel}</button>
          <button type="submit" className="taff-btn taff-btn--main" disabled={busy || (!target && (!topic.trim() || !name.trim()))}>{t.send}</button>
        </div>
      </form>
    </Dialog>
  );
}

/** A discussion that was just opened needs a moment to connect. */
async function sendWhenReady(id: string, text: string, note: string | null) {
  for (let tries = 0; ; tries += 1) {
    try {
      return await roomsApi.send(id, "claaky", text, note);
    } catch (err) {
      if (err !== "offline" || tries === 10) throw err;
      await new Promise((resolve) => window.setTimeout(resolve, 400));
    }
  }
}

function CopyLink({ link, label, done }: { link: string; label: string; done: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" className="taff-btn taff-btn--main" onClick={() => void navigator.clipboard.writeText(link).then(() => setCopied(true), console.error)}>
      {copied ? done : label}
    </button>
  );
}
