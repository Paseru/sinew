import { useEffect, useRef, useState, type FormEvent } from "react";
import { Icon } from "@iconify/react";
import { BlobAvatar, shortRelativeTime } from "../../components/BlobAvatar";
import { AssistantMarkdown } from "../../components/chat/VoiceBar";
import { useLanguage } from "../../lib/i18n";
import type { SliceProps } from "../slices";
import { ConfirmDialog } from "../spaces/SpaceDialogs";
import { usePresent } from "../usePresent";
import { useText } from "../useText";
import { roomsApi, useRooms, type Room, type RoomMessage } from "./api";
import { EnterDialog } from "./EnterDialog";
import { roomError, ROOMS_TEXT } from "./text";
import "./rooms.css";

type OpenDialog = { kind: "create" | "join" | "leave" };

/** Discussions with colleagues: the list, and the open one. */
export function DiscussionsPage({ startChat }: SliceProps) {
  const t = useText(ROOMS_TEXT);
  const rooms = useRooms();
  const [chosen, setChosen] = useState<string | null>(null);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const room = rooms?.find((entry) => entry.id === chosen) ?? rooms?.[0];
  const close = () => setDialog(null);
  if (!rooms) return null;
  return (
    <section className="taff-rooms">
      {rooms.length === 0 ? (
        <div className="taff-rooms__none">
          <h1>{t.title}</h1>
          <p>{t.intro}</p>
          <p><small>{t.privacy}</small></p>
          <div>
            <button type="button" className="taff-btn taff-btn--main" onClick={() => setDialog({ kind: "create" })}>{t.create}</button>
            <button type="button" className="taff-btn" onClick={() => setDialog({ kind: "join" })}>{t.join}</button>
          </div>
        </div>
      ) : (
        <>
          <nav aria-label={t.title}>
            <h1>{t.title}</h1>
            <ul className="conv-list">
              {rooms.map((entry) => (
                <li key={entry.id} className="conv-row taff-row" data-active={entry.id === room?.id}>
                  <span className="conv-row__avatar"><BlobAvatar seed={entry.id} size={22} /></span>
                  <button type="button" className="conv-row__text taff-row__open" aria-current={entry.id === room?.id || undefined} onClick={() => setChosen(entry.id)}>
                    <span className="conv-row__line">
                      <span className="conv-row__title">{entry.name}</span>
                      <span className="conv-row__time" data-news={entry.unread > 0 || undefined}>
                        {entry.unread > 0 ? entry.unread : entry.last && shortRelativeTime(entry.last.at)}
                      </span>
                    </span>
                    <span className="conv-row__sub">{entry.last ? summary(t, entry.last) : t.lines[entry.line]}</span>
                  </button>
                </li>
              ))}
            </ul>
            <button type="button" className="taff-btn" onClick={() => setDialog({ kind: "create" })}>{t.create}</button>
            <button type="button" className="taff-btn" onClick={() => setDialog({ kind: "join" })}>{t.join}</button>
          </nav>
          {room && <Discussion key={room.id} room={room} onLeave={() => setDialog({ kind: "leave" })} onAsk={(message) => startChat(t.quote(message.name, message.text))} />}
        </>
      )}
      {(dialog?.kind === "create" || dialog?.kind === "join") && (
        <EnterDialog join={dialog.kind === "join"} onClose={close} onEntered={(id) => {
          setChosen(id);
          close();
        }} />
      )}
      {dialog?.kind === "leave" && room && (
        <ConfirmDialog title={room.owner ? t.close : t.leave} message={room.owner ? t.closeConfirm(room.name) : t.leaveConfirm(room.name)}
          confirm={room.owner ? t.close : t.leave} onClose={close}
          onConfirm={() => roomsApi.leave(room.id).then(close, (err) => Promise.reject(roomError(t, err)))} />
      )}
    </section>
  );
}

type T = (typeof ROOMS_TEXT)["fr"];
const summary = (t: T, message: RoomMessage) =>
  message.kind === "joined" ? t.joined(message.name) : `${message.mine ? t.you : message.name} : ${message.note ?? message.text}`;

function Discussion({ room, onLeave, onAsk }: { room: Room; onLeave: () => void; onAsk: (message: RoomMessage) => void }) {
  const t = useText(ROOMS_TEXT);
  const language = useLanguage();
  const [messages, setMessages] = useState<RoomMessage[]>([]);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<{ text: string; failed?: boolean } | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const last = room.last?.n;

  useEffect(() => {
    roomsApi.messages(room.id).then(setMessages).catch(console.error);
  }, [room.id, last]);
  const present = usePresent();
  useEffect(() => {
    if (present && room.unread > 0) roomsApi.seen(room.id).catch(console.error);
  }, [present, room.id, room.unread]);
  useEffect(() => {
    // In recent browsers this returns a promise, which an effect must not return.
    void end.current?.scrollIntoView({ block: "end" });
  }, [messages]);

  const attempt = (action: Promise<string | null>) =>
    action.then((done) => setNotice(done ? { text: done } : null), (err) => {
      console.error(err);
      setNotice({ text: roomError(t, err), failed: true });
    });
  const send = (event?: FormEvent) => {
    event?.preventDefault();
    if (!text.trim() || sending) return;
    setSending(true);
    const sent = roomsApi.send(room.id, "text", text).then(() => {
      setText("");
      return null;
    });
    void attempt(sent).finally(() => setSending(false));
  };
  const when = (at: number) => new Intl.DateTimeFormat(language, { dateStyle: "short", timeStyle: "short" }).format(at);

  return (
    <div className="taff-room">
      <header>
        <h2>{room.name}</h2>
        {t.lines[room.line] && <p role="status">{t.lines[room.line]}</p>}
        {room.line !== "closed" && (
          <button type="button" className="taff-btn" onClick={() => void attempt(navigator.clipboard.writeText(room.link).then(() => t.copied))}>
            <Icon icon="solar:user-plus-linear" width={16} height={16} />
            {t.invite}
          </button>
        )}
        <button type="button" className="taff-btn" onClick={onLeave}>{room.owner && room.line !== "closed" ? t.close : t.leave}</button>
      </header>
      <div className="taff-room__messages">
        {messages.length === 0 && room.line === "online" && <p className="taff-room__empty">{t.empty}</p>}
        {messages.map((message) => message.kind === "joined" ? (
          <p key={message.n} className="taff-room__joined">{t.joined(message.name)}</p>
        ) : (
          <article key={message.n} data-mine={message.mine || undefined}>
            <header>
              <strong>{message.mine ? t.you : message.name}</strong>
              <time>{when(message.at)}</time>
              {!message.mine && <button type="button" onClick={() => onAsk(message)}>{t.askClaaky}</button>}
            </header>
            {message.note && <p>{message.note}</p>}
            {message.kind === "claaky" ? (
              <div className="taff-room__claaky">
                <small>{message.mine ? t.claakyMine : t.claaky(message.name)}</small>
                <AssistantMarkdown text={message.text} onOpenFile={() => {}} />
              </div>
            ) : <p>{message.text}</p>}
          </article>
        ))}
        <div ref={end} />
      </div>
      {notice && <p className="taff-room__notice" role={notice.failed ? "alert" : "status"}>{notice.text}</p>}
      {room.line !== "closed" && (
        <form onSubmit={send}>
          <textarea rows={2} value={text} readOnly={sending} placeholder={t.write} aria-label={t.write} onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
              e.preventDefault();
              send();
            }} />
          <button type="submit" className="taff-btn taff-btn--main" disabled={!text.trim() || sending}>{t.send}</button>
        </form>
      )}
    </div>
  );
}
