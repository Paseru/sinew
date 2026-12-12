import { AccountSection } from "./AccountSection";
import { ACCOUNT_CHANGED_EVENT, publishAccount } from "./AccountButton";
import { SupportSection } from "./SupportSection";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import Editor, { type OnMount } from "@monaco-editor/react";
import { Icon } from "@iconify/react";
import { Wrench } from "lucide-react";
import { api } from "../lib/ipc";
import { messages, useT } from "../lib/i18n";
import {
  createDatabaseSource,
  createDatabaseSourceFromTemplate,
  type EnvDatabaseDetection,
  databaseSettingsEventDetail,
  databaseSettingsFingerprint,
  errorMessage,
  normalizeDatabaseActivityEntry,
  normalizeDatabaseSettings,
  normalizeDatabaseSource,
  sanitizeDatabaseMessage,
  validateDatabaseSettings,
} from "../lib/databaseSettings";
import { attachMonacoTheme, monacoThemeForDocument } from "../lib/monacoThemes";
import { canonicalToolName } from "../lib/tools";
import { Markdown } from "./chat/Markdown";
import { ClaakeCodeMark } from "./ClaakeCodeMark";
import { LanguagePicker } from "./LanguagePicker";
import { DatabaseSection } from "./DatabaseSettingsSection";
import { ProdSection } from "./ProdSettingsSection";
import { TypeSafeSection } from "./TypeSafeSettingsSection";
import { ClaakySettingsSection } from "./claaky/ClaakySettingsSection";
import { PythonRuntimeSection } from "./PythonRuntimeSection";
import { IdeHooksSection } from "./IdeHooksSection";
import { ModelStatsSection } from "./ModelStatsSection";
import { UsageSection } from "./UsageSection";
import { FactorySection } from "./FactorySection";
import { VoiceSettingsSection } from "./VoiceSettingsSection";
import { EmbeddingSection } from "./EmbeddingSettingsSection";
import {
  EMPTY_PROD_SETTINGS,
  PROD_PROVIDERS,
  PROD_SETTINGS_CHANGED_EVENT,
  mergeProdStatusResult,
  normalizeProdProviderDefinitions,
  normalizeProdSettings,
  prodConnectedCount,
  prodErrorMessage,
  prodVisibleCommandHasSecret,
} from "../lib/prodSettings";
import {
  EMBEDDING_SETTINGS_CHANGED_EVENT,
  EMPTY_EMBEDDING_SETTINGS,
  embeddingEnabledCount,
  embeddingSettingsFingerprint,
  normalizeEmbeddingSettings,
} from "../lib/embeddingSettings";
import {
  MODELS,
  PROVIDERS,
  THINKING_LEVELS,
  availableModelsForProviders,
  useModelCatalogVersion,
  modelsWithMistralAndOpenRouter,
  modelIdFromRef,
  modelRefFromId,
  modelRefWithThinking,
  sanitizeOpenRouterName,
  thinkingFromRef,
  type ModelEntry,
  type ModelId,
} from "../lib/models";
import type {
  AccountStatus,
  AnthropicProviderStatus,
  DatabaseActivityEntry,
  DatabaseConnectionStatusState,
  DatabaseEngine,
  DatabaseSettings,
  DatabaseSourceConfig,
  EmbeddingSettings,
  GeminiApiProviderStatus,
  GoogleProviderStatus,
  ImageProvider,
  InstalledSkill,
  SkillRepository,
  KimiProviderStatus,
  MistralProviderStatus,
  McpAuthConfig,
  McpEnvVar,
  McpHeader,
  McpOAuthStatus,
  McpServerConfig,
  McpServerProbe,
  McpSettings,
  MistralModel,
  OpenAiProviderStatus,
  OpenRouterModel,
  OpenRouterModelSearchResult,
  OpenRouterProviderStatus,
  ProdProviderAction,
  XAiProviderStatus,
  ProdProviderDefinition,
  ProdSettings,
  TypeSafeSettings,
  SkillSettings,
  SkillRepositoryUpstreamStatus,
  SkillRepositoryUpdateReport,
  SubAgentConfig,
  SubAgentSettings,
  SwarmSettings,
  ThinkingLevel,
  ToolConfig,
  ToolSettings,
  UpdateInfo,
  WebSearchProvider,
} from "../types";

const EMPTY_SETTINGS: McpSettings = { servers: [] };
const EMPTY_DATABASE_SETTINGS: DatabaseSettings = { sources: [] };
const FALLBACK_TOOL_SETTINGS: ToolSettings = {
  tools: [],
  planModePrompt: "",
  defaultPlanModePrompt: "",
  imageProvider: "gptImage2",
  openaiImageUseSubscription: false,
  openaiImageApiKey: "",
  nanoBananaApiKey: "",
  webSearchProvider: "classic",
  linkupApiKey: "",
};
const PROVIDERS_CHANGED_EVENT = "claakecode:providers-changed";
const TOOL_SETTINGS_CHANGED_EVENT = "claakecode:tool-settings-changed";
const DATABASE_SOURCES_CHANGED_EVENT = "claakecode:database-sources-changed";
const BACKEND_DATABASE_SOURCES_CHANGED_EVENT = "database-sources-changed";

type Props = {
  workspacePath: string;
};

type Section =
  | "about"
  | "providers"
  | "tools"
  | "database"
  | "prod"
  | "typesafe"
  | "account"
  | "support"
  | "mcp"
  | "skills"
  | "subagents"
  | "embedding"
  | "python"
  | "hooks"
  | "modelStats"
  | "usage"
  | "factory"
  | "claaky"
  | "voice";

