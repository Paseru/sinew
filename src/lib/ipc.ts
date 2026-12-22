import { invoke } from "@tauri-apps/api/core";
import type { CatalogModel } from "./models";
import type { GradeCounts } from "./turnGrade";
import type { ReasoningSetting } from "./autoTune";
import type {
  FactoryEcosystem, FactoryMode, FactoryPolicy, FactoryRun, FactorySettings,
} from "./factory";
import type {
  PartyFriend,
  PartyInvite,
  PartyHarness,
  PartyMessageKind,
  PartyMessageOrigin,
  PartyPresenceStatus,
  PartyPublishMode,
  PartyStateView,
} from "./party";
import type {
  AttachmentInput,
  ActiveTurnReplay,
  ActiveTurnSummary,
  AgentMode,
  AnthropicProviderStatus,
  ChatMessage,
  ClipboardImageAttachment,
  ContextEstimate,
  ConversationSummary,
  DatabaseActivityEntry,
  DatabaseConnectionTestResult,
  DatabaseSettings,
  DatabaseSourceConfig,
  RemoteStatus,
  AccountStatus,
  TicketAdminDetail,
  TicketAdminSummary,
  TicketBranchDiff,
  TicketBranchStatus,
  TicketFix,
  TicketSnapshot,
  TicketInput,
  TicketMessage,
  TicketPublic,
  TicketStatus,
  RewriteWorkspaceRestoreCheck,
  FileDocument,
  GitCreateWorktreeOutput,
  GitFileDiff,
  GitOperationResult,
  GitPullRequestOutput,
  GitRepositorySnapshot,
  GeminiApiProviderStatus,
  GoogleProviderStatus,
  InstalledSkill,
  SkillRepository,
  SkillRepositoryUpdateAllReport,
  SkillRepositoryUpdateReport,
  SkillRepositoryUpstreamStatus,
  KimiProviderStatus,
  MistralProviderStatus,
  MistralModel,
  MessageVisibility,
  McpOAuthStatus,
  McpServerProbe,
  McpSettings,
  ModeModelSettings,
  ModelRef,
  OpenAiProviderStatus,
  OpenRouterModel,
  OpenRouterModelSearchResult,
  OpenRouterProviderStatus,
  XAiProviderStatus,
  PlanControl,
  ProdProviderDefinition,
  ProdProviderRuntimeStatus,
  ProdSettings,
  QuestionAnswer,
  SavedConversation,
  ServiceTier,
  SkillSettings,
  StartAnthropicLoginOutput,
  StartGoogleLoginOutput,
  StartKimiLoginOutput,
  StartMistralLoginOutput,
  StartMcpOAuthLoginOutput,
  StartOpenAiLoginOutput,
  StartXAiLoginOutput,
  SubAgentSettings,
  TerminalCommandResult,
  TerminalPathResolution,
  TerminalSpawnResult,
  ThinkingLevel,
  ToolSettings,
  UpdateInfo,
  WorkspaceBootstrap,
  WorkspaceDeletedEntry,
  WorkspaceEntry,
  WorkspaceSearchResult,
} from "../types";

export type PythonRuntimeStatus = {
  env: {
    venvPath: string;
    installed: boolean;
    pythonVersion: string | null;
    packages: { name: string; version: string }[];
    sizeBytes: number;
  };
  running: boolean;
  activeSessions: number;
  connectedProviders: string[];
};

export type RlmMemoryEntry = {
  id: string;
  kind: "memory" | "skill" | "prompt" | "subagent";
  title: string;
  content: string;
  path: string;
  /** "global" or an RLM conversation id. */
  scope: string;
  scopeLabel: string;
  source: string;
  createdAt: string;
  updatedAt: string;
  version: number;
};

export type ModelStatsRow = {
  harness: "classic" | "rlm" | string;
  provider: string;
  model: string;
  responses: number;
  conversations: number;
  inputTokens: number;
  /** Whole prompt including cache, comparable across providers. */
  promptTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  toolCalls: number;
  toolErrors: number;
};

export type ModelPrice = { provider: string; model: string; input: number; output: number; cacheRead: number; cacheCreation: number };
export type MeasuredModelStats = {
  provider: string; model: string; harness: string; isSubagent: boolean;
  billedTurns: number; billedUsd: number;
  /** Cost of priced turns at API rates: your price, else the catalog list price. */
  apiCostUsd: number; pricedTurns: number; priceSource: "user" | "catalog" | null;
  turns: number; usageTurns: number; errors: number; interrupted: number; rewrites: number;
  medianDurationMs: number | null; medianFirstTokenMs: number | null;
  medianTokensPerSecond: number | null; speedSamples: number;
  inputTokens: number; promptTokens: number; outputTokens: number; reasoningTokens: number;
  cacheReadTokens: number; cacheCreationTokens: number; toolCalls: number; toolErrors: number;
};

export type ModelStatsReport = {
  measured: MeasuredModelStats[];
  prices: ModelPrice[];
  rows: ModelStatsRow[];
  totalResponses: number;
  minReliable: number;
  sinceMs: number | null;
  /** Exclusive end of an explicit calendar range; null for rolling/all-time filters. */
  untilMs?: number | null;
  /** Verified turns of the period by grade. */
  grades?: GradeCounts;
};

export type ModelUsageBucket = {
  startAtMs: number; endAtMs: number; turns: number; usageTurns: number;
  billedTurns: number; billedUsd: number;
  knownUsageTurns: number; unknownUsageTurns: number; priceCoverageTurns: number;
  inputTokens: number; promptTokens: number; outputTokens: number; reasoningTokens: number;
  cacheReadTokens: number; cacheCreationTokens: number; estimatedCost: number | null;
};

export type ModelUsageSeriesInput = {
  buckets: { startAtMs: number; endAtMs: number }[];
  harness?: "classic" | "rlm" | null;
};

export type QuotaWindow = { id: string; usedPercent: number; windowMinutes: number | null; resetsAtMs: number | null };
export type SubscriptionQuota = { provider: string; plan: string | null; windows: QuotaWindow[]; fetchedAtMs: number };
export type QuotaResult = { provider: "anthropic" | "openai"; quota: SubscriptionQuota | null; error: string | null };

