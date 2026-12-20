import { useEffect, useRef, useState } from "react";
import { normalizePairingCode, PAIRING_CODE_LENGTH } from "../protocol/crypto";
import type { Remote } from "../state";

export function PairScreen({ remote, initialCode }: { remote: Remote; initialCode: string }) {
  const [code, setCode] = useState(initialCode);
  const [pending, setPending] = useState(false);
  const [verification, setVerification] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(remote.revoked ? "Ce Mac a retiré l'accès de cet iPhone. Appaire-le de nouveau." : null);
  const input = useRef<HTMLInputElement>(null);
  const online = remote.connection.relay === "online";

  useEffect(() => {
    if (!initialCode) input.current?.focus();
  }, [initialCode]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (code.length !== PAIRING_CODE_LENGTH || pending) return;
    setPending(true);
    setError(null);
    try {
      await remote.actions.pair(code, setVerification);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setCode("");
      input.current?.focus();
    } finally {
      setPending(false);
      setVerification(null);
    }
  }

  return (
    <main className="onboard">
      <img className="onboard__logo" src="/icons/icon-192.png" alt="" width={84} height={84} />
      <h1>Connecte ton Mac</h1>
      <p className="onboard__lead">
        Sur ton Mac, ouvre Claake Code, touche <strong>Remote</strong> puis <strong>Open pairing</strong>. Entre le code à 8 caractères.
      </p>
      <form className="otp" onSubmit={submit}>
        <label className="otp__boxes" onClick={() => input.current?.focus()}>
          {Array.from({ length: PAIRING_CODE_LENGTH }, (_, i) => (
            <span key={i} className="otp__box" data-filled={i < code.length ? "true" : "false"} data-caret={i === code.length ? "true" : "false"}>
              {code[i] ?? ""}
            </span>
          ))}
          <input
            ref={input}
            className="otp__input"
            value={code}
            onChange={(e) => setCode(normalizePairingCode(e.target.value))}
            autoCapitalize="characters"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            maxLength={PAIRING_CODE_LENGTH}
            aria-label="Code d'appairage"
          />
        </label>
        <button type="submit" className="button button--primary button--wide" disabled={code.length !== PAIRING_CODE_LENGTH || pending || !online}>
          {pending ? "Connexion…" : "Connecter"}
        </button>
      </form>
      {verification && (
        <p className="onboard__note" role="status">
          Sur ton Mac, approuve cet iPhone si tu vois les mêmes chiffres : <strong>{verification}</strong>
        </p>
      )}
      {error && <p className="onboard__error" role="alert">{error}</p>}
      {!online && <p className="onboard__note">Connexion au relais…</p>}
      <p className="onboard__note">Chiffré de bout en bout entre cet iPhone et ton Mac. Le relais ne voit jamais tes messages.</p>
    </main>
  );
}