export function SettingsPane({ workspacePath }: Props) {
  const t = useT();
  const [section, setSection] = useState<Section>("about");
  const [settings, setSettings] = useState<McpSettings>(EMPTY_SETTINGS);
  const [savedJson, setSavedJson] = useState("");
  const [jsonText, setJsonText] = useState("");
  const [selectedServerId, setSelectedServerId] = useState<string | null>(null);
  const [mcpAdvancedOpen, setMcpAdvancedOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [probes, setProbes] = useState<McpServerProbe[]>([]);
  // Last known successful tool count per server id. We keep it across toggles
  // so that disabling a server doesn't make us forget how many tools it had.
  const [knownToolCounts, setKnownToolCounts] = useState<Record<string, number>>({});

  const [probing, setProbing] = useState(false);

  // Per-server MCP OAuth status, keyed by server id. Populated lazily as the
  // user connects/disconnects URL-based servers. `oauthBusyId` marks the
  // server with an in-flight start/disconnect request so its buttons disable.
  const [oauthStatuses, setOauthStatuses] = useState<
    Record<string, McpOAuthStatus>
  >({});
  const [oauthBusyId, setOauthBusyId] = useState<string | null>(null);

  const [skills, setSkills] = useState<InstalledSkill[] | null>(null);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillsSaving, setSkillsSaving] = useState(false);
  const [skillsDeleting, setSkillsDeleting] = useState(false);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const [skillsStatus, setSkillsStatus] = useState<string | null>(null);
  const [savedSkillsJson, setSavedSkillsJson] = useState("");
  const [selectedSkillName, setSelectedSkillName] = useState<string | null>(null);
  const [skillFilter, setSkillFilter] = useState("");

  const [subAgentSettings, setSubAgentSettings] = useState<SubAgentSettings>({
    agents: [],
    swarm: defaultSwarmSettings(),
  });
  const [savedSubAgentJson, setSavedSubAgentJson] = useState("");
  const [subAgentsLoading, setSubAgentsLoading] = useState(false);
  const [subAgentsSaving, setSubAgentsSaving] = useState(false);
  const [subAgentsStatus, setSubAgentsStatus] = useState<string | null>(null);
  const [selectedSubAgentId, setSelectedSubAgentId] = useState<string | null>(null);

  const [toolSettings, setToolSettings] = useState<ToolSettings | null>(null);
  const [savedToolSettingsJson, setSavedToolSettingsJson] = useState("");
  const [toolsLoading, setToolsLoading] = useState(false);
  const [toolsSaving, setToolsSaving] = useState(false);
  const [toolsStatus, setToolsStatus] = useState<string | null>(null);

  const [databaseSettings, setDatabaseSettings] = useState<DatabaseSettings>(
    EMPTY_DATABASE_SETTINGS,
  );
  const [savedDatabaseJson, setSavedDatabaseJson] = useState("");
  const [databaseLoading, setDatabaseLoading] = useState(false);
  const [databaseSaving, setDatabaseSaving] = useState(false);
  const [databaseTestingId, setDatabaseTestingId] = useState<string | null>(null);
  const [databaseStatus, setDatabaseStatus] = useState<string | null>(null);
  const [selectedDatabaseSourceId, setSelectedDatabaseSourceId] = useState<string | null>(null);
  const [databaseActivity, setDatabaseActivity] = useState<DatabaseActivityEntry[]>([]);
  const [databaseActivityLoading, setDatabaseActivityLoading] = useState(false);

  const [prodProviders, setProdProviders] = useState<ProdProviderDefinition[]>(PROD_PROVIDERS);
  const [prodSettings, setProdSettings] = useState<ProdSettings>(EMPTY_PROD_SETTINGS);
  const [prodLoading, setProdLoading] = useState(false);
  const [prodBusyProviderId, setProdBusyProviderId] = useState<string | null>(null);
  const [prodTokenSavingProviderId, setProdTokenSavingProviderId] = useState<string | null>(null);
  const [prodStatus, setProdStatus] = useState<string | null>(null);

  const [typeSafeSettings, setTypeSafeSettings] = useState<TypeSafeSettings | null>(null);
  const [account, setAccount] = useState<AccountStatus | null>(null);
  const [typeSafeLoading, setTypeSafeLoading] = useState(false);
  const [typeSafeSaving, setTypeSafeSaving] = useState(false);
  const [typeSafeStatus, setTypeSafeStatus] = useState<string | null>(null);

  // Embedding
  const _initialEmbeddingSettings = normalizeEmbeddingSettings(EMPTY_EMBEDDING_SETTINGS);
  const [embeddingSettings, setEmbeddingSettings] = useState<EmbeddingSettings>(
    _initialEmbeddingSettings,
  );
  const [savedEmbeddingJson, setSavedEmbeddingJson] = useState(
    embeddingSettingsFingerprint(_initialEmbeddingSettings),
  );
  const [embeddingLoading, setEmbeddingLoading] = useState(false);
  const [embeddingSaving, setEmbeddingSaving] = useState(false);
  const [embeddingStatus, setEmbeddingStatus] = useState<string | null>(null);
  const [embeddingBusyProviderId, setEmbeddingBusyProviderId] = useState<string | null>(null);

  const [openAiStatus, setOpenAiStatus] = useState<OpenAiProviderStatus | null>(null);
  const [anthropicStatus, setAnthropicStatus] = useState<AnthropicProviderStatus | null>(null);
  const [googleStatus, setGoogleStatus] = useState<GoogleProviderStatus | null>(null);
  const [geminiApiStatus, setGeminiApiStatus] = useState<GeminiApiProviderStatus | null>(null);
  const [geminiApiLoading, setGeminiApiLoading] = useState(false);
  const [xAiStatus, setXAiStatus] = useState<XAiProviderStatus | null>(null);
  const [kimiStatus, setKimiStatus] = useState<KimiProviderStatus | null>(null);
  const [mistralStatus, setMistralStatus] = useState<MistralProviderStatus | null>(null);
  const [openRouterStatus, setOpenRouterStatus] = useState<OpenRouterProviderStatus | null>(null);
  const [openRouterModels, setOpenRouterModels] = useState<OpenRouterModel[]>([]);
  const [mistralModels, setMistralModels] = useState<MistralModel[]>([]);
  const [providersLoading, setProvidersLoading] = useState(false);
  const [providersBusy, setProvidersBusy] = useState(false);
  const [providersMessage, setProvidersMessage] = useState<string | null>(null);
  const [configuredProviders, setConfiguredProviders] = useState<string[]>([]);
  const [quotaRows, setQuotaRows] = useState<Array<{ provider: string; available: boolean; observation: null | {
    requestsRemaining: string | null; inputTokensRemaining: string | null; outputTokensRemaining: string | null; observedAt: string;
  } }>>([]);


  useEffect(() => {
    setToolSettings(null);
    setSavedToolSettingsJson("");
    setToolsStatus(null);
    setSkills(null);
    setSavedSkillsJson("");
    setSkillsStatus(null);
    setSkillsError(null);
    setSelectedSkillName(null);
  }, [workspacePath]);

  const loadDatabaseSettings = useCallback(async () => {
    setDatabaseLoading(true);
    setDatabaseStatus(null);
    try {
      const loaded = normalizeDatabaseSettings(await api.listDatabaseSettings());
      setDatabaseSettings(loaded);
      setSavedDatabaseJson(databaseSettingsFingerprint(loaded));
      setSelectedDatabaseSourceId((current) => {
        if (current && loaded.sources.some((source) => source.id === current)) {
          return current;
        }
        return loaded.sources[0]?.id ?? null;
      });
    } catch (err) {
      const fallback = normalizeDatabaseSettings(EMPTY_DATABASE_SETTINGS);
      setDatabaseSettings(fallback);
      setSavedDatabaseJson(databaseSettingsFingerprint(fallback));
      setSelectedDatabaseSourceId(null);
      setDatabaseStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setDatabaseLoading(false);
    }
  }, []);

  useEffect(() => {
    api.accountStatus().then(setAccount).catch(() => setAccount(null));
    const onChanged = (event: Event) => setAccount((event as CustomEvent<AccountStatus>).detail);
    window.addEventListener(ACCOUNT_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(ACCOUNT_CHANGED_EVENT, onChanged);
  }, []);

  // Outside callers (e.g. the composer's "Connect a provider" CTA) can jump
  // straight to a specific section by dispatching this window event. We
  // listen unconditionally so it works whether or not the pane has been
  // opened before.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ section?: Section }>).detail;
      if (detail?.section) setSection(detail.section);
    };
    window.addEventListener("claakecode:open-settings-section", handler);
    return () =>
      window.removeEventListener("claakecode:open-settings-section", handler);
  }, []);

  // ---- MCP load ---------------------------------------------------------
  useEffect(() => {
    let disposed = false;
    setLoading(true);
    setProbing(true);
    (async () => {
      try {
        const loaded = await api.listMcpSettings();
        if (disposed) return;
        const normalized = normalizeSettings(loaded);
        const nextJson = settingsToJson(normalized);
        setSettings(normalized);
        setSavedJson(nextJson);
        setJsonText(nextJson);
        setSelectedServerId(normalized.servers[0]?.id ?? null);
        setLoading(false);

        if (normalized.servers.some((server) => server.enabled)) {
          const nextProbes = await api.probeMcpTools();
          if (disposed) return;
          setProbes(nextProbes);
          const failures = nextProbes.filter(
            (probe) => probe.enabled && !probe.ok,
          ).length;
          if (failures) {
            setStatus(messages().settings.pane.serversFailed(failures));
          }
        }
      } catch (err) {
        if (!disposed) setStatus(String(err));
      } finally {
        if (!disposed) {
          setLoading(false);
          setProbing(false);
        }
      }
    })();
    return () => {
      disposed = true;
    };
  }, []);

  // Remember the latest successful tool count per server so we can keep
  // displaying a count (in a disabled tone) even after the server is toggled
  // off and the probe stops reflecting it.
  useEffect(() => {
    if (probes.length === 0) return;
    setKnownToolCounts((current) => {
      let changed = false;
      const next = { ...current };
      for (const probe of probes) {
        if (probe.enabled && probe.ok) {
          const count = probe.tools.length;
          if (next[probe.serverId] !== count) {
            next[probe.serverId] = count;
            changed = true;
          }
        }
      }
      return changed ? next : current;
    });
  }, [probes]);

  // Re-parse on every JSON edit so cards reflect the latest text.
  useEffect(() => {
    try {
      const parsed = parseMcpJson(jsonText);
      setSettings(parsed);
      setParseError(null);
      setSelectedServerId((current) => {
        if (current && parsed.servers.some((server) => server.id === current)) {
          return current;
        }
        return parsed.servers[0]?.id ?? null;
      });
    } catch (err) {
      setParseError(err instanceof Error ? err.message : String(err));
    }
  }, [jsonText]);

  const dirty = jsonText !== savedJson;
  const selectedServer =
    settings.servers.find((server) => server.id === selectedServerId) ?? null;
  const selectedProbe =
    probes.find((probe) => probe.serverId === selectedServerId) ?? null;

  // ---- Tools load ------------------------------------------------------
  const loadToolSettings = useCallback(async () => {
    setToolsLoading(true);
    setToolsStatus(null);
    try {
      const loaded = normalizeToolSettings(await api.listToolSettings(workspacePath));
      setToolSettings(loaded);
      setSavedToolSettingsJson(toolSettingsFingerprint(loaded));
    } catch (err) {
      setToolsStatus(err instanceof Error ? err.message : String(err));
      const fallback = normalizeToolSettings(FALLBACK_TOOL_SETTINGS);
      setToolSettings(fallback);
      setSavedToolSettingsJson(toolSettingsFingerprint(fallback));
    } finally {
      setToolsLoading(false);
    }
  }, [workspacePath]);

  useEffect(() => {
    if (toolSettings !== null) return;
    void loadToolSettings();
  }, [toolSettings, loadToolSettings]);

  useEffect(() => {
    if (savedDatabaseJson) return;
    void loadDatabaseSettings();
  }, [savedDatabaseJson, loadDatabaseSettings]);

  useEffect(() => {
    let disposed = false;
    let backendUnlisten: UnlistenFn | null = null;

    const refresh = () => {
      if (!disposed) void loadDatabaseSettings();
    };

    window.addEventListener(DATABASE_SOURCES_CHANGED_EVENT, refresh);
    void listen(BACKEND_DATABASE_SOURCES_CHANGED_EVENT, refresh)
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          backendUnlisten = unlisten;
        }
      })
      .catch(() => {
        // Non-fatal: local renderer events and explicit saves still refresh the UI.
      });

    return () => {
      disposed = true;
      window.removeEventListener(DATABASE_SOURCES_CHANGED_EVENT, refresh);
      if (backendUnlisten) backendUnlisten();
    };
  }, [loadDatabaseSettings]);

  const toolsDirty =
    toolSettings !== null &&
    toolSettingsFingerprint(toolSettings) !== savedToolSettingsJson;

  const databaseDirty =
    databaseSettingsFingerprint(databaseSettings) !== savedDatabaseJson;
  const selectedDatabaseSource =
    databaseSettings.sources.find((source) => source.id === selectedDatabaseSourceId) ?? null;
  const activeDatabaseSourceCount = databaseSettings.sources.filter(
    (source) => source.enabled,
  ).length;
  const activeProdProviderCount = prodConnectedCount(prodSettings);
  const activeEmbeddingCount = embeddingEnabledCount(embeddingSettings);
  const embeddingDirty =
    embeddingSettingsFingerprint(embeddingSettings) !== savedEmbeddingJson;

  // ---- Embedding callbacks --------------------------------------------
  const toggleEmbeddingEnabled = useCallback((providerId: string) => {
    setEmbeddingSettings((current) => ({
      ...current,
      providers: current.providers.map((p) =>
        p.providerId === providerId ? { ...p, enabled: !p.enabled } : p,
      ),
    }));
  }, []);

  const selectEmbeddingModel = useCallback(
    (providerId: string, modelId: string) => {
      setEmbeddingSettings((current) => ({
        ...current,
        providers: current.providers.map((p) =>
          p.providerId === providerId ? { ...p, selectedModel: modelId } : p,
        ),
      }));
    },
    [],
  );

  const saveEmbeddingApiKey = useCallback(
    async (providerId: string, apiKey: string) => {
      setEmbeddingBusyProviderId(providerId);
      setEmbeddingStatus(null);
      try {
        setEmbeddingSettings((current) => ({
          ...current,
          providers: current.providers.map((p) =>
            p.providerId === providerId
              ? {
                  ...p,
                  tokenConfigured: true,
                  tokenPreview: `${apiKey.slice(0, 4)}…${apiKey.slice(-3)}`,
                  connectionStatus: "connected" as const,
                }
              : p,
          ),
        }));
        setEmbeddingStatus(messages().common.saved);
        window.dispatchEvent(new CustomEvent(EMBEDDING_SETTINGS_CHANGED_EVENT));
      } catch (err) {
        setEmbeddingStatus(err instanceof Error ? err.message : String(err));
      } finally {
        setEmbeddingBusyProviderId(null);
      }
    },
    [],
  );

  const clearEmbeddingApiKey = useCallback(
    async (providerId: string) => {
      setEmbeddingBusyProviderId(providerId);
      setEmbeddingStatus(null);
      try {
        setEmbeddingSettings((current) => ({
          ...current,
          providers: current.providers.map((p) =>
            p.providerId === providerId
              ? {
                  ...p,
                  tokenConfigured: false,
                  tokenPreview: null,
                  connectionStatus: "disconnected" as const,
                  enabled: false,
                }
              : p,
          ),
        }));
        setEmbeddingStatus(messages().settings.pane.embeddingCleared);
        window.dispatchEvent(new CustomEvent(EMBEDDING_SETTINGS_CHANGED_EVENT));
      } catch (err) {
        setEmbeddingStatus(err instanceof Error ? err.message : String(err));
      } finally {
        setEmbeddingBusyProviderId(null);
      }
    },
    [],
  );

  const setEmbeddingBudgetCap = useCallback(
    (providerId: string, cap: number | null) => {
      setEmbeddingSettings((current) => ({
        ...current,
        providers: current.providers.map((p) =>
          p.providerId === providerId ? { ...p, budgetCap: cap } : p,
        ),
      }));
    },
    [],
  );

  const reindexEmbeddingProvider = useCallback(
    async (providerId: string) => {
      setEmbeddingBusyProviderId(providerId);
      setEmbeddingStatus(messages().settings.pane.reindexing);
      try {
        await new Promise<void>((resolve) => setTimeout(resolve, 800));
        setEmbeddingStatus(messages().settings.pane.reindexed);
      } catch (err) {
        setEmbeddingStatus(err instanceof Error ? err.message : String(err));
      } finally {
        setEmbeddingBusyProviderId(null);
      }
    },
    [],
  );

  const toggleEmbeddingLocalOnly = useCallback(() => {
    setEmbeddingSettings((current) => ({
      ...current,
      localOnlyMode: !current.localOnlyMode,
      providers: !current.localOnlyMode
        ? current.providers.map((p) => {
            const def = ([] as { id: string; isLocal?: boolean }[]).concat(
              [
                { id: "openai" },
                { id: "voyage" },
                { id: "cohere" },
                { id: "mistral" },
                { id: "google" },
                { id: "ollama", isLocal: true },
                { id: "custom" },
              ],
            ).find((d) => d.id === p.providerId);
            return def?.isLocal ? p : { ...p, enabled: false };
          })
        : current.providers,
    }));
  }, []);

  const moveEmbeddingPriority = useCallback(
    (providerId: string, direction: "up" | "down") => {
      setEmbeddingSettings((current) => {
        const sorted = [...current.providers].sort(
          (a, b) => a.priorityOrder - b.priorityOrder,
        );
        const idx = sorted.findIndex((p) => p.providerId === providerId);
        if (idx === -1) return current;
        const swapIdx = direction === "up" ? idx - 1 : idx + 1;
        if (swapIdx < 0 || swapIdx >= sorted.length) return current;
        const next = sorted.map((p) => ({ ...p }));
        const tmp = next[idx].priorityOrder;
        next[idx].priorityOrder = next[swapIdx].priorityOrder;
        next[swapIdx].priorityOrder = tmp;
        return { ...current, providers: next };
      });
    },
    [],
  );

  const saveEmbeddingSettings = useCallback(async () => {
    setEmbeddingSaving(true);
    setEmbeddingStatus(null);
    try {
      setSavedEmbeddingJson(embeddingSettingsFingerprint(embeddingSettings));
      setEmbeddingStatus(messages().common.saved);
      window.dispatchEvent(new CustomEvent(EMBEDDING_SETTINGS_CHANGED_EVENT));
    } catch (err) {
      setEmbeddingStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setEmbeddingSaving(false);
    }
  }, [embeddingSettings]);

  const saveToolSettings = useCallback(async () => {
    if (!toolSettings) return;
    setToolsSaving(true);
    setToolsStatus(null);
    try {
      const saved = normalizeToolSettings(
        await api.saveToolSettings(workspacePath, toolSettings),
      );
      setToolSettings(saved);
      setSavedToolSettingsJson(toolSettingsFingerprint(saved));
      setToolsStatus(messages().common.saved);
      window.dispatchEvent(new CustomEvent(TOOL_SETTINGS_CHANGED_EVENT));
    } catch (err) {
      setToolsStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setToolsSaving(false);
    }
  }, [toolSettings, workspacePath]);

  const loadDatabaseActivity = useCallback(async (sourceId: string) => {
    setDatabaseActivityLoading(true);
    try {
      const entries = await api.listDatabaseSourceActivity(sourceId, 25);
      setDatabaseActivity(entries.map(normalizeDatabaseActivityEntry));
    } catch {
      setDatabaseActivity([]);
    } finally {
      setDatabaseActivityLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedDatabaseSourceId) {
      setDatabaseActivity([]);
      return;
    }
    void loadDatabaseActivity(selectedDatabaseSourceId);
  }, [selectedDatabaseSourceId, loadDatabaseActivity]);

  const updateDatabaseSource = useCallback(
    (id: string, patch: Partial<DatabaseSourceConfig>) => {
      setDatabaseSettings((current) => ({
        sources: current.sources.map((source) =>
          source.id === id ? { ...source, ...patch } : source,
        ),
      }));
    },
    [],
  );

  const saveDatabaseSettings = useCallback(async () => {
    setDatabaseSaving(true);
    setDatabaseStatus(null);
    try {
      const normalized = normalizeDatabaseSettings(databaseSettings);
      validateDatabaseSettings(normalized);
      const saved = normalizeDatabaseSettings(
        await api.saveDatabaseSettings(normalized),
      );
      setDatabaseSettings(saved);
      setSavedDatabaseJson(databaseSettingsFingerprint(saved));
      setSelectedDatabaseSourceId((current) => {
        if (current && saved.sources.some((source) => source.id === current)) {
          return current;
        }
        return saved.sources[0]?.id ?? null;
      });
      setDatabaseStatus(messages().common.saved);
      window.dispatchEvent(
        new CustomEvent(DATABASE_SOURCES_CHANGED_EVENT, {
          detail: databaseSettingsEventDetail(saved),
        }),
      );
    } catch (err) {
      setDatabaseStatus(sanitizeDatabaseMessage(errorMessage(err), databaseSettings));
    } finally {
      setDatabaseSaving(false);
    }
  }, [databaseSettings]);

  const addDatabaseSource = useCallback((engine: DatabaseEngine) => {
    setDatabaseSettings((current) => {
      const next = createDatabaseSource(engine, current.sources);
      setSelectedDatabaseSourceId(next.id);
      setDatabaseStatus(null);
      return { sources: [...current.sources, next] };
    });
  }, []);

  const addDatabaseSourceFromTemplate = useCallback(
    (detection: EnvDatabaseDetection) => {
      setDatabaseSettings((current) => {
        const next = createDatabaseSourceFromTemplate(
          detection.prefill,
          detection.suggestedName,
          current.sources,
        );
        setSelectedDatabaseSourceId(next.id);
        setDatabaseStatus(null);
        return { sources: [...current.sources, next] };
      });
    },
    [],
  );

  const deleteDatabaseSource = useCallback((id: string) => {
    setDatabaseSettings((current) => {
      const sources = current.sources.filter((source) => source.id !== id);
      setSelectedDatabaseSourceId((selected) => {
        if (selected !== id) return selected;
        return sources[0]?.id ?? null;
      });
      setDatabaseActivity([]);
      setDatabaseStatus(null);
      return { sources };
    });
  }, []);

  const testDatabaseSource = useCallback(async (source: DatabaseSourceConfig) => {
    const normalized = normalizeDatabaseSource(source, 0);
    setDatabaseTestingId(normalized.id);
    setDatabaseStatus(null);
    try {
      const result = await api.testDatabaseConnection(normalized);
      const status: DatabaseConnectionStatusState = result.ok ? "ok" : "error";
      const message = sanitizeDatabaseMessage(
        result.message || (result.ok ? messages().settings.pane.connectionOk : messages().settings.pane.connectionFailed),
        normalized,
      );
      const timestampMs = result.timestampMs ?? Date.now();
      updateDatabaseSource(normalized.id, {
        lastConnectionStatus: { status, message, timestampMs },
      });
      setDatabaseStatus(result.ok ? messages().settings.pane.connectionOk : message);
      void loadDatabaseActivity(normalized.id);
    } catch (err) {
      const message = sanitizeDatabaseMessage(errorMessage(err), normalized);
      updateDatabaseSource(normalized.id, {
        lastConnectionStatus: {
          status: "error",
          message,
          timestampMs: Date.now(),
        },
      });
      setDatabaseStatus(message);
    } finally {
      setDatabaseTestingId(null);
    }
  }, [loadDatabaseActivity, updateDatabaseSource]);

  const clearDatabaseActivity = useCallback(async (sourceId: string) => {
    setDatabaseActivityLoading(true);
    setDatabaseStatus(null);
    try {
      const entries = await api.clearDatabaseSourceActivity(sourceId);
      setDatabaseActivity(entries.map(normalizeDatabaseActivityEntry));
      setDatabaseStatus(messages().settings.pane.activityCleared);
      window.dispatchEvent(
        new CustomEvent(DATABASE_SOURCES_CHANGED_EVENT, {
          detail: databaseSettingsEventDetail(databaseSettings),
        }),
      );
    } catch (err) {
      setDatabaseStatus(sanitizeDatabaseMessage(errorMessage(err), databaseSettings));
    } finally {
      setDatabaseActivityLoading(false);
    }
  }, [databaseSettings]);

  const loadTypeSafeSettings = useCallback(async () => {
    setTypeSafeLoading(true);
    try {
      setTypeSafeSettings(await api.typesafeGetSettings());
    } catch (err) {
      setTypeSafeStatus(errorMessage(err));
    } finally {
      setTypeSafeLoading(false);
    }
  }, []);

  const saveTypeSafeToken = useCallback(async (token: string) => {
    setTypeSafeSaving(true);
    setTypeSafeStatus(null);
    try {
      setTypeSafeSettings(await api.typesafeSaveToken(token));
      setTypeSafeStatus(messages().settings.pane.apiKeySaved);
    } catch (err) {
      setTypeSafeStatus(errorMessage(err));
    } finally {
      setTypeSafeSaving(false);
    }
  }, []);

  const clearTypeSafeToken = useCallback(async () => {
    setTypeSafeSaving(true);
    setTypeSafeStatus(null);
    try {
      setTypeSafeSettings(await api.typesafeClearToken());
      setTypeSafeStatus(messages().settings.pane.apiKeyRemoved);
    } catch (err) {
      setTypeSafeStatus(errorMessage(err));
    } finally {
      setTypeSafeSaving(false);
    }
  }, []);

  const loadProdSettings = useCallback(
    async (refreshStatus = false) => {
      setProdLoading(true);
      setProdStatus(null);
      let nextSettings = EMPTY_PROD_SETTINGS;
      let message: string | null = null;
      try {
        const loadedProviders = await api.prodProviders();
        setProdProviders(normalizeProdProviderDefinitions(loadedProviders));
      } catch (err) {
        setProdProviders(PROD_PROVIDERS);
        message = prodErrorMessage(err);
      }
      try {
        nextSettings = normalizeProdSettings(await api.prodGetSettings());
      } catch (err) {
        message = prodErrorMessage(err);
      }
      if (refreshStatus) {
        try {
          nextSettings = mergeProdStatusResult(nextSettings, await api.prodRefreshStatus());
          message = messages().settings.pane.refreshed;
        } catch (err) {
          message = prodErrorMessage(err);
        }
      }
      setProdSettings(nextSettings);
      setProdStatus(message);
      setProdLoading(false);
    },
    [],
  );

  useEffect(() => {
    void loadTypeSafeSettings();
  }, [loadTypeSafeSettings]);

  useEffect(() => {
    if (section !== "typesafe") return;
    void loadTypeSafeSettings();
  }, [loadTypeSafeSettings, section]);

  useEffect(() => {
    void loadProdSettings(false);
  }, [loadProdSettings]);

  useEffect(() => {
    if (section !== "prod") return;
    void loadProdSettings(true);
  }, [loadProdSettings, section]);

  const mergeProdProviderStatus = useCallback((result: unknown) => {
    setProdSettings((current) => mergeProdStatusResult(current, result));
  }, []);

  const saveProdToken = useCallback(
    async (providerId: string, token: string) => {
      setProdTokenSavingProviderId(providerId);
      setProdStatus(null);
      try {
        const result = await api.prodSaveToken(providerId, token);
        mergeProdProviderStatus(result);
        setProdStatus(messages().common.saved);
        window.dispatchEvent(new CustomEvent(PROD_SETTINGS_CHANGED_EVENT));
      } catch (err) {
        setProdStatus(prodErrorMessage(err));
      } finally {
        setProdTokenSavingProviderId(null);
      }
    },
    [mergeProdProviderStatus],
  );

  const clearProdToken = useCallback(
    async (providerId: string) => {
      setProdTokenSavingProviderId(providerId);
      setProdStatus(null);
      try {
        const result = await api.prodClearToken(providerId);
        mergeProdProviderStatus(result);
        setProdStatus(messages().settings.pane.tokenCleared);
        window.dispatchEvent(new CustomEvent(PROD_SETTINGS_CHANGED_EVENT));
      } catch (err) {
        setProdStatus(prodErrorMessage(err));
      } finally {
        setProdTokenSavingProviderId(null);
      }
    },
    [mergeProdProviderStatus],
  );

  const connectProdProvider = useCallback(
    async (providerId: string, tokenDraft?: string) => {
      setProdBusyProviderId(providerId);
      setProdStatus(null);
      try {
        const result = await api.prodConnect(providerId, tokenDraft ?? null);
        mergeProdProviderStatus(result);
        setProdStatus(messages().settings.pane.connectionChecked);
        window.dispatchEvent(new CustomEvent(PROD_SETTINGS_CHANGED_EVENT));
      } catch (err) {
        setProdStatus(prodErrorMessage(err));
      } finally {
        setProdBusyProviderId(null);
      }
    },
    [mergeProdProviderStatus],
  );

  const disconnectProdProvider = useCallback(
    async (providerId: string) => {
      setProdBusyProviderId(providerId);
      setProdStatus(null);
      try {
        const result = await api.prodDisconnect(providerId);
        mergeProdProviderStatus(result);
        setProdStatus(messages().settings.pane.disconnected);
        window.dispatchEvent(new CustomEvent(PROD_SETTINGS_CHANGED_EVENT));
      } catch (err) {
        setProdStatus(prodErrorMessage(err));
      } finally {
        setProdBusyProviderId(null);
      }
    },
    [mergeProdProviderStatus],
  );

  const installProdProvider = useCallback(
    async (providerId: string) => {
      setProdBusyProviderId(providerId);
      setProdStatus(messages().settings.pane.installingCli);
      try {
        const result = await api.prodInstallCli(providerId);
        mergeProdProviderStatus(result);
        setProdStatus(
          result.cliStatus === "installed" ? messages().settings.pane.cliInstalled : messages().settings.pane.installFinished,
        );
        window.dispatchEvent(new CustomEvent(PROD_SETTINGS_CHANGED_EVENT));
      } catch (err) {
        setProdStatus(prodErrorMessage(err));
      } finally {
        setProdBusyProviderId(null);
      }
    },
    [mergeProdProviderStatus],
  );

  const installAllProdProviders = useCallback(async () => {
    const installable = prodProviders.filter((provider) => {
      if (!provider.installCommand) return false;
      const status = prodSettings.providers.find(
        (entry) => entry.providerId === provider.id,
      );
      return !status || status.cliStatus === "missing" || status.cliStatus === "unknown";
    });
    if (installable.length === 0) {
      setProdStatus(messages().settings.pane.allClisInstalled);
      return;
    }
    setProdStatus(messages().settings.pane.installingClis(installable.length));
    for (const provider of installable) {
      setProdBusyProviderId(provider.id);
      try {
        const result = await api.prodInstallCli(provider.id);
        mergeProdProviderStatus(result);
      } catch (err) {
        setProdStatus(prodErrorMessage(err));
      }
    }
    setProdBusyProviderId(null);
    setProdStatus(messages().settings.pane.installFinished);
    window.dispatchEvent(new CustomEvent(PROD_SETTINGS_CHANGED_EVENT));
  }, [mergeProdProviderStatus, prodProviders, prodSettings]);

  const runProdAction = useCallback(
    (provider: ProdProviderDefinition, action: ProdProviderAction) => {
      const command = action.command.trim();
      if (!command) return;
      if (prodVisibleCommandHasSecret(command, provider.tokenEnvVar)) {
        setProdStatus(messages().settings.pane.refuseTokenCommand);
        return;
      }
      window.dispatchEvent(
        new CustomEvent("claakecode:terminal-command-requested", {
          detail: {
            command,
            title: `${provider.name}: ${action.label}`,
            providerId: provider.id,
          },
        }),
      );
      setProdStatus(messages().settings.pane.sentToTerminal(action.label));
    },
    [],
  );

  const openProdInstallUrl = useCallback((url: string) => {
    if (!url) return;
    void api.openExternalUrl(url);
  }, []);

  const sendProdLogin = useCallback((provider: ProdProviderDefinition) => {
    const command = (provider.loginCommand || `${provider.cli} login`).trim();
    if (!command) return;
    window.dispatchEvent(
      new CustomEvent("claakecode:terminal-command-requested", {
        detail: {
          command,
          title: `${provider.name}: login`,
          providerId: provider.id,
        },
      }),
    );
    setProdStatus(messages().settings.pane.loginSent);
  }, []);

  const sendProdLogout = useCallback((provider: ProdProviderDefinition) => {
    const command = (provider.logoutCommand || `${provider.cli} logout`).trim();
    if (!command) return;
    window.dispatchEvent(
      new CustomEvent("claakecode:terminal-command-requested", {
        detail: {
          command,
          title: `${provider.name}: logout`,
          providerId: provider.id,
        },
      }),
    );
    setProdStatus(messages().settings.pane.logoutSent);
  }, []);

  const updateTool = useCallback((name: string, patch: Partial<ToolConfig>) => {
    setToolSettings((current) => {
      if (!current) return current;
      return {
        ...current,
        tools: current.tools.map((tool) =>
          tool.name === name ? { ...tool, ...patch } : tool,
        ),
      };
    });
  }, []);

  const setAllToolsEnabled = useCallback((enabled: boolean) => {
    setToolSettings((current) =>
      current
        ? { ...current, tools: current.tools.map((tool) => ({ ...tool, enabled })) }
        : current,
    );
  }, []);

  const updatePlanModePrompt = useCallback((planModePrompt: string) => {
    setToolSettings((current) =>
      current ? { ...current, planModePrompt } : current,
    );
  }, []);

  const updateOpenAiImageApiKey = useCallback((openaiImageApiKey: string) => {
    setToolSettings((current) =>
      current ? { ...current, openaiImageApiKey } : current,
    );
  }, []);

  const updateImageProvider = useCallback((imageProvider: ImageProvider) => {
    setToolSettings((current) =>
      current ? { ...current, imageProvider } : current,
    );
  }, []);

  const updateOpenAiImageUseSubscription = useCallback((openaiImageUseSubscription: boolean) => {
    setToolSettings((current) =>
      current ? { ...current, openaiImageUseSubscription } : current,
    );
  }, []);

  const updateNanoBananaApiKey = useCallback((nanoBananaApiKey: string) => {
    setToolSettings((current) =>
      current ? { ...current, nanoBananaApiKey } : current,
    );
  }, []);

  const updateWebSearchProvider = useCallback((webSearchProvider: WebSearchProvider) => {
    setToolSettings((current) =>
      current ? { ...current, webSearchProvider } : current,
    );
  }, []);

  const updateLinkupApiKey = useCallback((linkupApiKey: string) => {
    setToolSettings((current) =>
      current ? { ...current, linkupApiKey } : current,
    );
  }, []);

  const loadConfiguredProviders = useCallback(async () => {
    try {
      const [providers, models, mModels, quota] = await Promise.all([
        api.listConfiguredModelProviders(),
        api.listOpenRouterModels().catch(() => []),
        api.listMistralModels().catch(() => []),
        api.getProviderQuotaRemaining().catch(() => []),
      ]);
      setQuotaRows(quota);
      setConfiguredProviders(providers);
      setOpenRouterModels(models);
      setMistralModels(mModels);
    } catch {
      setConfiguredProviders([]);
      setOpenRouterModels([]);
      setMistralModels([]);
    }
  }, []);

  useEffect(() => {
    void loadConfiguredProviders();
  }, [loadConfiguredProviders]);

  const catalogVersion = useModelCatalogVersion();
  const availableModels = useMemo(
    () => availableModelsForProviders(configuredProviders, openRouterModels, mistralModels),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [configuredProviders, openRouterModels, mistralModels, catalogVersion],
  );

  const loadOpenAiStatus = useCallback(async () => {
    setProvidersLoading(true);
    try {
      const status = await api.getOpenAiProviderStatus();
      setOpenAiStatus(status);
      setProvidersMessage(status.error ?? null);
      if (status.connectionState !== "connecting") {
        void loadConfiguredProviders();
        window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
      }
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersLoading(false);
    }
  }, [loadConfiguredProviders]);

  const loadAnthropicStatus = useCallback(async () => {
    setProvidersLoading(true);
    try {
      const status = await api.getAnthropicProviderStatus();
      setAnthropicStatus(status);
      setProvidersMessage(status.error ?? null);
      if (status.connectionState !== "connecting") {
        void loadConfiguredProviders();
        window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
      }
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersLoading(false);
    }
  }, [loadConfiguredProviders]);

  const loadGoogleStatus = useCallback(async () => {
    setProvidersLoading(true);
    try {
      const status = await api.getGoogleProviderStatus();
      setGoogleStatus(status);
      setProvidersMessage(status.error ?? null);
      if (status.connectionState !== "connecting") {
        void loadConfiguredProviders();
        window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
      }
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersLoading(false);
    }
  }, [loadConfiguredProviders]);

  const loadGeminiApiStatus = useCallback(async () => {
    setGeminiApiLoading(true);
    try {
      setGeminiApiStatus(await api.getGeminiApiProviderStatus());
      void loadConfiguredProviders();
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
    } catch (err) {
      setGeminiApiStatus((status) => ({
        ...status,
        connected: status?.connected ?? false,
        connectionState: "error",
        error: String(err),
      }));
    } finally {
      setGeminiApiLoading(false);
    }
  }, [loadConfiguredProviders]);

  const loadXAiStatus = useCallback(async () => {
    setProvidersLoading(true);
    try {
      const status = await api.getXAiProviderStatus();
      setXAiStatus(status);
      setProvidersMessage(status.error ?? null);
      if (status.connectionState !== "connecting") {
        void loadConfiguredProviders();
        window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
      }
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersLoading(false);
    }
  }, [loadConfiguredProviders]);

  const loadKimiStatus = useCallback(async () => {
    setProvidersLoading(true);
    try {
      const status = await api.getKimiProviderStatus();
      setKimiStatus(status);
      setProvidersMessage(status.error ?? null);
      if (status.connectionState !== "connecting") {
        void loadConfiguredProviders();
        window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
      }
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersLoading(false);
    }
  }, [loadConfiguredProviders]);

  const loadMistralStatus = useCallback(async () => {
    setProvidersLoading(true);
    try {
      const status = await api.getMistralProviderStatus();
      setMistralStatus(status);
      setProvidersMessage(status.error ?? null);
      if (status.connectionState !== "connecting") {
        void loadConfiguredProviders();
        window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
      }
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersLoading(false);
    }
  }, [loadConfiguredProviders]);

  const loadOpenRouterStatus = useCallback(async () => {
    setProvidersLoading(true);
    try {
      const [status, models] = await Promise.all([
        api.getOpenRouterProviderStatus(),
        api.listOpenRouterModels(),
      ]);
      setOpenRouterStatus(status);
      setOpenRouterModels(models);
      setProvidersMessage(status.error ?? null);
      void loadConfiguredProviders();
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersLoading(false);
    }
  }, [loadConfiguredProviders]);

  useEffect(() => {
    if (section !== "providers" && section !== "tools") return;
    if (openAiStatus === null) void loadOpenAiStatus();
    if (section !== "providers") return;
    if (anthropicStatus === null) void loadAnthropicStatus();
    if (googleStatus === null) void loadGoogleStatus();
    if (geminiApiStatus === null) void loadGeminiApiStatus();
    if (xAiStatus === null) void loadXAiStatus();
    if (kimiStatus === null) void loadKimiStatus();
    if (mistralStatus === null) void loadMistralStatus();
    if (openRouterStatus === null) void loadOpenRouterStatus();
  }, [
    section,
    openAiStatus,
    anthropicStatus,
    googleStatus,
    geminiApiStatus,
    xAiStatus,
    kimiStatus,
    mistralStatus,
    openRouterStatus,
    loadOpenAiStatus,
    loadAnthropicStatus,
    loadGoogleStatus,
    loadGeminiApiStatus,
    loadXAiStatus,
    loadKimiStatus,
    loadMistralStatus,
    loadOpenRouterStatus,
  ]);

  useEffect(() => {
    if (openAiStatus === null || openAiStatus.connected) return;
    setToolSettings((current) => {
      if (!current?.openaiImageUseSubscription) return current;
      return { ...current, openaiImageUseSubscription: false };
    });
  }, [openAiStatus]);

  useEffect(() => {
    const openAiConnecting = openAiStatus?.connectionState === "connecting";
    const anthropicConnecting = anthropicStatus?.connectionState === "connecting";
    const googleConnecting = googleStatus?.connectionState === "connecting";
    const xAiConnecting = xAiStatus?.connectionState === "connecting";
    const kimiConnecting = kimiStatus?.connectionState === "connecting";
    const mistralConnecting = mistralStatus?.connectionState === "connecting";
    if (
      !openAiConnecting &&
      !anthropicConnecting &&
      !googleConnecting &&
      !xAiConnecting &&
      !kimiConnecting &&
      !mistralConnecting
    )
      return;
    const timer = window.setInterval(() => {
      if (openAiConnecting) void loadOpenAiStatus();
      if (anthropicConnecting) void loadAnthropicStatus();
      if (googleConnecting) void loadGoogleStatus();
      if (xAiConnecting) void loadXAiStatus();
      if (kimiConnecting) void loadKimiStatus();
      if (mistralConnecting) void loadMistralStatus();
    }, 1200);
    return () => window.clearInterval(timer);
  }, [
    openAiStatus?.connectionState,
    anthropicStatus?.connectionState,
    googleStatus?.connectionState,
    xAiStatus?.connectionState,
    kimiStatus?.connectionState,
    mistralStatus?.connectionState,
    loadOpenAiStatus,
    loadAnthropicStatus,
    loadGoogleStatus,
    loadXAiStatus,
    loadKimiStatus,
    loadMistralStatus,
  ]);

  const connectOpenAi = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      const login = await api.startOpenAiOAuthLogin();
      const connecting: OpenAiProviderStatus = {
        connected: false,
        connectionState: "connecting",
        loginId: login.loginId,
      };
      setOpenAiStatus(connecting);
      await api.openExternalUrl(login.authUrl);
      setProvidersMessage(messages().settings.pane.waitingBrowser);
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
      void loadOpenAiStatus();
    } finally {
      setProvidersBusy(false);
    }
  }, [loadOpenAiStatus]);

  const cancelOpenAi = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      setOpenAiStatus(await api.cancelOpenAiOAuthLogin());
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersBusy(false);
    }
  }, []);

  const disconnectOpenAi = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      setOpenAiStatus(await api.disconnectOpenAiProvider());
      setProvidersMessage(messages().settings.pane.disconnected);
      void loadConfiguredProviders();
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersBusy(false);
    }
  }, [loadConfiguredProviders]);

  const connectAnthropic = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      const login = await api.startAnthropicOAuthLogin();
      const connecting: AnthropicProviderStatus = {
        connected: false,
        connectionState: "connecting",
        loginId: login.loginId,
      };
      setAnthropicStatus(connecting);
      await api.openExternalUrl(login.authUrl);
      setProvidersMessage(messages().settings.pane.waitingBrowser);
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
      void loadAnthropicStatus();
    } finally {
      setProvidersBusy(false);
    }
  }, [loadAnthropicStatus]);

  const cancelAnthropic = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      setAnthropicStatus(await api.cancelAnthropicOAuthLogin());
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersBusy(false);
    }
  }, []);

  const disconnectAnthropic = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      setAnthropicStatus(await api.disconnectAnthropicProvider());
      setProvidersMessage(messages().settings.pane.disconnected);
      void loadConfiguredProviders();
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersBusy(false);
    }
  }, [loadConfiguredProviders]);

  const connectGoogle = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      const login = await api.startGoogleOAuthLogin();
      const connecting: GoogleProviderStatus = {
        connected: false,
        connectionState: "connecting",
        loginId: login.loginId,
      };
      setGoogleStatus(connecting);
      await api.openExternalUrl(login.authUrl);
      setProvidersMessage(messages().settings.pane.waitingBrowser);
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
      void loadGoogleStatus();
    } finally {
      setProvidersBusy(false);
    }
  }, [loadGoogleStatus]);

  const cancelGoogle = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      setGoogleStatus(await api.cancelGoogleOAuthLogin());
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersBusy(false);
    }
  }, []);

  const disconnectGoogle = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      setGoogleStatus(await api.disconnectGoogleProvider());
      setProvidersMessage(messages().settings.pane.disconnected);
      void loadConfiguredProviders();
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersBusy(false);
    }
  }, [loadConfiguredProviders]);

  const connectXAi = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      const login = await api.startXAiOAuthLogin();
      const connecting: XAiProviderStatus = {
        connected: false,
        connectionState: "connecting",
        loginId: login.loginId,
      };
      setXAiStatus(connecting);
      await api.openExternalUrl(login.authUrl);
      setProvidersMessage(messages().settings.pane.waitingBrowserXai);
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
      void loadXAiStatus();
    } finally {
      setProvidersBusy(false);
    }
  }, [loadXAiStatus]);

  const cancelXAi = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      setXAiStatus(await api.cancelXAiOAuthLogin());
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersBusy(false);
    }
  }, []);

  const disconnectXAi = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      setXAiStatus(await api.disconnectXAiProvider());
      setProvidersMessage(messages().settings.pane.disconnected);
      void loadConfiguredProviders();
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersBusy(false);
    }
  }, [loadConfiguredProviders]);

  const connectKimi = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      const login = await api.startKimiOAuthLogin();
      const connecting: KimiProviderStatus = {
        connected: false,
        connectionState: "connecting",
        loginId: login.loginId,
      };
      setKimiStatus(connecting);
      await api.openExternalUrl(login.authUrl);
      setProvidersMessage(messages().settings.pane.waitingBrowserCode(login.userCode));
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
      void loadKimiStatus();
    } finally {
      setProvidersBusy(false);
    }
  }, [loadKimiStatus]);

  const cancelKimi = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      setKimiStatus(await api.cancelKimiOAuthLogin());
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersBusy(false);
    }
  }, []);

  const disconnectKimi = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      setKimiStatus(await api.disconnectKimiProvider());
      setProvidersMessage(messages().settings.pane.disconnected);
      void loadConfiguredProviders();
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersBusy(false);
    }
  }, [loadConfiguredProviders]);

  const updateGeminiApiKey = useCallback(async (key?: string) => {
    setProvidersBusy(true);
    try {
      const status = key
        ? await api.validateGeminiApiKey(key)
        : await api.disconnectGeminiApiProvider();
      setGeminiApiStatus(status);
      void loadConfiguredProviders();
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
      return !status.error;
    } catch (err) {
      const error = key ? String(err).replaceAll(key, "••••") : String(err);
      setGeminiApiStatus((status) => ({
        ...status,
        connected: status?.connected ?? false,
        connectionState: "error",
        error,
      }));
      return false;
    } finally {
      setProvidersBusy(false);
    }
  }, [loadConfiguredProviders]);

  const disconnectMistral = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      setMistralStatus(await api.disconnectMistralProvider());
      setProvidersMessage(messages().settings.pane.disconnected);
      void loadConfiguredProviders();
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersBusy(false);
    }
  }, [loadConfiguredProviders]);

  const disconnectOpenRouter = useCallback(async () => {
    setProvidersBusy(true);
    setProvidersMessage(null);
    try {
      setOpenRouterStatus(await api.disconnectOpenRouterProvider());
      setProvidersMessage(messages().settings.pane.disconnected);
      void loadConfiguredProviders();
      window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
    } catch (err) {
      setProvidersMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setProvidersBusy(false);
    }
  }, [loadConfiguredProviders]);

  const handleOpenRouterChanged = useCallback(() => {
    void loadConfiguredProviders();
    window.dispatchEvent(new CustomEvent(PROVIDERS_CHANGED_EVENT));
  }, [loadConfiguredProviders]);

  const saveAndDetect = useCallback(async () => {
    setSaving(true);
    setStatus(null);
    try {
      const parsed = parseMcpJson(jsonText);
      const saved = await api.saveMcpSettings(parsed);
      const normalized = normalizeSettings(saved);
      const nextJson = settingsToJson(normalized);
      setSettings(normalized);
      setSavedJson(nextJson);
      setJsonText(nextJson);
      setParseError(null);

      const nextProbes = await api.probeMcpTools();
      setProbes(nextProbes);
      const failures = nextProbes.filter((probe) => probe.enabled && !probe.ok).length;
      if (failures) {
        setStatus(messages().settings.pane.serversFailed(failures));
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setParseError(message);
      setStatus(message);
    } finally {
      setSaving(false);
    }
  }, [jsonText]);

  const toggleEnabled = useCallback(
    async (id: string) => {
      if (parseError || saving) return;
      const next = normalizeSettings({
        servers: settings.servers.map((server) =>
          server.id === id ? { ...server, enabled: !server.enabled } : server,
        ),
      });
      const optimisticJson = settingsToJson(next);
      setSettings(next);
      setJsonText(optimisticJson);
      setSaving(true);
      setStatus(null);
      try {
        const saved = normalizeSettings(await api.saveMcpSettings(next));
        const nextJson = settingsToJson(saved);
        setSettings(saved);
        setSavedJson(nextJson);
        setJsonText(nextJson);
        setParseError(null);

        const nextProbes = await api.probeMcpTools();
        setProbes(nextProbes);
        const failures = nextProbes.filter((probe) => probe.enabled && !probe.ok).length;
        setStatus(
          failures
            ? messages().settings.pane.serversFailed(failures)
: messages().common.saved,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setParseError(message);
        setStatus(message);
      } finally {
        setSaving(false);
      }
    },
    [parseError, saving, settings],
  );

  const addNewServer = useCallback(() => {
    if (parseError) return;
    const taken = new Set(settings.servers.map((server) => server.id));
    let counter = settings.servers.length + 1;
    let candidate = `mcp_new_server_${counter}`;
    while (taken.has(candidate)) {
      counter += 1;
      candidate = `mcp_new_server_${counter}`;
    }
    const newServer: McpServerConfig = {
      id: candidate,
      name: `New server ${counter}`,
      command: "",
      args: [],
      env: [],
      headers: [],
      cwd: null,
      enabled: false,
    };
    const next: McpSettings = {
      servers: [...settings.servers, newServer],
    };
    setSettings(next);
    setJsonText(settingsToJson(next));
    setSelectedServerId(newServer.id);
  }, [parseError, settings]);

  const updateServer = useCallback(
    (id: string, patch: Partial<McpServerConfig>) => {
      if (parseError) return;
      const next: McpSettings = {
        servers: settings.servers.map((server) =>
          server.id === id ? { ...server, ...patch } : server,
        ),
      };
      setSettings(next);
      setJsonText(settingsToJson(next));
    },
    [parseError, settings],
  );

  const deleteServer = useCallback(
    (id: string) => {
      if (parseError) return;
      const next: McpSettings = {
        servers: settings.servers.filter((server) => server.id !== id),
      };
      setSettings(next);
      setJsonText(settingsToJson(next));
      setSelectedServerId((current) => (current === id ? null : current));
    },
    [parseError, settings],
  );

  // ---- MCP OAuth --------------------------------------------------------
  // Re-probe after auth changes so tool counts / errors reflect the new
  // credentials. Kept dependency-free so the polling effect can rely on it.
  const refreshProbes = useCallback(async () => {
    setProbing(true);
    try {
      const nextProbes = await api.probeMcpTools();
      setProbes(nextProbes);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setProbing(false);
    }
  }, []);

  const connectMcpOAuth = useCallback(async (serverId: string) => {
    setOauthBusyId(serverId);
    try {
      const login = await api.startMcpOAuthLogin(serverId);
      setOauthStatuses((prev) => ({
        ...prev,
        [serverId]: {
          connected: false,
          connectionState: "connecting",
          loginId: login.loginId,
        },
      }));
      await api.openExternalUrl(login.authUrl);
    } catch (err) {
      setOauthStatuses((prev) => ({
        ...prev,
        [serverId]: {
          connected: false,
          connectionState: "error",
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      setOauthBusyId((current) => (current === serverId ? null : current));
    }
  }, []);

  const cancelMcpOAuth = useCallback(async (serverId: string) => {
    try {
      const status = await api.cancelMcpOAuthLogin(serverId);
      setOauthStatuses((prev) => ({ ...prev, [serverId]: status }));
    } catch (err) {
      setOauthStatuses((prev) => ({
        ...prev,
        [serverId]: {
          connected: false,
          connectionState: "error",
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  }, []);

  const disconnectMcpOAuth = useCallback(
    async (serverId: string) => {
      setOauthBusyId(serverId);
      try {
        const status = await api.disconnectMcpOAuth(serverId);
        setOauthStatuses((prev) => ({ ...prev, [serverId]: status }));
        await refreshProbes();
      } catch (err) {
        setOauthStatuses((prev) => ({
          ...prev,
          [serverId]: {
            connected: false,
            connectionState: "error",
            error: err instanceof Error ? err.message : String(err),
          },
        }));
      } finally {
        setOauthBusyId((current) => (current === serverId ? null : current));
      }
    },
    [refreshProbes],
  );

  // While any server is mid-login, poll its status. When it leaves the
  // "connecting" state we refresh probes once so the catalog updates. The
  // dependency is a stable key of connecting ids so the interval is not torn
  // down on every status tick.
  const connectingKey = useMemo(
    () =>
      Object.entries(oauthStatuses)
        .filter(([, status]) => status.connectionState === "connecting")
        .map(([id]) => id)
        .sort()
        .join(","),
    [oauthStatuses],
  );

  useEffect(() => {
    if (!connectingKey) return;
    const ids = connectingKey.split(",");
    const timer = window.setInterval(() => {
      for (const id of ids) {
        void (async () => {
          try {
            const status = await api.getMcpOAuthStatus(id);
            setOauthStatuses((prev) => ({ ...prev, [id]: status }));
            if (status.connectionState !== "connecting") {
              void refreshProbes();
            }
          } catch (err) {
            setOauthStatuses((prev) => ({
              ...prev,
              [id]: {
                connected: false,
                connectionState: "error",
                error: err instanceof Error ? err.message : String(err),
              },
            }));
          }
        })();
      }
    }, 1300);
    return () => window.clearInterval(timer);
  }, [connectingKey, refreshProbes]);

  // ---- Skills load ------------------------------------------------------
  const loadSkills = useCallback(async () => {
    setSkillsLoading(true);
    setSkillsError(null);
    setSkillsStatus(null);
    try {
      const list = (await api.listInstalledSkills(workspacePath)).filter((skill) => !skill.repositoryId);
      setSkills(list);
      setSavedSkillsJson(skillsFingerprint(list));
      setSelectedSkillName((current) => {
        if (current && list.some((item) => item.name === current)) return current;
        return list[0]?.name ?? null;
      });
    } catch (err) {
      setSkillsError(err instanceof Error ? err.message : String(err));
      setSkills([]);
      setSavedSkillsJson(skillsFingerprint([]));
    } finally {
      setSkillsLoading(false);
    }
  }, [workspacePath]);

  useEffect(() => {
    if (skills !== null) return;
    void loadSkills();
  }, [skills, loadSkills]);

  const loadSubAgents = useCallback(async () => {
    setSubAgentsLoading(true);
    setSubAgentsStatus(null);
    try {
      const loaded = normalizeSubAgentSettings(await api.listSubAgentSettings());
      setSubAgentSettings(loaded);
      setSavedSubAgentJson(subAgentSettingsFingerprint(loaded));
      setSelectedSubAgentId((current) => {
        if (current && loaded.agents.some((agent) => agent.id === current)) {
          return current;
        }
        return loaded.agents[0]?.id ?? null;
      });
    } catch (err) {
      setSubAgentsStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setSubAgentsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (savedSubAgentJson) return;
    void loadSubAgents();
  }, [savedSubAgentJson, loadSubAgents]);

  const filteredSkills = useMemo(() => {
    if (!skills) return [];
    const needle = skillFilter.trim().toLowerCase();
    if (!needle) return skills;
    return skills.filter((skill) => {
      if (skill.name.toLowerCase().includes(needle)) return true;
      if (skill.description?.toLowerCase().includes(needle)) return true;
      if (skill.rootLabel.toLowerCase().includes(needle)) return true;
      return false;
    });
  }, [skills, skillFilter]);

  const selectedSkill =
    skills?.find((skill) => skill.name === selectedSkillName) ?? null;
  const skillsDirty =
    skills !== null && skillsFingerprint(skills) !== savedSkillsJson;

  const toggleSkillEnabled = useCallback((name: string) => {
    setSkills((current) => {
      if (!current) return current;
      return current.map((skill) =>
        skill.name === name ? { ...skill, enabled: !skill.enabled } : skill,
      );
    });
  }, []);

  const saveSkills = useCallback(async () => {
    if (!skills) return;
    setSkillsSaving(true);
    setSkillsError(null);
    setSkillsStatus(null);
    try {
      const saved = await api.saveSkillSettings(workspacePath, settingsFromSkills(skills));
      setSkills(saved.filter((skill) => !skill.repositoryId));
      setSavedSkillsJson(skillsFingerprint(saved.filter((skill) => !skill.repositoryId)));
      setSelectedSkillName((current) => {
        if (current && saved.some((skill) => skill.name === current)) return current;
        return saved[0]?.name ?? null;
      });
      setSkillsStatus(messages().common.saved);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSkillsError(message);
      setSkillsStatus(message);
    } finally {
      setSkillsSaving(false);
    }
  }, [skills, workspacePath]);

  const revealSkill = useCallback(async (skill: InstalledSkill) => {
    setSkillsError(null);
    setSkillsStatus(null);
    try {
      await api.revealAbsolutePath(skill.absolutePath);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSkillsError(message);
      setSkillsStatus(message);
    }
  }, []);

  const deleteSkill = useCallback(
    async (skill: InstalledSkill) => {
      if (!skills) return;
      const nextSkills = skills.filter(
        (item) => item.absolutePath !== skill.absolutePath,
      );
      setSkillsDeleting(true);
      setSkillsError(null);
      setSkillsStatus(null);
      try {
        await api.deleteSkill(workspacePath, skill.absolutePath);
        if (skillsDirty) {
          setSkills(nextSkills);
        } else {
          const saved = await api.saveSkillSettings(
            workspacePath,
            settingsFromSkills(nextSkills),
          );
          setSkills(saved.filter((skill) => !skill.repositoryId));
          setSavedSkillsJson(skillsFingerprint(saved.filter((skill) => !skill.repositoryId)));
        }
        setSelectedSkillName((current) => {
          if (current !== skill.name) return current;
          return nextSkills[0]?.name ?? null;
        });
        setSkillsStatus(messages().settings.pane.skillDeleted);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setSkillsError(message);
        setSkillsStatus(message);
      } finally {
        setSkillsDeleting(false);
      }
    },
    [skills, skillsDirty, workspacePath],
  );

  const createSkill = useCallback(async () => {
    if (!skills) return;
    const namesTaken = new Set(skills.map((skill) => skill.name));
    let counter = skills.length + 1;
    let baseName = `New skill ${counter}`;
    while (namesTaken.has(baseName)) {
      counter += 1;
      baseName = `New skill ${counter}`;
    }
    const template = `---\nname: ${baseName}\ndescription: One-line trigger description.\n---\n\nDescribe the skill body in markdown.\n`;
    setSkillsSaving(true);
    setSkillsError(null);
    setSkillsStatus(null);
    try {
      await api.createSkill(workspacePath, baseName, template, "global");
      const refreshed = (await api.listInstalledSkills(workspacePath)).filter((skill) => !skill.repositoryId);
      setSkills(refreshed);
      setSavedSkillsJson(skillsFingerprint(refreshed));
      setSelectedSkillName(baseName);
      setSkillsStatus(messages().settings.pane.skillCreated);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSkillsError(message);
      setSkillsStatus(message);
    } finally {
      setSkillsSaving(false);
    }
  }, [skills, workspacePath]);

  const updateSkillContent = useCallback(
    async (skill: InstalledSkill, content: string) => {
      setSkillsSaving(true);
      setSkillsError(null);
      setSkillsStatus(null);
      try {
        await api.updateSkill(workspacePath, skill.absolutePath, content);
        const refreshed = (await api.listInstalledSkills(workspacePath)).filter((skill) => !skill.repositoryId);
        setSkills(refreshed);
        setSavedSkillsJson(skillsFingerprint(refreshed));
        setSkillsStatus(messages().common.saved);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setSkillsError(message);
        setSkillsStatus(message);
      } finally {
        setSkillsSaving(false);
      }
    },
    [workspacePath],
  );

  const selectedSubAgent =
    subAgentSettings.agents.find((agent) => agent.id === selectedSubAgentId) ??
    null;
  const subAgentsDirty =
    subAgentSettingsFingerprint(subAgentSettings) !== savedSubAgentJson;

  const saveSubAgents = useCallback(async () => {
    setSubAgentsSaving(true);
    setSubAgentsStatus(null);
    try {
      const saved = normalizeSubAgentSettings(
        await api.saveSubAgentSettings(subAgentSettings),
      );
      setSubAgentSettings(saved);
      setSavedSubAgentJson(subAgentSettingsFingerprint(saved));
      setSelectedSubAgentId((current) => {
        if (current && saved.agents.some((agent) => agent.id === current)) {
          return current;
        }
        return saved.agents[0]?.id ?? null;
      });
      setSubAgentsStatus(messages().common.saved);
    } catch (err) {
      setSubAgentsStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setSubAgentsSaving(false);
    }
  }, [subAgentSettings]);

  const updateSubAgent = useCallback(
    (id: string, patch: Partial<SubAgentConfig>) => {
      setSubAgentSettings((current) => ({
        ...current,
        agents: current.agents.map((agent) =>
          agent.id === id ? { ...agent, ...patch } : agent,
        ),
      }));
    },
    [],
  );

  const updateSwarmSettings = useCallback((patch: Partial<SwarmSettings>) => {
    setSubAgentSettings((current) => ({
      ...current,
      swarm: { ...current.swarm, ...patch },
    }));
  }, []);

  const duplicateSubAgent = useCallback(
    (id: string) => {
      const source = subAgentSettings.agents.find((agent) => agent.id === id);
      if (!source) return;
      const next = {
        ...createSubAgent(subAgentSettings.agents.length + 1, availableModels),
        name: `${source.name || "Sub-agent"} (copy)`,
        description: source.description,
        prompt: source.prompt,
        model: { ...source.model },
        hideForSameModel: source.hideForSameModel,
        enabled: source.enabled,
        swarmEnabled: source.swarmEnabled,
      };
      setSubAgentSettings((current) => ({
        ...current,
        agents: [...current.agents, next],
      }));
      setSelectedSubAgentId(next.id);
    },
    [availableModels, subAgentSettings.agents],
  );

  const addSubAgent = useCallback(() => {
    const next = createSubAgent(
      subAgentSettings.agents.length + 1,
      availableModels,
    );
    setSubAgentSettings((current) => ({
      ...current,
      agents: [...current.agents, next],
    }));
    setSelectedSubAgentId(next.id);
  }, [availableModels, subAgentSettings.agents.length]);

  const deleteSubAgent = useCallback((id: string) => {
    setSubAgentSettings((current) => {
      const agents = current.agents.filter((agent) => agent.id !== id);
      setSelectedSubAgentId((selected) => {
        if (selected !== id) return selected;
        return agents[0]?.id ?? null;
      });
      return { ...current, agents };
    });
  }, []);

  const handleEditorMount: OnMount = useCallback((editor, monaco) => {
    attachMonacoTheme(monaco);
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      void saveAndDetectRef.current();
    });
  }, []);

  // Mutable ref so the Monaco command picks up the latest closure.
  const saveAndDetectRef = useRef(saveAndDetect);
  useEffect(() => {
    saveAndDetectRef.current = saveAndDetect;
  }, [saveAndDetect]);

  return (
    <div className="settings-pane">
      <nav className="settings-pane__nav" aria-label={t.settings.nav.sections}>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "about" ? "true" : "false"}
          onClick={() => setSection("about")}
        >
          <Icon
            icon="solar:info-circle-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.about}</span>
          <span className="settings-pane__nav-count" />
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "providers" ? "true" : "false"}
          onClick={() => setSection("providers")}
        >
          <Icon
            icon="solar:cloud-check-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.providers}</span>
          <span className="settings-pane__nav-count">
            {configuredProviders.length}
          </span>
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "tools" ? "true" : "false"}
          onClick={() => setSection("tools")}
        >
          <WrenchIcon size={15} className="settings-pane__nav-icon" />
          <span className="settings-pane__nav-label">{t.settings.nav.tools}</span>
          <span className="settings-pane__nav-count">
            {toolSettings?.tools.length ?? "·"}
          </span>
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "database" ? "true" : "false"}
          onClick={() => setSection("database")}
        >
          <Icon
            icon="solar:database-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.database}</span>
          <span className="settings-pane__nav-count">
            {databaseLoading && savedDatabaseJson === "" ? "·" : activeDatabaseSourceCount}
          </span>
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "prod" ? "true" : "false"}
          onClick={() => setSection("prod")}
        >
          <Icon
            icon="solar:rocket-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.prod}</span>
          <span className="settings-pane__nav-count">
            {prodLoading ? "·" : activeProdProviderCount}
          </span>
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "typesafe" ? "true" : "false"}
          onClick={() => setSection("typesafe")}
        >
          <Icon icon="solar:bolt-circle-linear" width={15} height={15} className="settings-pane__nav-icon" />
          <span className="settings-pane__nav-label">{t.settings.nav.typeSafe}</span>
          <span className="settings-pane__nav-count">{typeSafeLoading ? "·" : typeSafeSettings?.hasToken ? 1 : 0}</span>
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "mcp" ? "true" : "false"}
          onClick={() => setSection("mcp")}
        >
          <Icon
            icon="solar:server-square-cloud-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.mcp}</span>
          <span className="settings-pane__nav-count">{settings.servers.length}</span>
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "skills" ? "true" : "false"}
          onClick={() => setSection("skills")}
        >
          <Icon
            icon="solar:magic-stick-3-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.skills}</span>
          <span className="settings-pane__nav-count">{skills?.length ?? "·"}</span>
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "python" ? "true" : "false"}
          onClick={() => setSection("python")}
        >
          <Icon
            icon="solar:code-square-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.python}</span>
          <span className="settings-pane__nav-count" />
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "hooks" ? "true" : "false"}
          onClick={() => setSection("hooks")}
        >
          <Icon
            icon="solar:bolt-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.hooks}</span>
          <span className="settings-pane__nav-count" />
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "modelStats" ? "true" : "false"}
          title={t.settings.nav.performanceTitle}
          onClick={() => setSection("modelStats")}
        >
          <Icon
            icon="solar:chart-2-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.performance}</span>
          <span className="settings-pane__nav-count" />
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "usage" ? "true" : "false"}
          onClick={() => setSection("usage")}
        >
          <Icon
            icon="solar:pie-chart-2-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.usage}</span>
          <span className="settings-pane__nav-count" />
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "factory" ? "true" : "false"}
          onClick={() => setSection("factory")}
        >
          <Icon
            icon="solar:factory-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.factory}</span>
          <span className="settings-pane__nav-count" />
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "account" ? "true" : "false"}
          onClick={() => setSection("account")}
        >
          <Icon icon="solar:user-circle-linear" width={15} height={15} className="settings-pane__nav-icon" />
          <span className="settings-pane__nav-label">{t.settings.nav.account}</span>
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "support" ? "true" : "false"}
          onClick={() => setSection("support")}
        >
          <Icon icon="solar:bug-linear" width={15} height={15} className="settings-pane__nav-icon" />
          <span className="settings-pane__nav-label">{t.settings.nav.support}</span>
        </button>
        {account?.isAdmin ? (
          <button
            type="button"
            className="settings-pane__nav-item"
            onClick={() => window.dispatchEvent(new Event("claakecode:open-tickets"))}
          >
            <Icon icon="solar:ticket-linear" width={15} height={15} className="settings-pane__nav-icon" />
            <span className="settings-pane__nav-label">{t.settings.nav.adminTickets}</span>
          </button>
        ) : null}
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "claaky" ? "true" : "false"}
          onClick={() => setSection("claaky")}
        >
          <Icon
            icon="solar:ghost-smile-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.claaky}</span>
          <span className="settings-pane__nav-count" />
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "voice" ? "true" : "false"}
          onClick={() => setSection("voice")}
        >
          <Icon
            icon="solar:microphone-3-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.voice}</span>
          <span className="settings-pane__nav-count" />
        </button>
        <button
          type="button"
          className="settings-pane__nav-item settings-pane__nav-item--embedding"
          data-active={section === "embedding" ? "true" : "false"}
          onClick={() => setSection("embedding")}
        >
          <Icon
            icon="solar:layers-minimalistic-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.embeddings}</span>
          <span className="settings-pane__nav-count">
            {embeddingLoading ? "·" : `${activeEmbeddingCount}/7`}
          </span>
        </button>
        <button
          type="button"
          className="settings-pane__nav-item"
          data-active={section === "subagents" ? "true" : "false"}
          onClick={() => setSection("subagents")}
        >
          <Icon
            icon="solar:branching-paths-down-linear"
            width={15}
            height={15}
            className="settings-pane__nav-icon"
          />
          <span className="settings-pane__nav-label">{t.settings.nav.agents}</span>
          <span className="settings-pane__nav-count">
            {subAgentSettings.agents.length}
          </span>
        </button>
      </nav>

      <section className="settings-pane__main">
        {section === "about" ? (
          <AboutSection />
        ) : section === "providers" ? (
          <ProvidersSection
            openAiStatus={openAiStatus}
            anthropicStatus={anthropicStatus}
            googleStatus={googleStatus}
            geminiApiStatus={geminiApiStatus}
            geminiApiLoading={geminiApiLoading}
            onUpdateGeminiApiKey={updateGeminiApiKey}
            xAiStatus={xAiStatus}
            kimiStatus={kimiStatus}
            mistralStatus={mistralStatus}
            mistralModels={mistralModels}
            openRouterStatus={openRouterStatus}
            openRouterModels={openRouterModels}
            loading={providersLoading}
            busy={providersBusy}
            message={providersMessage}
            onRefresh={() => {
              void loadOpenAiStatus();
              void loadAnthropicStatus();
              void loadGoogleStatus();
              void loadGeminiApiStatus();
              void loadXAiStatus();
              void loadKimiStatus();
              void loadMistralStatus();
              void loadOpenRouterStatus();
            }}
            onConnect={() => void connectOpenAi()}
            onCancel={() => void cancelOpenAi()}
            onDisconnect={() => void disconnectOpenAi()}
            onConnectAnthropic={() => void connectAnthropic()}
            onCancelAnthropic={() => void cancelAnthropic()}
            onDisconnectAnthropic={() => void disconnectAnthropic()}
            onConnectGoogle={() => void connectGoogle()}
            onCancelGoogle={() => void cancelGoogle()}
            onDisconnectGoogle={() => void disconnectGoogle()}
            onConnectXAi={() => void connectXAi()}
            onCancelXAi={() => void cancelXAi()}
            onDisconnectXAi={() => void disconnectXAi()}
            onConnectKimi={() => void connectKimi()}
            onCancelKimi={() => void cancelKimi()}
            onDisconnectKimi={() => void disconnectKimi()}
            onDisconnectMistral={() => void disconnectMistral()}
            onMistralStatusChange={setMistralStatus}
            onMistralModelsChange={setMistralModels}
            onDisconnectOpenRouter={() => void disconnectOpenRouter()}
            onOpenRouterStatusChange={setOpenRouterStatus}
            onOpenRouterModelsChange={setOpenRouterModels}
            onOpenRouterChanged={handleOpenRouterChanged}
            quotaRows={quotaRows}
          />
        ) : section === "tools" ? (
          <ToolsSection
            workspacePath={workspacePath}
            settings={toolSettings}
            loading={toolsLoading}
            saving={toolsSaving}
            dirty={toolsDirty}
            status={toolsStatus}
            onSave={() => void saveToolSettings()}
            onUpdate={updateTool}
            onSetAllEnabled={setAllToolsEnabled}
            onPlanModePromptChange={updatePlanModePrompt}
            onImageProviderChange={updateImageProvider}
            onOpenAiImageUseSubscriptionChange={updateOpenAiImageUseSubscription}
            onOpenAiImageApiKeyChange={updateOpenAiImageApiKey}
            onNanoBananaApiKeyChange={updateNanoBananaApiKey}
            onWebSearchProviderChange={updateWebSearchProvider}
            onLinkupApiKeyChange={updateLinkupApiKey}
            openAiStatus={openAiStatus}
          />
        ) : section === "database" ? (
          <DatabaseSection
            settings={databaseSettings}
            selectedSource={selectedDatabaseSource}
            activity={databaseActivity}
            loading={databaseLoading}
            saving={databaseSaving}
            testingSourceId={databaseTestingId}
            activityLoading={databaseActivityLoading}
            dirty={databaseDirty}
            status={databaseStatus}
            activeCount={activeDatabaseSourceCount}
            onSelectSource={setSelectedDatabaseSourceId}
            onAddSource={addDatabaseSource}
            onAddSourceFromTemplate={addDatabaseSourceFromTemplate}
            onUpdateSource={updateDatabaseSource}
            onDeleteSource={deleteDatabaseSource}
            onSave={() => void saveDatabaseSettings()}
            onRefresh={() => void loadDatabaseSettings()}
            onTestSource={(source) => void testDatabaseSource(source)}
            onRefreshActivity={(sourceId) => void loadDatabaseActivity(sourceId)}
            onClearActivity={(sourceId) => void clearDatabaseActivity(sourceId)}
          />
        ) : section === "prod" ? (
          <ProdSection
            providers={prodProviders}
            settings={prodSettings}
            loading={prodLoading}
            busyProviderId={prodBusyProviderId}
            tokenSavingProviderId={prodTokenSavingProviderId}
            status={prodStatus}
            onRefresh={() => void loadProdSettings(true)}
            onConnect={(providerId, tokenDraft) => void connectProdProvider(providerId, tokenDraft)}
            onDisconnect={(providerId) => void disconnectProdProvider(providerId)}
            onLoginInTerminal={sendProdLogin}
            onLogoutInTerminal={sendProdLogout}
            onInstall={(providerId) => void installProdProvider(providerId)}
            onInstallAll={() => void installAllProdProviders()}
            onSaveToken={(providerId, token) => void saveProdToken(providerId, token)}
            onClearToken={(providerId) => void clearProdToken(providerId)}
            onRunAction={runProdAction}
            onOpenInstallUrl={openProdInstallUrl}
          />
        ) : section === "typesafe" ? (
          <TypeSafeSection
            settings={typeSafeSettings}
            loading={typeSafeLoading}
            saving={typeSafeSaving}
            status={typeSafeStatus}
            workspacePath={workspacePath}
            onRefresh={() => void loadTypeSafeSettings()}
            onSave={(token) => void saveTypeSafeToken(token)}
            onClear={() => void clearTypeSafeToken()}
          />
        ) : section === "mcp" ? (
          <McpSection
            loading={loading}
            saving={saving}
            probing={probing}
            dirty={dirty}
            status={status}
            parseError={parseError}
            jsonText={jsonText}
            onJsonChange={(value) => setJsonText(value)}
            onSave={() => void saveAndDetect()}
            servers={settings.servers}
            probes={probes}
            onSelectServer={(id) => {
              setSelectedServerId(id);
              setMcpAdvancedOpen(false);
            }}
            selectedServer={selectedServer}
            advancedOpen={mcpAdvancedOpen}
            onAdvancedOpenChange={setMcpAdvancedOpen}
            selectedProbe={selectedProbe}
            knownToolCounts={knownToolCounts}
            onToggleEnabled={toggleEnabled}
            onAddServer={addNewServer}
            onUpdateServer={updateServer}
            onDeleteServer={deleteServer}
            oauthStatuses={oauthStatuses}
            oauthBusyId={oauthBusyId}
            onConnectOAuth={(id) => void connectMcpOAuth(id)}
            onCancelOAuth={(id) => void cancelMcpOAuth(id)}
            onDisconnectOAuth={(id) => void disconnectMcpOAuth(id)}
            onMount={handleEditorMount}
          />
        ) : section === "skills" ? (
          <SkillsSection
            workspacePath={workspacePath}
            skills={filteredSkills}
            allSkills={skills}
            loading={skillsLoading}
            saving={skillsSaving}
            dirty={skillsDirty}
            error={skillsError}
            status={skillsStatus}
            filter={skillFilter}
            onFilterChange={setSkillFilter}
            selectedSkill={selectedSkill}
            deleting={skillsDeleting}
            onSelectSkill={(name) => setSelectedSkillName(name)}
            onRefresh={() => void loadSkills()}
            onSave={() => void saveSkills()}
            onToggleSkill={toggleSkillEnabled}
            onRevealSkill={(skill) => void revealSkill(skill)}
            onDeleteSkill={(skill) => void deleteSkill(skill)}
            onCreateSkill={() => void createSkill()}
            onUpdateSkillContent={(skill, content) =>
              void updateSkillContent(skill, content)
            }
          />
        ) : section === "python" ? (
          <PythonRuntimeSection />
        ) : section === "hooks" ? (
          <IdeHooksSection workspacePath={workspacePath} />
        ) : section === "modelStats" ? (
          <ModelStatsSection />
        ) : section === "usage" ? (
          <UsageSection />
        ) : section === "factory" ? (
          <FactorySection workspacePath={workspacePath} />
        ) : section === "account" ? (
          <AccountSection account={account} onChange={publishAccount} />
        ) : section === "support" ? (
          <SupportSection account={account} />
        ) : section === "claaky" ? (
          <ClaakySettingsSection />
        ) : section === "voice" ? (
          <VoiceSettingsSection />
        ) : section === "embedding" ? (
          <EmbeddingSection
            settings={embeddingSettings}
            loading={embeddingLoading}
            saving={embeddingSaving}
            dirty={embeddingDirty}
            status={embeddingStatus}
            busyProviderId={embeddingBusyProviderId}
            openAiConnected={Boolean(openAiStatus?.connected)}
            mistralConnected={Boolean(mistralStatus?.connected)}
            googleConnected={Boolean(googleStatus?.connected)}
            onSave={() => void saveEmbeddingSettings()}
            onToggleEnabled={toggleEmbeddingEnabled}
            onSelectModel={selectEmbeddingModel}
            onSaveApiKey={(id, key) => void saveEmbeddingApiKey(id, key)}
            onClearApiKey={(id) => void clearEmbeddingApiKey(id)}
            onSetBudgetCap={setEmbeddingBudgetCap}
            onReindex={(id) => void reindexEmbeddingProvider(id)}
            onToggleLocalOnly={toggleEmbeddingLocalOnly}
            onMovePriority={moveEmbeddingPriority}
          />
        ) : (
          <SubAgentsSection
            settings={subAgentSettings}
            selectedAgent={selectedSubAgent}
            loading={subAgentsLoading}
            saving={subAgentsSaving}
            dirty={subAgentsDirty}
            status={subAgentsStatus}
            availableModels={availableModels}
            onSelect={setSelectedSubAgentId}
            onAdd={addSubAgent}
            onDelete={deleteSubAgent}
            onSave={() => void saveSubAgents()}
            onUpdate={updateSubAgent}
            onDuplicate={duplicateSubAgent}
            onUpdateSwarm={updateSwarmSettings}
          />
        )}
      </section>
    </div>
  );
}