export type BenchHarness = "classic" | "rlm";
/** RLM compaction profile of a bench run: "standard" is today's behaviour; the early ones compact at 30k tokens. */
export type BenchEngine = "standard" | "earlyKeepReasoning" | "earlyDropReasoning";
export type BenchVerdict = "better" | "worse" | "noConclusion" | "noCompaction" | "incomplete";
export type BenchComparison = { verdict: BenchVerdict; firstCompactions: number | null; secondCompactions: number | null };
export type BenchTaskOutcome = { taskId: string; passed: boolean; compactions: number | null; toolRounds: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreationTokens: number; promptTokens: number; usage: "unknown" | "partial" | "complete"; durationMs: number; error: string | null };
export type BenchRunReport = {
  provider: string; model: string; harness: BenchHarness; engine: BenchEngine; tags: string[]; startedAtMs: number;
  outcomes: BenchTaskOutcome[]; stopped: boolean;
  /** Upper bound at API list price (no cache split in the agent bench). */
  apiCostUsd: number | null;
};
export type BenchRunProgress = { harness: BenchHarness; label: string; completed: number; total: number; outcome: BenchTaskOutcome };

export type StartBenchmarkInput = { providerId: string; modelId: string; budgetUsd: number; maxOutputTokens: number; repetitions: number; confirmed: boolean };
export type BenchmarkRun = { runId: string; provider: string; model: string; suiteVersion: string; startedAtMs: number; finishedAtMs: number | null; status: string; completedCases: number; totalCases: number; inputTokens: number; outputTokens: number; estimatedCost: number; medianTtftMs: number | null; medianOutputTokensPerSecond: number | null; verifiedChecks: number; error: string | null; billedCostUsd?: number; billedCases?: number; cases?: BenchmarkCaseResult[] };
export type BenchmarkCaseResult = { caseId: string; category: string; repetition: number; passed: boolean; outputTokens: number; latencyMs: number; ttftMs: number | null };

export type ModelStatsFilter = {
  /** null = all history. */
  periodDays: number | null;
  /** UTC epoch milliseconds, inclusive start / exclusive end. Supply both; overrides periodDays. */
  startAtMs?: number | null;
  endAtMs?: number | null;
  /** null = both harnesses. */
  harness: "classic" | "rlm" | null;
};

