import { useCallback, useEffect, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { Icon } from "@iconify/react";
import QRCodeLib from "qrcode";
import { api } from "../lib/ipc";
import type { RemoteDevice, RemoteStatus } from "../types";
import { useT } from "../lib/i18n";

type Props = {
  initialStatus?: RemoteStatus | null;
  onStatusChange?: (status: RemoteStatus) => void;
};

const REMOTE_STATUS_EVENT = "remote-status-changed";

export function RemotePanel({ initialStatus = null, onStatusChange }: Props) {
  const t = useT();
  const [status, setStatus] = useState<RemoteStatus | null>(initialStatus);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyStatus = useCallback(
    (next: RemoteStatus) => {
      setStatus(next);
      onStatusChange?.(next);
    },
    [onStatusChange],
  );

  const refresh = useCallback(async () => {
    try {
      applyStatus(await api.remoteGetStatus());
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  }, [applyStatus]);

  useEffect(() => {
    if (initialStatus) setStatus(initialStatus);
  }, [initialStatus]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: UnlistenFn | null = null;
    void listen<RemoteStatus>(REMOTE_STATUS_EVENT, (event) => {
      applyStatus(event.payload);
    }).then((nextUnlisten) => {
      if (cancelled) nextUnlisten();
      else unlisten = nextUnlisten;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [applyStatus]);

  const runAction = useCallback(
    async (action: () => Promise<RemoteStatus>) => {
      setBusy(true);
      try {
        applyStatus(await action());
        setError(null);
      } catch (err) {
        setError(String(err));
      } finally {
        setBusy(false);
      }
    },
    [applyStatus],
  );

  const setEnabled = useCallback(
    (enabled: boolean) => runAction(() => api.remoteSetEnabled(enabled)),
    [runAction],
  );
  const startPairing = useCallback(
    () => runAction(() => api.remoteStartPairing()),
    [runAction],
  );
  const resolvePairing = useCallback(
    (phoneConnId: string, approve: boolean) =>
      runAction(() => api.remoteResolvePairing(phoneConnId, approve)),
    [runAction],
  );
  const stopPairing = useCallback(
    () => runAction(() => api.remoteStopPairing()),
    [runAction],
  );

  const revokeDevice = useCallback(
    (device: RemoteDevice) => {
      if (
        !window.confirm(t.app.remote.confirmRevoke(device.name))
      ) {
        return;
      }
      void runAction(() => api.remoteRevokeDevice(device.id));
    },
    [runAction, t],
  );

  const enabled = status?.enabled ?? false;
  const pairing = status?.pairing ?? null;
  const approval = status?.pendingApproval ?? null;
  const devices = status?.devices ?? [];
  const activeDevices = devices.filter((device) => !device.revokedAtMs);
  const revokedDevices = devices.filter((device) => device.revokedAtMs);
  const onlineCount = activeDevices.filter((device) => device.connected).length;

  return (
    <div className="remote-panel">
      <div className="remote-panel__inner">
        <header className="remote-panel__head">
          <div className="remote-panel__head-text">
            <h1>{t.app.remote.title}</h1>
            <p>
              {t.app.remote.intro}
            </p>
          </div>
          <button
            type="button"
            className="remote-panel__switch"
            role="switch"
            aria-checked={enabled}
            data-on={enabled ? "true" : "false"}
            disabled={busy || !status}
            onClick={() => setEnabled(!enabled)}
            title={enabled ? t.app.remote.disable : t.app.remote.enable}
          >
            <span className="remote-panel__switch-thumb" />
          </button>
        </header>

        <div className="remote-panel__status" role="list">
          <StatusChip
            icon="solar:cloud-linear"
            label={t.app.remote.relay}
            value={status?.relayConnected ? t.app.remote.connected : t.app.remote.offline}
            tone={status?.relayConnected ? "ok" : "off"}
          />
          <StatusChip
            icon="solar:smartphone-linear"
            label={t.app.remote.devices}
            value={
              activeDevices.length === 0
                ? t.app.remote.nonePaired
                : t.app.remote.onlineCount(onlineCount, activeDevices.length)
            }
            tone={onlineCount > 0 ? "ok" : "off"}
          />
          <StatusChip
            icon="solar:shield-check-linear"
            label={t.app.remote.reachable}
            value={status?.reachable ? t.app.remote.yes : t.app.remote.no}
            tone={status?.reachable ? "ok" : "off"}
          />
        </div>

        {approval && (
          <section className="remote-panel__block remote-panel__approval" role="alertdialog" aria-label={t.app.remote.approveTitle}>
            <div className="remote-panel__block-head">
              <div>
                <h2>{t.app.remote.approveTitle}</h2>
                <p>{t.app.remote.approveBody(approval.deviceName)}</p>
              </div>
            </div>
            <div className="remote-panel__verification" aria-label={t.app.remote.approveDigits}>
              {approval.verification}
            </div>
            <div className="remote-panel__approval-actions">
              <button
                type="button"
                className="settings-pane__btn"
                disabled={busy}
                onClick={() => void resolvePairing(approval.phoneConnId, false)}
              >
                {t.app.remote.reject}
              </button>
              <button
                type="button"
                className="settings-pane__btn"
                data-primary="true"
                disabled={busy}
                onClick={() => void resolvePairing(approval.phoneConnId, true)}
              >
                {t.app.remote.approve}
              </button>
            </div>
          </section>
        )}

        <section className="remote-panel__block">
          <div className="remote-panel__block-head">
            <div>
              <h2>{t.app.remote.pairing}</h2>
              <p>{t.app.remote.pairingNote}</p>
            </div>
            <button
              type="button"
              className="settings-pane__btn"
              data-primary={enabled && !pairing ? "true" : "false"}
              disabled={busy || !enabled}
              onClick={pairing ? stopPairing : startPairing}
            >
              {pairing ? t.common.close : t.app.remote.openPairing}
            </button>
          </div>

          {pairing ? (
            <div className="remote-panel__pairing">
              <div className="remote-panel__code" aria-label={t.app.remote.pairingCode}>
                {pairing.code.split("").map((digit, index) => (
                  <span key={`${digit}-${index}`}>{digit}</span>
                ))}
              </div>
              <QrCode value={pairing.qrUrl} />
              <div className="remote-panel__pairing-copy">
                <ol className="remote-panel__steps">
                  <li>{t.app.remote.step1}</li>
                  <li>{t.app.remote.step2}</li>
                  <li>{t.app.remote.step3}</li>
                </ol>
                <a href={pairing.qrUrl}>{pairing.qrUrl}</a>
              </div>
            </div>
          ) : (
            <p className="remote-panel__hint">
              {enabled
                ? t.app.remote.hintOpen
                : t.app.remote.hintEnable}
            </p>
          )}
        </section>

        <section className="remote-panel__block">
          <div className="remote-panel__block-head">
            <div>
              <h2>{t.app.remote.pairedDevices}</h2>
              <p>{t.app.remote.pairedNote}</p>
            </div>
          </div>

          {activeDevices.length === 0 ? (
            <p className="remote-panel__hint">{t.app.remote.noDevices}</p>
          ) : (
            <div className="remote-panel__devices">
              {activeDevices.map((device) => (
                <DeviceRow
                  key={device.id}
                  device={device}
                  busy={busy}
                  onRevoke={() => revokeDevice(device)}
                />
              ))}
            </div>
          )}

          {revokedDevices.length > 0 && (
            <details className="remote-panel__revoked">
              <summary>
                {t.app.remote.revokedCount(revokedDevices.length)}
              </summary>
              <div className="remote-panel__devices">
                {revokedDevices.map((device) => (
                  <DeviceRow key={device.id} device={device} busy revoked />
                ))}
              </div>
            </details>
          )}
        </section>

        {error && (
          <button
            type="button"
            className="remote-panel__error"
            onClick={() => setError(null)}
            title={t.app.remote.dismiss}
          >
            <Icon icon="solar:danger-triangle-linear" width={14} height={14} />
            <span>{error}</span>
          </button>
        )}
      </div>
    </div>
  );
}

function StatusChip({
  icon,
  label,
  value,
  tone,
}: {
  icon: string;
  label: string;
  value: string;
  tone: "ok" | "off";
}) {
  return (
    <div className="remote-panel__chip" data-tone={tone} role="listitem">
      <Icon icon={icon} width={15} height={15} />
      <span className="remote-panel__chip-label">{label}</span>
      <span className="remote-panel__chip-value">{value}</span>
    </div>
  );
}

function DeviceRow({
  device,
  busy,
  revoked = false,
  onRevoke,
}: {
  device: RemoteDevice;
  busy: boolean;
  revoked?: boolean;
  onRevoke?: () => void;
}) {
  const t = useT();
  const connected = !revoked && device.connected;
  return (
    <div
      className="remote-panel__device"
      data-revoked={revoked ? "true" : "false"}
      data-connected={connected ? "true" : "false"}
    >
      <span className="remote-panel__device-icon">
        <Icon icon="solar:smartphone-linear" width={16} height={16} />
      </span>
      <div className="remote-panel__device-text">
        <strong>{device.name}</strong>
        <span>
          {revoked
            ? t.app.remote.revoked
            : connected
              ? t.app.remote.connectedNow
              : device.lastSeenAtMs
                ? t.app.remote.lastSeen(formatDate(device.lastSeenAtMs))
                : t.app.remote.paired(formatDate(device.pairedAtMs))}
        </span>
      </div>
      <div className="remote-panel__device-actions">
        {device.pushEnabled && !revoked && (
          <span className="remote-panel__device-push" title={t.app.remote.pushTitle}>
            <Icon icon="solar:bell-linear" width={12} height={12} />
            {t.app.remote.push}
          </span>
        )}
        {!revoked && (
          <button
            type="button"
            className="settings-pane__btn"
            disabled={busy}
            onClick={onRevoke}
          >
            {t.app.remote.revoke}
          </button>
        )}
      </div>
    </div>
  );
}

function QrCode({ value }: { value: string }) {
  const t = useT();
  // Generated locally: the pairing URL contains a secret and must never reach a third-party service.
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    QRCodeLib.toDataURL(value, { width: 200, margin: 0 })
      .then((url) => { if (!cancelled) setSrc(url); })
      .catch(() => { if (!cancelled) setSrc(null); });
    return () => { cancelled = true; };
  }, [value]);
  return (
    <div className="remote-panel__qr">
      {src && <img src={src} alt={t.app.remote.qrAlt} width={112} height={112} />}
    </div>
  );
}

function formatDate(ms: number) {
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString();
  }
}
