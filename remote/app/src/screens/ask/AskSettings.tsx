import { useEffect, useRef, useState } from "react";
import { askApi, type AskUser, type ProviderAccount } from "../../ask/api";
import { fromBase64Url } from "../../protocol/crypto";
import { pushSupported } from "../../state";
import { Row, Toggle } from "../Settings";
import { SUBSCRIPTIONS, connectedAccounts, refreshAccounts, type Subscription } from "../../ask/models";
import { clearKey, connect, getKey, setKey } from "../../ask/openrouter";
import { Spinner } from "../../ui/common";
import { Icon } from "../../ui/Icon";
import { Sheet } from "../../ui/Sheet";
import { Avatar } from "./AskHome";

export function AskSettings({ open, user, onClose, onSignOut, onError }: {
  open: boolean;
  user: AskUser;
  onClose(): void;
  onSignOut(): void;
  onError(err: unknown): void;
}) {
  const [connected, setConnected] = useState(() => Boolean(getKey()));
  const [pasted, setPasted] = useState("");
  useEffect(() => {
    if (open) setConnected(Boolean(getKey()));
  }, [open]);

  return (
    <Sheet open={open} title="Réglages" onClose={onClose}>
      <section className="group">
        <div className="group__body">
          <div className="row row--static ask-account">
            <Avatar user={user} size={44} />
            <span className="row__text">
              <strong>{user.name || user.login}</strong>
              <span>@{user.login} · GitHub</span>
            </span>
          </div>
        </div>
      </section>

      <Subscriptions open={open} onError={onError} />

      <TicketNotifications open={open} onError={onError} />

      <section className="group">
        <h2 className="group__title">OpenRouter</h2>
        <div className="group__body">
          {connected ? (
            <>
              <div className="row row--static">
                <span className="row__icon" data-tone="ok"><Icon name="check" size={18} stroke={2.4} /></span>
                <span className="row__text">
                  <strong>OpenRouter connecté</strong>
                  <span>Ta clé reste sur ce téléphone.</span>
                </span>
              </div>
              <button
                type="button"
                className="row row--danger row--compact"
                onClick={() => {
                  clearKey();
                  setConnected(false);
                  void refreshAccounts();
                }}
              >
                <span className="row__text"><strong>Déconnecter OpenRouter</strong></span>
              </button>
            </>
          ) : (
            <div className="ask-openrouter">
              <button type="button" className="button button--primary button--wide" onClick={() => void connect().catch(onError)}>
                Se connecter avec OpenRouter
              </button>
              <form
                className="ask-openrouter__paste"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!pasted.trim().startsWith("sk-or-")) return onError(new Error("Une clé OpenRouter commence par sk-or-."));
                  setKey(pasted);
                  setPasted("");
                  setConnected(true);
                  void refreshAccounts();
                }}
              >
                <input
                  className="ask-input"
                  value={pasted}
                  onChange={(e) => setPasted(e.target.value)}
                  placeholder="ou colle une clé sk-or-…"
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                />
                <button type="submit" className="button" disabled={!pasted.trim()}>OK</button>
              </form>
            </div>
          )}
        </div>
        <p className="group__footer">
          Chaque testeur utilise son propre compte OpenRouter. Les modèles gratuits ne coûtent rien ; ta clé n'est jamais envoyée au serveur de Claake.
        </p>
      </section>

      <section className="group">
        <div className="group__body">
          <button type="button" className="row row--danger row--compact" onClick={onSignOut}>
            <span className="row__text"><strong>Se déconnecter</strong></span>
          </button>
        </div>
      </section>
    </Sheet>
  );
}