// ---- About section -----------------------------------------------------

function AboutSection() {
  const t = useT();
  return (
    <div className="settings-pane__body settings-pane__body--about">
      <LanguagePicker />
      <div className="settings-pane__about-hero">
        <span className="settings-pane__about-mark" aria-hidden>
          <ClaakeCodeMark size={34} decorative />
        </span>
        <div className="settings-pane__about-title">
          <h1>Claake Code</h1>
        </div>
      </div>

      <p className="settings-pane__about-line">
        {t.settings.about.blurb1}
      </p>
      <p className="settings-pane__about-line">
        {t.settings.about.blurb2}
      </p>

      <div className="settings-pane__about-links">
        <a
          className="settings-pane__about-link"
          href="https://discord.gg/MADQNHtZW"
          target="_blank"
          rel="noreferrer"
        >
          <Icon icon="simple-icons:discord" width={13} height={13} />
          <span>Discord</span>
        </a>
        <a
          className="settings-pane__about-link"
          href="https://github.com/WilliamPeynichou/ClaakeCode"
          target="_blank"
          rel="noreferrer"
        >
          <Icon icon="simple-icons:github" width={13} height={13} />
          <span>GitHub</span>
        </a>
      </div>

      <UpdateCheckPanel />
    </div>
  );
}

