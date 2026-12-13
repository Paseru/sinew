import { useEffect, useState } from "react";
import { Icon } from "@iconify/react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { useT } from "../lib/i18n";
import { SettingsPicker, type PickerOption } from "./SettingsPicker";
import type { Messages } from "../i18n/en";
import type {
  DatabaseActivityEntry,
  DatabaseConnectionFields,
  DatabaseCredentialMode,
  DatabaseEngine,
  DatabaseSecretFlags,
  DatabaseSettings,
  DatabaseSourceConfig,
  DatabaseSslMode,
} from "../types";
import {
  connectionResultText,
  connectionStringPlaceholder,
  databaseEngineLabel,
  databaseEngineShortLabel,
  defaultDatabaseFields,
  defaultPortForEngine,
  defaultSupabaseRest,
  formatTimestamp,
  isDirectSqlEngine,
  MAX_PORT,
  MAX_ROW_LIMIT,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  nullableNumberFromInput,
  numberFromInput,
  sourceStatusLabel,
  sourceStatusTone,
  parseEnvForDatabaseSources,
  type DatabaseStatusMessage,
  type EnvDatabaseDetection,
} from "../lib/databaseSettings";

const DATABASE_ENGINE_OPTIONS: {
  value: DatabaseEngine;
  label: string;
  shortLabel: string;
  icon: string;
}[] = [
  {
    value: "postgres",
    label: "PostgreSQL",
    shortLabel: "Postgres",
    icon: "logos:postgresql",
  },
  {
    value: "mysql",
    label: "MySQL / MariaDB",
    shortLabel: "MySQL",
    icon: "logos:mysql-icon",
  },
  {
    value: "sqlite",
    label: "SQLite",
    shortLabel: "SQLite",
    icon: "vscode-icons:file-type-sqlite",
  },
  {
    value: "supabaseRest",
    label: "Supabase REST",
    shortLabel: "Supabase",
    icon: "simple-icons:supabase",
  },
];

type DatabaseMessages = Messages["sections"]["database"];

const databaseCredentialModeOptions = (
  t: DatabaseMessages,
): { value: DatabaseCredentialMode; label: string }[] => [
  { value: "connectionString", label: t.credModeConnectionString },
  { value: "fields", label: t.credModeFields },
];

const databaseSslOptions = (
  t: DatabaseMessages,
): { value: DatabaseSslMode; label: string }[] => [
  { value: "disabled", label: t.sslDisabled },
  { value: "required", label: t.sslRequired },
  { value: "strict", label: t.sslStrict },
];


type SecretKey = keyof DatabaseSecretFlags;

function secretProps(
  source: DatabaseSourceConfig,
  key: SecretKey,
  onChange: (patch: Partial<DatabaseSourceConfig>) => void,
) {
  const clearing = source.clearSecrets?.[key] === true;
  return {
    saved: source.secretsSaved?.[key] === true,
    clearing,
    onToggleClear: () =>
      onChange({
        clearSecrets: {
          password: false,
          anonKey: false,
          serviceRoleKey: false,
          ...source.clearSecrets,
          [key]: !clearing,
        },
      }),
  };
}

type DatabaseSectionProps = {
  settings: DatabaseSettings;
  selectedSource: DatabaseSourceConfig | null;
  activity: DatabaseActivityEntry[];
  loading: boolean;
  saving: boolean;
  testingSourceId: string | null;
  activityLoading: boolean;
  dirty: boolean;
  status: DatabaseStatusMessage | null;
  activeCount: number;
  onSelectSource: (id: string) => void;
  onAddSource: (engine: DatabaseEngine) => void;
  onAddSourceFromTemplate: (detection: EnvDatabaseDetection) => void;
  onUpdateSource: (id: string, patch: Partial<DatabaseSourceConfig>) => void;
  onDeleteSource: (id: string) => void;
  onSave: () => void;
  onRefresh: () => void;
  onTestSource: (source: DatabaseSourceConfig) => void;
  onRefreshActivity: (sourceId: string) => void;
  onClearActivity: (sourceId: string) => void;
};

