import { useEffect, useState } from "react";
import { api } from "../lib/ipc";
import {
  AFK_IDLE_MS,
  MAX_PARTY_MEMBERS,
  MAX_PARTY_MESSAGE_CHARS,
  sortFriendsForLobby,
  type PartyFriend,
  type PartyPublishMode,
  type PartyStateView,
} from "../lib/party";

/** Dedicated Settings → Party page: guardrails, publish mode, context digest, and friends roster. */
export function PartySection({ workspacePath }: { workspacePath: string }) {
  const [state, setState] = useState<PartyStateView | null>(null);
  const [friends, setFriends] = useState<PartyFriend[]>([]);
  const [friendInput, setFriendInput] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      setError(null);
      const [st, list] = await Promise.all([
        workspacePath ? api.partyGetState(workspacePath) : Promise.resolve(null),
        api.partyListFriends(),
      ]);
      setState(st);
      setFriends(list);
    } catch (err) {
      setError(String(err));
    }
  };

  useEffect(() => {
    void load();
  }, [workspacePath]);

  const updatePolicy = async (
    shareContext: boolean,
    mode: PartyPublishMode,
    maxAutoReplies: number,
  ) => {
    if (!workspacePath) return;
    try {
      setError(null);
      setState(await api.partySetPolicy(workspacePath, shareContext, mode, maxAutoReplies));
    } catch (err) {
      setError(String(err));
    }
  };

  const addFriend = async () => {
    if (!friendInput.trim()) return;
    try {
      setError(null);
      setFriends(await api.partyAddFriend(friendInput.trim()));
      setFriendInput("");
    } catch (err) {
      setError(String(err));
    }
  };

  return (
    <section className="md party-settings" aria-labelledby="party-settings-title">
      <h2 id="party-settings-title" className="md__title">
        Party (amis &amp; chat commun)
      </h2>
      <p className="python-runtime__muted">
        Jusqu&apos;à {MAX_PARTY_MEMBERS} développeurs sur le même dépôt. Chaque agent tourne localement avec les clés et quotas de son propre développeur, sur une branche isolée.
      </p>

      {error && (
        <p className="python-runtime__error" role="alert">
          {error}
        </p>
      )}

      <div className="party-settings__grid">
        <div className="party-settings__stat">
          <span className="party-settings__stat-k">Capacité</span>
          <span className="party-settings__stat-v">Max {MAX_PARTY_MEMBERS} membres / Party</span>
        </div>
        <div className="party-settings__stat">
          <span className="party-settings__stat-k">Anti sur-input</span>
          <span className="party-settings__stat-v">≤ {MAX_PARTY_MESSAGE_CHARS} car. / msg · digest ≤ 1 600 car.</span>
        </div>
        <div className="party-settings__stat">
          <span className="party-settings__stat-k">Présence &amp; Vu</span>
          <span className="party-settings__stat-v">AFK après {Math.round(AFK_IDLE_MS / 60_000)} min · Vu si visible</span>
        </div>
        <div className="party-settings__stat">
          <span className="party-settings__stat-k">Sécurité</span>
          <span className="party-settings__stat-v">E2EE X25519+AES-GCM · secrets masqués</span>
        </div>
      </div>

      <div className="md-card md-card--wide">
        <h3 style={{ marginTop: 0 }}>Contrôle des agents (Classique &amp; RLM)</h3>
        {!state?.active ? (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <p className="python-runtime__muted" style={{ margin: 0 }}>
              Aucune Party active sur ce dépôt. Ouvre la Party au centre pour créer un salon ou inviter un ami.
            </p>
            <button
              type="button"
              className="party-btn party-btn--primary"
              onClick={() => window.dispatchEvent(new Event("claakecode:open-party"))}
            >
              Ouvrir Party au centre
            </button>
          </div>
        ) : (
          <>
            <div className="party-settings__row">
              <div>
                <strong>Partager le condensé avec mon agent</strong>
                <div className="python-runtime__muted">
                  Injecte uniquement un bloc borné &lt;party_context untrusted=&quot;true&quot;&gt; dans tes tours Classique et RLM.
                </div>
              </div>
              <input
                type="checkbox"
                checked={state.shareContextWithAgent}
                onChange={(e) =>
                  void updatePolicy(e.target.checked, state.publishMode, state.maxAutoReplies)
                }
              />
            </div>

            <div className="party-settings__row">
              <div>
                <strong>Mode de publication vers le chat commun</strong>
                <div className="python-runtime__muted">
                  Manuel recommandé : rien ne part sans ton clic « Envoyer au chat commun ». Auto borné force la lecture seule (max 3 tours).
                </div>
              </div>
              <select
                className="party-select"
                value={state.publishMode}
                onChange={(e) =>
                  void updatePolicy(
                    state.shareContextWithAgent,
                    e.target.value as PartyPublishMode,
                    state.maxAutoReplies,
                  )
                }
              >
                <option value="manual">Manuel (validation humaine)</option>
                <option value="bounded_auto">Auto borné (lecture seule)</option>
              </select>
            </div>

            {state.publishMode === "bounded_auto" && (
              <div className="party-settings__row">
                <div>
                  <strong>Budget de réponses automatiques ({state.autoRepliesUsed}/{state.maxAutoReplies})</strong>
                  <div className="python-runtime__muted">
                    Plafonné à 3 allers-retours max pour éviter toute boucle entre agents.
                  </div>
                </div>
                <input
                  type="range"
                  min={1}
                  max={3}
                  value={state.maxAutoReplies}
                  onChange={(e) =>
                    void updatePolicy(
                      state.shareContextWithAgent,
                      "bounded_auto",
                      Number(e.target.value),
                    )
                  }
                />
              </div>
            )}
          </>
        )}
      </div>

      <div className="md-card md-card--wide">
        <h3 style={{ marginTop: 0 }}>Liste d&apos;amis GitHub</h3>
        <div className="party-input-row" style={{ marginBottom: 10 }}>
          <input
            className="party-input"
            value={friendInput}
            onChange={(e) => setFriendInput(e.target.value)}
            placeholder="Ajouter un ami (@pseudo GitHub)"
            onKeyDown={(e) => {
              if (e.key === "Enter") void addFriend();
            }}
          />
          <button type="button" className="party-btn party-btn--primary" onClick={() => void addFriend()}>
            Ajouter
          </button>
        </div>
        {sortFriendsForLobby(friends).length === 0 ? (
          <p className="python-runtime__muted" style={{ margin: 0 }}>
            Aucun ami ajouté pour le moment.
          </p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {sortFriendsForLobby(friends).map((f) => (
              <div className="party-member-row" key={f.login}>
                <span>
                  <strong>@{f.login}</strong>
                </span>
                <span className={`party-pill ${f.sameRepo ? "party-pill--same" : ""}`}>
                  {f.sameRepo ? "Même repo" : f.online ? "En ligne" : "Hors ligne"}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