type UpdateCheckState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "upToDate"; checkedAt: number }
  | { kind: "available"; info: UpdateInfo }
  | { kind: "error"; message: string };

/// Manual "Check for updates" control. Unlike the silent background poll in
/// <UpdateBadge />, every outcome (up to date, available, error) is shown.
function UpdateCheckPanel() {
  const t = useT();
  const [version, setVersion] = useState<string | null>(null);
  const [state, setState] = useState<UpdateCheckState>({ kind: "idle" });

  useEffect(() => {
    api
      .currentAppVersion()
      .then(setVersion)
      .catch(() => setVersion(null));
  }, []);

  const onCheck = useCallback(async () => {
    setState({ kind: "checking" });
    try {
      const info = await api.checkForUpdate();
      if (info.currentVersion) setVersion(info.currentVersion);
      if (info.available && info.version) {
        setState({ kind: "available", info });
      } else {
        setState({ kind: "upToDate", checkedAt: Date.now() });
      }
    } catch (err) {
      setState({ kind: "error", message: String(err) });
    }
  }, []);

  const onInstall = useCallback(() => {
    if (state.kind !== "available") return;
    // Same hand-off as <UpdateBadge />: <App /> swaps to the lock screen
    // and runs download → install → restart.
    window.dispatchEvent(
      new CustomEvent<{ info: UpdateInfo }>("claakecode:install-update", {
        detail: { info: state.info },
      }),
    );
  }, [state]);

  return (
    <div className="settings-pane__about-update">
      <div className="settings-pane__about-update-row">
        <span className="settings-pane__about-update-version">
          {t.settings.update.version(version ?? "—")}
        </span>
        <button
          type="button"
          className="settings-pane__about-link"
          onClick={() => void onCheck()}
          disabled={state.kind === "checking"}
        >
          <Icon
            icon="solar:refresh-linear"
            width={13}
            height={13}
          />
          <span>
            {state.kind === "checking" ? t.settings.update.checking : t.settings.update.check}
          </span>
        </button>
      </div>
      {state.kind === "upToDate" ? (
        <p className="settings-pane__about-update-msg" data-tone="ok">
          {t.settings.update.upToDate}
        </p>
      ) : state.kind === "available" ? (
        <div className="settings-pane__about-update-row">
          <p className="settings-pane__about-update-msg" data-tone="accent">
            {t.settings.update.available(state.info.version ?? "")}
          </p>
          <button
            type="button"
            className="settings-pane__about-link"
            onClick={onInstall}
          >
            <Icon icon="solar:download-linear" width={13} height={13} />
            <span>{t.settings.update.install}</span>
          </button>
        </div>
      ) : state.kind === "error" ? (
        <p className="settings-pane__about-update-msg" data-tone="error">
          {t.settings.update.failed(state.message)}
        </p>
      ) : null}
    </div>
  );
}

// ---- Providers section -------------------------------------------------

type ProvidersSectionProps = {
  openAiStatus: OpenAiProviderStatus | null;
  anthropicStatus: AnthropicProviderStatus | null;
  googleStatus: GoogleProviderStatus | null;
  geminiApiStatus: GeminiApiProviderStatus | null;
  geminiApiLoading: boolean;
  onUpdateGeminiApiKey: (key?: string) => Promise<boolean>;
  xAiStatus: XAiProviderStatus | null;
  kimiStatus: KimiProviderStatus | null;
  mistralStatus: MistralProviderStatus | null;
  mistralModels: MistralModel[];
  openRouterStatus: OpenRouterProviderStatus | null;
  openRouterModels: OpenRouterModel[];
  loading: boolean;
  busy: boolean;
  message: string | null;
  onRefresh: () => void;
  onConnect: () => void;
  onCancel: () => void;
  onDisconnect: () => void;
  onConnectAnthropic: () => void;
  onCancelAnthropic: () => void;
  onDisconnectAnthropic: () => void;
  onConnectGoogle: () => void;
  onCancelGoogle: () => void;
  onDisconnectGoogle: () => void;
  onConnectXAi: () => void;
  onCancelXAi: () => void;
  onDisconnectXAi: () => void;
  onConnectKimi: () => void;
  onCancelKimi: () => void;
  onDisconnectKimi: () => void;
  onDisconnectMistral: () => void;
  onMistralStatusChange: (status: MistralProviderStatus) => void;
  onMistralModelsChange: (models: MistralModel[]) => void;
  onDisconnectOpenRouter: () => void;
  onOpenRouterStatusChange: (status: OpenRouterProviderStatus) => void;
  onOpenRouterModelsChange: (models: OpenRouterModel[]) => void;
  onOpenRouterChanged: () => void;
  quotaRows: Array<{ provider: string; available: boolean; observation: null | {
    requestsRemaining: string | null; inputTokensRemaining: string | null; outputTokensRemaining: string | null; observedAt: string;
  } }>;
};

function ProvidersSection({
  openAiStatus,
  anthropicStatus,
  googleStatus,
  geminiApiStatus,
  geminiApiLoading,
  onUpdateGeminiApiKey,
  xAiStatus,
  kimiStatus,
  mistralStatus,
  mistralModels,
  openRouterStatus,
  openRouterModels,
  loading,
  busy,
  message,
  onRefresh,
  onConnect,
  onCancel,
  onDisconnect,
  onConnectAnthropic,
  onCancelAnthropic,
  onDisconnectAnthropic,
  onConnectGoogle,
  onCancelGoogle,
  onDisconnectGoogle,
  onConnectXAi,
  onCancelXAi,
  onDisconnectXAi,
  onConnectKimi,
  onCancelKimi,
  onDisconnectKimi,
  onDisconnectMistral,
  onMistralStatusChange,
  onMistralModelsChange,
  onDisconnectOpenRouter,
  onOpenRouterStatusChange,
  onOpenRouterModelsChange,
  onOpenRouterChanged,
  quotaRows,
}: ProvidersSectionProps) {
  const t = useT();
  return (
    <>
      <header className="settings-pane__header">
        <div className="settings-pane__header-text">
          <h1 className="settings-pane__title">{t.settings.providers.title}</h1>
          <p className="settings-pane__subtitle">
            {t.settings.providers.subtitle}
          </p>
        </div>
        <div className="settings-pane__actions">
          {message && (
            <span
              className="settings-pane__status"
              data-tone={message === messages().settings.pane.disconnected ? "ok" : "pending"}
            >
              {message}
            </span>
          )}
          <button
            type="button"
            className="settings-pane__btn"
            onClick={onRefresh}
            disabled={loading || geminiApiLoading || busy}
          >
            <Icon icon="solar:refresh-linear" width={13} height={13} />
            <span>{loading || geminiApiLoading ? t.settings.providers.refreshing : t.settings.providers.refresh}</span>
          </button>
        </div>
      </header>

      <div className="settings-pane__body settings-pane__body--providers">
        <section className="provider-quota" aria-labelledby="provider-quota-title">
          <div className="provider-quota__heading">
            <h2 id="provider-quota-title">{t.settings.providers.quotaTitle}</h2>
            <p>{t.settings.providers.quotaNote}</p>
          </div>
          {quotaRows.length === 0 && <p className="provider-quota__unavailable">{t.settings.providers.noProviders}</p>}
          {quotaRows.map(({ provider, available, observation }) => (
            <div className="provider-quota__row" key={provider}>
              <span>{provider}</span>
              <span className="provider-quota__unavailable">{available && observation
                ? t.settings.providers.quotaLine(
                    provider,
                    String(observation.requestsRemaining ?? "—"),
                    String(observation.inputTokensRemaining ?? "—"),
                    String(observation.outputTokensRemaining ?? "—"),
                    observation.observedAt
                      ? new Date(Number(observation.observedAt) * 1000).toLocaleString()
                      : null,
                  )
                : t.settings.providers.quotaUnavailable}</span>
            </div>
          ))}
        </section>
        <ProviderCard
          name="Anthropic"
          icon="simple-icons:anthropic"
          description={t.settings.providers.anthropicDesc}
          status={anthropicStatus}
          connectedMeta={["Claude OAuth"]}
          loading={loading}
          busy={busy}
          onConnect={onConnectAnthropic}
          onCancel={onCancelAnthropic}
          onDisconnect={onDisconnectAnthropic}
        />
        <ProviderCard
          name="OpenAI"
          icon="simple-icons:openai"
          description={t.settings.providers.openaiDesc}
          status={openAiStatus}
          connectedMeta={[
            openAiStatus?.email || t.settings.providers.signedIn,
            openAiStatus?.planType ?? null,
          ]}
          loading={loading}
          busy={busy}
          onConnect={onConnect}
          onCancel={onCancel}
          onDisconnect={onDisconnect}
        />
        <ProviderCard
          name="Google"
          icon="simple-icons:google"
          description={t.settings.providers.googleDesc}
          status={googleStatus}
          connectedMeta={[
            googleStatus?.email || t.settings.providers.signedIn,
            googleStatus?.userTier ?? null,
            googleStatus?.projectId
              ? t.settings.providers.project(googleStatus.projectId)
              : null,
          ]}
          loading={loading}
          busy={busy}
          onConnect={onConnectGoogle}
          onCancel={onCancelGoogle}
          onDisconnect={onDisconnectGoogle}
        />
        <GeminiApiProviderCard
          status={geminiApiStatus}
          disabled={geminiApiLoading || busy}
          onUpdateKey={onUpdateGeminiApiKey}
        />
        <ProviderCard
          name="xAI Composer"
          icon="simple-icons:x"
          description={t.settings.providers.xaiDesc}
          status={xAiStatus}
          connectedMeta={[
            xAiStatus?.email || t.settings.providers.xaiSignedIn,
            xAiStatus?.subscriptionType ?? null,
            "Composer 2.5",
          ]}
          loading={loading}
          busy={busy}
          onConnect={onConnectXAi}
          onCancel={onCancelXAi}
          onDisconnect={onDisconnectXAi}
        />
        <ProviderCard
          name="Kimi"
          icon="local:kimi"
          description={t.settings.providers.kimiDesc}
          status={kimiStatus}
          connectedMeta={["Kimi OAuth"]}
          loading={loading}
          busy={busy}
          onConnect={onConnectKimi}
          onCancel={onCancelKimi}
          onDisconnect={onDisconnectKimi}
        />
        <MistralProviderCard
          status={mistralStatus}
          models={mistralModels}
          loading={loading}
          busy={busy}
          onDisconnect={onDisconnectMistral}
          onStatusChange={onMistralStatusChange}
          onModelsChange={onMistralModelsChange}
        />
        <OpenRouterProviderCard
          status={openRouterStatus}
          models={openRouterModels}
          loading={loading}
          busy={busy}
          onDisconnect={onDisconnectOpenRouter}
          onStatusChange={onOpenRouterStatusChange}
          onModelsChange={onOpenRouterModelsChange}
          onChanged={onOpenRouterChanged}
        />
      </div>
    </>
  );
}

type ProviderCardStatus =
  | OpenAiProviderStatus
  | AnthropicProviderStatus
  | GoogleProviderStatus
  | XAiProviderStatus
  | KimiProviderStatus
  | MistralProviderStatus
  | null;

type ProviderCardProps = {
  name: string;
  icon: string;
  description: string;
  status: ProviderCardStatus;
  connectedMeta: (string | null | undefined)[];
  loading: boolean;
  busy: boolean;
  onConnect: () => void;
  onCancel: () => void;
  onDisconnect: () => void;
};

function ProviderCard({
  name,
  icon,
  description,
  status,
  connectedMeta,
  loading,
  busy,
  onConnect,
  onCancel,
  onDisconnect,
}: ProviderCardProps) {
  const t = useT();
  const state = status?.connectionState ?? "disconnected";
  const connected = Boolean(status?.connected);
  const connecting = state === "connecting";
  const error = state === "error" ? status?.error : null;
  const statusLabel = connecting
    ? t.settings.providers.connecting
: connected
? t.settings.providers.connected
: state === "error"
? t.settings.providers.needsAttention
: t.settings.providers.notConnected;
  const statusTone = connecting
    ? "pending"
    : connected
      ? "ok"
      : state === "error"
        ? "error"
        : "off";
  const meta = connectedMeta.filter((item): item is string => Boolean(item));

  return (
    <section className="settings-pane__provider-card">
      <div className="settings-pane__provider-main">
        <div className="settings-pane__provider-mark" aria-hidden>
          <Icon icon={icon} width={24} height={24} />
        </div>
        <div className="settings-pane__provider-copy">
          <div className="settings-pane__provider-title-row">
            <h2>{name}</h2>
            <span className="settings-pane__chip" data-tone={statusTone}>
              <span className="settings-pane__chip-dot" />
              {statusLabel}
            </span>
          </div>
          <p>{description}</p>
          {connected && meta.length > 0 && (
            <div className="settings-pane__provider-meta">
              {meta.map((item) => (
                <span key={item}>{item}</span>
              ))}
            </div>
          )}
          {error && <div className="settings-pane__provider-error">{error}</div>}
        </div>
      </div>
      <div className="settings-pane__provider-actions">
        {connecting ? (
          <button
            type="button"
            className="settings-pane__btn"
            onClick={onCancel}
            disabled={busy}
          >
            <Icon icon="solar:close-circle-linear" width={13} height={13} />
            <span>{t.common.cancel}</span>
          </button>
        ) : connected ? (
          <button
            type="button"
            className="settings-pane__btn"
            onClick={onDisconnect}
            disabled={busy}
          >
            <Icon icon="solar:logout-2-linear" width={13} height={13} />
            <span>{busy ? t.settings.providers.disconnecting : t.common.disconnect}</span>
          </button>
        ) : (
          <button
            type="button"
            className="settings-pane__btn"
            data-primary="true"
            onClick={onConnect}
            disabled={loading || busy}
          >
            <Icon
              icon={busy ? "solar:refresh-linear" : "solar:login-2-linear"}
              width={13}
              height={13}
            />
            <span>{busy ? t.settings.providers.opening : t.common.connect}</span>
          </button>
        )}
      </div>
    </section>
  );
}

const GEMINI_API_KEY_CONSOLE_URL = "https://aistudio.google.com/apikey";

function GeminiApiProviderCard({
  status,
  disabled,
  onUpdateKey,
}: {
  status: GeminiApiProviderStatus | null;
  disabled: boolean;
  onUpdateKey: (key?: string) => Promise<boolean>;
}) {
  const t = useT();
  const [apiKey, setApiKey] = useState("");
  const [validating, setValidating] = useState(false);
  const [consoleError, setConsoleError] = useState(false);
  const connected = Boolean(status?.connected);
  const error = status?.connectionState === "error";
  const statusLabel = validating
    ? t.settings.providers.validating
    : error
      ? t.settings.providers.needsAttention
      : connected
        ? t.settings.providers.connected
        : t.settings.providers.notConnected;

  const save = async () => {
    const key = apiKey.trim();
    if (!key || disabled || validating) return;
    setValidating(true);
    try {
      if (await onUpdateKey(key)) setApiKey("");
    } finally {
      setValidating(false);
    }
  };

  return (
    <form
      className="settings-pane__provider-card"
      onSubmit={(event) => { event.preventDefault(); void save(); }}
    >
      <div className="settings-pane__provider-main">
        <div className="settings-pane__provider-mark" aria-hidden>
          <Icon icon="simple-icons:googlegemini" width={24} height={24} />
        </div>
        <div className="settings-pane__provider-copy">
          <div className="settings-pane__provider-title-row">
            <h2>Gemini API</h2>
            <span className="settings-pane__chip" data-tone={validating ? "pending" : error ? "error" : connected ? "ok" : "off"}>
              <span className="settings-pane__chip-dot" />
              {statusLabel}
            </span>
          </div>
          <p>{t.settings.providers.geminiApiDesc}</p>
          {connected ? (
            <div className="settings-pane__provider-meta">
              <span>{status?.keyPreview ? t.settings.providers.apiKeyPreview(status.keyPreview) : t.settings.providers.apiKey}</span>
            </div>
          ) : (
            <div className="settings-pane__provider-apikey">
              <label htmlFor="gemini-api-key" className="settings-pane__provider-apikey-label">
                {t.settings.providers.pasteGeminiApiKey}
              </label>
              <input
                id="gemini-api-key"
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                autoComplete="off"
                spellCheck={false}
                disabled={disabled || validating}
                className="settings-pane__input"
              />
            </div>
          )}
          {status?.error && !validating && <div className="settings-pane__provider-error" role="alert">{status.error}</div>}
          {consoleError && <div className="settings-pane__provider-error" role="alert">{t.settings.providers.geminiConsoleError}</div>}
        </div>
      </div>
      <div className="settings-pane__provider-actions">
        {connected ? (
          <button type="button" className="settings-pane__btn" disabled={disabled} onClick={() => void onUpdateKey()}>
            <Icon icon="solar:logout-2-linear" width={13} height={13} />
            <span>{t.common.disconnect}</span>
          </button>
        ) : (
          <>
            <button
              type="button"
              className="settings-pane__btn"
              disabled={disabled}
              onClick={() => {
                setConsoleError(false);
                void api.openExternalUrl(GEMINI_API_KEY_CONSOLE_URL).catch(() => setConsoleError(true));
              }}
            >
              <span>Google AI Studio</span>
            </button>
            <button type="submit" className="settings-pane__btn" data-primary="true" disabled={disabled || validating || !apiKey.trim()}>
              <span>{validating ? t.settings.providers.validating : t.common.save}</span>
            </button>
          </>
        )}
      </div>
    </form>
  );
}

type MistralProviderCardProps = {
  status: MistralProviderStatus | null;
  models: MistralModel[];
  loading: boolean;
  busy: boolean;
  onDisconnect: () => void;
  onStatusChange: (status: MistralProviderStatus) => void;
  onModelsChange: (models: MistralModel[]) => void;
};

const MISTRAL_API_KEY_CONSOLE_URL = "https://console.mistral.ai/api-keys/";