export function DatabaseSection({
  settings,
  selectedSource,
  activity,
  loading,
  saving,
  testingSourceId,
  activityLoading,
  dirty,
  status,
  activeCount,
  onSelectSource,
  onAddSource,
  onAddSourceFromTemplate,
  onUpdateSource,
  onDeleteSource,
  onSave,
  onRefresh,
  onTestSource,
  onRefreshActivity,
  onClearActivity,
}: DatabaseSectionProps) {
  const t = useT().sections.database;
  const [addingEngine, setAddingEngine] = useState<DatabaseEngine>("postgres");
  const [envOpen, setEnvOpen] = useState(false);
  const [envText, setEnvText] = useState("");
  const [envDetections, setEnvDetections] = useState<EnvDatabaseDetection[]>(
    [],
  );
  const [envScanned, setEnvScanned] = useState(false);
  const sourceCount = settings.sources.length;

  return (
    <>
      <header className="settings-pane__header">
        <div className="settings-pane__header-text">
          <h1 className="settings-pane__title">{t.title}</h1>
          <p className="settings-pane__subtitle">
            {loading
              ? t.loading
              : sourceCount === 0
                ? t.subtitleEmpty
                : t.subtitleCount(activeCount, sourceCount)}
          </p>
        </div>
        <div className="settings-pane__actions">
          {status && (
            <span
              className="settings-pane__status"
              data-tone={status.tone}
            >
              {status.text}
            </span>
          )}
          <button
            type="button"
            className="settings-pane__btn"
            onClick={onRefresh}
            disabled={loading || saving}
          >
            <Icon icon="solar:refresh-linear" width={13} height={13} />
            <span>{loading ? t.refreshing : t.refresh}</span>
          </button>
          <button
            type="button"
            className="settings-pane__btn"
            data-primary="true"
            onClick={onSave}
            disabled={loading || saving || !dirty}
          >
            <Icon
              icon={saving ? "solar:refresh-linear" : "solar:diskette-linear"}
              width={13}
              height={13}
            />
            <span>{saving ? t.saving : t.save}</span>
          </button>
        </div>
      </header>

      <div className="settings-pane__body settings-pane__body--database">
        <aside className="settings-pane__nav-list settings-pane__database-list">
          <div className="settings-pane__nav-list-head">
            <span>{t.sources}</span>
            <span className="settings-pane__servers-meta">
              {t.activeMeta(activeCount, sourceCount)}
            </span>
          </div>
          <div className="settings-pane__database-add">
            <SettingsPicker
              ariaLabel={t.engineAria}
              value={addingEngine}
              options={DATABASE_ENGINE_OPTIONS.map((engine) => ({
                value: engine.value,
                label: engine.shortLabel,
                icon: engine.icon,
              }))}
              onSelect={(value) => setAddingEngine(value as DatabaseEngine)}
            />
            <button
              type="button"
              className="settings-pane__btn"
              onClick={() => onAddSource(addingEngine)}
              disabled={loading || saving}
            >
              <Icon icon="solar:add-circle-linear" width={13} height={13} />
              <span>{t.add}</span>
            </button>
          </div>
          <div className="settings-pane__database-env-import">
            <button
              type="button"
              className="settings-pane__btn settings-pane__btn--ghost"
              aria-expanded={envOpen}
              aria-controls="database-env-body"
              onClick={() => setEnvOpen((open) => !open)}
            >
              <Icon
                icon={envOpen ? "solar:alt-arrow-down-linear" : "solar:alt-arrow-right-linear"}
                width={13}
                height={13}
              />
              <span>{t.importEnv}</span>
            </button>
            {envOpen && (
              <div className="settings-pane__database-env-body" id="database-env-body">
                <textarea
                  className="settings-pane__textarea"
                  aria-label={t.envInputAria}
                  rows={6}
                  spellCheck={false}
                  placeholder={t.envPlaceholder}
                  value={envText}
                  onChange={(event) => {
                    setEnvText(event.target.value);
                    setEnvScanned(false);
                  }}
                />
                <div className="settings-pane__database-env-actions">
                  <button
                    type="button"
                    className="settings-pane__btn"
                    onClick={() => {
                      setEnvDetections(parseEnvForDatabaseSources(envText));
                      setEnvScanned(true);
                    }}
                    disabled={envText.trim().length === 0}
                  >
                    <Icon icon="solar:magnifer-linear" width={13} height={13} />
                    <span>{t.detect}</span>
                  </button>
                  <button
                    type="button"
                    className="settings-pane__btn"
                    onClick={() => {
                      setEnvText("");
                      setEnvDetections([]);
                      setEnvScanned(false);
                    }}
                    disabled={envText.length === 0 && envDetections.length === 0}
                  >
                    <Icon icon="solar:eraser-linear" width={13} height={13} />
                    <span>{t.clear}</span>
                  </button>
                </div>
                {envScanned && envDetections.length === 0 && (
                  <div className="settings-pane__database-env-empty">
                    {t.envNone}
                  </div>
                )}
                {envDetections.length > 0 && (
                  <ul className="settings-pane__database-env-results">
                    {envDetections.map((detection, index) => (
                      <li
                        key={`${detection.engine}-${index}`}
                        className="settings-pane__database-env-result"
                      >
                        <div className="settings-pane__database-env-result-meta">
                          <span className="settings-pane__database-engine-pill">
                            {databaseEngineShortLabel(detection.engine)}
                          </span>
                          <span className="settings-pane__database-env-result-preview">
                            {detection.preview}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="settings-pane__btn"
                          onClick={() => {
                            onAddSourceFromTemplate(detection);
                          }}
                          disabled={loading || saving}
                        >
                          <Icon icon="solar:download-linear" width={13} height={13} />
                          <span>{t.createSource}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <p className="settings-pane__database-env-note">
                  {t.envNote}
                </p>
              </div>
            )}
          </div>
          <div className="settings-pane__nav-list-items">
            {settings.sources.map((source) => {
              const statusTone = sourceStatusTone(source);
              return (
                <button
                  type="button"
                  key={source.id}
                  className="settings-pane__nav-list-item settings-pane__database-source-row"
                  data-active={selectedSource?.id === source.id ? "true" : "false"}
                  data-on={source.enabled ? "true" : "false"}
                  onClick={() => onSelectSource(source.id)}
                >
                  <span
                    className="settings-pane__nav-list-item-dot"
                    data-tone={source.enabled ? statusTone : "off"}
                    aria-hidden
                  />
                  <span className="settings-pane__nav-list-item-name">
                    {source.name || t.untitled}
                  </span>
                  <span className="settings-pane__database-engine-pill">
                    {databaseEngineShortLabel(source.engine)}
                  </span>
                </button>
              );
            })}
            {!loading && settings.sources.length === 0 && (
              <div className="settings-pane__nav-list-empty">
                {t.listEmpty}
              </div>
            )}
          </div>
        </aside>

        <main className="settings-pane__detail-pane">
          {selectedSource ? (
            <DatabaseSourceEditor
              source={selectedSource}
              allSources={settings.sources}
              activity={activity}
              disabled={loading || saving}
              testing={testingSourceId === selectedSource.id}
              activityLoading={activityLoading}
              onChange={(patch) => onUpdateSource(selectedSource.id, patch)}
              onDelete={() => onDeleteSource(selectedSource.id)}
              onTest={() => onTestSource(selectedSource)}
              onRefreshActivity={() => onRefreshActivity(selectedSource.id)}
              onClearActivity={() => onClearActivity(selectedSource.id)}
            />
          ) : (
            <div className="settings-pane__empty settings-pane__empty--main">
              <Icon icon="solar:database-linear" width={22} height={22} />
              <span className="settings-pane__empty-title">
                {sourceCount === 0 ? t.emptyNone : t.emptySelect}
              </span>
              <span className="settings-pane__empty-sub">
                {t.emptySub}
              </span>
            </div>
          )}
        </main>
      </div>
    </>
  );
}

function DatabaseSourceEditor({
  source,
  allSources,
  activity,
  disabled,
  testing,
  activityLoading,
  onChange,
  onDelete,
  onTest,
  onRefreshActivity,
  onClearActivity,
}: {
  source: DatabaseSourceConfig;
  allSources: DatabaseSourceConfig[];
  activity: DatabaseActivityEntry[];
  disabled: boolean;
  testing: boolean;
  activityLoading: boolean;
  onChange: (patch: Partial<DatabaseSourceConfig>) => void;
  onDelete: () => void;
  onTest: () => void;
  onRefreshActivity: () => void;
  onClearActivity: () => void;
}) {
  const t = useT().sections.database;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const duplicateName = allSources.some(
    (item) => item.id !== source.id && item.name.trim() === source.name.trim(),
  );
  const statusTone = sourceStatusTone(source);
  const statusLabel = sourceStatusLabel(source);

  useEffect(() => {
    setConfirmDelete(false);
  }, [source.id]);

  useEffect(() => {
    if (!confirmDelete) return;
    const id = window.setTimeout(() => setConfirmDelete(false), 3000);
    return () => window.clearTimeout(id);
  }, [confirmDelete]);

  return (
    <div className="settings-pane__detail settings-pane__database-detail">
      <div className="settings-pane__detail-head">
        <input
          type="text"
          className="settings-pane__detail-title-input"
          value={source.name}
          placeholder={t.sourceNamePlaceholder}
          onChange={(event) => onChange({ name: event.target.value })}
          disabled={disabled}
          aria-label={t.sourceNameAria}
        />
        <span className="settings-pane__chip" data-tone={source.enabled ? statusTone : "off"}>
          <span className="settings-pane__chip-dot" />
          {source.enabled ? statusLabel : t.statusDisabled}
        </span>
        <button
          type="button"
          className="settings-pane__switch"
          role="switch"
          aria-checked={source.enabled}
          aria-label={source.enabled ? t.disableSource : t.enableSource}
          data-on={source.enabled ? "true" : "false"}
          disabled={disabled}
          onClick={() => onChange({ enabled: !source.enabled })}
        >
          <span className="settings-pane__switch-thumb" />
        </button>
      </div>

      <div className="settings-pane__detail-body settings-pane__database-form">
        <div className="settings-pane__database-summary">
          <span className="settings-pane__chip" data-tone="pending">
            {databaseEngineLabel(source.engine)}
          </span>
          <span className="settings-pane__chip" data-tone={source.readOnly ? "ok" : "pending"}>
            {source.readOnly ? t.readOnly : t.readWriteDdl}
          </span>
          <span className="settings-pane__chip" data-tone="ok">
            {t.destructiveOn}
          </span>
        </div>

        {duplicateName && (
          <div className="settings-pane__editor-error">
            <Icon icon="solar:danger-triangle-linear" width={13} height={13} />
            <span>{t.duplicateName}</span>
          </div>
        )}

        <div className="settings-pane__database-help">
          <Icon icon="solar:shield-warning-linear" width={14} height={14} />
          <span>
            {t.helpBefore}
            <code>.env</code>
            {t.helpAfter}
          </span>
        </div>

        <div className="settings-pane__database-grid">
          <label className="settings-pane__field">
            <span>{t.fieldEngine}</span>
            <input value={databaseEngineLabel(source.engine)} disabled />
          </label>
          <label className="settings-pane__field">
            <span>{t.fieldDefaultSchema}</span>
            <input
              value={source.defaultSchema ?? ""}
              placeholder={source.engine === "postgres" ? "public" : t.fieldOptional}
              onChange={(event) => onChange({ defaultSchema: event.target.value })}
              disabled={disabled}
            />
          </label>
          <label className="settings-pane__field">
            <span>{t.fieldRowLimit}</span>
            <input
              type="number"
              min={1}
              max={MAX_ROW_LIMIT}
              value={source.defaultRowLimit || ""}
              onChange={(event) =>
                onChange({ defaultRowLimit: numberFromInput(event.target.value) })
              }
              disabled={disabled}
            />
          </label>
          <label className="settings-pane__field">
            <span>{t.fieldTimeout}</span>
            <input
              type="number"
              min={MIN_TIMEOUT_MS}
              max={MAX_TIMEOUT_MS}
              value={source.defaultTimeoutMs || ""}
              onChange={(event) =>
                onChange({ defaultTimeoutMs: numberFromInput(event.target.value) })
              }
              disabled={disabled}
            />
          </label>
        </div>

        {source.engine === "sqlite" ? (
          <SqliteFields source={source} disabled={disabled} onChange={onChange} />
        ) : source.engine === "supabaseRest" ? (
          <SupabaseRestFields source={source} disabled={disabled} onChange={onChange} />
        ) : (
          <DirectSqlFields source={source} disabled={disabled} onChange={onChange} />
        )}

        <label className="settings-pane__field">
          <span>{t.fieldNote}</span>
          <textarea
            value={source.note}
            rows={3}
            placeholder={t.notePlaceholder}
            onChange={(event) => onChange({ note: event.target.value })}
            disabled={disabled}
          />
        </label>

        <ToggleRow
          label={t.readOnlyMode}
          hint={t.readOnlyHint}
          checked={source.readOnly}
          disabled={disabled}
          onToggle={() => onChange({ readOnly: !source.readOnly })}
        />

        {source.lastConnectionStatus.message && (
          <div
            className={
              source.lastConnectionStatus.status === "error"
                ? "settings-pane__tools-error"
                : "settings-pane__database-notice"
            }
          >
            {connectionResultText(
              source.lastConnectionStatus.status === "ok",
              source.lastConnectionStatus.message,
            )}
          </div>
        )}

        <div className="settings-pane__field-actions">
          <button
            type="button"
            className="settings-pane__btn"
            onClick={onTest}
            disabled={disabled || testing}
          >
            <Icon icon="solar:plug-circle-linear" width={13} height={13} />
            <span>{testing ? t.testing : t.testConnection}</span>
          </button>
          {confirmDelete ? (
            <>
              <span className="settings-pane__muted">{t.deleteQuestion}</span>
              <button
                type="button"
                className="settings-pane__btn"
                data-tone="danger"
                onClick={() => {
                  setConfirmDelete(false);
                  onDelete();
                }}
                disabled={disabled}
              >
                {t.confirmDelete}
              </button>
              <button
                type="button"
                className="settings-pane__btn"
                onClick={() => setConfirmDelete(false)}
              >
                {t.cancel}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="settings-pane__btn"
              data-tone="danger-ghost"
              onClick={() => setConfirmDelete(true)}
              disabled={disabled}
            >
              <Icon icon="solar:trash-bin-trash-linear" width={13} height={13} />
              <span>{t.deleteSource}</span>
            </button>
          )}
        </div>

        <DatabaseActivityList
          activity={activity}
          loading={activityLoading}
          onRefresh={onRefreshActivity}
          onClear={onClearActivity}
        />
      </div>
    </div>
  );
}

function DirectSqlFields({
  source,
  disabled,
  onChange,
}: {
  source: DatabaseSourceConfig;
  disabled: boolean;
  onChange: (patch: Partial<DatabaseSourceConfig>) => void;
}) {
  const t = useT().sections.database;
  const mode = source.credentialMode ?? "connectionString";
  const fields = source.fields ?? defaultDatabaseFields(source.engine);
  const updateFields = (patch: Partial<DatabaseConnectionFields>) => {
    onChange({ fields: { ...fields, ...patch } });
  };

  if (!isDirectSqlEngine(source.engine)) return null;

  return (
    <div className="settings-pane__database-block">
      <div className="settings-pane__tool-group-head">
        <h2>{t.credentials}</h2>
        <span>{mode === "connectionString" ? t.tlsFromUrl : t.tlsDefault}</span>
      </div>
      <div className="settings-pane__tool-provider-switch" role="group" aria-label={t.credentialMode}>
        {databaseCredentialModeOptions(t).map((option) => (
          <button
            type="button"
            key={option.value}
            data-active={mode === option.value ? "true" : "false"}
            onClick={() => onChange({ credentialMode: option.value })}
            disabled={disabled}
          >
            {option.label}
          </button>
        ))}
      </div>
      {mode === "connectionString" ? (
        <SecretField
          label={t.credModeConnectionString}
          value={source.connectionString ?? ""}
          placeholder={connectionStringPlaceholder(source.engine)}
          onChange={(value) => onChange({ connectionString: value })}
          disabled={disabled}
        />
      ) : (
        <>
          <div className="settings-pane__database-grid settings-pane__database-grid--credentials">
            <label className="settings-pane__field">
              <span>{t.host}</span>
              <input
                value={fields.host}
                placeholder="localhost"
                onChange={(event) => updateFields({ host: event.target.value })}
                disabled={disabled}
              />
            </label>
            <label className="settings-pane__field">
              <span>{t.port}</span>
              <input
                type="number"
                min={1}
                max={MAX_PORT}
                value={fields.port ?? ""}
                placeholder={String(defaultPortForEngine(source.engine) ?? "")}
                onChange={(event) =>
                  updateFields({ port: nullableNumberFromInput(event.target.value) })
                }
                disabled={disabled}
              />
            </label>
            <label className="settings-pane__field">
              <span>{t.user}</span>
              <input
                value={fields.user}
                placeholder={t.userPlaceholder}
                autoComplete="off"
                onChange={(event) => updateFields({ user: event.target.value })}
                disabled={disabled}
              />
            </label>
            <label className="settings-pane__field">
              <span>{t.database}</span>
              <input
                value={fields.database}
                placeholder={t.databasePlaceholder}
                onChange={(event) => updateFields({ database: event.target.value })}
                disabled={disabled}
              />
            </label>
          </div>
          <SecretField
            label={t.password}
            value={fields.password}
            placeholder={t.storedLocally}
            onChange={(value) => updateFields({ password: value })}
            disabled={disabled}
            {...secretProps(source, "password", onChange)}
          />
          <label className="settings-pane__field">
            <span>{t.sslTls}</span>
            <SettingsPicker
              ariaLabel={t.sslTls}
              value={fields.sslMode}
              options={databaseSslOptions(t)}
              onSelect={(value) => updateFields({ sslMode: value as DatabaseSslMode })}
            />
          </label>
          {fields.sslMode === "disabled" && (
            <div className="settings-pane__database-warning">
              {t.tlsWarning}
            </div>
          )}
          {fields.sslMode === "strict" && (
            <label className="settings-pane__field">
              <span>{t.certPath}</span>
              <input
                value={fields.sslCertificate ?? ""}
                placeholder="/path/to/ca.pem"
                onChange={(event) => updateFields({ sslCertificate: event.target.value })}
                disabled={disabled}
              />
            </label>
          )}
        </>
      )}
    </div>
  );
}

function SqliteFields({
  source,
  disabled,
  onChange,
}: {
  source: DatabaseSourceConfig;
  disabled: boolean;
  onChange: (patch: Partial<DatabaseSourceConfig>) => void;
}) {
  const t = useT().sections.database;
  const sqlite = source.sqlite ?? { filePath: "", createIfMissing: false };
  const updateSqlite = (patch: Partial<typeof sqlite>) => {
    onChange({ sqlite: { ...sqlite, ...patch } });
  };
  const pickFile = async () => {
    try {
      const selected = await open({ directory: false, multiple: false });
      if (typeof selected === "string") updateSqlite({ filePath: selected });
    } catch {
      // User cancelled.
    }
  };
  const pickNewFile = async () => {
    try {
      const selected = await save({ defaultPath: "database.sqlite" });
      if (typeof selected === "string") {
        updateSqlite({ filePath: selected, createIfMissing: true });
      }
    } catch {
      // User cancelled.
    }
  };

  return (
    <div className="settings-pane__database-block">
      <div className="settings-pane__tool-group-head">
        <h2>{t.sqliteFile}</h2>
        <span>{t.sqliteFileHint}</span>
      </div>
      <label className="settings-pane__field">
        <span>{t.filePath}</span>
        <div className="settings-pane__database-file-row">
          <input
            value={sqlite.filePath}
            placeholder="/absolute/path/database.sqlite"
            onChange={(event) => updateSqlite({ filePath: event.target.value })}
            disabled={disabled}
          />
          <button type="button" className="settings-pane__btn" onClick={pickFile} disabled={disabled}>
            {t.browse}
          </button>
          <button type="button" className="settings-pane__btn" onClick={pickNewFile} disabled={disabled}>
            {t.newFile}
          </button>
        </div>
      </label>
      <ToggleRow
        label={t.createIfMissing}
        hint={t.createIfMissingHint}
        checked={sqlite.createIfMissing}
        disabled={disabled}
        onToggle={() => updateSqlite({ createIfMissing: !sqlite.createIfMissing })}
      />
    </div>
  );
}

function SupabaseRestFields({
  source,
  disabled,
  onChange,
}: {
  source: DatabaseSourceConfig;
  disabled: boolean;
  onChange: (patch: Partial<DatabaseSourceConfig>) => void;
}) {
  const t = useT().sections.database;
  const rest = source.supabaseRest ?? defaultSupabaseRest();
  const updateRest = (patch: Partial<typeof rest>) => {
    onChange({ supabaseRest: { ...rest, ...patch } });
  };

  return (
    <div className="settings-pane__database-block">
      <div className="settings-pane__tool-group-head">
        <h2>Supabase REST</h2>
        <span>{t.supabaseHint}</span>
      </div>
      <label className="settings-pane__field">
        <span>{t.projectUrl}</span>
        <input
          value={rest.projectUrl}
          placeholder="https://project-ref.supabase.co"
          onChange={(event) => updateRest({ projectUrl: event.target.value })}
          disabled={disabled}
        />
      </label>
      <SecretField
        label={t.anonKey}
        value={rest.anonKey}
        placeholder="eyJ..."
        onChange={(value) => updateRest({ anonKey: value })}
        disabled={disabled}
        {...secretProps(source, "anonKey", onChange)}
      />
      <SecretField
        label={t.serviceRoleKey}
        value={rest.serviceRoleKey}
        placeholder={t.serviceRolePlaceholder}
        onChange={(value) => updateRest({ serviceRoleKey: value })}
        disabled={disabled}
        {...secretProps(source, "serviceRoleKey", onChange)}
      />
      <div className="settings-pane__database-warning">
        {t.serviceRoleWarning}
      </div>
      <ToggleRow
        label={t.useServiceRole}
        hint={t.useServiceRoleHint}
        checked={rest.useServiceRole}
        disabled={disabled || !(rest.serviceRoleKey || (source.secretsSaved?.serviceRoleKey && !source.clearSecrets?.serviceRoleKey))}
        onToggle={() => updateRest({ useServiceRole: !rest.useServiceRole })}
      />
      <ToggleRow
        label={t.allowRpc}
        hint={t.allowRpcHint}
        checked={rest.allowRpc}
        disabled={disabled}
        onToggle={() => updateRest({ allowRpc: !rest.allowRpc })}
      />
    </div>
  );
}

function SecretField({
  label,
  value,
  placeholder,
  onChange,
  disabled,
  saved,
  clearing,
  onToggleClear,
}: {
  label: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  /** A secret is already stored by the backend; the value stays empty unless replaced. */
  saved?: boolean;
  clearing?: boolean;
  onToggleClear?: () => void;
}) {
  const t = useT().sections.database;
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    setRevealed(false);
  }, [label]);

  const keptPlaceholder = clearing ? t.secretWillBeRemoved : saved ? t.secretSaved : placeholder;

  return (
    <label className="settings-pane__tool-credential">
      <span className="settings-pane__tool-credential-label">{label}</span>
      <div className="settings-pane__tool-credential-field">
        <input
          type={revealed ? "text" : "password"}
          value={value}
          placeholder={keptPlaceholder}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
          disabled={disabled}
        />
        <div className="settings-pane__tool-credential-actions">
          {saved && onToggleClear && !value && (
            <button
              type="button"
              className="settings-pane__btn"
              onClick={onToggleClear}
              disabled={disabled}
            >
              {clearing ? t.keepSecret : t.removeSecret}
            </button>
          )}
          <button
            type="button"
            className="settings-pane__icon-btn"
            onClick={() => setRevealed((current) => !current)}
            title={revealed ? t.hideSecret : t.showSecret}
            aria-label={revealed ? t.hideSecret : t.showSecret}
            disabled={disabled || !value}
          >
            <Icon
              icon={revealed ? "solar:eye-closed-linear" : "solar:eye-linear"}
              width={13}
              height={13}
            />
          </button>
        </div>
      </div>
    </label>
  );
}

function ToggleRow({
  label,
  hint,
  checked,
  disabled,
  onToggle,
}: {
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="settings-pane__tool-toggle-row">
      <div className="settings-pane__tool-toggle-text">
        <span className="settings-pane__tool-toggle-label">{label}</span>
        <span className="settings-pane__tool-toggle-hint">{hint}</span>
      </div>
      <button
        type="button"
        className="settings-pane__switch"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        data-on={checked ? "true" : "false"}
        disabled={disabled}
        onClick={onToggle}
      >
        <span className="settings-pane__switch-thumb" />
      </button>
    </div>
  );
}

function DatabaseActivityList({
  activity,
  loading,
  onRefresh,
  onClear,
}: {
  activity: DatabaseActivityEntry[];
  loading: boolean;
  onRefresh: () => void;
  onClear: () => void;
}) {
  const t = useT().sections.database;
  return (
    <section className="settings-pane__database-activity">
      <div className="settings-pane__tool-group-head">
        <h2>{t.activityLog}</h2>
        <span>{loading ? t.loadingLower : t.recent(activity.length)}</span>
      </div>
      <div className="settings-pane__database-activity-actions">
        <button type="button" className="settings-pane__btn" onClick={onRefresh} disabled={loading}>
          <Icon icon="solar:refresh-linear" width={13} height={13} />
          <span>{t.refresh}</span>
        </button>
        <button
          type="button"
          className="settings-pane__btn"
          data-tone="danger-ghost"
          onClick={onClear}
          disabled={loading || activity.length === 0}
        >
          {t.clearLog}
        </button>
      </div>
      <div className="settings-pane__database-activity-list">
        {activity.map((entry) => (
          <div key={entry.id} className="settings-pane__database-activity-row">
            <div className="settings-pane__database-activity-top">
              <span
                className="settings-pane__chip"
                data-tone={entry.status === "success" ? "ok" : entry.status === "pending" ? "pending" : "error"}
              >
                {activityStatusLabel(t, entry.status)}
              </span>
              <span>{formatTimestamp(entry.timestampMs)}</span>
              {entry.durationMs != null && <span>{entry.durationMs} ms</span>}
              {entry.rowsAffected != null && <span>{t.affected(entry.rowsAffected)}</span>}
              {entry.rowsReturned != null && <span>{t.rows(entry.rowsReturned)}</span>}
            </div>
            <code>{entry.queryPreview || entry.operation || t.dbOperation}</code>
            {entry.error && <div className="settings-pane__provider-error">{entry.error}</div>}
          </div>
        ))}
        {!loading && activity.length === 0 && (
          <div className="settings-pane__muted">
            {t.noActivity}
          </div>
        )}
      </div>
    </section>
  );
}

function activityStatusLabel(t: DatabaseMessages, status: DatabaseActivityEntry["status"]): string {
  if (status === "success") return t.actSuccess;
  if (status === "error") return t.actError;
  if (status === "refused") return t.actRefused;
  if (status === "cancelled") return t.actCancelled;
  return t.actPending;
}