/** Shown only when the server confirms the admin role; everyone else gets a 403 and sees nothing. */
function TicketNotifications({ open, onError }: { open: boolean; onError(err: unknown): void }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  // Loaded beforehand: iOS only asks for permission when subscribe() runs straight from the tap.
  const vapidKey = useRef<string | null>(null);

  useEffect(() => {
    if (!open || !pushSupported()) return;
    let live = true;
    askApi.ticketPushStatus().then((on) => live && setEnabled(on), () => live && setEnabled(null));
    void fetch("/vapid-public-key", { cache: "no-store" })
      .then((response) => response.json())
      .then((body: { publicKey: string | null }) => (vapidKey.current = body.publicKey))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [open]);

  if (enabled === null) return null;

  async function change(next: boolean) {
    setBusy(true);
    try {
      const registration = await navigator.serviceWorker.ready;
      // The subscription is shared with Remote notifications: turning tickets off keeps it on this iPhone.
      const current = await registration.pushManager.getSubscription();
      if (!next) {
        if (current) setEnabled(await askApi.disableTicketPush(current.endpoint));
        else setEnabled(false);
        return;
      }
      if (!vapidKey.current) throw new Error("Les notifications ne sont pas configurées sur le serveur.");
      const subscription = current ?? (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64Url(vapidKey.current) }));
      setEnabled(await askApi.enableTicketPush(subscription.toJSON()));
    } catch (err) {
      onError(Notification.permission === "denied" ? new Error("Notifications refusées : autorise-les dans Réglages › Notifications › Claake.") : err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="group">
      <h2 className="group__title">Administration</h2>
      <div className="group__body">
        <Row icon="bell" tone="bell" title="Nouveaux tickets" detail="Une notification discrète, sans le contenu du ticket.">
          <Toggle on={enabled} disabled={busy} onChange={(next) => void change(next)} />
        </Row>
      </div>
    </section>
  );
}

type Pending = { provider: Subscription; loginId?: string; url?: string; userCode?: string; asKey?: boolean };

// iOS can reload the installed web app while the user signs in in Safari: keep the started sign-in
// (the server keeps it 15 minutes) so coming back to the settings resumes it.
const PENDING_KEY = "claake.ask.pendingLogin";
const PENDING_TTL_MS = 14 * 60 * 1000;
function savedPending(): Pending | null {
  try {
    const saved = JSON.parse(localStorage.getItem(PENDING_KEY) ?? "null") as { pending: Pending; at: number } | null;
    return saved && Date.now() - saved.at < PENDING_TTL_MS ? saved.pending : null;
  } catch {
    return null;
  }
}
function keepPending(pending: Pending | null) {
  if (pending?.loginId) localStorage.setItem(PENDING_KEY, JSON.stringify({ pending, at: Date.now() }));
  else localStorage.removeItem(PENDING_KEY);
}

/** Claude, ChatGPT, Gemini, Kimi, Mistral and Grok: connected once from here, kept encrypted by the server. */
function Subscriptions({ open, onError }: { open: boolean; onError(err: unknown): void }) {
  const [accounts, setAccounts] = useState<ProviderAccount[] | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      void connectedAccounts().then(setAccounts);
      setPending(savedPending());
    } else setPending(null);
  }, [open]);

  function cancel() {
    keepPending(null);
    setPending(null);
  }

  async function done() {
    cancel();
    setInput("");
    setAccounts(await refreshAccounts());
  }

  async function begin(provider: Subscription, asKey = false) {
    setInput("");
    const signIn = SUBSCRIPTIONS.find((s) => s.id === provider)!.signIn;
    keepPending(null);
    setPending({ provider, asKey });
    if (signIn === "key" || asKey) return;
    try {
      const started = await askApi.startProviderLogin(provider);
      setPending((p) => {
        if (p?.provider !== provider) return p;
        keepPending({ provider, ...started });
        return { provider, ...started };
      });
    } catch (err) {
      cancel();
      onError(err);
    }
  }

  async function finish() {
    if (!pending || busy) return;
    setBusy(true);
    try {
      if (pending.asKey || SUBSCRIPTIONS.find((s) => s.id === pending.provider)!.signIn === "key") await askApi.saveProviderKey(pending.provider, input);
      else await askApi.finishProviderLogin(pending.provider, pending.loginId!, input);
      await done();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  }

  // Kimi confirms on its own page: ask the server every few seconds until it is done.
  useEffect(() => {
    if (pending?.provider !== "kimi" || !pending.loginId) return;
    const timer = window.setInterval(() => {
      askApi
        .finishProviderLogin("kimi", pending.loginId!)
        .then((r) => (r.connected ? done() : undefined))
        .catch((err) => {
          cancel();
          onError(err);
        });
    }, 5000);
    return () => window.clearInterval(timer);
  }, [pending?.provider, pending?.loginId]);

  return (
    <section className="group ask-subscriptions">
      <h2 className="group__title">Abonnements</h2>
      <div className="group__body">
        {SUBSCRIPTIONS.map((s) => {
          const account = accounts?.find((a) => a.provider === s.id);
          const active = pending?.provider === s.id;
          const keyMode = s.signIn === "key" || (active && pending.asKey);
          return (
            <div key={s.id} className="ask-sub" data-open={active}>
              <div className="row row--compact row--static">
                <span className="ask-sub__mono" aria-hidden="true">{s.label.charAt(0)}</span>
                <span className="row__text">
                  <strong>{s.label}</strong>
                  <span>{account ? account.label ?? "Connecté" : s.plan}</span>
                </span>
                {accounts === null ? (
                  <Spinner size={16} />
                ) : account ? (
                  <button
                    type="button"
                    className="ask-sub__action ask-sub__action--quiet"
                    onClick={() => void askApi.disconnectProvider(s.id).then(done).catch(onError)}
                  >
                    Retirer
                  </button>
                ) : (
                  <button type="button" className="ask-sub__action" onClick={() => (active ? cancel() : void begin(s.id))}>
                    {active ? "Annuler" : "Connecter"}
                  </button>
                )}
              </div>
              {active && (
                <div className="ask-sub__panel">
                  {keyMode ? (
                    <p>
                      Crée une clé sur <a href={`https://${s.keyUrl}`} target="_blank" rel="noreferrer">{s.keyUrl!.split("/")[0]}</a>, puis colle-la ici.
                      {s.signIn !== "key" && " Elle remplace ton abonnement."}
                    </p>
                  ) : !pending.url ? (
                    <Spinner size={18} />
                  ) : s.signIn === "device" ? (
                    <>
                      <p>Ouvre Kimi et confirme ce code. Cette page se met à jour toute seule.</p>
                      <strong className="ask-sub__code">{pending.userCode}</strong>
                      <a className="button button--primary button--wide" href={pending.url} target="_blank" rel="noreferrer">Ouvrir Kimi</a>
                    </>
                  ) : (
                    <>
                      <a className="button button--primary button--wide" href={pending.url} target="_blank" rel="noreferrer">
                        1. Se connecter à {s.label}
                      </a>
                      <p>
                        {s.id === "anthropic"
                          ? "2. Copie le code affiché à la fin, puis colle-le ici."
                          : "2. À la fin, la page ne s'ouvre pas (adresse localhost) : c'est normal. Copie son adresse et colle-la ici."}
                      </p>
                    </>
                  )}
                  {s.signIn !== "device" && (pending.url || keyMode) && (
                    <form
                      className="ask-openrouter__paste"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void finish();
                      }}
                    >
                      <input
                        className="ask-input"
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                        placeholder={keyMode ? `Clé API ${s.label}` : s.id === "anthropic" ? "Code Claude" : "http://localhost…"}
                        autoComplete="off"
                        autoCapitalize="off"
                        spellCheck={false}
                      />
                      {!input.trim() && navigator.clipboard?.readText && (
                        <button
                          type="button"
                          className="button"
                          onClick={() => void navigator.clipboard.readText().then((text) => setInput(text.trim())).catch(() => {})}
                        >
                          Coller
                        </button>
                      )}
                      <button type="submit" className="button" disabled={!input.trim() || busy}>
                        {busy ? <Spinner size={14} /> : "OK"}
                      </button>
                    </form>
                  )}
                  {s.signIn === "paste" && (
                    <button type="button" className="ask-sub__action ask-sub__action--quiet" onClick={() => void begin(s.id, !pending.asKey)}>
                      {pending.asKey ? `Utiliser mon abonnement ${s.label}` : "Utiliser une clé API à la place"}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <p className="group__footer">
        Connecte tes abonnements une fois : le serveur de Claake garde tes accès chiffrés et les utilise pour toi, même quand ton Mac est éteint.
        Ces abonnements sont prévus pour les apps de chaque service, qui peuvent limiter cet usage.
      </p>
    </section>
  );
}