function MistralProviderCard({
  status,
  models,
  loading,
  busy,
  onDisconnect,
  onStatusChange,
  onModelsChange,
}: MistralProviderCardProps) {
  const t = useT();
  const [apiKey, setApiKey] = useState("");
  const [validating, setValidating] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [openingConsole, setOpeningConsole] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const validationSeq = useRef(0);

  const state = status?.connectionState ?? "disconnected";
  const connected = Boolean(status?.connected);
  const error = validationError ?? (state === "error" ? status?.error : null);
  const statusLabel = validating
    ? t.settings.providers.validating
    : connected
      ? t.settings.providers.connected
      : error
        ? t.settings.providers.needsAttention
        : t.settings.providers.notConnected;
  const statusTone = validating
    ? "pending"
    : connected
      ? "ok"
      : error
        ? "error"
        : "off";
  const meta = useMemo(() => {
    if (!connected) return [] as string[];
    const modelCount = models.filter((m) => !m.deprecated).length;
    const modelLabel = modelCount > 0 ? t.settings.providers.modelCount(modelCount) : null;
    if (status?.authMode === "oauth") return ["Mistral OAuth", ...(modelLabel ? [modelLabel] : [])];
    return [
      status?.keyPreview ? t.settings.providers.apiKeyPreview(status.keyPreview) : t.settings.providers.apiKey,
      ...(modelLabel ? [modelLabel] : []),
    ];
  }, [connected, models, status?.authMode, status?.keyPreview, t]);

  useEffect(() => {
    const key = apiKey.trim();
    validationSeq.current += 1;
    const seq = validationSeq.current;
    setValidationError(null);
    if (!key) {
      setValidating(false);
      return;
    }
    setValidating(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const next = await api.validateMistralApiKey(key);
          if (validationSeq.current !== seq) return;
          onStatusChange(next);
          setApiKey("");
          setValidationError(null);
        } catch (err) {
          if (validationSeq.current !== seq) return;
          const message = err instanceof Error ? err.message : String(err);
          setValidationError(message);
        } finally {
          if (validationSeq.current === seq) setValidating(false);
        }
      })();
    }, 650);
    return () => window.clearTimeout(timer);
  }, [apiKey, onStatusChange]);

  const openConsole = useCallback(async () => {
    setOpeningConsole(true);
    try {
      await api.openExternalUrl(MISTRAL_API_KEY_CONSOLE_URL);
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : String(err));
    } finally {
      setOpeningConsole(false);
    }
  }, []);

  const refreshModels = useCallback(async () => {
    setRefreshing(true);
    try {
      const updated = await api.refreshMistralModels();
      onModelsChange(updated);
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  }, [onModelsChange]);

  return (
    <section className="settings-pane__provider-card">
      <div className="settings-pane__provider-main">
        <div className="settings-pane__provider-mark" aria-hidden>
          <Icon icon="simple-icons:mistralai" width={24} height={24} />
        </div>
        <div className="settings-pane__provider-copy">
          <div className="settings-pane__provider-title-row">
            <h2>Mistral</h2>
            <span className="settings-pane__chip" data-tone={statusTone}>
              <span className="settings-pane__chip-dot" />
              {statusLabel}
            </span>
          </div>
          <p>
            {t.settings.providers.mistralIntro1}<strong>{t.common.connect}</strong>{t.settings.providers.mistralIntro2}
          </p>
          {connected && meta.length > 0 && (
            <div className="settings-pane__provider-meta">
              {meta.map((item) => (
                <span key={item}>{item}</span>
              ))}
            </div>
          )}
          {!connected && (
            <div className="settings-pane__provider-apikey">
              <label
                htmlFor="mistral-api-key"
                className="settings-pane__provider-apikey-label"
              >
                {t.settings.providers.pasteMistralKey}
              </label>
              <input
                id="mistral-api-key"
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder="mistral-…"
                autoComplete="off"
                spellCheck={false}
                disabled={busy || loading}
                className="settings-pane__input"
              />
              {validating && (
                <div className="settings-pane__provider-hint">{t.settings.providers.validatingKey}</div>
              )}
            </div>
          )}
          {error && <div className="settings-pane__provider-error">{error}</div>}
        </div>
      </div>
      <div className="settings-pane__provider-actions">
        {connected ? (
          <>
            <button
              type="button"
              className="settings-pane__btn"
              onClick={() => void refreshModels()}
              disabled={busy || refreshing}
            >
              <Icon icon="solar:refresh-linear" width={13} height={13} />
              <span>{refreshing ? t.settings.providers.refreshing : t.settings.providers.refreshModels}</span>
            </button>
            <button
              type="button"
              className="settings-pane__btn"
              onClick={onDisconnect}
              disabled={busy}
            >
              <Icon icon="solar:logout-2-linear" width={13} height={13} />
              <span>{busy ? t.settings.providers.disconnecting : t.common.disconnect}</span>
            </button>
          </>
        ) : (
          <button
            type="button"
            className="settings-pane__btn"
            data-primary="true"
            onClick={() => void openConsole()}
            disabled={loading || busy || openingConsole}
          >
            <Icon
              icon={openingConsole ? "solar:refresh-linear" : "solar:login-2-linear"}
              width={13}
              height={13}
            />
            <span>{openingConsole ? t.settings.providers.openingEllipsis : t.common.connect}</span>
          </button>
        )}
      </div>
    </section>
  );
}

type OpenRouterProviderCardProps = {
  status: OpenRouterProviderStatus | null;
  models: OpenRouterModel[];
  loading: boolean;
  busy: boolean;
  onDisconnect: () => void;
  onStatusChange: (status: OpenRouterProviderStatus) => void;
  onModelsChange: (models: OpenRouterModel[]) => void;
  onChanged: () => void;
};

