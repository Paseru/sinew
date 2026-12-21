import { useEffect, useState } from "react";
import { api } from "../../lib/ipc";
import { useT } from "../../lib/i18n";

/** Tells the user where the RLM agent works and what isolation actually means. */
export function RlmBanner({
  workspacePath,
  conversationId,
}: {
  workspacePath: string;
  conversationId: string;
}) {
  const t = useT();
  const [worktree, setWorktree] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    api
      .getRlmBinding(workspacePath, conversationId)
      .then((b) => alive && setWorktree(b?.worktreePath ?? null))
      .catch(() => alive && setWorktree(null));
    return () => {
      alive = false;
    };
  }, [workspacePath, conversationId]);
  if (worktree === undefined) return null;
  return (
    <div className="rlm-banner" role="note">
      <strong>{t.chat.rlmBanner.title}</strong>
      {worktree ? (
        <span>
          {t.chat.rlmBanner.isolatedBefore}
          <code title={worktree}>{worktree}</code>
          {t.chat.rlmBanner.isolatedAfter}
          {t.chat.rlmBanner.modesNote}
        </span>
      ) : (
        <span>{t.chat.rlmBanner.noWorktree}</span>
      )}
    </div>
  );
}
