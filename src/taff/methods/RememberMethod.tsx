import { useEffect, useState } from "react";
import { Icon } from "@iconify/react";
import { lastAssistantText } from "../../components/chat/ChatSurface";
import { thinkingFromRef } from "../../lib/models";
import type { SpaceChat } from "../chat/useSpaceChat";
import { useText } from "../useText";
import { methodsApi, type Draft } from "./api";
import { MethodDialog } from "./MethodDialog";
import { METHODS_TEXT } from "./text";
import "./methods.css";

/**
 * "Retenir cette façon de faire": asks Claaky, in the same conversation, to write the method, then opens the form
 * for the user to check. Nothing is saved before the user clicks "Enregistrer".
 */
export function RememberMethod({ chat, projectId }: { chat: SpaceChat; projectId: string | null }) {
  const t = useText(METHODS_TEXT);
  const active = chat.boot?.activeConversation;
  const [asked, setAsked] = useState<{ id: string; length: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [form, setForm] = useState<{ draft: Draft; maxChars: number } | null>(null);

  const history = active?.history;
  const ended = asked !== null && active?.id === asked.id && !chat.running.has(asked.id);
  const answered = ended && (history?.length ?? 0) >= asked.length + 2;
  // The saved conversation arrives just after the end of a turn; without an answer by then, the turn was stopped.
  useEffect(() => {
    if (!ended || answered) return;
    const timer = setTimeout(() => {
      setAsked(null);
      setFailed(true);
    }, 3000);
    return () => clearTimeout(timer);
  }, [ended, answered]);
  useEffect(() => {
    if (!answered || !history) return;
    setAsked(null);
    Promise.all([methodsApi.fromReply(lastAssistantText(history)), methodsApi.list(projectId)]).then(([draft, view]) => {
      if (draft) setForm({ draft: { ...draft, projectId: null }, maxChars: view.maxMethodChars });
      else setFailed(true);
    }, (err) => {
      console.error(err);
      setFailed(true);
    });
  }, [answered, history, projectId]);

  if (!active || !active.history.some((message) => message.role === "assistant")) return null;

  const ask = () => {
    const model = active.modeModelSettings.act;
    setFailed(false);
    setAsked({ id: active.id, length: active.history.length });
    chat.send(t.rememberAsk, [], model, thinkingFromRef(model), "act").catch((err) => {
      console.error(err);
      setAsked(null);
      setFailed(true);
    });
  };

  return (
    <div className="taff-remember">
      {failed && (
        <p role="alert">
          {t.rememberFailed}
          <button type="button" aria-label={t.rememberDismiss} onClick={() => setFailed(false)}>×</button>
        </p>
      )}
      <button type="button" disabled={asked !== null} onClick={ask}>
        <Icon icon="solar:bookmark-linear" width={15} height={15} />
        {asked ? t.remembering : t.remember}
      </button>
      {form && (
        <MethodDialog
          initial={form.draft}
          title={t.newTitle}
          projectId={projectId}
          maxChars={form.maxChars}
          onClose={() => setForm(null)}
          onSave={(draft) => methodsApi.save(draft).then(() => setForm(null))}
        />
      )}
    </div>
  );
}