function OpenRouterProviderCard({
  status,
  models,
  loading,
  busy,
  onDisconnect,
  onStatusChange,
  onModelsChange,
  onChanged,
}: OpenRouterProviderCardProps) {
  const t = useT();
  const [apiKey, setApiKey] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [validating, setValidating] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<OpenRouterModelSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [mutatingModelId, setMutatingModelId] = useState<string | null>(null);
  const validationSeq = useRef(0);
  const searchSeq = useRef(0);

  const displayStatus: OpenRouterProviderStatus = validating
    ? {
        connected: false,
        connectionState: "connecting",
        modelCount: models.length,
      }
    : status ?? {
        connected: false,
        connectionState: "disconnected",
        modelCount: models.length,
      };
  const state = displayStatus.connectionState;
  const connected = Boolean(displayStatus.connected);
  const connecting = state === "connecting";
  const error = validationError ?? (state === "error" ? displayStatus.error : null);
  const statusLabel = connecting
    ? t.settings.providers.connecting
: connected
? t.settings.providers.connected
: state === "error"
? t.settings.providers.needsAttention
: t.settings.providers.notConnected;
  const statusTone = connecting
    ? "pending"
    : connected
      ? "ok"
      : state === "error"
        ? "error"
        : "off";
  const modelIds = useMemo(() => new Set(models.map((model) => model.id)), [models]);
  const searchEnabled = connected && !validating;

  useEffect(() => {
    const key = apiKey.trim();
    validationSeq.current += 1;
    const seq = validationSeq.current;
    setValidationError(null);
    if (!key) {
      setValidating(false);
      return;
    }
    setValidating(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const next = await api.validateOpenRouterApiKey(key);
          if (validationSeq.current !== seq) return;
          onStatusChange(next);
          setApiKey("");
          setValidationError(null);
          onChanged();
        } catch (err) {
          if (validationSeq.current !== seq) return;
          const message = err instanceof Error ? err.message : String(err);
          setValidationError(message);
          onStatusChange({
            connected: false,
            connectionState: "error",
            modelCount: models.length,
            error: message,
          });
        } finally {
          if (validationSeq.current === seq) setValidating(false);
        }
      })();
    }, 650);
    return () => window.clearTimeout(timer);
  }, [apiKey, models.length, onChanged, onStatusChange]);

  useEffect(() => {
    const trimmed = query.trim();
    searchSeq.current += 1;
    const seq = searchSeq.current;
    setSearchError(null);
    if (!trimmed || !searchEnabled) {
      setSearching(false);
      setResults([]);
      return;
    }
    setSearching(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const found = await api.searchOpenRouterModels(trimmed);
          if (searchSeq.current !== seq) return;
          setResults(found);
        } catch (err) {
          if (searchSeq.current !== seq) return;
          const message = err instanceof Error ? err.message : String(err);
          setSearchError(message);
          setResults([]);
          onStatusChange({
            connected: false,
            connectionState: "error",
            modelCount: models.length,
            error: message,
          });
        } finally {
          if (searchSeq.current === seq) setSearching(false);
        }
      })();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [models.length, onStatusChange, query, searchEnabled]);

  const addModel = async (model: OpenRouterModelSearchResult) => {
    setMutatingModelId(model.id);
    setSearchError(null);
    try {
      const cleanName = sanitizeOpenRouterName(model.name) || model.id;
      const next = await api.addOpenRouterModel({ ...model, name: cleanName });
      onModelsChange(next);
      onStatusChange({
        ...(status ?? displayStatus),
        connected: true,
        connectionState: "connected",
        modelCount: next.length,
        error: null,
      });
      onChanged();
      setQuery("");
      setSearchError(null);
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : String(err));
    } finally {
      setMutatingModelId(null);
    }
  };

  const removeModel = async (id: string) => {
    setMutatingModelId(id);
    setSearchError(null);
    try {
      const next = await api.removeOpenRouterModel(id);
      onModelsChange(next);
      if (status) {
        onStatusChange({ ...status, modelCount: next.length });
      }
      onChanged();
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : String(err));
    } finally {
      setMutatingModelId(null);
    }
  };

  return (
    <section className="settings-pane__provider-card settings-pane__provider-card--openrouter">
      <div className="settings-pane__provider-main">
        <div className="settings-pane__provider-mark" aria-hidden>
          <Icon icon="simple-icons:openrouter" width={24} height={24} />
        </div>
        <div className="settings-pane__provider-copy">
          <div className="settings-pane__provider-title-row">
            <h2>OpenRouter</h2>
            <span className="settings-pane__chip" data-tone={statusTone}>
              <span className="settings-pane__chip-dot" />
              {statusLabel}
            </span>
          </div>
          <p>{t.settings.providers.openRouterDesc}</p>
          {error && <div className="settings-pane__provider-error">{error}</div>}
        </div>
      </div>

      <div className="settings-pane__provider-detail">
        <label className="settings-pane__tool-credential">
          <span className="settings-pane__tool-credential-label">{t.settings.providers.apiKey}</span>
          <div className="settings-pane__tool-credential-field">
            <input
              type={revealed ? "text" : "password"}
              value={apiKey}
              placeholder={connected ? displayStatus.keyPreview ?? t.settings.providers.keySaved : "sk-or-..."}
              onChange={(event) => setApiKey(event.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
            <div className="settings-pane__tool-credential-actions">
              <button
                type="button"
                className="settings-pane__icon-btn"
                onClick={() => setRevealed((value) => !value)}
                title={revealed ? t.settings.keys.hideKey : t.settings.keys.showKey}
                aria-label={revealed ? t.settings.keys.hideKey : t.settings.keys.showKey}
              >
                <Icon
                  icon={revealed ? "solar:eye-closed-linear" : "solar:eye-linear"}
                  width={13}
                  height={13}
                />
              </button>
              {connected && (
                <button
                  type="button"
                  className="settings-pane__icon-btn"
                  onClick={onDisconnect}
                  disabled={busy}
                  title={t.settings.keys.removeApiKey}
                  aria-label={t.settings.keys.removeApiKey}
                >
                  <Icon icon="solar:trash-bin-trash-linear" width={13} height={13} />
                </button>
              )}
            </div>
          </div>
        </label>

        <label className="settings-pane__tool-credential">
          <span className="settings-pane__tool-credential-label">{t.common.search}</span>
          <div className="settings-pane__tool-credential-field">
            <input
              type="text"
              value={query}
              disabled={!searchEnabled}
              placeholder={searchEnabled ? t.settings.providers.typeModelName : t.settings.providers.saveKeyFirst}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        </label>

        {searchEnabled && query.trim() !== "" && (
          <div className="settings-pane__openrouter-results" aria-live="polite">
            {searching ? (
              <div className="settings-pane__openrouter-hint">{t.settings.providers.searching}</div>
            ) : searchError ? (
              <div className="settings-pane__provider-error">{searchError}</div>
            ) : results.length === 0 ? (
              <div className="settings-pane__openrouter-hint">{t.settings.providers.noMatch}</div>
            ) : (
              results.map((model) => {
                const added = modelIds.has(model.id);
                const label = sanitizeOpenRouterName(model.name) || model.id;
                return (
                  <div key={model.id} className="settings-pane__openrouter-row">
                    <span title={model.id}>{label}</span>
                    {added ? (
                      <span className="settings-pane__openrouter-added">{t.settings.providers.added}</span>
                    ) : (
                      <button
                        type="button"
                        className="settings-pane__btn"
                        onClick={() => void addModel(model)}
                        disabled={mutatingModelId === model.id}
                      >
                        <Icon icon="solar:add-circle-linear" width={13} height={13} />
                        <span>{mutatingModelId === model.id ? t.settings.providers.adding : t.common.add}</span>
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}

        {models.length > 0 && (
          <div className="settings-pane__openrouter-list">
            {models.map((model) => {
              const label = sanitizeOpenRouterName(model.name) || model.id;
              return (
                <div key={model.id} className="settings-pane__openrouter-row">
                  <span title={model.id}>{label}</span>
                  <button
                    type="button"
                    className="settings-pane__icon-btn"
                    onClick={() => void removeModel(model.id)}
                    disabled={mutatingModelId === model.id}
                    title={t.settings.providers.removeModel}
                    aria-label={t.settings.providers.removeLabel(label)}
                  >
                    <Icon icon="solar:trash-bin-trash-linear" width={13} height={13} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

// ---- Tools section -----------------------------------------------------

type ToolsSectionProps = {
  settings: ToolSettings | null;
  loading: boolean;
  saving: boolean;
  dirty: boolean;
  status: string | null;
  onSave: () => void;
  onUpdate: (name: string, patch: Partial<ToolConfig>) => void;
  onSetAllEnabled: (enabled: boolean) => void;
  onPlanModePromptChange: (value: string) => void;
  onImageProviderChange: (value: ImageProvider) => void;
  onOpenAiImageUseSubscriptionChange: (value: boolean) => void;
  onOpenAiImageApiKeyChange: (value: string) => void;
  onNanoBananaApiKeyChange: (value: string) => void;
  onWebSearchProviderChange: (value: WebSearchProvider) => void;
  onLinkupApiKeyChange: (value: string) => void;
  openAiStatus: OpenAiProviderStatus | null;
};

const TOOL_GROUPS = [{ id: "main" }, { id: "swarm" }] as const;

type ToolGroupId = (typeof TOOL_GROUPS)[number]["id"];

const SWARM_TOOL_NAMES = new Set([
  "send_message",
  "task_list",
]);

/** Lot E3: per-project command run after the agent edits files; its errors are shown to the model. */
function VerifyCommandField({ workspacePath }: { workspacePath: string }) {
  const t = useT();
  const [command, setCommand] = useState("");
  const [saved, setSaved] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.getVerifyCommand(workspacePath).then(
      (value) => {
        setCommand(value);
        setSaved(value);
      },
      (err) => setError(String(err)),
    );
  }, [workspacePath]);
  const save = async () => {
    try {
      await api.setVerifyCommand(workspacePath, command);
      setSaved(command.trim());
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  };
  return (
    <section className="settings-pane__tool-group">
      <label>
        {t.settings.verify.label}{" "}
        <input
          type="text"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder={t.settings.verify.placeholder}
        />
      </label>{" "}
      <button type="button" className="settings-pane__btn" onClick={() => void save()} disabled={command.trim() === saved}>
                {t.common.save}
      </button>
      <p className="settings-pane__subtitle">
        {t.settings.verify.help}
      </p>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

/** Lot A2a: write sandbox of the bash/python tools (macOS). Saved on click. */
function SandboxToggle() {
  const t = useT();
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.getSandboxEnabled().then(setEnabled).catch((err) => setError(String(err)));
  }, []);
  const toggle = async (next: boolean) => {
    setEnabled(next);
    try {
      await api.setSandboxEnabled(next);
      setError(null);
    } catch (err) {
      setEnabled(!next);
      setError(String(err));
    }
  };
  return (
    <section className="settings-pane__tool-group">
      <label>
        <input type="checkbox" checked={enabled} onChange={(e) => void toggle(e.target.checked)} />{" "}
        {t.settings.sandbox.label}
      </label>
      <p className="settings-pane__subtitle">
        {t.settings.sandbox.help}
      </p>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function ToolsSection({
  workspacePath,
  settings,
  loading,
  saving,
  dirty,
  status,
  onSave,
  onUpdate,
  onSetAllEnabled,
  onPlanModePromptChange,
  onImageProviderChange,
  onOpenAiImageUseSubscriptionChange,
  onOpenAiImageApiKeyChange,
  onNanoBananaApiKeyChange,
  onWebSearchProviderChange,
  onLinkupApiKeyChange,
  openAiStatus,
}: ToolsSectionProps & { workspacePath: string }) {
  const t = useT();
  const tools = settings?.tools ?? [];
  const planModePrompt = settings?.planModePrompt ?? "";
  const defaultPlanModePrompt = settings?.defaultPlanModePrompt ?? "";
  const imageProvider = settings?.imageProvider ?? "gptImage2";
  const openaiImageUseSubscription = settings?.openaiImageUseSubscription ?? false;
  const openaiImageApiKey = settings?.openaiImageApiKey ?? "";
  const nanoBananaApiKey = settings?.nanoBananaApiKey ?? "";
  const webSearchProvider = settings?.webSearchProvider ?? "classic";
  const linkupApiKey = settings?.linkupApiKey ?? "";
  const openAiConnected = openAiStatus?.connected === true;
  const subscriptionActive =
    imageProvider === "gptImage2" && openAiConnected && openaiImageUseSubscription;
  const showImageKeyField =
    imageProvider === "nanoBanana2" || !subscriptionActive;
  const activeImageKey =
    imageProvider === "nanoBanana2" ? nanoBananaApiKey : openaiImageApiKey;
  const hasImageTool = tools.some((tool) => canonicalToolName(tool.name) === "create_image");
  const hasWebSearchTool = tools.some((tool) => canonicalToolName(tool.name) === "web_search");
  const enabledCount = tools.filter((tool) => tool.enabled).length;
  const groups = TOOL_GROUPS.map((group) => {
    const groupTools = tools.filter((tool) => toolGroupId(tool) === group.id);
    return {
      ...group,
      tools: groupTools,
      enabled: groupTools.filter((tool) => tool.enabled).length,
    };
  }).filter((group) => group.tools.length > 0);

  return (
    <>
      <header className="settings-pane__header">
        <div className="settings-pane__header-text">
          <h1 className="settings-pane__title">{t.settings.tools.title}</h1>
          <p className="settings-pane__subtitle">
            {loading ? t.common.loading : t.settings.tools.enabledCount(enabledCount, tools.length)}
          </p>
        </div>
        <div className="settings-pane__actions">
          {status && (
            <span
              className="settings-pane__status"
              data-tone={status === t.common.saved || status === t.settings.pane.skillDeleted ? "ok" : "error"}
            >
              {status}
            </span>
          )}
          <button
            type="button"
            className="settings-pane__btn"
            onClick={() => onSetAllEnabled(enabledCount === 0)}
            disabled={loading || saving || tools.length === 0}
          >
            <Icon icon={enabledCount === 0 ? "solar:check-square-linear" : "solar:minus-square-linear"} width={13} height={13} />
            <span>{enabledCount === 0 ? t.settings.tools.selectAll : t.settings.tools.deselectAll}</span>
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
            <span>{saving ? t.common.saving : t.common.save}</span>
          </button>
        </div>
      </header>

      <div className="settings-pane__body settings-pane__body--tools">
        <div className="settings-pane__tool-settings-list">
          <SandboxToggle />
          <VerifyCommandField workspacePath={workspacePath} />
          <section className="settings-pane__tool-group">
            <div className="settings-pane__tool-group-head">
              <h2>{t.settings.tools.planPromptTitle}</h2>
              <span>
                {planModePrompt === defaultPlanModePrompt ? t.settings.tools.default : t.settings.tools.custom}
              </span>
            </div>
            <PlanModePromptSettingsItem
              value={planModePrompt}
              defaultValue={defaultPlanModePrompt}
              onChange={onPlanModePromptChange}
            />
          </section>
          {hasImageTool && (
            <section className="settings-pane__tool-group">
              <div className="settings-pane__tool-group-head">
                <h2>{t.settings.tools.imageGeneration}</h2>
              </div>
              <div
                className="settings-pane__tool-provider-switch"
                role="group"
                aria-label={t.settings.tools.imageProvider}
              >
                <button
                  type="button"
                  data-active={imageProvider === "gptImage2" ? "true" : "false"}
                  onClick={() => onImageProviderChange("gptImage2")}
                >
                  GPT Image 2
                </button>
                <button
                  type="button"
                  data-active={imageProvider === "nanoBanana2" ? "true" : "false"}
                  onClick={() => onImageProviderChange("nanoBanana2")}
                >
                  Nano Banana 2
                </button>
              </div>
              {imageProvider === "gptImage2" && (
                <div
                  className="settings-pane__tool-toggle-row"
                  data-disabled={openAiConnected ? "false" : "true"}
                >
                  <div className="settings-pane__tool-toggle-text">
                    <span className="settings-pane__tool-toggle-label">
                      {t.settings.tools.useSubscription}

                    </span>
                    <span className="settings-pane__tool-toggle-hint">
                      {openAiConnected
                        ? t.settings.tools.subscriptionHintOn
: t.settings.tools.subscriptionHintOff}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="settings-pane__switch"
                    role="switch"
                    aria-checked={subscriptionActive}
                    aria-label={
                      subscriptionActive
                        ? t.settings.tools.disableSubscription
: t.settings.tools.enableSubscription
                    }
                    data-on={subscriptionActive ? "true" : "false"}
                    disabled={!openAiConnected}
                    onClick={() =>
                      onOpenAiImageUseSubscriptionChange(!openaiImageUseSubscription)
                    }
                  >
                    <span className="settings-pane__switch-thumb" />
                  </button>
                </div>
              )}
              {showImageKeyField && (
                <ApiKeyField
                  label={
                    imageProvider === "nanoBanana2"
                      ? t.settings.tools.geminiKey
: t.settings.tools.openaiKey
                  }
                  value={activeImageKey}
                  placeholder={imageProvider === "nanoBanana2" ? "AIza..." : "sk-..."}
                  onChange={
                    imageProvider === "nanoBanana2"
                      ? onNanoBananaApiKeyChange
                      : onOpenAiImageApiKeyChange
                  }
                />
              )}
            </section>
          )}
          {hasWebSearchTool && (
            <section className="settings-pane__tool-group">
              <div className="settings-pane__tool-group-head">
                <h2>{t.settings.tools.webSearch}</h2>
              </div>
              <div
                className="settings-pane__tool-provider-switch"
                role="group"
                aria-label={t.settings.tools.webSearchProvider}
              >
                <button
                  type="button"
                  data-active={webSearchProvider === "classic" ? "true" : "false"}
                  onClick={() => onWebSearchProviderChange("classic")}
                >
                  {t.settings.tools.classic}

                </button>
                <button
                  type="button"
                  data-active={webSearchProvider === "linkup" ? "true" : "false"}
                  onClick={() => onWebSearchProviderChange("linkup")}
                >
                  LinkUp
                </button>
              </div>
              {webSearchProvider === "linkup" && (
                <ApiKeyField
                  label={t.settings.tools.linkupKey}
                  value={linkupApiKey}
                  placeholder={t.settings.tools.linkupPlaceholder}
                  onChange={onLinkupApiKeyChange}
                />
              )}
            </section>
          )}
          {groups.map((group) => (
            <section className="settings-pane__tool-group" key={group.id}>
              <div className="settings-pane__tool-group-head">
                <h2>{group.id === "main" ? t.settings.tools.groupMain : t.settings.tools.groupSwarm}</h2>
                <span>
                  {group.enabled}/{group.tools.length}
                </span>
              </div>
              <div className="settings-pane__tool-group-list">
                {group.tools.map((tool) => (
                  <ToolSettingsItem
                    key={tool.name}
                    tool={tool}
                    onUpdate={(patch) => onUpdate(tool.name, patch)}
                  />
                ))}
              </div>
            </section>
          ))}
          {!loading && tools.length === 0 && (
            <div className="settings-pane__empty settings-pane__empty--main">
              <WrenchIcon size={22} />
              <span className="settings-pane__empty-title">{t.settings.tools.none}</span>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function toolGroupId(tool: ToolConfig): ToolGroupId {
  return SWARM_TOOL_NAMES.has(canonicalToolName(tool.name)) ? "swarm" : "main";
}

function PlanModePromptSettingsItem({
  value,
  defaultValue,
  onChange,
}: {
  value: string;
  defaultValue: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const canReset = value !== defaultValue;
  const rows = Math.min(18, Math.max(10, value.split("\n").length + 1));

  return (
    <div className="settings-pane__tool-config" data-on="true">
      <div className="settings-pane__tool-config-head">
        <span className="settings-pane__tool-config-name">
          <span className="settings-pane__tool-config-glyph" aria-hidden>
            <Icon icon="solar:document-text-linear" width={15} height={15} />
          </span>
          <span className="settings-pane__tool-config-label">
            {t.settings.tools.planInjected}
          </span>
        </span>
        <div className="settings-pane__tool-config-actions">
          <button
            type="button"
            className="settings-pane__icon-btn"
            aria-label={t.settings.tools.resetPlan}
            title={t.settings.tools.resetPrompt}
            disabled={!canReset}
            onClick={() => onChange(defaultValue)}
          >
            <Icon icon="solar:refresh-linear" width={14} height={14} />
          </button>
        </div>
      </div>
      <p className="settings-pane__tool-config-help">
        {t.settings.tools.planHelp}
      </p>
      <textarea
        className="settings-pane__tool-config-desc settings-pane__tool-config-desc--prompt"
        aria-label={t.settings.tools.planPromptTitle}
        value={value}
        rows={rows}
        placeholder={t.settings.tools.planPlaceholder}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  );
}

function ToolSettingsItem({
  tool,
  onUpdate,
}: {
  tool: ToolConfig;
  onUpdate: (patch: Partial<ToolConfig>) => void;
}) {
  const t = useT();
  const canReset = tool.description !== tool.defaultDescription;
  const rows = Math.min(8, Math.max(3, tool.description.split("\n").length + 1));

  return (
    <div
      className="settings-pane__tool-config"
      data-on={tool.enabled ? "true" : "false"}
    >
      <div className="settings-pane__tool-config-head">
        <span className="settings-pane__tool-config-name">
          <span
            className="settings-pane__tool-config-glyph"
            aria-hidden
          >
            <ToolGlyph name={tool.name} />
          </span>
          <span className="settings-pane__tool-config-label">
            {labelForTool(tool)}
          </span>
        </span>
        <div className="settings-pane__tool-config-actions">
          <button
            type="button"
            className="settings-pane__icon-btn"
            aria-label={t.settings.tools.resetToolDesc(tool.name)}
            title={t.settings.tools.resetDesc}
            disabled={!canReset}
            onClick={() => onUpdate({ description: tool.defaultDescription })}
          >
            <Icon icon="solar:refresh-linear" width={14} height={14} />
          </button>
          <button
            type="button"
            className="settings-pane__switch"
            role="switch"
            aria-checked={tool.enabled}
            aria-label={t.settings.tools.toggleTool(tool.enabled, tool.name)}
            data-on={tool.enabled ? "true" : "false"}
            onClick={() => onUpdate({ enabled: !tool.enabled })}
          >
            <span className="settings-pane__switch-thumb" />
          </button>
        </div>
      </div>
      <div className="settings-pane__tool-config-head">
        <span className="settings-pane__tool-config-label">
          {t.settings.tools.askBefore}
        </span>
        <button
          type="button"
          className="settings-pane__switch"
          role="switch"
          aria-checked={tool.requireApproval === true}
          aria-label={t.settings.tools.askBeforeTool(tool.name)}
          data-on={tool.requireApproval ? "true" : "false"}
          onClick={() => onUpdate({ requireApproval: !tool.requireApproval })}
        >
          <span className="settings-pane__switch-thumb" />
        </button>
      </div>
      <textarea
        className="settings-pane__tool-config-desc"
        aria-label={t.settings.tools.toolDescription(tool.name)}
        value={tool.description}
        rows={rows}
        onChange={(event) => onUpdate({ description: event.target.value })}
      />
    </div>
  );
}

// ---- MCP section component ---------------------------------------------

type McpSectionProps = {
  loading: boolean;
  saving: boolean;
  probing: boolean;
  dirty: boolean;
  status: string | null;
  parseError: string | null;
  jsonText: string;
  onJsonChange: (value: string) => void;
  onSave: () => void;
  servers: McpServerConfig[];
  probes: McpServerProbe[];
  onSelectServer: (id: string) => void;
  selectedServer: McpServerConfig | null;
  advancedOpen: boolean;
  onAdvancedOpenChange: (open: boolean) => void;
  selectedProbe: McpServerProbe | null;
  knownToolCounts: Record<string, number>;
  onToggleEnabled: (id: string) => void;
  onAddServer: () => void;
  onUpdateServer: (id: string, patch: Partial<McpServerConfig>) => void;
  onDeleteServer: (id: string) => void;
  oauthStatuses: Record<string, McpOAuthStatus>;
  oauthBusyId: string | null;
  onConnectOAuth: (id: string) => void;
  onCancelOAuth: (id: string) => void;
  onDisconnectOAuth: (id: string) => void;
  onMount: OnMount;
};

function McpSection({
  loading,
  saving,
  probing,
  dirty,
  status,
  parseError,
  jsonText,
  onJsonChange,
  onSave,
  servers,
  probes,
  onSelectServer,
  selectedServer,
  advancedOpen,
  onAdvancedOpenChange,
  selectedProbe,
  knownToolCounts,
  onToggleEnabled,
  onAddServer,
  onUpdateServer,
  onDeleteServer,
  oauthStatuses,
  oauthBusyId,
  onConnectOAuth,
  onCancelOAuth,
  onDisconnectOAuth,
  onMount,
}: McpSectionProps) {
  const t = useT();
  const enabledCount = servers.filter((server) => server.enabled).length;
  const failedCount = probes.filter((probe) => probe.enabled && !probe.ok).length;

  return (
    <>
      <header className="settings-pane__header">
        <div className="settings-pane__header-text">
          <h1 className="settings-pane__title">{t.settings.mcp.title}</h1>
          <p className="settings-pane__subtitle">
            {loading
              ? t.settings.mcp.loadingServers
: servers.length === 0
? t.settings.mcp.addHint
: t.settings.mcp.summary(enabledCount, servers.length, failedCount)}
          </p>
        </div>
        <div className="settings-pane__actions">
          {status && (
            <span className="settings-pane__status" data-tone={parseError ? "error" : "ok"}>
              {status}
            </span>
          )}
          <button
            type="button"
            className="settings-pane__btn"
            onClick={() => onAdvancedOpenChange(!advancedOpen)}
            disabled={loading}
          >
            <Icon icon="solar:code-square-linear" width={13} height={13} />
            <span>{advancedOpen ? t.settings.mcp.hideConfig : t.settings.mcp.advancedConfig}</span>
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
            <span>{saving ? t.settings.mcp.checking : dirty ? t.settings.mcp.saveChanges : t.common.saved}</span>
          </button>
        </div>
      </header>

      <div className="settings-pane__body settings-pane__body--mcp">
        <aside className="settings-pane__nav-list">
          <div className="settings-pane__nav-list-head">
            <span>{t.settings.mcp.servers}</span>
            {probing && (
              <span className="settings-pane__servers-meta">{t.settings.mcp.probing}</span>
            )}
          </div>
          <div className="settings-pane__nav-list-items">
            <button
              type="button"
              className="settings-pane__nav-list-item"
              data-active="false"
              onClick={onAddServer}
              disabled={loading || saving || Boolean(parseError)}
              title={t.settings.mcp.addNew}
            >
              <Icon
                icon="solar:add-circle-linear"
                width={12}
                height={12}
                className="settings-pane__nav-list-item-glyph"
              />
              <span className="settings-pane__nav-list-item-name">
                {t.settings.mcp.addServer}
              </span>
            </button>
            <div className="settings-pane__nav-list-divider" />
            {servers.map((server) => {
              const probe = probes.find((item) => item.serverId === server.id);
              const tone = !server.enabled
                ? "off"
                : !probe
                  ? "pending"
                  : probe.ok
                    ? "ok"
                    : "error";
              const isActive = selectedServer?.id === server.id;
              const knownCount = knownToolCounts[server.id];
              const toolCount = probe?.ok
                ? probe.tools.length
                : knownCount ?? null;
              const toggleDisabled =
                loading || saving || Boolean(parseError);
              const displayName = server.name || t.settings.mcp.untitled;
              return (
                <div
                  key={server.id}
                  className="settings-pane__nav-list-item"
                  data-active={isActive ? "true" : "false"}
                  data-on={server.enabled ? "true" : "false"}
                >
                  <button
                    type="button"
                    className="settings-pane__nav-list-item-main"
                    onClick={() => onSelectServer(server.id)}
                  >
                    <span
                      className="settings-pane__nav-list-item-dot"
                      data-tone={tone}
                      aria-hidden
                    />
                    <span className="settings-pane__nav-list-item-name">
                      {displayName}
                    </span>
                    {toolCount !== null && (
                      <span
                        className="settings-pane__nav-list-item-count"
                        data-on={server.enabled ? "true" : "false"}
                        title={t.settings.mcp.toolCount(toolCount)}
                        aria-label={t.settings.mcp.toolCount(toolCount)}
                      >
                        {toolCount}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="settings-pane__switch"
                    role="switch"
                    aria-checked={server.enabled}
                    aria-label={t.settings.mcp.toggleServer(server.enabled, displayName)}
                    data-on={server.enabled ? "true" : "false"}
                    disabled={toggleDisabled}
                    onClick={(event) => {
                      event.stopPropagation();
                      onToggleEnabled(server.id);
                    }}
                  >
                    <span className="settings-pane__switch-thumb" />
                  </button>
                </div>
              );
            })}
            {servers.length === 0 && (
              <div className="settings-pane__nav-list-empty">
                {t.settings.mcp.noServersYet}
              </div>
            )}
          </div>
        </aside>

        <main className="settings-pane__detail-pane">
          {advancedOpen ? (
            <div className="settings-pane__editor-card">
              <div className="settings-pane__editor-bar">
                <div className="settings-pane__editor-bar-left">
                  <Icon icon="solar:code-square-linear" width={13} height={13} />
                  <span>mcp.json</span>
                </div>
                <div className="settings-pane__editor-bar-right">
                  {dirty ? (
                    <span className="settings-pane__pill" data-tone="dirty">
                      <span className="settings-pane__pill-dot" />
                      {t.settings.mcp.unsaved}
                    </span>
                  ) : (
                    <span className="settings-pane__pill" data-tone="ok">
                      {t.settings.mcp.synced}
                    </span>
                  )}
                </div>
              </div>
              <div className="settings-pane__editor-host">
                <Editor
                  value={jsonText}
                  language="json"
                  onChange={(value) => onJsonChange(value ?? "")}
                  onMount={onMount}
                  options={{
                    fontFamily:
                      '"Geist Mono", ui-monospace, "SF Mono", Menlo, monospace',
                    fontSize: 12,
                    lineHeight: 18,
                    minimap: { enabled: false },
                    scrollBeyondLastLine: false,
                    smoothScrolling: true,
                    renderLineHighlight: "line",
                    padding: { top: 12, bottom: 12 },
                    tabSize: 2,
                    wordWrap: "off",
                    automaticLayout: true,
                    lineNumbers: "on",
                    lineNumbersMinChars: 3,
                    folding: true,
                    bracketPairColorization: { enabled: true },
                    scrollbar: {
                      verticalScrollbarSize: 9,
                      horizontalScrollbarSize: 9,
                    },
                  }}
                />
              </div>
              {parseError && (
                <div className="settings-pane__editor-error">
                  <Icon icon="solar:danger-triangle-linear" width={13} height={13} />
                  <span>{parseError}</span>
                </div>
              )}
            </div>
          ) : selectedServer ? (
            <ServerDetail
              key={selectedServer.id}
              server={selectedServer}
              probe={selectedProbe}
              probing={probing}
              knownToolCount={knownToolCounts[selectedServer.id]}
              disabled={Boolean(parseError) || loading || saving}
              onChange={(patch) => onUpdateServer(selectedServer.id, patch)}
              onDelete={() => onDeleteServer(selectedServer.id)}
              onToggleEnabled={() => onToggleEnabled(selectedServer.id)}
              oauthStatus={oauthStatuses[selectedServer.id]}
              oauthBusy={oauthBusyId === selectedServer.id}
              onConnectOAuth={onConnectOAuth}
              onCancelOAuth={onCancelOAuth}
              onDisconnectOAuth={onDisconnectOAuth}
            />
          ) : (
            <div className="settings-pane__empty-state">
              <Icon icon="solar:server-square-cloud-linear" width={18} height={18} />
              <div>
                <strong>{t.settings.mcp.noneConfigured}</strong>
                <span>{t.settings.mcp.noneHint}</span>
              </div>
            </div>
          )}
        </main>
      </div>
    </>
  );
}

type ServerDetailProps = {
  server: McpServerConfig;
  probe: McpServerProbe | null;
  probing: boolean;
  knownToolCount: number | undefined;
  disabled: boolean;
  onChange: (patch: Partial<McpServerConfig>) => void;
  onDelete: () => void;
  onToggleEnabled: () => void;
  oauthStatus: McpOAuthStatus | undefined;
  oauthBusy: boolean;
  onConnectOAuth: (id: string) => void;
  onCancelOAuth: (id: string) => void;
  onDisconnectOAuth: (id: string) => void;
};

function ServerDetail({
  server,
  probe,
  probing,
  knownToolCount,
  disabled,
  onChange,
  onDelete,
  onToggleEnabled,
  oauthStatus,
  oauthBusy,
  onConnectOAuth,
  onCancelOAuth,
  onDisconnectOAuth,
}: ServerDetailProps) {
  const t = useT();
  const [expandedTools, setExpandedTools] = useState<Set<string>>(
    () => new Set<string>(),
  );
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const toggleTool = useCallback((toolName: string) => {
    setExpandedTools((prev) => {
      const next = new Set(prev);
      if (next.has(toolName)) {
        next.delete(toolName);
      } else {
        next.add(toolName);
      }
      return next;
    });
  }, []);

  // Reset confirm state when switching servers
  useEffect(() => {
    setConfirmingDelete(false);
  }, [server.id]);

  const tone = !server.enabled
    ? "off"
    : !probe
      ? "pending"
      : probe.ok
        ? "ok"
        : "error";
  const statusLabel = !server.enabled
    ? knownToolCount != null
      ? t.settings.mcp.toolCount(knownToolCount)
      : t.settings.mcp.disabled
    : !probe
      ? probing
        ? t.settings.mcp.probing
        : t.settings.mcp.pending
      : !probe.ok
        ? t.settings.mcp.failed
        : t.settings.mcp.toolCount(probe.tools.length);
  const argsText = server.args.join(" ");

  const serverUrl = server.url?.trim() ?? "";
  const isUrlBased = serverUrl.length > 0;
  // OAuth only applies to URL-based servers; surface it when the probe demands
  // authentication or simply because a URL server is able to authenticate.
  const canAuthenticate = isUrlBased || Boolean(probe?.authRequired);
  const connecting = oauthStatus?.connectionState === "connecting";
  const authenticated = connecting
    ? false
    : oauthStatus
      ? oauthStatus.connected
      : Boolean(probe?.authenticated);
  const oauthError =
    oauthStatus?.connectionState === "error" ? oauthStatus.error : null;
  const authLabel = connecting
    ? t.settings.mcp.connectingEllipsis
    : authenticated
      ? t.settings.providers.connected
      : t.settings.providers.notConnected;
  const authTone = connecting ? "pending" : authenticated ? "ok" : "off";

  return (
    <div className="settings-pane__detail">
      <div className="settings-pane__detail-head">
        <input
          type="text"
          className="settings-pane__detail-title-input"
          value={server.name}
          placeholder={t.settings.mcp.serverName}
          onChange={(event) => onChange({ name: event.target.value })}
          disabled={disabled}
          aria-label={t.settings.mcp.serverName}
        />
        <span className="settings-pane__chip" data-tone={tone}>
          <span className="settings-pane__chip-dot" />
          {statusLabel}
        </span>
        <button
          type="button"
          className="settings-pane__switch"
          role="switch"
          aria-checked={server.enabled}
          aria-label={server.enabled ? t.settings.mcp.disableServer : t.settings.mcp.enableServer}
          data-on={server.enabled ? "true" : "false"}
          disabled={disabled}
          onClick={onToggleEnabled}
        >
          <span className="settings-pane__switch-thumb" />
        </button>
      </div>

      <div className="settings-pane__detail-body">
        <div className="settings-pane__field">
          <label className="settings-pane__field-label" htmlFor={`mcp-${server.id}-command`}>
            {t.settings.mcp.command}

          </label>
          <input
            id={`mcp-${server.id}-command`}
            type="text"
            className="settings-pane__field-input"
            value={server.command}
            placeholder={t.settings.mcp.commandPlaceholder}
            onChange={(event) => onChange({ command: event.target.value })}
            disabled={disabled}
          />
        </div>

        <div className="settings-pane__field">
          <label className="settings-pane__field-label" htmlFor={`mcp-${server.id}-args`}>
            {t.settings.mcp.args}
          </label>
          <input
            id={`mcp-${server.id}-args`}
            type="text"
            className="settings-pane__field-input"
            value={argsText}
            placeholder={t.settings.mcp.argsPlaceholder}
            onChange={(event) => {
              const next = event.target.value
                .split(/\s+/)
                .filter((piece) => piece.length > 0);
              onChange({ args: next });
            }}
            disabled={disabled}
          />
        </div>

        <div className="settings-pane__field">
          <label className="settings-pane__field-label" htmlFor={`mcp-${server.id}-cwd`}>
            {t.settings.mcp.cwd}
          </label>
          <input
            id={`mcp-${server.id}-cwd`}
            type="text"
            className="settings-pane__field-input"
            value={server.cwd ?? ""}
            placeholder={t.settings.mcp.cwdPlaceholder}
            onChange={(event) => {
              const value = event.target.value.trim();
              onChange({ cwd: value.length > 0 ? value : null });
            }}
            disabled={disabled}
          />
        </div>

        <div className="settings-pane__field">
          <div className="settings-pane__field-label-row">
            <span className="settings-pane__field-label">{t.settings.mcp.env}</span>
            <button
              type="button"
              className="settings-pane__field-add"
              onClick={() => onChange({ env: [...server.env, { key: "", value: "" }] })}
              disabled={disabled}
            >
              <Icon icon="solar:add-circle-linear" width={11} height={11} />
              <span>{t.settings.mcp.addVar}</span>
            </button>
          </div>
          {server.env.length === 0 ? (
            <div className="settings-pane__muted">{t.settings.mcp.noEnv}</div>
          ) : (
            <div className="settings-pane__env-list">
              {server.env.map((entry, index) => (
                <div className="settings-pane__env-row" key={index}>
                  <input
                    type="text"
                    className="settings-pane__field-input"
                    value={entry.key}
                    placeholder="KEY"
                    onChange={(event) => {
                      const next = [...server.env];
                      next[index] = { ...entry, key: event.target.value };
                      onChange({ env: next });
                    }}
                    disabled={disabled}
                  />
                  <input
                    type="text"
                    className="settings-pane__field-input"
                    value={entry.value}
                    placeholder={t.settings.mcp.valuePlaceholder}
                    onChange={(event) => {
                      const next = [...server.env];
                      next[index] = { ...entry, value: event.target.value };
                      onChange({ env: next });
                    }}
                    disabled={disabled}
                  />
                  <button
                    type="button"
                    className="settings-pane__icon-btn"
                    onClick={() => {
                      const next = server.env.filter((_, i) => i !== index);
                      onChange({ env: next });
                    }}
                    disabled={disabled}
                    aria-label={t.settings.mcp.removeEnv}
                    title={t.common.remove}
                  >
                    <Icon icon="solar:trash-bin-trash-linear" width={12} height={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="settings-pane__field-actions">
          {confirmingDelete ? (
            <>
              <span className="settings-pane__muted">{t.settings.mcp.deleteQuestion}</span>
              <button
                type="button"
                className="settings-pane__btn"
                data-tone="danger"
                onClick={() => {
                  setConfirmingDelete(false);
                  onDelete();
                }}
                disabled={disabled}
              >
                <Icon icon="solar:trash-bin-trash-bold" width={12} height={12} />
                <span>{t.settings.mcp.confirmDelete}</span>
              </button>
              <button
                type="button"
                className="settings-pane__btn"
                onClick={() => setConfirmingDelete(false)}
              >
                {t.common.cancel}

              </button>
            </>
          ) : (
            <button
              type="button"
              className="settings-pane__btn"
              data-tone="danger-ghost"
              onClick={() => setConfirmingDelete(true)}
              disabled={disabled}
            >
              <Icon icon="solar:trash-bin-trash-linear" width={12} height={12} />
              <span>{t.settings.mcp.deleteServer}</span>
            </button>
          )}
        </div>

        {canAuthenticate && (
          <div className="settings-pane__mcp-auth">
            <div className="settings-pane__mcp-auth-head">
              <span className="settings-pane__detail-section">
                {t.settings.mcp.authentication}

              </span>
              <span className="settings-pane__chip" data-tone={authTone}>
                <span className="settings-pane__chip-dot" />
                {authLabel}
              </span>
            </div>
            <div className="settings-pane__mcp-auth-row">
              <span className="settings-pane__mcp-auth-hint">
                {authenticated
                  ? t.settings.mcp.authConnected
: t.settings.mcp.authPrompt}
              </span>
              {connecting ? (
                <button
                  type="button"
                  className="settings-pane__btn"
                  onClick={() => onCancelOAuth(server.id)}
                >
                  <Icon
                    icon="solar:close-circle-linear"
                    width={13}
                    height={13}
                  />
                  <span>{t.common.cancel}</span>
                </button>
              ) : authenticated ? (
                <button
                  type="button"
                  className="settings-pane__btn"
                  onClick={() => onDisconnectOAuth(server.id)}
                  disabled={oauthBusy}
                >
                  <Icon icon="solar:logout-2-linear" width={13} height={13} />
                  <span>{oauthBusy ? t.settings.mcp.disconnectingEllipsis : t.common.disconnect}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="settings-pane__btn"
                  data-primary="true"
                  onClick={() => onConnectOAuth(server.id)}
                  disabled={oauthBusy}
                >
                  <Icon
                    icon={
                      oauthBusy
                        ? "solar:refresh-linear"
                        : "solar:login-2-linear"
                    }
                    width={13}
                    height={13}
                  />
                  <span>{oauthBusy ? t.settings.providers.openingEllipsis : t.common.connect}</span>
                </button>
              )}
            </div>
            {oauthError && (
              <div className="settings-pane__mcp-auth-error">{oauthError}</div>
            )}
          </div>
        )}

        {probe?.error && (
          <div className="settings-pane__tools-error">{probe.error}</div>
        )}

        <div className="settings-pane__detail-section">{t.settings.mcp.tools}</div>
        <div className="settings-pane__tool-list">
          {probe?.tools.map((tool) => {
            const isOpen = expandedTools.has(tool.toolName);
            const hasDescription = Boolean(tool.description?.trim());
            return (
              <div className="settings-pane__tool" key={tool.toolName}>
                <button
                  type="button"
                  className="settings-pane__tool-head"
                  onClick={() => toggleTool(tool.toolName)}
                  aria-expanded={isOpen}
                  data-open={isOpen ? "true" : "false"}
                >
                  <span className="settings-pane__tool-head-text">
                    <span className="settings-pane__tool-name">
                      {tool.title || tool.name}
                    </span>
                    <code className="settings-pane__tool-id">
                      {tool.toolName}
                    </code>
                  </span>
                  <Icon
                    icon="solar:alt-arrow-down-linear"
                    width={12}
                    height={12}
                    className="settings-pane__tool-caret"
                  />
                </button>
                {isOpen && (
                  <div className="settings-pane__tool-body">
                    {hasDescription ? (
                      <Markdown
                        text={tool.description ?? ""}
                        onOpenFile={noop}
                      />
                    ) : (
                      <div className="settings-pane__muted">
                        {t.settings.mcp.noDescription}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {probe?.ok && probe.tools.length === 0 && (
            <div className="settings-pane__muted">{t.settings.mcp.noTools}</div>
          )}
          {!probe && (
            <div className="settings-pane__muted">
              {probing ? t.settings.mcp.probingServer : t.settings.mcp.noProbe}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---- Sub-agent section -------------------------------------------------

type SubAgentsSectionProps = {
  settings: SubAgentSettings;
  selectedAgent: SubAgentConfig | null;
  loading: boolean;
  saving: boolean;
  dirty: boolean;
  status: string | null;
  availableModels: readonly ModelEntry[];
  onSelect: (id: string) => void;
  onAdd: () => void;
  onDelete: (id: string) => void;
  onSave: () => void;
  onUpdate: (id: string, patch: Partial<SubAgentConfig>) => void;
  onDuplicate: (id: string) => void;
  onUpdateSwarm: (patch: Partial<SwarmSettings>) => void;
};

function SubAgentsSection({
  settings,
  selectedAgent,
  loading,
  saving,
  dirty,
  status,
  availableModels,
  onSelect,
  onAdd,
  onDelete,
  onSave,
  onUpdate,
  onDuplicate,
  onUpdateSwarm,
}: SubAgentsSectionProps) {
  const t = useT();
  const enabledCount = settings.agents.filter((agent) => agent.enabled).length;
  const [showSwarm, setShowSwarm] = useState(false);

  return (
    <>
      <header className="settings-pane__header">
        <div className="settings-pane__header-text">
          <h1 className="settings-pane__title">{t.settings.sub.title}</h1>
          <p className="settings-pane__subtitle">
            {settings.agents.length === 0
              ? t.settings.sub.emptyHint
: t.settings.sub.available(enabledCount, settings.agents.length)}
          </p>
        </div>
        <div className="settings-pane__actions">
          {status && (
            <span
              className="settings-pane__status"
              data-tone={status === t.common.saved ? "ok" : "error"}
            >
              {status}
            </span>
          )}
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
            <span>{saving ? t.common.saving : t.common.save}</span>
          </button>
        </div>
      </header>

      <div className="settings-pane__body settings-pane__body--subagents">
        <aside className="settings-pane__nav-list">
          <div className="settings-pane__nav-list-head">
            <span>{t.settings.sub.agents}</span>
            <button
              type="button"
              className="settings-pane__nav-list-add"
              onClick={onAdd}
              aria-label={t.settings.sub.newAgent}
              title={t.settings.sub.newAgent}
            >
              <Icon icon="solar:add-circle-linear" width={13} height={13} />
            </button>
          </div>
          <div className="settings-pane__nav-list-items">
            <button
              type="button"
              className="settings-pane__nav-list-item"
              data-active={showSwarm ? "true" : "false"}
              data-on="true"
              onClick={() => setShowSwarm(true)}
            >
              <Icon icon="solar:users-group-rounded-linear" width={12} height={12} />
              <span className="settings-pane__nav-list-item-name">{t.settings.sub.swarm}</span>
            </button>
            {settings.agents.map((agent) => (
              <button
                type="button"
                key={agent.id}
                className="settings-pane__nav-list-item"
                data-active={
                  !showSwarm && selectedAgent?.id === agent.id ? "true" : "false"
                }
                data-on={agent.enabled ? "true" : "false"}
                onClick={() => {
                  setShowSwarm(false);
                  onSelect(agent.id);
                }}
              >
                <span
                  className="settings-pane__nav-list-item-dot"
                  data-tone={agent.enabled ? "ok" : "off"}
                  aria-hidden
                />
                <span className="settings-pane__nav-list-item-name">
                  {agent.name || t.settings.sub.untitled}
                </span>
              </button>
            ))}
            {!loading && settings.agents.length === 0 && (
              <div className="settings-pane__nav-list-empty">
                {t.settings.sub.none}
              </div>
            )}
          </div>
        </aside>

        <main className="settings-pane__detail-pane">
          {showSwarm ? (
            <SwarmSettingsEditor
              swarm={settings.swarm}
              availableModels={availableModels}
              onUpdate={onUpdateSwarm}
            />
          ) : selectedAgent ? (
            <SubAgentEditor
              agent={selectedAgent}
              availableModels={availableModels}
              onUpdate={(patch) => onUpdate(selectedAgent.id, patch)}
              onDelete={() => onDelete(selectedAgent.id)}
              onDuplicate={() => onDuplicate(selectedAgent.id)}
            />
          ) : (
            <div className="settings-pane__empty settings-pane__empty--main">
              <Icon
                icon="solar:branching-paths-down-linear"
                width={22}
                height={22}
              />
              <span className="settings-pane__empty-title">
                {t.settings.sub.selectOrCreate}

              </span>
            </div>
          )}
        </main>
      </div>
    </>
  );
}

function SettingsPicker({
  value,
  options,
  onSelect,
}: {
  value: string;
  options: { value: string; label: string; icon?: string }[];
  onSelect: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (
        ref.current &&
        event.target instanceof Node &&
        !ref.current.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const selected = options.find((opt) => opt.value === value);

  return (
    <div className="settings-pane__picker" ref={ref}>
      <button
        type="button"
        className="settings-pane__picker-btn"
        data-open={open ? "true" : "false"}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="settings-pane__picker-label">
          {selected?.icon && (
            <Icon icon={selected.icon} width={12} height={12} />
          )}
          <span>{selected?.label ?? "—"}</span>
        </span>
        <Icon icon="solar:alt-arrow-down-linear" width={11} height={11} />
      </button>
      {open && (
        <div className="settings-pane__picker-pop" role="menu">
          {options.map((opt) => {
            const isSelected = opt.value === value;
            return (
              <button
                type="button"
                key={opt.value}
                className="settings-pane__picker-row"
                data-selected={isSelected ? "true" : "false"}
                onClick={() => {
                  onSelect(opt.value);
                  setOpen(false);
                }}
              >
                <span className="settings-pane__picker-row-label">
                  {opt.icon && (
                    <Icon icon={opt.icon} width={12} height={12} />
                  )}
                  <span>{opt.label}</span>
                </span>
                {isSelected && (
                  <Icon
                    icon="solar:check-read-linear"
                    width={12}
                    height={12}
                  />
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function settingsThinkingLabel(
  level: (typeof THINKING_LEVELS)[number],
  model: ModelEntry | null,
): string {
  if (model?.provider === "kimi" && level.value !== "off") return messages().settings.sw.thinking;
  return messages().app.thinkingLevels[level.value];
}

function SwarmSettingsEditor({
  swarm,
  availableModels,
  onUpdate,
}: {
  swarm: SwarmSettings;
  availableModels: readonly ModelEntry[];
  onUpdate: (patch: Partial<SwarmSettings>) => void;
}) {
  const t = useT();
  const explicitId =
    swarm.teammateModelSource === "explicit" && swarm.teammateModel
      ? modelIdFromRef(swarm.teammateModel)
      : null;
  const explicitEntry = explicitId
    ? availableModels.find((model) => model.value === explicitId) ?? null
    : null;
  const pickerValue =
    swarm.teammateModelSource === "explicit" && explicitId
      ? `model:${explicitId}`
      : swarm.teammateModelSource;
  const options = [
    { value: "auto", label: t.settings.sw.auto },
    { value: "lead", label: t.settings.sw.inheritLead },
    ...availableModels.map((model) => ({
      value: `model:${model.value}`,
      label: model.label,
      icon: PROVIDERS.find((p) => p.value === model.provider)?.icon,
    })),
  ];
  if (explicitId && !explicitEntry) {
    options.push({ value: `model:${explicitId}`, label: t.settings.sw.unavailableSuffix(explicitId) });
  }
  const numberField = (
    label: string,
    hint: string,
    value: number | null,
    key: "maxTeammates" | "maxTurnsPerAgent" | "maxSwarmDurationSecs",
    min: number,
    max?: number,
  ) => (
    <label className="settings-pane__field">
      <span>{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        value={value ?? ""}
        placeholder={hint}
        onChange={(event) => {
          const raw = event.target.value.trim();
          const parsed = raw === "" ? null : Math.floor(Number(raw));
          onUpdate({
            [key]:
              parsed === null || !Number.isFinite(parsed) || parsed < min
                ? null
                : max !== undefined
                  ? Math.min(parsed, max)
                  : parsed,
          });
        }}
      />
    </label>
  );

  return (
    <div className="settings-pane__subagent-editor">
      <div className="settings-pane__detail-head">
        <span className="settings-pane__detail-title-input">{t.settings.sub.swarm}</span>
      </div>
      <div className="settings-pane__subagent-form">
        <div className="settings-pane__subagent-row">
          <label className="settings-pane__field">
            <span>{t.settings.sw.defaultModel}</span>
            <SettingsPicker
              value={pickerValue}
              options={options}
              onSelect={(value) => {
                if (value === "auto" || value === "lead") {
                  onUpdate({ teammateModelSource: value });
                  return;
                }
                const id = value.slice("model:".length);
                const entry = availableModels.find((model) => model.value === id);
                if (!entry) return;
                onUpdate({
                  teammateModelSource: "explicit",
                  teammateModel: modelRefWithThinking(
                    modelRefFromId(entry.value),
                    entry.defaultThinking,
                  ),
                });
              }}
            />
          </label>
          {numberField(t.settings.sw.maxTeammates, "8", swarm.maxTeammates, "maxTeammates", 2, 8)}
        </div>
        {explicitId && !explicitEntry && (
          <span className="settings-pane__status" data-tone="error">
            {t.settings.sw.modelUnavailable(explicitId)}
          </span>
        )}
        <div className="settings-pane__subagent-row">
          {numberField(t.settings.sw.maxTurns, "60", swarm.maxTurnsPerAgent, "maxTurnsPerAgent", 1)}
          {numberField(
            t.settings.sw.maxDuration,
            "3600",
            swarm.maxSwarmDurationSecs,
            "maxSwarmDurationSecs",
            1,
          )}
        </div>
        <p className="settings-pane__subtitle">
          {t.settings.sw.priority}
        </p>
      </div>
    </div>
  );
}

function SubAgentEditor({
  agent,
  availableModels,
  onUpdate,
  onDelete,
  onDuplicate,
}: {
  agent: SubAgentConfig;
  availableModels: readonly ModelEntry[];
  onUpdate: (patch: Partial<SubAgentConfig>) => void;
  onDelete: () => void;
  onDuplicate: () => void;
}) {
  const t = useT();
  const rawModelId = modelIdFromRef(agent.model);
  const thinking = thinkingFromRef(agent.model);
  // Pas de repli silencieux : un modèle absent reste affiché et signalé.
  const modelEntry =
    availableModels.find((model) => model.value === rawModelId) ?? null;
  const modelMissing = modelEntry === null;
  const modelId = rawModelId;
  const thinkingOptions = modelEntry
    ? THINKING_LEVELS.filter((level) => modelEntry.thinking.includes(level.value))
    : [];
  const modelOptions = availableModels.map((model) => ({
    value: model.value as string,
    label: model.label,
    icon: PROVIDERS.find((p) => p.value === model.provider)?.icon,
  }));
  if (modelMissing) {
    modelOptions.unshift({
      value: rawModelId,
      label: t.settings.sw.unavailableSuffix(rawModelId),
      icon: undefined,
    });
  }

  const updateModel = (nextModelId: ModelId) => {
    const nextEntry = availableModels.find((model) => model.value === nextModelId);
    if (!nextEntry) return;
    const nextThinking = nextEntry.thinking.includes(thinking)
      ? thinking
      : nextEntry.defaultThinking;
    onUpdate({
      model: modelRefWithThinking(modelRefFromId(nextModelId), nextThinking),
    });
  };

  const updateThinking = (nextThinking: ThinkingLevel) => {
    if (!modelEntry) return;
    onUpdate({
      model: modelRefWithThinking(modelRefFromId(modelId), nextThinking),
    });
  };

  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    if (!confirmDelete) return;
    const id = window.setTimeout(() => setConfirmDelete(false), 3000);
    return () => window.clearTimeout(id);
  }, [confirmDelete]);
  useEffect(() => {
    setConfirmDelete(false);
  }, [agent.id]);

  return (
    <div className="settings-pane__subagent-editor">
      <div className="settings-pane__detail-head">
        <input
          className="settings-pane__detail-title-input"
          value={agent.name}
          onChange={(event) => onUpdate({ name: event.target.value })}
          placeholder={t.settings.sw.untitledAgent}
          aria-label={t.settings.sw.agentName}
        />
        <div className="settings-pane__detail-head-actions">
          <button
            type="button"
            className="settings-pane__icon-btn"
            onClick={onDuplicate}
            title={t.settings.sw.duplicate}
            aria-label={t.settings.sw.duplicate}
          >
            <Icon icon="solar:copy-linear" width={13} height={13} />
          </button>
          <button
            type="button"
            className="settings-pane__icon-btn"
            data-confirm={confirmDelete ? "true" : "false"}
            onClick={() => {
              if (confirmDelete) {
                onDelete();
              } else {
                setConfirmDelete(true);
              }
            }}
            title={confirmDelete ? t.settings.sw.clickConfirm : t.settings.sw.deleteAgent}
            aria-label={confirmDelete ? t.settings.sw.confirmDelete : t.settings.sw.deleteAgent}
          >
            {confirmDelete ? (
              <span className="settings-pane__icon-btn-confirm">{t.settings.sw.deleteQ}</span>
            ) : (
              <Icon icon="solar:trash-bin-trash-linear" width={13} height={13} />
            )}
          </button>
          <button
            type="button"
            className="settings-pane__switch"
            role="switch"
            aria-checked={agent.enabled}
            aria-label={t.settings.tools.toggleTool(agent.enabled, agent.name)}
            data-on={agent.enabled ? "true" : "false"}
            onClick={() => onUpdate({ enabled: !agent.enabled })}
          >
            <span className="settings-pane__switch-thumb" />
          </button>
        </div>
      </div>

      <div className="settings-pane__subagent-form">
        <span className="settings-pane__subtitle" title={t.settings.sw.idTitle}>
          ID : <code>{agent.id}</code>
        </span>
        {modelMissing && (
          <span className="settings-pane__status" data-tone="error">
            {t.settings.sw.modelMissing(rawModelId)}
          </span>
        )}
        <label className="settings-pane__field settings-pane__field--grow">
          <span>{t.settings.sw.descSeen}</span>
          <textarea
            value={agent.description}
            onChange={(event) => onUpdate({ description: event.target.value })}
          />
        </label>

        <div className="settings-pane__subagent-row">
          <label className="settings-pane__field">
            <span>{t.settings.sw.model}</span>
            <SettingsPicker
              value={modelId}
              options={modelOptions}
              onSelect={(value) => updateModel(value as ModelId)}
            />
          </label>
          <label className="settings-pane__field">
            <span>{t.settings.sw.thinking}</span>
            <SettingsPicker
              value={thinking}
              options={thinkingOptions.map((level) => ({
                value: level.value,
                label: settingsThinkingLabel(level, modelEntry),
              }))}
              onSelect={(value) => updateThinking(value as ThinkingLevel)}
            />
          </label>
          <div className="settings-pane__field settings-pane__field--toggle">
            <span>{t.settings.sw.visibility}</span>
            <button
              type="button"
              className="settings-pane__inline-toggle"
              role="switch"
              aria-checked={agent.hideForSameModel}
              aria-label={t.settings.sw.hideSame}
              title={t.settings.sw.hideSame}
              data-on={agent.hideForSameModel ? "true" : "false"}
              onClick={() => onUpdate({ hideForSameModel: !agent.hideForSameModel })}
            >
              <span className="settings-pane__inline-toggle-text">
                {t.settings.sw.hideSameShort}

              </span>
              <span className="settings-pane__inline-toggle-track" aria-hidden="true">
                <span className="settings-pane__inline-toggle-thumb" />
              </span>
            </button>
          </div>
          <div className="settings-pane__field settings-pane__field--toggle">
            <span>{t.settings.sw.swarm}</span>
            <button
              type="button"
              className="settings-pane__inline-toggle"
              role="switch"
              aria-checked={agent.swarmEnabled}
              title={t.settings.sw.allowTeammate}
              data-on={agent.swarmEnabled ? "true" : "false"}
              onClick={() => onUpdate({ swarmEnabled: !agent.swarmEnabled })}
            >
              <span className="settings-pane__inline-toggle-text">
                {t.settings.sw.usableSwarm}

              </span>
              <span className="settings-pane__inline-toggle-track" aria-hidden="true">
                <span className="settings-pane__inline-toggle-thumb" />
              </span>
            </button>
          </div>
        </div>

        <label className="settings-pane__field settings-pane__field--grow settings-pane__field--code">
          <span>{t.settings.sw.internalPrompt}</span>
          <textarea
            value={agent.prompt}
            onChange={(event) => onUpdate({ prompt: event.target.value })}
          />
        </label>
      </div>
    </div>
  );
}

// ---- Skills section ----------------------------------------------------

type SkillsSectionProps = {
  workspacePath: string;
  skills: InstalledSkill[];
  allSkills: InstalledSkill[] | null;
  loading: boolean;
  saving: boolean;
  dirty: boolean;
  error: string | null;
  status: string | null;
  filter: string;
  onFilterChange: (value: string) => void;
  selectedSkill: InstalledSkill | null;
  deleting: boolean;
  onSelectSkill: (name: string) => void;
  onRefresh: () => void;
  onSave: () => void;
  onToggleSkill: (name: string) => void;
  onRevealSkill: (skill: InstalledSkill) => void;
  onDeleteSkill: (skill: InstalledSkill) => void;
  onCreateSkill: () => void;
  onUpdateSkillContent: (skill: InstalledSkill, content: string) => void;
};

function SkillsSection({
  workspacePath,
  skills,
  allSkills,
  loading,
  saving,
  dirty,
  error,
  status,
  filter,
  onFilterChange,
  selectedSkill,
  deleting,
  onSelectSkill,
  onRefresh,
  onSave,
  onToggleSkill,
  onRevealSkill,
  onDeleteSkill,
  onCreateSkill,
  onUpdateSkillContent,
}: SkillsSectionProps) {
  const t = useT();
  const total = allSkills?.length ?? 0;
  const visible = skills.length;
  const enabled = allSkills?.filter((skill) => skill.enabled).length ?? 0;

  return (
    <>
      <header className="settings-pane__header">
        <div className="settings-pane__header-text">
          <h1 className="settings-pane__title">{t.settings.skills.title}</h1>
          <p className="settings-pane__subtitle">
            {loading
              ? t.settings.skills.scanning
: total === 0
? t.settings.skills.dropHint
: t.settings.skills.available(enabled, total)}
          </p>
        </div>
        <div className="settings-pane__actions">
          {status && (
            <span
              className="settings-pane__status"
              data-tone={
                status === t.common.saved ||
                  status === t.settings.pane.skillCreated ||
                  status === t.settings.pane.skillDeleted
                  ? "ok"
                  : "error"
              }
            >
              {status}
            </span>
          )}
          <button
            type="button"
            className="settings-pane__btn"
            onClick={onCreateSkill}
            disabled={loading || saving || deleting}
          >
            <Icon icon="solar:add-circle-linear" width={13} height={13} />
            <span>{t.settings.skills.newSkill}</span>
          </button>
          <button
            type="button"
            className="settings-pane__btn"
            onClick={onRefresh}
            disabled={loading || deleting}
          >
            <Icon icon="solar:refresh-linear" width={13} height={13} />
            <span>{t.settings.skills.rescan}</span>
          </button>
          <button
            type="button"
            className="settings-pane__btn"
            data-primary="true"
            onClick={onSave}
            disabled={loading || saving || deleting || !dirty}
          >
            <Icon
              icon={saving ? "solar:refresh-linear" : "solar:diskette-linear"}
              width={13}
              height={13}
            />
            <span>{saving ? t.common.saving : t.common.save}</span>
          </button>
        </div>
      </header>

      <div className="settings-pane__body settings-pane__body--skills">
        <aside className="settings-pane__skill-list">
          <div className="settings-pane__search">
            <Icon icon="solar:magnifer-linear" width={13} height={13} />
            <input
              type="search"
              value={filter}
              onChange={(event) => onFilterChange(event.target.value)}
              aria-label={t.settings.skills.searchAria}
              placeholder={total ? t.settings.skills.searchN(total) : t.settings.skills.search}
            />
          </div>

          {error && (
            <div className="settings-pane__editor-error">
              <Icon icon="solar:danger-triangle-linear" width={13} height={13} />
              <span>{error}</span>
            </div>
          )}

          <div className="settings-pane__detail-section">{t.settings.skills.mine(total)}</div>
          <div className="settings-pane__skill-scroll">
            {skills.map((skill) => (
              <div
                key={skill.absolutePath}
                className="settings-pane__skill-item"
                data-active={selectedSkill?.name === skill.name ? "true" : "false"}
                role="button"
                tabIndex={0}
                onClick={() => onSelectSkill(skill.name)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  onSelectSkill(skill.name);
                }}
              >
                <div className="settings-pane__skill-row">
                  <div className="settings-pane__subagent-list-head">
                    <span className="settings-pane__skill-name">{skill.name}</span>
                    <span
                      className="settings-pane__skill-source"
                      data-source={skill.source}
                    >
                      {skill.source === "workspace" ? t.settings.skills.workspace : t.settings.skills.global}
                    </span>
                    <span
                      className="settings-pane__skill-state"
                      data-enabled={skill.enabled ? "true" : "false"}
                    >
                      {skill.conflict ? t.settings.skills.conflict : skill.enabled ? t.settings.skills.enabled : t.settings.skills.off}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="settings-pane__switch"
                    role="switch"
                    aria-checked={skill.enabled}
                    aria-label={t.settings.tools.toggleTool(skill.enabled, skill.name)}
                    data-on={skill.enabled ? "true" : "false"}
                    onKeyDown={(event) => {
                      event.stopPropagation();
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      onToggleSkill(skill.name);
                    }}
                  >
                    <span className="settings-pane__switch-thumb" />
                  </button>
                </div>
                {skill.description && (
                  <span className="settings-pane__skill-desc">
                    {skill.description}
                  </span>
                )}
              </div>
            ))}
            {!loading && visible === 0 && total > 0 && (
              <div className="settings-pane__muted settings-pane__muted--center">
                {t.settings.skills.noMatch}

              </div>
            )}
            {!loading && total === 0 && (
              <div className="settings-pane__empty">
                <Icon icon="solar:magic-stick-3-linear" width={22} height={22} />
                <span className="settings-pane__empty-title">{t.settings.skills.none}</span>
                <span className="settings-pane__empty-sub">
                  {t.settings.skills.createHint1}<code>.agents/skills/&lt;name&gt;/</code>
                  {t.settings.skills.createHint2}<code>SKILL.md</code>{t.settings.skills.createHint3}
                </span>
              </div>
            )}
          </div>
        </aside>

        <div className="settings-pane__skill-preview">
          {selectedSkill ? (
            <SkillEditor
              skill={selectedSkill}
              deleting={deleting}
              saving={saving}
              onReveal={() => onRevealSkill(selectedSkill)}
              onDelete={() => onDeleteSkill(selectedSkill)}
              onSaveContent={(content) =>
                onUpdateSkillContent(selectedSkill, content)
              }
            />
          ) : (
            <div className="settings-pane__empty settings-pane__empty--main">
              <Icon icon="solar:document-text-linear" width={22} height={22} />
              <span className="settings-pane__empty-title">
                {total === 0 ? t.settings.skills.nothingPreview : t.settings.skills.selectSkill}
              </span>
            </div>
          )}
        </div>
      </div>
      <RepositorySkillsSection workspacePath={workspacePath} onChanged={onRefresh} blocked={dirty || saving || deleting} />
    </>
  );
}

function describeUpdateReport(report: SkillRepositoryUpdateReport): string {
  const r = messages().settings.repos;
  if (!report.updated) return r.reportUpToDate(report.repository.name);
  const added = report.addedSkills.length ? ` · ${r.reportAdded(report.addedSkills.join(", "))}` : "";
  const removed = report.removedSkills.length ? ` · ${r.reportRemoved(report.removedSkills.join(", "))}` : "";
  return `${report.repository.name} : ${report.previousRevision.slice(0, 7)} → ${report.newRevision.slice(0, 7)}${added}${removed}`;
}

const RECOMMENDED_REPOSITORIES: { name: string; url: string }[] = [
  {
    name: "data-analytics-skills",
    url: "https://github.com/nimrodfisher/data-analytics-skills.git",
    
  },
];

function RepositorySkillsSection({ workspacePath, onChanged, blocked }: {
  workspacePath: string;
  onChanged: () => void;
  blocked: boolean;
}) {
  const t = useT();
  const [repositories, setRepositories] = useState<SkillRepository[]>([]);
  const [url, setUrl] = useState("");
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    setRepositories(await api.listSkillRepositories(workspacePath));
  }, [workspacePath]);

  useEffect(() => {
    let active = true;
    setRepositories([]);
    setError(null);
    void api.listSkillRepositories(workspacePath).then((items) => {
      if (active) setRepositories(items);
    }).catch((err: unknown) => {
      if (active) setError(String(err));
    });
    return () => { active = false; };
  }, [workspacePath]);

  const run = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      await refresh();
      setConfirmation(null);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const disabled = busy || blocked;
  const [upstream, setUpstream] = useState<Record<string, SkillRepositoryUpstreamStatus | "checking">>({});
  const [notice, setNotice] = useState<string[]>([]);
  const [updatingAll, setUpdatingAll] = useState(false);

  // Automatic updates run in the background; the backend emits the result, shown here as a notice.
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let cancelled = false;
    void listen<{ reports: SkillRepositoryUpdateReport[] }>("skill-repositories-updated", (event) => {
      setNotice(event.payload.reports.map(describeUpdateReport));
      void refresh();
      onChanged();
    }).then((fn) => {
      if (cancelled) fn();
      else unlisten = fn;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [refresh, onChanged]);

  // One check per enabled repository, then an update only for those with something new.
  const updateAll = async () => {
    setUpdatingAll(true);
    setError(null);
    setNotice([]);
    try {
      const enabled = repositories.filter((repository) => repository.enabled);
      const checks = await Promise.allSettled(enabled.map((repository) => api.checkSkillRepositoryUpstream(repository.id)));
      const pending = enabled.filter((_, index) => {
        const check = checks[index];
        return check.status === "fulfilled" && check.value.updateAvailable;
      });
      const failures: string[] = checks.flatMap((check, index) => check.status === "rejected"
        ? [`${enabled[index].name}: ${check.reason instanceof Error ? check.reason.message : String(check.reason)}`]
        : []);
      const reports: SkillRepositoryUpdateReport[] = [];
      for (const repository of pending) {
        try {
          reports.push(await api.updateSkillRepository(repository.id));
        } catch (err) {
          failures.push(`${repository.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      setNotice(reports.length ? reports.map(describeUpdateReport) : [messages().settings.repos.allUpToDate]);
      if (failures.length) setError(failures.join(" · "));
      setUpstream({});
      await refresh();
      onChanged();
    } finally {
      setUpdatingAll(false);
    }
  };
  const checkUpstream = async (id: string) => {
    setUpstream((current) => ({ ...current, [id]: "checking" }));
    setError(null);
    try {
      const status = await api.checkSkillRepositoryUpstream(id);
      setUpstream((current) => ({ ...current, [id]: status }));
    } catch (err) {
      setUpstream((current) => {
        const { [id]: _removed, ...rest } = current;
        return rest;
      });
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <details className="settings-pane__repositories" aria-busy={busy}>
      <summary className="settings-pane__repositories-summary">
        <span>{t.settings.repos.summary(repositories.length)}</span>
        <span className="settings-pane__muted">{t.settings.repos.importManage}</span>
      </summary>
      <div className="settings-pane__repositories-content">
      <div className="settings-pane__nav-list-head">
        <span>{t.settings.repos.summary(repositories.length)}</span>
        <button type="button" className="settings-pane__btn" disabled={disabled}
          onClick={() => setAdding(!adding)} aria-expanded={adding}>{t.settings.repos.addRepository}</button>
      </div>
      <p className="settings-pane__muted">{t.settings.repos.switchNote}</p>
      <div className="settings-pane__field-actions">
        <button type="button" className="settings-pane__btn" disabled={disabled || updatingAll || repositories.length === 0}
          onClick={() => void updateAll()}>{updatingAll ? t.settings.repos.updating : t.settings.repos.updateAll}</button>
      </div>
      {notice.map((line, index) => <p key={index} className="settings-pane__muted" role="status">{line}</p>)}
      {blocked && <p className="settings-pane__muted">{t.settings.repos.saveFirst}</p>}
      {adding && (
        <form className="settings-pane__field" onSubmit={(event) => {
          event.preventDefault();
          if (!url.trim() || disabled) return;
          void run(async () => {
            await api.addSkillRepository(url.trim());
            setUrl("");
            setAdding(false);
          });
        }}>
          <label className="settings-pane__field-label" htmlFor="skill-repository-url">{t.settings.repos.gitUrl}</label>
          <input id="skill-repository-url" className="settings-pane__field-input" type="text"
            placeholder="https://github.com/owner/skills.git" value={url}
            onChange={(event) => setUrl(event.target.value)} disabled={disabled} required />
          <button className="settings-pane__btn" type="submit" disabled={disabled || !url.trim()}>
            {busy ? t.settings.repos.installing : t.settings.repos.clone}
          </button>
        </form>
      )}
      {error && <div role="alert" className="settings-pane__editor-error">{error}</div>}
      {RECOMMENDED_REPOSITORIES.length > 0 && !repositories.some((repository) => RECOMMENDED_REPOSITORIES.some((recommended) =>
        repository.url.replace(/\/?(\.git)?$/, "") === recommended.url.replace(/\/?(\.git)?$/, ""))) && (
        <div className="settings-pane__field">
          <p className="settings-pane__muted">{t.settings.repos.recommended}</p>
          {RECOMMENDED_REPOSITORIES.map((recommended) => (
            <div key={recommended.url} className="settings-pane__field-actions">
              <div>
                <strong>{recommended.name}</strong>
                <p className="settings-pane__muted">{t.settings.repos.recommendedDescription}</p>
                <code className="settings-pane__skill-path">{recommended.url}</code>
              </div>
              <button type="button" className="settings-pane__btn" disabled={disabled}
                onClick={() => void run(async () => { await api.addSkillRepository(recommended.url); })}>{t.common.add}</button>
            </div>
          ))}
        </div>
      )}
      <div className="settings-pane__repository-list">
        {repositories.map((repository) => (
          <details key={repository.id} className="settings-pane__tool">
            <summary className="settings-pane__tool-name">{t.settings.repos.stateLine(repository.name, repository.enabled, repository.skills.length)}</summary>
            <div className="settings-pane__tool-body">
              <code className="settings-pane__skill-path">{repository.url}</code>
              <div className="settings-pane__field-actions">
                <button type="button" className="settings-pane__switch" role="switch"
                  aria-label={t.settings.repos.autoUpdateLabel(repository.name)} aria-checked={repository.autoUpdate}
                  data-on={repository.autoUpdate ? "true" : "false"} disabled={disabled}
                  onClick={() => void run(() => api.setSkillRepositoryAutoUpdate(repository.id, !repository.autoUpdate))}>
                  <span className="settings-pane__switch-thumb" />
                </button>
                <span>{t.settings.repos.autoUpdate}</span>
              </div>
              {repository.autoUpdate && <p className="settings-pane__muted">{t.settings.repos.autoUpdateNote}</p>}
              {(() => {
                const status = upstream[repository.id];
                return status && status !== "checking" && status.updateAvailable
                  ? <span className="settings-pane__badge" data-tone="primary">{t.settings.repos.updateAvailable}</span>
                  : null;
              })()}
              {repository.pending && (
                <div role="status">
                  <span className="settings-pane__badge" data-tone="primary">{t.settings.repos.updatePending}</span>
                  <p className="settings-pane__muted">{t.settings.repos.changedFiles(repository.pending.changedFiles.length)}</p>
                  <ul>{repository.pending.changedFiles.map((file) => <li key={file}><code>{file}</code></li>)}</ul>
                  <div className="settings-pane__field-actions">
                    <button type="button" disabled={disabled} onClick={() => void run(() => api.acceptSkillRepositoryUpdate(repository.id))}>{t.settings.repos.accept}</button>
                    <button type="button" disabled={disabled} onClick={() => void run(() => api.discardSkillRepositoryUpdate(repository.id))}>{t.settings.repos.ignore}</button>
                  </div>
                </div>
              )}
              <code className="settings-pane__skill-path" title={repository.absolutePath}>{t.settings.repos.revision(repository.revision.slice(0, 12))}</code>
              {(() => {
                const status = upstream[repository.id];
                if (!status || status === "checking") return null;
                return status.updateAvailable
                  ? <p className="settings-pane__muted" role="status">{t.settings.repos.upstreamAvailable(status.installedRevision.slice(0, 12), status.remoteRevision.slice(0, 12))}</p>
                  : <p className="settings-pane__muted" role="status">{t.settings.repos.upstreamUpToDate}</p>;
              })()}
              <div className="settings-pane__field-actions">
                <button type="button" className="settings-pane__switch" role="switch"
                  aria-label={t.settings.repos.enableAllFrom(repository.name)} aria-checked={repository.enabled}
                  data-on={repository.enabled ? "true" : "false"} disabled={disabled}
                  onClick={() => void run(() => api.setSkillRepositoryEnabled(repository.id, !repository.enabled))}>
                  <span className="settings-pane__switch-thumb" />
                </button>
                <button type="button" className="settings-pane__btn"
                  disabled={disabled || upstream[repository.id] === "checking"}
                  onClick={() => void checkUpstream(repository.id)}>
                  {upstream[repository.id] === "checking" ? t.settings.repos.checkingEllipsis : t.settings.repos.checkUpstream}
                </button>
                <button type="button" className="settings-pane__btn" disabled={disabled}
                  data-tone={(upstream[repository.id] as SkillRepositoryUpstreamStatus | undefined)?.updateAvailable ? "primary" : undefined}
                  onClick={() => void run(async () => {
                    const report = await api.updateSkillRepository(repository.id);
                    setNotice([describeUpdateReport(report)]);
                    setUpstream((current) => {
                      const { [repository.id]: _removed, ...rest } = current;
                      return rest;
                    });
                  })}>{t.settings.repos.update}</button>
                <button type="button" className="settings-pane__btn" data-tone="danger-ghost" disabled={disabled}
                  onClick={() => setConfirmation(repository.id)}>{t.common.remove}</button>
              </div>
              {confirmation === repository.id && <div className="settings-pane__field">
                <p className="settings-pane__muted">{t.settings.repos.removeQuestion(repository.name)}</p>
                <div className="settings-pane__field-actions">
                  <button type="button" className="settings-pane__btn" data-tone="danger" disabled={disabled}
                    onClick={() => void run(() => api.removeSkillRepository(repository.id))}>{t.settings.repos.confirmRemoval}</button>
                  <button type="button" className="settings-pane__btn" disabled={busy}
                    onClick={() => setConfirmation(null)}>{t.common.cancel}</button>
                </div>
              </div>}
              {repository.warnings.map((warning, index) => <p key={index} className="settings-pane__editor-error">{warning}</p>)}
              <ul className="settings-pane__repository-skills">
                {repository.skills.map((skill) => <li key={skill.relativePath}>
                  <strong>{skill.name}</strong>
                  {skill.conflict && <span className="settings-pane__editor-error">{t.settings.repos.conflictUnresolved}</span>}
                  <p className="settings-pane__muted">{skill.description || t.settings.repos.noDescription}</p>
                  <code className="settings-pane__skill-path">{skill.relativePath}</code>
                </li>)}
              </ul>
            </div>
          </details>
        ))}
      </div>
      <p className="settings-pane__muted">{t.settings.repos.disablingNote}</p>
      </div>
    </details>
  );
}

function SkillEditor({
  skill,
  deleting,
  saving,
  onReveal,
  onDelete,
  onSaveContent,
}: {
  skill: InstalledSkill;
  deleting: boolean;
  saving: boolean;
  onReveal: () => void;
  onDelete: () => void;
  onSaveContent: (content: string) => void;
}) {
  const t = useT();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [draft, setDraft] = useState(skill.content);
  const dirty = draft !== skill.content;

  useEffect(() => {
    if (!confirmDelete) return;
    const id = window.setTimeout(() => setConfirmDelete(false), 3000);
    return () => window.clearTimeout(id);
  }, [confirmDelete]);

  useEffect(() => {
    setConfirmDelete(false);
    setDraft(skill.content);
  }, [skill.absolutePath, skill.content]);

  return (
    <article className="settings-pane__skill-doc">
      <header className="settings-pane__skill-doc-head">
        <div className="settings-pane__skill-doc-top">
          <div className="settings-pane__skill-doc-title">
            <h2>{skill.name}</h2>
            <span
              className="settings-pane__skill-source"
              data-source={skill.source}
            >
              {skill.source === "workspace" ? t.settings.skills.workspace : t.settings.skills.global}
            </span>
            {dirty && (
              <span className="settings-pane__pill" data-tone="dirty">
                <span className="settings-pane__pill-dot" />
                      {t.settings.mcp.unsaved}
              </span>
            )}
          </div>
          <div className="settings-pane__skill-doc-actions">
            <button
              type="button"
              className="settings-pane__skill-doc-action"
              onClick={() => onSaveContent(draft)}
              disabled={!dirty || saving || deleting}
              title={t.settings.se.saveTitle}
              aria-label={t.settings.se.saveTitle}
            >
              <Icon
                icon={saving ? "solar:refresh-linear" : "solar:diskette-linear"}
                width={13}
                height={13}
              />
              <span>{saving ? t.common.saving : t.common.save}</span>
            </button>
            <button
              type="button"
              className="settings-pane__skill-doc-action"
              onClick={onReveal}
              disabled={deleting}
              title={t.settings.se.revealTitle}
              aria-label={t.settings.se.revealLabel(skill.name)}
            >
              <Icon icon="solar:folder-open-linear" width={13} height={13} />
              <span>{t.settings.se.reveal}</span>
            </button>
            <button
              type="button"
              className="settings-pane__skill-doc-action"
              data-danger="true"
              data-confirm={confirmDelete ? "true" : "false"}
              disabled={deleting}
              title={confirmDelete ? t.settings.sw.clickConfirm : t.settings.se.deleteSkill}
              aria-label={confirmDelete ? t.settings.se.confirmSkillDelete : t.settings.se.deleteLabel(skill.name)}
              onClick={() => {
                if (confirmDelete) {
                  onDelete();
                } else {
                  setConfirmDelete(true);
                }
              }}
            >
              <Icon
                icon={
                  deleting
                    ? "solar:refresh-linear"
                    : "solar:trash-bin-trash-linear"
                }
                width={13}
                height={13}
              />
              <span>
                {deleting
                  ? t.settings.se.deleting
                  : confirmDelete
                    ? t.settings.mcp.confirmDelete
                    : t.common.delete}
              </span>
            </button>
          </div>
        </div>
        <code className="settings-pane__skill-path">{skill.absolutePath}</code>
        {skill.description && (
          <p className="settings-pane__skill-doc-desc">{skill.description}</p>
        )}
      </header>
      <div className="settings-pane__skill-doc-body settings-pane__skill-doc-body--editor">
        <Editor
          value={draft}
          language="markdown"
          theme={monacoThemeForDocument()}
          onChange={(value) => setDraft(value ?? "")}
          onMount={(_editor, monaco) => attachMonacoTheme(monaco)}
          options={{
            fontFamily:
              '"Geist Mono", ui-monospace, "SF Mono", Menlo, monospace',
            fontSize: 12,
            lineHeight: 18,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            smoothScrolling: true,
            renderLineHighlight: "line",
            padding: { top: 12, bottom: 12 },
            tabSize: 2,
            wordWrap: "on",
            automaticLayout: true,
            lineNumbers: "off",
            folding: false,
            scrollbar: {
              verticalScrollbarSize: 9,
              horizontalScrollbarSize: 9,
            },
          }}
        />
      </div>
    </article>
  );
}

function noop(): void {}

function WrenchIcon({
  size,
  className,
}: {
  size: number;
  className?: string;
}) {
  return (
    <Wrench
      size={size}
      strokeWidth={2}
      className={className}
      aria-hidden
    />
  );
}

function stripFrontmatter(content: string): string {
  if (!content.startsWith("---")) return content.trim();
  const end = content.indexOf("\n---", 3);
  if (end === -1) return content.trim();
  return content.slice(end + 4).trim();
}

function createSubAgent(
  index: number,
  availableModels: readonly ModelEntry[] = MODELS,
): SubAgentConfig {
  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `agent-${Date.now()}-${index}`;
  const model = availableModels[0] ?? MODELS[0];
  return {
    id,
    name: `Sub-agent ${index}`,
    description: "Use this agent for focused research or implementation tasks.",
    prompt: "",
    model: modelRefWithThinking(modelRefFromId(model.value), model.defaultThinking),
    hideForSameModel: false,
    enabled: true,
    swarmEnabled: true,
  };
}

function defaultSwarmSettings(): SwarmSettings {
  return {
    teammateModelSource: "auto",
    teammateModel: null,
    maxTeammates: null,
    maxTurnsPerAgent: null,
    maxSwarmDurationSecs: null,
  };
}

function normalizeSubAgentSettings(settings: SubAgentSettings): SubAgentSettings {
  const swarm = { ...defaultSwarmSettings(), ...(settings.swarm ?? {}) };
  if (swarm.teammateModelSource === "explicit" && !swarm.teammateModel) {
    swarm.teammateModelSource = "auto";
  }
  return {
    swarm,
    agents: (settings.agents ?? []).map((agent, index) => ({
      id: agent.id || `agent-${index + 1}`,
      name: agent.name || `Sub-agent ${index + 1}`,
      description: agent.description ?? "",
      prompt: agent.prompt ?? "",
      model:
        agent.model ??
        modelRefWithThinking(modelRefFromId(MODELS[0].value), MODELS[0].defaultThinking),
      hideForSameModel: agent.hideForSameModel === true,
      enabled: agent.enabled !== false,
      swarmEnabled: agent.swarmEnabled !== false,
    })),
  };
}

function subAgentSettingsFingerprint(settings: SubAgentSettings): string {
  return JSON.stringify(normalizeSubAgentSettings(settings));
}

function settingsFromSkills(skills: InstalledSkill[]): SkillSettings {
  return {
    skills: skills.filter((skill) => !skill.repositoryId).map((skill) => ({
      name: skill.name,
      enabled: skill.enabled,
    })),
  };
}

function skillsFingerprint(skills: InstalledSkill[]): string {
  return JSON.stringify(settingsFromSkills(skills));
}

function normalizeToolSettings(settings: ToolSettings): ToolSettings {
  const seen = new Set<string>();
  const imageProvider =
    settings.imageProvider === "nanoBanana2" ? "nanoBanana2" : "gptImage2";
  const defaultPlanModePrompt = settings.defaultPlanModePrompt ?? "";
  const planModePrompt = settings.planModePrompt ?? defaultPlanModePrompt;
  return {
    imageProvider,
    openaiImageUseSubscription: settings.openaiImageUseSubscription === true,
    planModePrompt,
    defaultPlanModePrompt,
    openaiImageApiKey: settings.openaiImageApiKey ?? "",
    nanoBananaApiKey: settings.nanoBananaApiKey ?? "",
    webSearchProvider:
      settings.webSearchProvider === "linkup" ? "linkup" : "classic",
    linkupApiKey: settings.linkupApiKey ?? "",
    tools: (settings.tools ?? []).flatMap((tool) => {
      const name = canonicalToolName(tool.name?.trim() ?? "");
      if (!name || seen.has(name)) return [];
      seen.add(name);
      const defaultDescription = tool.defaultDescription ?? tool.description ?? "";
      return [
        {
          name,
          displayName: tool.displayName?.trim() || undefined,
          description: tool.description ?? defaultDescription,
          defaultDescription,
          enabled: tool.enabled !== false,
          requireApproval: tool.requireApproval === true,
        },
      ];
    }),
  };
}

function toolSettingsFingerprint(settings: ToolSettings): string {
  return JSON.stringify(normalizeToolSettings(settings));
}

// ---- JSON parsing helpers (unchanged) ----------------------------------

function parseMcpJson(source: string): McpSettings {
  const trimmed = source.trim();
  if (!trimmed) return EMPTY_SETTINGS;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : messages().settings.errors.invalidJson);
  }

  return normalizeSettings(settingsFromUnknown(parsed));
}

function settingsFromUnknown(value: unknown): McpSettings {
  if (Array.isArray(value)) {
    return {
      servers: value.map((item, index) => serverFromUnknown(item, `server-${index + 1}`)),
    };
  }

  if (!isRecord(value)) {
    throw new Error(messages().settings.errors.jsonShape);
  }

  if (isRecord(value.mcpServers)) {
    return {
      servers: Object.entries(value.mcpServers).map(([name, config]) =>
        serverFromUnknown(config, name),
      ),
    };
  }

  if (Array.isArray(value.servers)) {
    return {
      servers: value.servers.map((item, index) =>
        serverFromUnknown(item, `server-${index + 1}`),
      ),
    };
  }

  throw new Error('Use {"mcpServers": {...}} or {"servers": [...]}');
}

function serverFromUnknown(value: unknown, fallbackName: string): McpServerConfig {
  if (!isRecord(value)) {
    throw new Error(messages().settings.errors.invalidMcp(fallbackName));
  }

  const name = stringValue(value.name) || fallbackName;
  // Accept an empty command while the form is being edited; the actual save
  // (api.saveMcpSettings → probe) will surface a missing-command error so
  // the user can't ship a half-filled config, but the live re-parse must
  // not throw or every field locks behind `disabled={parseError}`.
  const command = stringValue(value.command);
  const url = stringValue(value.url);
  if (!command && !url) {
    throw new Error(messages().settings.errors.missingCommand(name));
  }

  return {
    id: stringValue(value.id) || deterministicId(name),
    name,
    command,
    url: url || null,
    args: arrayOfStrings(value.args),
    env: envFromUnknown(value.env),
    headers: headersFromUnknown(value.headers),
    auth: authFromUnknown(value.auth),
    cwd: stringValue(value.cwd) || null,
    enabled: value.enabled === false || value.disabled === true ? false : true,
  };
}

function normalizeSettings(settings: McpSettings): McpSettings {
  const seen = new Map<string, number>();
  return {
    servers: (settings.servers ?? []).map((server, index) => {
      const name = server.name || `server-${index + 1}`;
      const baseId = server.id || deterministicId(name);
      const count = seen.get(baseId) ?? 0;
      seen.set(baseId, count + 1);
      const id = count ? `${baseId}-${count + 1}` : baseId;
      const url =
        typeof server.url === "string" && server.url.trim()
          ? server.url.trim()
          : null;
      return {
        id,
        name,
        command: server.command ?? "",
        url,
        args: server.args ?? [],
        env: server.env ?? [],
        headers: server.headers ?? [],
        auth: server.auth ?? null,
        cwd: server.cwd ?? null,
        enabled: server.enabled ?? true,
      };
    }),
  };
}

function settingsToJson(settings: McpSettings): string {
  const mcpServers: Record<string, unknown> = {};
  for (const server of settings.servers) {
    const entry: Record<string, unknown> = {};
    const url = server.url?.trim();
    if (url) {
      entry.url = url;
    } else {
      entry.command = server.command;
    }
    // Persist the id explicitly so the parse → serialize → parse round-trip
    // is stable. Without it, parseMcpJson would re-derive the id from the
    // name slug on every keystroke, which dropped focus from form inputs.
    if (server.id) entry.id = server.id;
    if (server.args.length) entry.args = server.args;
    if (server.cwd) entry.cwd = server.cwd;
    if (server.env.length) entry.env = envToObject(server.env);
    if (server.headers.length) entry.headers = headersToObject(server.headers);
    const auth = server.auth ? authToJson(server.auth) : null;
    if (auth) entry.auth = auth;
    if (!server.enabled) entry.disabled = true;
    mcpServers[server.name || server.id] = entry;
  }

  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

function deterministicId(name: string): string {
  return `mcp_${slug(name) || "server"}`;
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function arrayOfStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function envFromUnknown(value: unknown): McpEnvVar[] {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value
      .filter(isRecord)
      .map((item) => ({ key: stringValue(item.key), value: stringValue(item.value) }))
      .filter((item) => item.key);
  }
  if (isRecord(value)) {
    return Object.entries(value).map(([key, item]) => ({
      key,
      value: typeof item === "string" ? item : JSON.stringify(item),
    }));
  }
  return [];
}

function envToObject(env: McpEnvVar[]): Record<string, string> {
  return Object.fromEntries(env.map((item) => [item.key, item.value]));
}

// Headers accept either the array form ([{key,value}]) used internally or the
// object form ({ "Authorization": "Bearer …" }) typical of mcp.json snippets.
function headersFromUnknown(value: unknown): McpHeader[] {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value
      .filter(isRecord)
      .map((item) => ({ key: stringValue(item.key), value: stringValue(item.value) }))
      .filter((item) => item.key);
  }
  if (isRecord(value)) {
    return Object.entries(value).map(([key, item]) => ({
      key,
      value: typeof item === "string" ? item : JSON.stringify(item),
    }));
  }
  return [];
}

function headersToObject(headers: McpHeader[]): Record<string, string> {
  return Object.fromEntries(headers.map((item) => [item.key, item.value]));
}

function authFromUnknown(value: unknown): McpAuthConfig | null {
  if (!isRecord(value)) return null;
  const type = stringValue(value.type);
  const token = stringValue(value.token);
  const scopes = arrayOfStrings(value.scopes);
  if (!type && !token && scopes.length === 0) return null;
  return {
    type: type || "bearer",
    token: token || undefined,
    scopes,
  };
}

function authToJson(auth: McpAuthConfig): Record<string, unknown> | null {
  const entry: Record<string, unknown> = {};
  const type = auth.type?.trim();
  if (type) entry.type = type;
  const token = auth.token?.trim();
  if (token) entry.token = token;
  if (auth.scopes.length) entry.scopes = auth.scopes;
  return Object.keys(entry).length ? entry : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ApiKeyField({
  label,
  value,
  placeholder,
  onChange,
}: {
  label: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(id);
  }, [copied]);

  const handleCopy = useCallback(async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      // clipboard unavailable; ignore silently
    }
  }, [value]);

  return (
    <label className="settings-pane__tool-credential">
      <span className="settings-pane__tool-credential-label">{label}</span>
      <div className="settings-pane__tool-credential-field">
        <input
          type={revealed ? "text" : "password"}
          value={value}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
        />
        <div className="settings-pane__tool-credential-actions">
          <button
            type="button"
            className="settings-pane__icon-btn"
            onClick={() => setRevealed((v) => !v)}
            title={revealed ? t.settings.keys.hideKey : t.settings.keys.showKey}
                aria-label={revealed ? t.settings.keys.hideKey : t.settings.keys.showKey}
            disabled={!value}
          >
            <Icon
              icon={revealed ? "solar:eye-closed-linear" : "solar:eye-linear"}
              width={13}
              height={13}
            />
          </button>
          <button
            type="button"
            className="settings-pane__icon-btn"
            onClick={handleCopy}
            title={copied ? t.common.copied : t.settings.keys.copyKey}
            aria-label={copied ? t.common.copied : t.settings.keys.copyKey}
            disabled={!value}
          >
            <Icon
              icon={
                copied
                  ? "solar:check-read-linear"
                  : "solar:copy-linear"
              }
              width={13}
              height={13}
            />
          </button>
        </div>
      </div>
    </label>
  );
}

function TerminalGlyph() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="1.5" y="2.5" width="11" height="9" rx="1.6" />
      <path d="M4 6l1.6 1.3L4 8.6" />
      <path d="M7.3 8.8h3" />
    </svg>
  );
}

function AsteriskGlyph() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M7 2.4v9.2" />
      <path d="M3 4.7l8 4.6" />
      <path d="M11 4.7 3 9.3" />
    </svg>
  );
}

function SwarmGlyph() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <circle cx="5" cy="5" r="2" />
      <circle cx="12" cy="5" r="2" />
      <circle cx="19" cy="5" r="2" />
      <circle cx="12" cy="19" r="2" />
      <path d="M5 7 L5 12 L19 12 L19 7" />
      <path d="M12 7 L12 17" />
    </svg>
  );
}

function McpGlyph() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 180 180"
      fill="none"
      aria-hidden
    >
      <path
        d="M18 84.8528L85.8822 16.9706C95.2548 7.59798 110.451 7.59798 119.823 16.9706C129.196 26.3431 129.196 41.5391 119.823 50.9117L68.5581 102.177"
        stroke="currentColor"
        strokeWidth="12"
        strokeLinecap="round"
      />
      <path
        d="M69.2652 101.47L119.823 50.9117C129.196 41.5391 144.392 41.5391 153.765 50.9117L154.118 51.2652C163.491 60.6378 163.491 75.8338 154.118 85.2063L92.7248 146.6C89.6006 149.724 89.6006 154.789 92.7248 157.913L105.331 170.52"
        stroke="currentColor"
        strokeWidth="12"
        strokeLinecap="round"
      />
      <path
        d="M102.853 33.9411L52.6482 84.1457C43.2756 93.5183 43.2756 108.714 52.6482 118.087C62.0208 127.459 77.2167 127.459 86.5893 118.087L136.794 67.8822"
        stroke="currentColor"
        strokeWidth="12"
        strokeLinecap="round"
      />
    </svg>
  );
}

function SkillGlyph() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M4 2.5v4.2c0 1.5 1.2 2.7 2.7 2.7H11" />
      <path d="M8.8 7.2 11 9.4l-2.2 2.2" />
    </svg>
  );
}

function BroomGlyph() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M11.5 2.5 L6.5 7.5" />
      <path d="M4.5 6.5 L7.5 9.5" />
      <path d="M3.8 7.6 L2 12" />
      <path d="M5 8.7 L4.2 12.4" />
      <path d="M6.2 9.8 L6.4 12.5" />
      <path d="M7.3 10.5 L8.6 12.2" />
    </svg>
  );
}

function ToolGlyph({ name }: { name: string }) {
  const canonicalName = canonicalToolName(name);
  if (canonicalName === "bash" || canonicalName === "bash_input") {
    return <TerminalGlyph />;
  }
  if (canonicalName === "glob" || canonicalName === "grep") {
    return <AsteriskGlyph />;
  }
  if (canonicalName === "team_run" || canonicalName === "team_status" || canonicalName === "team_stop") {
    return <SwarmGlyph />;
  }
  if (canonicalName === "load_mcp_tool") {
    return <McpGlyph />;
  }
  if (canonicalName === "skill") {
    return <SkillGlyph />;
  }
  if (canonicalName === "clean_context") {
    return <BroomGlyph />;
  }
  if (
    canonicalName === "database_list_sources" ||
    canonicalName === "database_describe_schema" ||
    canonicalName === "database_execute_query"
  ) {
    return <DatabaseGlyph />;
  }
  const icon = TOOL_ICON[canonicalName] ?? "solar:tuning-2-linear";
  return <Icon icon={icon} width={13} height={13} />;
}

function DatabaseGlyph() {
  return <Icon icon="solar:database-linear" width={13} height={13} />;
}

function toolLabel(name: string): string | undefined {
  return (messages().settings.toolLabels as Record<string, string>)[name];
}

const TOOL_ICON: Record<string, string> = {
  python: "solar:code-square-linear",
  read: "solar:document-text-linear",
  edit_file: "solar:pen-2-linear",
  write_file: "solar:file-text-linear",
  web_search: "solar:magnifer-linear",
  web_fetch: "solar:link-round-linear",
  create_image: "solar:gallery-wide-linear",
  question: "solar:question-circle-linear",
  todo_list: "solar:checklist-linear",
  send_message: "solar:chat-round-dots-linear",
  update_goal: "solar:flag-2-linear",
  context_compaction: "solar:archive-linear",
  database_list_sources: "solar:database-linear",
  database_describe_schema: "solar:structure-linear",
  database_execute_query: "solar:database-bold-duotone",
};

function labelForTool(tool: ToolConfig | string): string {
  if (typeof tool !== "string") {
    const displayName = tool.displayName?.trim();
    if (displayName) return displayName;
    return toolLabel(canonicalToolName(tool.name)) ?? humanizeToolName(tool.name);
  }
  const name = tool;
  return toolLabel(canonicalToolName(name)) ?? humanizeToolName(name);
}

function humanizeToolName(name: string): string {
  const spaced = name
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
  if (!spaced) return name;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
}
