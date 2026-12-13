import { test } from "node:test";
import assert from "node:assert/strict";

Object.assign(globalThis, {
  localStorage: { getItem: () => "en", setItem: () => {} },
});
const lib = await import("./databaseSettings");
const {
  MAX_PORT,
  MAX_ROW_LIMIT,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  createDatabaseSource,
  databaseSettingsFingerprint,
  databaseSourceError,
  normalizeDatabaseSettings,
  parseEnvForDatabaseSources,
  sanitizeDatabaseMessage,
  validateDatabaseSettings,
} = lib;

const postgres = (patch = {}) => ({
  ...createDatabaseSource("postgres", []),
  name: "main",
  connectionString: "postgres://u:pw@localhost/db",
  ...patch,
});

test("MSSQL is no longer offered or detected", () => {
  assert.equal(parseEnvForDatabaseSources("DB=mssql://u:p@h/db").length, 0);
  assert.equal(parseEnvForDatabaseSources("DB=Server=h;Database=d;User Id=u;Password=p").length, 0);
});

test("limits are validated, not silently clamped", () => {
  const normalized = normalizeDatabaseSettings({
    sources: [postgres({ defaultRowLimit: 50_000, defaultTimeoutMs: 500 })],
  });
  assert.equal(normalized.sources[0].defaultRowLimit, 50_000);
  assert.throws(() => validateDatabaseSettings(normalized), /between 1 and 10000/);
  const ok = (patch: object) => databaseSourceError(postgres(patch));
  assert.equal(ok({ defaultRowLimit: MAX_ROW_LIMIT }), null);
  assert.notEqual(ok({ defaultRowLimit: MAX_ROW_LIMIT + 1 }), null);
  assert.notEqual(ok({ defaultRowLimit: 0 }), null);
  assert.equal(ok({ defaultTimeoutMs: MIN_TIMEOUT_MS }), null);
  assert.notEqual(ok({ defaultTimeoutMs: MIN_TIMEOUT_MS - 1 }), null);
  assert.equal(ok({ defaultTimeoutMs: MAX_TIMEOUT_MS }), null);
  assert.notEqual(ok({ defaultTimeoutMs: MAX_TIMEOUT_MS + 1 }), null);
});

test("port must be between 1 and 65535 in fields mode", () => {
  const fields = (port: number | null) =>
    postgres({
      credentialMode: "fields",
      fields: { ...postgres().fields, host: "h", user: "u", database: "d", port },
    });
  assert.equal(databaseSourceError(fields(1)), null);
  assert.equal(databaseSourceError(fields(MAX_PORT)), null);
  assert.equal(databaseSourceError(fields(null)), null);
  assert.notEqual(databaseSourceError(fields(0)), null);
  assert.notEqual(databaseSourceError(fields(MAX_PORT + 1)), null);
});

test("missing connection details are reported before sending", () => {
  assert.notEqual(databaseSourceError(postgres({ connectionString: " " })), null);
  assert.notEqual(databaseSourceError(createDatabaseSource("sqlite", [])), null);
  assert.notEqual(databaseSourceError(createDatabaseSource("supabaseRest", [])), null);
});

test("connection status does not make the form dirty", () => {
  const source = postgres();
  const tested = {
    ...source,
    lastConnectionStatus: { status: "ok" as const, message: "fine", timestampMs: 1 },
  };
  assert.equal(
    databaseSettingsFingerprint({ sources: [source] }),
    databaseSettingsFingerprint({ sources: [tested] }),
  );
  assert.notEqual(
    databaseSettingsFingerprint({ sources: [source] }),
    databaseSettingsFingerprint({ sources: [{ ...source, connectionString: "postgres://x/y" }] }),
  );
});

test(".env: export lines, comments and quotes", () => {
  const detect = (text: string) => parseEnvForDatabaseSources(text);
  const [exported] = detect("export DATABASE_URL=postgres://u:pw@h/db");
  assert.equal(exported.suggestedName, "Database");
  assert.equal(exported.prefill.connectionString, "postgres://u:pw@h/db");
  const [quoted] = detect('DATABASE_URL="postgres://u:pw@h/db" # prod');
  assert.equal(quoted.prefill.connectionString, "postgres://u:pw@h/db");
  const [inline] = detect("DATABASE_URL=postgres://u:pw@h/db # prod");
  assert.equal(inline.prefill.connectionString, "postgres://u:pw@h/db");
  const [single] = detect("DATABASE_URL='mysql://u:pw@h/db'  ");
  assert.equal(single.engine, "mysql");
  assert.equal(detect("# DATABASE_URL=postgres://u:pw@h/db").length, 0);
  assert.equal(detect("  # note\nFOO=bar").length, 0);
});

test(".env: SUPABASE_DB_URL is a Postgres source", () => {
  const [found] = parseEnvForDatabaseSources("SUPABASE_DB_URL=postgresql://u:pw@db.x.supabase.co:5432/postgres");
  assert.equal(found.engine, "postgres");
});

test(".env preview hides password, including in the query string", () => {
  const [found] = parseEnvForDatabaseSources("DATABASE_URL=postgres://user:hunter2@h/db?password=hunter3&sslmode=require");
  assert.ok(!found.preview.includes("hunter2"));
  assert.ok(!found.preview.includes("hunter3"));
});

test("messages hide the decoded URL password", () => {
  const source = postgres({ connectionString: "postgres://u:p%40ss.word@h/db" });
  const text = sanitizeDatabaseMessage('password authentication failed for "p@ss.word"', source);
  assert.ok(!text.includes("p@ss.word"));
});