export const api = {
  getModelUsageSeries(input: ModelUsageSeriesInput) {
    return invoke<ModelUsageBucket[]>("get_model_usage_series", { input });
  },
  startBenchRun(input: { providerId: string; modelId: string; tags: string[]; repetitions: number; harness: BenchHarness; engine?: BenchEngine }) {
    return invoke<BenchRunReport>("start_bench_run", { input });
  },
  compareBenchRuns(first: BenchRunReport, second: BenchRunReport) { return invoke<BenchComparison>("compare_bench_runs", { first, second }); },
  getCompactionReasoning() { return invoke<ReasoningSetting>("get_compaction_reasoning"); },
  setCompactionReasoning(choice: ReasoningSetting) { return invoke<void>("set_compaction_reasoning", { choice }); },
  countBenchTasks(tags: string[]) { return invoke<number>("count_bench_tasks", { tags }); },
  getBenchRuns() { return invoke<BenchRunReport[]>("get_bench_runs"); },
  getSubscriptionQuotas() { return invoke<QuotaResult[]>("get_subscription_quotas"); },
  getActiveBenchmarkRuns() { return invoke<BenchmarkRun[]>("get_active_benchmark_runs"); },
  startActiveBenchmark(input: StartBenchmarkInput) { return invoke<string>("start_active_benchmark", { input }); },
  stopActiveBenchmark(runId: string) { return invoke<void>("stop_active_benchmark", { runId }); },
  listVerifiedTurns(conversationId: string) {
    return invoke<(string | null)[]>("list_verified_turns", { conversationId });
  },
  clearModelStats() { return invoke<void>("clear_model_stats"); },
  saveModelPrices(prices: ModelPrice[]) { return invoke<void>("save_model_prices", { prices }); },
  getModelStats(filter: ModelStatsFilter) {
    return invoke<ModelStatsReport>("get_model_stats", { input: filter });
  },
  exportModelStatsCsv(filter: ModelStatsFilter, path: string) {
    return invoke<void>("export_model_stats_csv", { input: { ...filter, path } });
  },
  getVerifyCommand(workspacePath: string) {
    return invoke<string>("get_verify_command", { workspacePath });
  },
  setVerifyCommand(workspacePath: string, command: string) {
    return invoke<void>("set_verify_command", { workspacePath, command });
  },
  getSandboxEnabled() {
    return invoke<boolean>("get_sandbox_enabled");
  },
  setSandboxEnabled(enabled: boolean) {
    return invoke<void>("set_sandbox_enabled", { enabled });
  },
  getLearningEnabled() {
    return invoke<boolean>("get_learning_enabled");
  },
  setLearningEnabled(enabled: boolean) {
    return invoke<void>("set_learning_enabled", { enabled });
  },
  getConversationLearning(conversationId: string) {
    return invoke<boolean>("get_conversation_learning", { conversationId });
  },
  setConversationLearning(conversationId: string, enabled: boolean) {
    return invoke<void>("set_conversation_learning", { conversationId, enabled });
  },
  listLessons(status?: string) {
    return invoke<Lesson[]>("list_lessons", { status });
  },
  updateLesson(id: string, title: string, content: string) {
    return invoke<void>("update_lesson", { id, title, content });
  },
  deleteLesson(id: string) {
    return invoke<void>("delete_lesson", { id });
  },
  clearLessons() {
    return invoke<void>("clear_lessons");
  },
  addLesson(title: string, content: string, evidence: string) {
    return invoke<Lesson>("add_lesson", { title, content, evidence });
  },
  importSeedLessons() {
    return invoke<number>("import_seed_lessons");
  },
  importPrimeMemory(title: string, content: string) {
    return invoke<Lesson>("import_prime_memory", { title, content });
  },
  /** Tests a SQL lesson with the chosen engine, not the user's native Prime memories. */
  validateLesson(lessonId: string, providerId: string, modelId: string, harness: BenchHarness) {
    return invoke<Lesson>("validate_lesson", { lessonId, providerId, modelId, harness });
  },
  stopBenchRun() {
    return invoke<void>("stop_bench_run");
  },
  listRlmMemories() {
    return invoke<RlmMemoryEntry[]>("list_rlm_memories");
  },
  editRlmMemory(entry: Pick<RlmMemoryEntry, "scope" | "kind" | "id" | "title" | "content">) {
    return invoke<void>("edit_rlm_memory", { input: entry });
  },
  deleteRlmMemory(entry: Pick<RlmMemoryEntry, "scope" | "kind" | "id">) {
    return invoke<void>("delete_rlm_memory", { input: entry });
  },
  getPythonRuntimeStatus() {
    return invoke<PythonRuntimeStatus>("get_python_runtime_status");
  },
  restartPythonRuntime() {
    return invoke<void>("restart_python_runtime");
  },
  openWorkspace(workspacePath: string) {
    return invoke<WorkspaceBootstrap>("open_workspace", {
      input: { workspacePath },
    });
  },
  gitSnapshot(workspacePath: string) {
    return invoke<GitRepositorySnapshot>("git_repository_snapshot_command", {
      input: { workspacePath },
    });
  },
  gitInit(workspacePath: string) {
    return invoke<GitRepositorySnapshot>("git_init_command", {
      input: { workspacePath },
    });
  },
  gitCreateWorktree(
    workspacePath: string,
    branchName: string,
    baseBranch: string | null,
    pushImmediately: boolean,
  ) {
    return invoke<GitCreateWorktreeOutput>("git_create_worktree_command", {
      input: { workspacePath, branchName, baseBranch, pushImmediately },
    });
  },
  gitRemoveWorktree(workspacePath: string, targetPath: string, force: boolean) {
    return invoke<GitOperationResult>("git_remove_worktree_command", {
      input: { workspacePath, targetPath, force },
    });
  },
  gitCreateBranch(
    workspacePath: string,
    branchName: string,
    baseBranch: string | null,
  ) {
    return invoke<GitOperationResult>("git_create_branch_command", {
      input: { workspacePath, branchName, baseBranch },
    });
  },
  gitDeleteBranch(
    workspacePath: string,
    branchName: string,
    force: boolean,
    deleteRemote: boolean,
  ) {
    return invoke<GitOperationResult>("git_delete_branch_command", {
      input: { workspacePath, branchName, force, deleteRemote },
    });
  },
  gitRenameBranch(
    workspacePath: string,
    oldName: string,
    newName: string,
    syncRemote: boolean,
  ) {
    return invoke<GitOperationResult>("git_rename_branch_command", {
      input: { workspacePath, oldName, newName, syncRemote },
    });
  },
  gitCommit(workspacePath: string, message: string, paths: string[]) {
    return invoke<GitOperationResult>("git_commit_command", {
      input: { workspacePath, message, paths },
    });
  },
  gitFileDiff(workspacePath: string, path: string, oldPath: string | null) {
    return invoke<GitFileDiff>("git_file_diff_command", {
      input: { workspacePath, path, oldPath },
    });
  },
  gitPush(workspacePath: string) {
    return invoke<GitOperationResult>("git_push_command", {
      input: { workspacePath },
    });
  },
  gitPull(workspacePath: string) {
    return invoke<GitOperationResult>("git_pull_command", {
      input: { workspacePath },
    });
  },
  gitCreatePullRequest(
    workspacePath: string,
    title: string,
    body: string,
    targetBranch: string,
  ) {
    return invoke<GitPullRequestOutput>("git_create_pull_request_command", {
      input: { workspacePath, title, body, targetBranch },
    });
  },
  openNewWindow() {
    return invoke<void>("open_new_window");
  },
  resetWindowTitle() {
    return invoke<void>("reset_window_title");
  },
  watchWorkspace(workspacePath: string) {
    return invoke<void>("watch_workspace_command", {
      input: { workspacePath },
    });
  },
  unwatchWorkspace(workspacePath: string) {
    return invoke<boolean>("unwatch_workspace_command", {
      input: { workspacePath },
    });
  },
  listEntries(workspacePath: string, relativePath?: string) {
    return invoke<WorkspaceEntry[]>("list_workspace_entries_command", {
      input: { workspacePath, relativePath },
    });
  },
  listAllFiles(workspacePath: string) {
    return invoke<WorkspaceEntry[]>("list_workspace_files_command", {
      input: { workspacePath },
    });
  },
  searchWorkspace(workspacePath: string, query: string) {
    return invoke<WorkspaceSearchResult>("search_workspace_files_command", {
      input: { workspacePath, query },
    });
  },
  readFile(workspacePath: string, relativePath: string) {
    return invoke<FileDocument>("read_workspace_file_command", {
      input: { workspacePath, relativePath },
    });
  },
  writeFile(workspacePath: string, relativePath: string, content: string) {
    return invoke<FileDocument>("write_workspace_file_command", {
      input: { workspacePath, relativePath, content },
    });
  },
  createFile(workspacePath: string, targetRelativePath: string | null, name: string) {
    return invoke<WorkspaceEntry>("create_workspace_file_command", {
      input: { workspacePath, targetRelativePath, name },
    });
  },
  createDirectory(
    workspacePath: string,
    targetRelativePath: string | null,
    name: string,
  ) {
    return invoke<WorkspaceEntry>("create_workspace_directory_command", {
      input: { workspacePath, targetRelativePath, name },
    });
  },
  renameEntry(workspacePath: string, relativePath: string, newName: string) {
    return invoke<WorkspaceEntry>("rename_workspace_entry_command", {
      input: { workspacePath, relativePath, newName },
    });
  },
  deleteEntry(workspacePath: string, relativePath: string) {
    return invoke<void>("delete_workspace_entry_command", {
      input: { workspacePath, relativePath },
    });
  },
  trashEntry(workspacePath: string, relativePath: string) {
    return invoke<WorkspaceDeletedEntry>("trash_workspace_entry_command", {
      input: { workspacePath, relativePath },
    });
  },
  restoreDeletedEntries(
    workspacePath: string,
    entries: WorkspaceDeletedEntry[],
  ) {
    return invoke<WorkspaceEntry[]>("restore_workspace_deleted_entries_command", {
      input: { workspacePath, entries },
    });
  },
  revealEntry(workspacePath: string, relativePath: string) {
    return invoke<void>("reveal_workspace_entry_command", {
      input: { workspacePath, relativePath },
    });
  },
  revealAbsolutePath(path: string) {
    return invoke<void>("reveal_absolute_path_command", {
      input: { path },
    });
  },
  resolveTerminalPath(workspacePath: string, rawPath: string) {
    return invoke<TerminalPathResolution>("resolve_terminal_path_command", {
      input: { workspacePath, rawPath },
    });
  },
  readExternalFile(path: string) {
    return invoke<FileDocument>("read_external_file_command", {
      input: { path },
    });
  },
  listSkillRepositories(workspacePath: string) {
    return invoke<SkillRepository[]>("list_skill_repositories_command", { input: { workspacePath } });
  },
  addSkillRepository(url: string) {
    return invoke<SkillRepository>("add_skill_repository_command", { input: { url } });
  },
  updateSkillRepository(id: string) {
    return invoke<SkillRepositoryUpdateReport>("update_skill_repository_command", { input: { id } });
  },
  updateAllSkillRepositories() {
    return invoke<SkillRepositoryUpdateAllReport>("update_all_skill_repositories_command");
  },
  setSkillRepositoryAutoUpdate(id: string, autoUpdate: boolean) {
    return invoke<void>("set_skill_repository_auto_update_command", { input: { id, autoUpdate } });
  },
  checkSkillRepositoryUpstream(id: string) {
    return invoke<SkillRepositoryUpstreamStatus>("check_skill_repository_upstream_command", { input: { id } });
  },
  setSkillRepositoryEnabled(id: string, enabled: boolean) {
    return invoke<void>("set_skill_repository_enabled_command", { input: { id, enabled } });
  },
  acceptSkillRepositoryUpdate(id: string) {
    return invoke<SkillRepository>("accept_skill_repository_update_command", { input: { id } });
  },
  discardSkillRepositoryUpdate(id: string) {
    return invoke<SkillRepository>("discard_skill_repository_update_command", { input: { id } });
  },
  removeSkillRepository(id: string) {
    return invoke<void>("remove_skill_repository_command", { input: { id } });
  },
  deleteSkill(workspacePath: string, path: string) {
    return invoke<void>("delete_skill_command", {
      input: { workspacePath, path },
    });
  },
  createSkill(
    workspacePath: string,
    name: string,
    content: string,
    scope: "global" | "workspace" = "global",
  ) {
    return invoke<{ absolutePath: string }>("create_skill_command", {
      input: { workspacePath, name, content, scope },
    });
  },
  updateSkill(workspacePath: string, path: string, content: string) {
    return invoke<void>("update_skill_command", {
      input: { workspacePath, path, content },
    });
  },
  openExternalUrl(url: string) {
    return invoke<void>("open_external_url_command", {
      input: { url },
    });
  },
  openPathWithDefaultApp(path: string) {
    return invoke<void>("open_path_with_default_app_command", {
      input: { path },
    });
  },
  copyFileToPath(sourcePath: string, destinationPath: string) {
    return invoke<void>("copy_file_to_path_command", {
      input: { sourcePath, destinationPath },
    });
  },
  copyEntries(
    workspacePath: string,
    sources: string[],
    targetRelativePath: string | null,
    cut: boolean,
  ) {
    return invoke<WorkspaceEntry[]>("copy_workspace_entries_command", {
      input: { workspacePath, sources, targetRelativePath, cut },
    });
  },
  importPaths(
    workspacePath: string,
    sources: string[],
    targetRelativePath?: string,
  ) {
    return invoke<{ sourcePath: string; relativePath: string }[]>(
      "import_workspace_paths_command",
      { input: { workspacePath, sources, targetRelativePath } },
    );
  },
  readClipboardFilePaths() {
    return invoke<string[]>("read_clipboard_file_paths_command");
  },
  saveClipboardImage(
    workspacePath: string,
    name: string | null,
    mediaType: string,
    data: string,
  ) {
    return invoke<ClipboardImageAttachment>(
      "save_clipboard_image_attachment_command",
      {
        input: { workspacePath, name, mediaType, data },
      },
    );
  },
  listConversations(workspacePath: string) {
    return invoke<ConversationSummary[]>("list_conversations", {
      input: { workspacePath },
    });
  },
  createConversation(workspacePath: string) {
    return invoke<WorkspaceBootstrap>("create_conversation", {
      input: { workspacePath },
    });
  },
  createRlmConversation(workspacePath: string) {
    return invoke<WorkspaceBootstrap>("create_rlm_conversation", {
      input: { workspacePath },
    });
  },
  factoryStart(workspace: string, mode: FactoryMode, intent: string) {
    return invoke<FactoryRun>("factory_start", { workspace, mode, intent });
  },
  factoryApprove(runId: string) { return invoke<FactoryRun>("factory_approve", { runId }); },
  factoryAmend(runId: string, text: string) { return invoke<FactoryRun>("factory_amend", { runId, text }); },
  factoryAbort(runId: string) { return invoke<FactoryRun>("factory_abort", { runId }); },
  factoryStatus(runId: string) { return invoke<FactoryRun>("factory_status", { runId }); },
  factoryList(workspace: string) { return invoke<FactoryRun[]>("factory_list", { workspace }); },
  factoryGetSettings() { return invoke<FactorySettings>("factory_get_settings"); },
  factorySetSettings(settings: FactorySettings) { return invoke<FactorySettings>("factory_set_settings", { settings }); },
  factoryPolicy(workspace: string) { return invoke<FactoryPolicy>("factory_policy", { workspace }); },
  factoryInitPolicy(workspace: string, ecosystem: FactoryEcosystem) {
    return invoke<FactoryPolicy>("factory_init_policy", { workspace, ecosystem });
  },
  factoryApprovePolicy(workspace: string, sha256: string) {
    return invoke<FactoryPolicy>("factory_approve_policy", { workspace, sha256 });
  },
  factoryRevokePolicy(workspace: string) { return invoke<FactoryPolicy>("factory_revoke_policy", { workspace }); },
  partyGetState(workspacePath: string) {
    return invoke<PartyStateView>("party_get_state", { workspacePath });
  },
  partyCreate(workspacePath: string, slug: string, harness: PartyHarness, loginOverride?: string | null) {
    return invoke<PartyStateView>("party_create", { workspacePath, slug, harness, loginOverride: loginOverride ?? null });
  },
  partyInvite(workspacePath: string, login: string) {
    return invoke<PartyStateView>("party_invite", { workspacePath, login });
  },
  partyListInvites() {
    return invoke<PartyInvite[]>("party_list_invites");
  },
  partyRespondInvite(workspacePath: string, inviteId: string, accept: boolean, harness: PartyHarness) {
    return invoke<PartyStateView>("party_respond_invite", { workspacePath, inviteId, accept, harness });
  },
  partyLeave(workspacePath: string, login?: string | null) {
    return invoke<PartyStateView>("party_leave", { workspacePath, login: login ?? null });
  },
  partyPostMessage(
    workspacePath: string,
    kind: PartyMessageKind,
    body: string,
    claimedFiles: string[],
    origin: Extract<PartyMessageOrigin, "human" | "agent_draft_approved">,
  ) {
    return invoke<PartyStateView>("party_post_message", { workspacePath, kind, body, claimedFiles, origin });
  },
  partySetPolicy(
    workspacePath: string,
    shareContextWithAgent: boolean,
    publishMode: PartyPublishMode,
    maxAutoReplies?: number | null,
  ) {
    return invoke<PartyStateView>("party_set_policy", {
      workspacePath,
      shareContextWithAgent,
      publishMode,
      maxAutoReplies: maxAutoReplies ?? null,
    });
  },
  partyCreateWorktree(workspacePath: string) {
    return invoke<PartyStateView>("party_create_worktree", { workspacePath });
  },
  partyUpdatePresence(
    workspacePath: string,
    status: PartyPresenceStatus,
    chatVisible: boolean,
    loginOverride?: string | null,
  ) {
    return invoke<PartyStateView>("party_update_presence", {
      workspacePath,
      status,
      chatVisible,
      loginOverride: loginOverride ?? null,
    });
  },
  partyMarkSeen(
    workspacePath: string,
    messageId: string,
    chatVisible: boolean,
    readerLogin?: string | null,
  ) {
    return invoke<PartyStateView>("party_mark_seen", {
      workspacePath,
      messageId,
      chatVisible,
      readerLogin: readerLogin ?? null,
    });
  },
  partyListFriends() {
    return invoke<PartyFriend[]>("party_list_friends");
  },
  partyAddFriend(login: string) {
    return invoke<PartyFriend[]>("party_add_friend", { login });
  },
  partyAcceptFriend(friendId: string) {
    return invoke<PartyFriend[]>("party_accept_friend", { friendId });
  },
  sendRlmMessage(
    workspacePath: string,
    conversationId: string,
    text: string,
    model?: { provider: string; name: string },
    thinking?: ThinkingLevel,
    mode?: AgentMode,
    voice?: boolean,
  ) {
    return invoke<void>("send_rlm_message", {
      input: {
        workspacePath,
        conversationId,
        text,
        model: model ? { provider: model.provider, name: model.name } : null,
        thinking: thinking ?? null,
        mode: mode ?? null,
        voice,
      },
    });
  },
  stopRlmTurn(workspacePath: string, conversationId: string) {
    return invoke<void>("stop_rlm_turn", {
      input: { workspacePath, conversationId },
    });
  },
  getRlmBinding(workspacePath: string, conversationId: string) {
    return invoke<{ worktreePath: string; sessionPath: string | null } | null>(
      "get_rlm_binding",
      { input: { workspacePath, conversationId } },
    );
  },
  loadConversation(workspacePath: string, conversationId: string) {
    return invoke<SavedConversation>("load_conversation", {
      input: { workspacePath, conversationId },
    });
  },
  renameConversation(
    workspacePath: string,
    conversationId: string,
    title: string,
  ) {
    return invoke<ConversationSummary[]>("rename_conversation", {
      input: { workspacePath, conversationId, title },
    });
  },
  deleteConversation(workspacePath: string, conversationId: string) {
    return invoke<WorkspaceBootstrap>("delete_conversation", {
      input: { workspacePath, conversationId },
    });
  },
  setConversationMode(
    workspacePath: string,
    conversationId: string,
    mode: AgentMode,
  ) {
    return invoke<SavedConversation>("set_conversation_mode", {
      input: { workspacePath, conversationId, mode },
    });
  },
  setConversationModelPreference(
    workspacePath: string,
    conversationId: string,
    mode: AgentMode,
    model: ModelRef,
    thinking: ThinkingLevel,
    use1mContext?: boolean,
  ) {
    return invoke<ModeModelSettings>("set_conversation_model_preference", {
      input: {
        workspacePath,
        conversationId,
        mode,
        model,
        thinking,
        use1mContext,
      },
    });
  },
  listMcpSettings() {
    return invoke<McpSettings>("list_mcp_settings");
  },
  saveMcpSettings(settings: McpSettings) {
    return invoke<McpSettings>("save_mcp_settings", {
      input: { settings },
    });
  },
  listToolSettings(workspacePath: string) {
    return invoke<ToolSettings>("list_tool_settings", {
      input: { workspacePath },
    });
  },
  saveToolSettings(workspacePath: string, settings: ToolSettings) {
    return invoke<ToolSettings>("save_tool_settings", {
      input: { workspacePath, settings },
    });
  },
  listDatabaseSettings() {
    return invoke<DatabaseSettings>("list_database_settings");
  },
  saveDatabaseSettings(settings: DatabaseSettings) {
    return invoke<DatabaseSettings>("save_database_settings", {
      input: { settings },
    });
  },
  testDatabaseConnection(source: DatabaseSourceConfig) {
    return invoke<DatabaseConnectionTestResult>("test_database_connection", {
      input: { source },
    });
  },
  listDatabaseSourceActivity(sourceId: string, limit?: number) {
    return invoke<DatabaseActivityEntry[]>("list_database_source_activity", {
      input: { sourceId, limit },
    });
  },
  clearDatabaseSourceActivity(sourceId: string) {
    return invoke<DatabaseActivityEntry[]>("clear_database_source_activity", {
      input: { sourceId },
    });
  },
  prodProviders() {
    return invoke<ProdProviderDefinition[]>("prod_providers");
  },
  prodGetSettings() {
    return invoke<ProdSettings>("prod_get_settings");
  },
  accountStatus() {
    return invoke<AccountStatus>("account_status");
  },
  accountSignIn() {
    return invoke<AccountStatus>("account_sign_in");
  },
  accountSignOut() {
    return invoke<AccountStatus>("account_sign_out");
  },
  ticketLogsPreview() {
    return invoke<string>("ticket_logs_preview");
  },
  ticketCreate(input: TicketInput) {
    return invoke<TicketPublic>("ticket_create", { input });
  },
  ticketsMine() {
    return invoke<TicketPublic[]>("tickets_mine");
  },
  ticketMessages(id: string) {
    return invoke<TicketMessage[]>("ticket_messages", { id });
  },
  ticketReply(id: string, text: string) {
    return invoke<void>("ticket_reply", { input: { id, text } });
  },
  adminTicketsList(status?: TicketStatus) {
    return invoke<TicketAdminSummary[]>("admin_tickets_list", { status });
  },
  adminTicketGet(id: string) {
    return invoke<TicketAdminDetail>("admin_ticket_get", { id });
  },
  adminTicketUpdate(input: { id: string; status?: TicketStatus; fixedInVersion?: string; messagingEnabled?: boolean }) {
    return invoke<TicketAdminSummary>("admin_ticket_update", { input });
  },
  adminTicketReply(id: string, text: string) {
    return invoke<void>("admin_ticket_reply", { input: { id, text } });
  },
  adminTicketFix(id: string, conversationId: string) {
    return invoke<TicketFix>("admin_ticket_fix", { input: { id, conversationId } });
  },
  adminTicketsSnapshot() {
    return invoke<TicketSnapshot>("admin_tickets_snapshot");
  },
  ticketBranchStatus(workspacePath: string, branch: string) {
    return invoke<TicketBranchStatus>("ticket_branch_status", { input: { workspacePath, branch } });
  },
  ticketBranchDiff(workspacePath: string, branch: string) {
    return invoke<TicketBranchDiff>("ticket_branch_diff", { input: { workspacePath, branch } });
  },
  ticketBranchMerge(workspacePath: string, branch: string) {
    return invoke<TicketBranchStatus>("ticket_branch_merge", { input: { workspacePath, branch } });
  },

  prodSaveToken(providerId: string, token: string) {
    return invoke<ProdProviderRuntimeStatus>("prod_save_token", {
      input: { providerId, token },
    });
  },
  prodClearToken(providerId: string) {
    return invoke<ProdProviderRuntimeStatus>("prod_clear_token", {
      input: { providerId },
    });
  },
  prodRefreshStatus(providerId?: string | null) {
    return invoke<ProdSettings>("prod_refresh_status", {
      input: { providerId: providerId ?? null },
    });
  },
  prodConnect(providerId: string, token?: string | null) {
    return invoke<ProdProviderRuntimeStatus>("prod_connect", {
      input: { providerId, token: token ?? null },
    });
  },
  prodDisconnect(providerId: string) {
    return invoke<ProdProviderRuntimeStatus>("prod_disconnect", {
      input: { providerId },
    });
  },
  prodInstallCli(providerId: string) {
    return invoke<ProdProviderRuntimeStatus>("prod_install_cli", {
      input: { providerId },
    });
  },
  listSubAgentSettings() {
    return invoke<SubAgentSettings>("list_sub_agent_settings");
  },
  saveSubAgentSettings(settings: SubAgentSettings) {
    return invoke<SubAgentSettings>("save_sub_agent_settings", {
      input: { settings },
    });
  },

  listConfiguredModelProviders() {
    return invoke<string[]>("list_configured_model_providers");
  },
  getOpenAiProviderStatus() {
    return invoke<OpenAiProviderStatus>("get_openai_provider_status");
  },
  startOpenAiOAuthLogin() {
    return invoke<StartOpenAiLoginOutput>("start_openai_oauth_login");
  },
  cancelOpenAiOAuthLogin() {
    return invoke<OpenAiProviderStatus>("cancel_openai_oauth_login");
  },
  disconnectOpenAiProvider() {
    return invoke<OpenAiProviderStatus>("disconnect_openai_provider");
  },
  getAnthropicProviderStatus() {
    return invoke<AnthropicProviderStatus>("get_anthropic_provider_status");
  },
  startAnthropicOAuthLogin() {
    return invoke<StartAnthropicLoginOutput>("start_anthropic_oauth_login");
  },
  cancelAnthropicOAuthLogin() {
    return invoke<AnthropicProviderStatus>("cancel_anthropic_oauth_login");
  },
  disconnectAnthropicProvider() {
    return invoke<AnthropicProviderStatus>("disconnect_anthropic_provider");
  },
  getGoogleProviderStatus() {
    return invoke<GoogleProviderStatus>("get_google_provider_status");
  },
  startGoogleOAuthLogin() {
    return invoke<StartGoogleLoginOutput>("start_google_oauth_login");
  },
  cancelGoogleOAuthLogin() {
    return invoke<GoogleProviderStatus>("cancel_google_oauth_login");
  },
  disconnectGoogleProvider() {
    return invoke<GoogleProviderStatus>("disconnect_google_provider");
  },
  getGeminiApiProviderStatus() {
    return invoke<GeminiApiProviderStatus>("get_gemini_api_provider_status");
  },
  validateGeminiApiKey(apiKey: string) {
    return invoke<GeminiApiProviderStatus>("validate_gemini_api_key", { input: { apiKey } });
  },
  disconnectGeminiApiProvider() {
    return invoke<GeminiApiProviderStatus>("disconnect_gemini_api_provider");
  },
  getXAiProviderStatus() {
    return invoke<XAiProviderStatus>("get_xai_provider_status");
  },
  startXAiOAuthLogin() {
    return invoke<StartXAiLoginOutput>("start_xai_oauth_login");
  },
  cancelXAiOAuthLogin() {
    return invoke<XAiProviderStatus>("cancel_xai_oauth_login");
  },
  disconnectXAiProvider() {
    return invoke<XAiProviderStatus>("disconnect_xai_provider");
  },
  getKimiProviderStatus() {
    return invoke<KimiProviderStatus>("get_kimi_provider_status");
  },
  startKimiOAuthLogin() {
    return invoke<StartKimiLoginOutput>("start_kimi_oauth_login");
  },
  cancelKimiOAuthLogin() {
    return invoke<KimiProviderStatus>("cancel_kimi_oauth_login");
  },
  disconnectKimiProvider() {
    return invoke<KimiProviderStatus>("disconnect_kimi_provider");
  },
  getMistralProviderStatus() {
    return invoke<MistralProviderStatus>("get_mistral_provider_status");
  },
  startMistralOAuthLogin() {
    return invoke<StartMistralLoginOutput>("start_mistral_oauth_login");
  },
  cancelMistralOAuthLogin() {
    return invoke<MistralProviderStatus>("cancel_mistral_oauth_login");
  },
  validateMistralApiKey(apiKey: string) {
    return invoke<MistralProviderStatus>("validate_mistral_api_key", {
      input: { apiKey },
    });
  },
  disconnectMistralProvider() {
    return invoke<MistralProviderStatus>("disconnect_mistral_provider");
  },
  listModelCatalog() {
    return invoke<{ format: number; models: CatalogModel[] }>("list_model_catalog");
  },
  listMistralModels() {
    return invoke<MistralModel[]>("list_mistral_models");
  },
  refreshMistralModels() {
    return invoke<MistralModel[]>("refresh_mistral_models");
  },
  getOpenRouterProviderStatus() {
    return invoke<OpenRouterProviderStatus>("get_openrouter_provider_status");
  },
  validateOpenRouterApiKey(apiKey: string) {
    return invoke<OpenRouterProviderStatus>("validate_openrouter_api_key", {
      input: { apiKey },
    });
  },
  disconnectOpenRouterProvider() {
    return invoke<OpenRouterProviderStatus>("disconnect_openrouter_provider");
  },
  listOpenRouterModels() {
    return invoke<OpenRouterModel[]>("list_openrouter_models");
  },
  searchOpenRouterModels(query: string) {
    return invoke<OpenRouterModelSearchResult[]>("search_openrouter_models", {
      input: { query },
    });
  },
  addOpenRouterModel(model: OpenRouterModelSearchResult) {
    return invoke<OpenRouterModel[]>("add_openrouter_model", {
      input: { model },
    });
  },
  removeOpenRouterModel(id: string) {
    return invoke<OpenRouterModel[]>("remove_openrouter_model", {
      input: { id },
    });
  },
  probeMcpTools() {
    return invoke<McpServerProbe[]>("probe_mcp_tools");
  },
  getMcpOAuthStatus(serverId: string) {
    return invoke<McpOAuthStatus>("get_mcp_oauth_status", {
      input: { serverId },
    });
  },
  startMcpOAuthLogin(serverId: string) {
    return invoke<StartMcpOAuthLoginOutput>("start_mcp_oauth_login_command", {
      input: { serverId },
    });
  },
  cancelMcpOAuthLogin(serverId: string) {
    return invoke<McpOAuthStatus>("cancel_mcp_oauth_login", {
      input: { serverId },
    });
  },
  disconnectMcpOAuth(serverId: string) {
    return invoke<McpOAuthStatus>("disconnect_mcp_oauth", {
      input: { serverId },
    });
  },
  listInstalledSkills(workspacePath: string) {
    return invoke<InstalledSkill[]>("list_installed_skills_command", {
      input: { workspacePath },
    });
  },
  saveSkillSettings(workspacePath: string, settings: SkillSettings) {
    return invoke<InstalledSkill[]>("save_skill_settings", {
      input: { workspacePath, settings },
    });
  },
  checkRewriteWorkspaceRestore(
    workspacePath: string,
    conversationId: string,
    historyIndex: number,
  ) {
    return invoke<RewriteWorkspaceRestoreCheck>("check_rewrite_workspace_restore", {
      input: { workspacePath, conversationId, historyIndex },
    });
  },
  sendMessage(
    workspacePath: string,
    conversationId: string,
    text: string,
    attachments: AttachmentInput[],
    model: ModelRef,
    thinking: ThinkingLevel,
    mode: AgentMode,
    serviceTier?: ServiceTier | null,
    rewriteFromHistoryIndex?: number,
    planControl?: PlanControl,
    messageVisibility?: MessageVisibility,
    revertWorkspaceChanges?: boolean,
    use1mContext?: boolean,
    voice?: boolean,
  ) {
    return invoke<void>("send_message", {
      input: {
        workspacePath,
        conversationId,
        text,
        attachments,
        model,
        thinking,
        use1mContext,
        mode,
        serviceTier,
        rewriteFromHistoryIndex,
        planControl,
        messageVisibility,
        revertWorkspaceChanges,
        voice,
        // Lot C5: only a new Goal carries its verification command.
        verifyCommand:
          mode === "goal" && messageVisibility !== "systemReminder"
            ? goalVerifyCommands.get(conversationId)?.trim() || undefined
            : undefined,
      },
    });
  },
  compactConversation(
    workspacePath: string,
    conversationId: string,
    model: ModelRef,
    thinking: ThinkingLevel,
    serviceTier?: ServiceTier | null,
    instruction?: string,
    use1mContext?: boolean,
  ) {
    return invoke<void>("compact_conversation", {
      input: {
        workspacePath,
        conversationId,
        model,
        thinking,
        serviceTier,
        use1mContext,
        instruction,
      },
    });
  },
  listActiveTurns() {
    return invoke<ActiveTurnSummary[]>("list_active_turns");
  },
  replayActiveTurnEvents(
    workspacePath: string,
    conversationId: string,
    afterSequence?: number,
  ) {
    return invoke<ActiveTurnReplay>("replay_active_turn_events", {
      input: { workspacePath, conversationId, afterSequence },
    });
  },
  estimateContext(
    workspacePath: string,
    conversationId: string,
    text: string,
    attachments: AttachmentInput[],
    model: ModelRef,
    thinking: ThinkingLevel,
    mode: AgentMode,
    rewriteFromHistoryIndex?: number,
    use1mContext?: boolean,
  ) {
    return invoke<ContextEstimate>("estimate_context", {
      input: {
        workspacePath,
        conversationId,
        text,
        attachments,
        model,
        thinking,
        use1mContext,
        mode,
        rewriteFromHistoryIndex,
      },
    });
  },
  estimateSubAgentContext(
    workspacePath: string,
    agentId: string,
    agentName: string | undefined,
    history: ChatMessage[],
    model: ModelRef,
    mode: AgentMode,
  ) {
    return invoke<ContextEstimate>("estimate_sub_agent_context", {
      input: {
        workspacePath,
        agentId,
        agentName,
        history,
        model,
        mode,
      },
    });
  },
  cancelTurn(workspacePath: string, conversationId: string) {
    return invoke<boolean>("cancel_turn", {
      input: { workspacePath, conversationId },
    });
  },
  answerQuestion(
    workspacePath: string,
    conversationId: string,
    toolCallId: string,
    answers: QuestionAnswer[],
    stopQuestions = false,
  ) {
    return invoke<boolean>("answer_question", {
      input: {
        workspacePath,
        conversationId,
        toolCallId,
        answers,
        stopQuestions,
      },
    });
  },
  rejectQuestion(
    workspacePath: string,
    conversationId: string,
    toolCallId: string,
  ) {
    return invoke<boolean>("reject_question", {
      input: { workspacePath, conversationId, toolCallId },
    });
  },
  stopAgentSwarm(
    workspacePath: string,
    conversationId: string,
    teamName?: string,
  ) {
    return invoke<string>("stop_agent_swarm_command", {
      input: { workspacePath, conversationId, teamName },
    });
  },
  runTerminalCommand(workspacePath: string, command: string) {
    return invoke<TerminalCommandResult>("run_terminal_command", {
      input: { workspacePath, command },
    });
  },
  spawnTerminal(
    workspacePath: string,
    sessionId: string,
    token: string,
    cols: number,
    rows: number,
    pixelWidth?: number,
    pixelHeight?: number,
  ) {
    return invoke<TerminalSpawnResult>("spawn_terminal", {
      input: {
        workspacePath,
        sessionId,
        token,
        cols,
        rows,
        pixelWidth,
        pixelHeight,
      },
    });
  },
  writeTerminal(sessionId: string, token: string, data: string) {
    return invoke<void>("write_terminal", {
      input: { sessionId, token, data },
    });
  },
  resizeTerminal(
    sessionId: string,
    token: string,
    cols: number,
    rows: number,
    pixelWidth?: number,
    pixelHeight?: number,
  ) {
    return invoke<void>("resize_terminal", {
      input: { sessionId, token, cols, rows, pixelWidth, pixelHeight },
    });
  },
  killTerminal(sessionId: string, token: string) {
    return invoke<boolean>("kill_terminal", {
      input: { sessionId, token },
    });
  },
  // ── Auto-updater ──────────────────────────────────────────────────────
  // Round-trips to the `tauri-plugin-updater` integration. Progress events
  // (`updater://progress`, `updater://finished`) are consumed by the
  // <UpdateBadge /> component via `@tauri-apps/api/event::listen`.
  checkForUpdate() {
    return invoke<UpdateInfo>("updater_check");
  },
  installUpdate() {
    return invoke<void>("updater_download_and_install");
  },
  restartForUpdate() {
    return invoke<void>("updater_restart");
  },
  currentAppVersion() {
    return invoke<string>("updater_current_version");
  },
  remoteGetStatus() {
    return invoke<RemoteStatus>("remote_get_status");
  },
  remoteSetEnabled(enabled: boolean) {
    return invoke<RemoteStatus>("remote_set_enabled", {
      input: { enabled },
    });
  },
  remoteStartPairing() {
    return invoke<RemoteStatus>("remote_start_pairing");
  },
  remoteStopPairing() {
    return invoke<RemoteStatus>("remote_stop_pairing");
  },
  remoteResolvePairing(phoneConnId: string, approve: boolean) {
    return invoke<RemoteStatus>("remote_resolve_pairing", {
      input: { phoneConnId, approve },
    });
  },
  remoteRevokeDevice(deviceId: string) {
    return invoke<RemoteStatus>("remote_revoke_device", {
      input: { deviceId },
    });
  },
  dictationModels() {
    return invoke<{ id: string; installed: boolean; downloading: boolean; sizeBytes: number }[]>("dictation_models");
  },
  dictationDownloadModel(model: string) {
    return invoke<void>("dictation_download_model", { model });
  },
  dictationDeleteModel(model: string) {
    return invoke<void>("dictation_delete_model", { model });
  },
  /** Mono 16 kHz PCM, sent as raw bytes (Tauri passes typed arrays without JSON). */
  transcribeAudio(samples: Float32Array, model: string, partial: boolean, vocabulary?: string) {
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    const hint = vocabulary?.trim();
    const headers: Record<string, string> = { "x-whisper-model": model };
    if (partial) headers["x-whisper-partial"] = "1";
    if (hint) headers["x-whisper-prompt"] = encodeURIComponent(hint);
    return invoke<{ text: string; skipped: boolean }>("transcribe_audio", bytes, { headers });
  },
  /** One phrase corrected by Gemini; `hint` is the on-device text. The key stays in Rust. */
  geminiTranscribe(samples: Float32Array, model: string, hint: string) {
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    return invoke<{ text: string }>("gemini_transcribe_audio", bytes, {
      headers: { "x-whisper-model": model, "x-whisper-prompt": encodeURIComponent(hint) },
    });
  },
  /** The OS language as a BCP 47 tag ("fr-FR"), not the app bundle's. */
  systemLanguage() {
    return invoke<string | null>("system_language");
  },
  setUiLanguage(language: "fr" | "en") {
    return invoke<void>("set_ui_language", { language });
  },
  /** Live recognition (macOS Speech framework); partials arrive as "speech-partial" events. */
  speechSupported() {
    return invoke<boolean>("speech_supported");
  },
  speechStart(vocabulary: string | undefined, allowServer: boolean) {
    return invoke<number>("speech_start", { vocabulary, allowServer });
  },
  speechPush(samples: Float32Array) {
    return invoke<void>("speech_push", new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
  },
  speechFinish() {
    return invoke<string>("speech_finish");
  },
  speechCancel() {
    return invoke<void>("speech_cancel");
  },
  speechOpenSettings() {
    return invoke<void>("speech_open_settings");
  },
};

/** Lot C5: verification command typed in the composer for a Goal, per conversation. */
const goalVerifyCommands = new Map<string, string>();
export function setGoalVerifyCommand(conversationId: string, command: string) {
  goalVerifyCommands.set(conversationId, command);
}
export function getGoalVerifyCommand(conversationId: string) {
  return goalVerifyCommands.get(conversationId) ?? "";
}

export interface Lesson {
  id: string;
  title: string;
  content: string;
  status: "candidate" | "validated" | "rejected";
  sourceKind: string;
  evidence: string;
  tags: string[];
  runId: string | null;
  conversationId: string | null;
  scoreWithout: number | null;
  scoreWith: number | null;
  benchRuns: number;
  createdAtMs: number;
  updatedAtMs: number;
}
