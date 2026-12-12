import { useEffect, useState } from "react";
import { Icon } from "@iconify/react";
import type { AccountStatus } from "../types";
import { api } from "../lib/ipc";
import { useT } from "../lib/i18n";

export const ACCOUNT_CHANGED_EVENT = "claakecode:account-changed";

export function publishAccount(account: AccountStatus) {
  window.dispatchEvent(new CustomEvent<AccountStatus>(ACCOUNT_CHANGED_EVENT, { detail: account }));
}

type Props = {
  onStatus: (account: AccountStatus | null) => void;
  onOpenAccount: () => void;
};

/** Title bar account avatar, pinned to the top-right corner. The session is stored by the backend, so it survives restarts. */
export function AccountButton({ onStatus, onOpenAccount }: Props) {
  const t = useT().sections.account;
  const [account, setAccount] = useState<AccountStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const apply = (next: AccountStatus | null) => {
      setAccount(next);
      onStatus(next);
    };
    const refresh = () => void api.accountStatus().then(apply).catch(() => apply(null));
    const onChanged = (event: Event) => apply((event as CustomEvent<AccountStatus>).detail);
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener(ACCOUNT_CHANGED_EVENT, onChanged);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener(ACCOUNT_CHANGED_EVENT, onChanged);
    };
  }, [onStatus]);

  const signIn = async () => {
    setBusy(true);
    try {
      publishAccount(await api.accountSignIn());
    } catch (err) {
      console.error("[account] sign-in failed", err);
      onOpenAccount();
    } finally {
      setBusy(false);
    }
  };

  if (account?.signedIn) {
    const login = account.login ?? "";
    return (
      <button type="button" className="titlebar__account" onClick={onOpenAccount} title={t.signedInAs(login)} aria-label={t.signedInAs(login)}>
        <span className="titlebar__avatar" aria-hidden>{login.slice(0, 1).toUpperCase() || "?"}</span>
      </button>
    );
  }
  return (
    <button type="button" className="titlebar__account" disabled={busy} onClick={() => void signIn()} title={t.signIn} aria-label={t.signIn}>
      <Icon icon="mdi:github" width={18} height={18} />
    </button>
  );
}
