import { useCallback, useEffect, useState } from "react";
import { ClaakeCodeMark } from "./components/ClaakeCodeMark";
import { NewModelsPopup } from "./components/NewModelsPopup";
import { TicketResolvedToast } from "./components/TicketResolvedToast";
import { Welcome } from "./components/Welcome";
import { Workspace } from "./components/Workspace";
import { TaffApp } from "./taff/TaffApp";
import { useAppMode } from "./taff/appMode";
import { UpdaterLockScreen } from "./components/UpdaterLockScreen";
import { loadLastWorkspace, recordRecent, deriveName } from "./lib/recents";
import { api } from "./lib/ipc";
import type { UpdateInfo, WorkspaceBootstrap } from "./types";

type AppState =
  | { kind: "boot" }
  | { kind: "update_required"; info: UpdateInfo; autoInstall: boolean }
  | { kind: "welcome" }
  | { kind: "workspace"; bootstrap: WorkspaceBootstrap };

const startsEmpty =
  new URLSearchParams(window.location.search).get("newWindow") === "1";

/// Maximum time we wait on the boot updater check before falling through to
/// the normal flow. Keeps the app responsive on flaky networks — if the
/// update endpoint is unreachable we don't trap the user on a black canvas.
const BOOT_CHECK_TIMEOUT_MS = 10000;
/// Delay before the single retry when the first boot check throws (DNS not
/// ready yet right after wake/login, transient 5xx…).
const BOOT_CHECK_RETRY_DELAY_MS = 1500;

/// Boot updater check: one retry on error, all bounded by
/// `BOOT_CHECK_TIMEOUT_MS`. Resolves `null` on timeout or double failure.
async function bootUpdateCheck(): Promise<UpdateInfo | null> {
  const attempt = async (): Promise<UpdateInfo | null> => {
    try {
      return await api.checkForUpdate();
    } catch {
      await new Promise((r) => window.setTimeout(r, BOOT_CHECK_RETRY_DELAY_MS));
      try {
        return await api.checkForUpdate();
      } catch {
        return null;
      }
    }
  };
  return Promise.race<UpdateInfo | null>([
    attempt(),
    new Promise<null>((resolve) =>
      window.setTimeout(() => resolve(null), BOOT_CHECK_TIMEOUT_MS),
    ),
  ]);
}

export default function App() {
  const [state, setState] = useState<AppState>({ kind: "boot" });
  const [bootError, setBootError] = useState<string | null>(null);
  const mode = useAppMode();
  const taff = mode !== "code";
  const [codeShown, setCodeShown] = useState(!taff);
  const codePath = state.kind === "workspace" ? state.bootstrap.workspace.path : null;

  // Back in Code: the window title and the remote control must follow its workspace again.
  useEffect(() => {
    if (taff) return;
    setCodeShown(true);
    if (codePath) void api.openWorkspace(codePath).catch(console.error);
  }, [taff]);

  const openWorkspace = useCallback(async (path: string) => {
    setBootError(null);
    try {
      const bootstrap = await api.openWorkspace(path);
      recordRecent(bootstrap.workspace.path, bootstrap.workspace.name);
      setState({ kind: "workspace", bootstrap });
    } catch (err) {
      setBootError(String(err));
    }
  }, []);

  // Boot sequence, in order:
  //   1. Updater gate — race the check against a short timeout. If an
  //      update is available we render <UpdaterLockScreen /> and stop;
  //      the user can only install or quit (no "Later", no "Skip").
  //   2. Auto-open last workspace (existing behaviour) when no update is
  //      pending. Silent fallback to Welcome on any failure.
  // The whole thing runs once at mount; the in-session <UpdateBadge />
  // still handles mid-session checks via its own 30 min interval.
  useEffect(() => {
    let cancelled = false;

    (async () => {
      // 1. Updater gate.
      try {
        const info = await bootUpdateCheck();
        if (cancelled) return;
        if (info && info.available && info.version) {
          setState({ kind: "update_required", info, autoInstall: false });
          return;
        }
      } catch {
        // Silent: a failed check (offline, server down, manifest 5xx)
        // shouldn't prevent the app from booting. The mid-session badge
        // will retry later, and the next launch will re-gate cleanly.
      }

      // 2. Auto-open last workspace, falling back to Welcome.
      if (cancelled) return;
      if (startsEmpty) {
        setState({ kind: "welcome" });
        return;
      }
      const last = loadLastWorkspace();
      if (!last) {
        setState({ kind: "welcome" });
        return;
      }
      try {
        const bootstrap = await api.openWorkspace(last);
        if (cancelled) return;
        recordRecent(bootstrap.workspace.path, bootstrap.workspace.name);
        setState({ kind: "workspace", bootstrap });
      } catch {
        if (!cancelled) setState({ kind: "welcome" });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // Mid-session escalation: when the <UpdateBadge /> in Workspace fires
  // "claakecode:install-update" (user clicked "Install & restart" in the
  // popover), we swap the whole window to the lock screen with
  // `autoInstall` enabled. From there the screen runs the same download
  // → install → auto-restart flow as the boot gate. This means the
  // policy is identical regardless of entry point: once the user
  // commits to installing, Claake Code becomes uninteractive until the update
  // is applied or they quit.
  useEffect(() => {
    const handler = (event: CustomEvent<{ info: UpdateInfo }>) => {
      const info = event.detail?.info;
      if (!info || !info.available || !info.version) return;
      setState({ kind: "update_required", info, autoInstall: true });
    };
    window.addEventListener(
      "claakecode:install-update",
      handler as EventListener,
    );
    return () =>
      window.removeEventListener(
        "claakecode:install-update",
        handler as EventListener,
      );
  }, []);

  // Sinew Design launch popup removed — no longer shown on boot.

  const backToWelcome = useCallback(() => {
    void api.resetWindowTitle().catch(() => {
      // best-effort; leaving the previous title is harmless
    });
    setState({ kind: "welcome" });
  }, []);

  if (state.kind === "boot") {
    // Minimal splash while the updater check resolves. Pure canvas — the
    // real updater UI (or Welcome) takes over within a few hundred ms on
    // a healthy network, ~4s worst case before the timeout fires.
    return (
      <div className="app-boot" aria-hidden="true">
        <ClaakeCodeMark size={44} decorative className="app-boot__mark" />
      </div>
    );
  }

  if (state.kind === "update_required") {
    return (
      <UpdaterLockScreen info={state.info} autoInstall={state.autoInstall} />
    );
  }

  // Code stays mounted behind Taff: its terminals and unsaved files survive the switch.
  return (
    <>
      <NewModelsPopup />
      <TicketResolvedToast />
      {mode !== "code" && <TaffApp mode={mode} />}
      {(codeShown || !taff) && (
        <div className="app-code" hidden={taff}>
          {state.kind === "welcome" ? (
            <Welcome onPick={openWorkspace} error={bootError} deriveName={deriveName} />
          ) : (
            <Workspace
              bootstrap={state.bootstrap}
              onSwitchWorkspace={backToWelcome}
              onBootstrapReplace={(b) => setState({ kind: "workspace", bootstrap: b })}
            />
          )}
        </div>
      )}
    </>
  );
}
