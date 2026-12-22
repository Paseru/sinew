/**
 * In-page fake of the Tauri backend for browser e2e runs. Injected before the app loads, it
 * implements `window.__TAURI_INTERNALS__` (invoke + callbacks + event plugin) with just enough
 * state to drive the RLM chat. Every invoke is recorded in `window.__mock.calls`.
 *
 * This tests the frontend contract, not Prime: the backend side is covered by the Rust tests
 * against the real `prime-agent` binary.
 */
export type MockOptions = {
  /** When true, create_rlm_conversation fails like a non-git workspace. */
  rlmCreateFails?: boolean;
  /** Seeds an existing RLM conversation with history, as after an app restart. */
  seedRlm?: boolean;
  /** Grades of the verified turns already stored for the seeded RLM chat (null = calibrating). */
  seedVerifiedTurns?: (string | null)[];
  /** Gives the classic chat a short history, so Auto Compute has something to hand over. */
  seedClassic?: boolean;
  /** Skill repositories installed at start (empty by default). */
  skillRepositories?: SeedRepository[];
  /** When true, check_skill_repository_upstream_command fails like an unreachable remote. */
  upstreamUnreachable?: boolean;
  /** Remote revisions by repository id, used by upstream checks and updates. */
  remoteRevisions?: Record<string, string>;
  /** Signed-in GitHub account at start; `admin` makes it a super admin. */
  account?: { login: string; admin?: boolean };
  /** Tickets already on the server (admin list; also "my tickets" for the signed-in account). */
  seedTickets?: boolean;
  /** When true, admin_ticket_fix fails like a worktree without a branch. */
  ticketFixFails?: boolean;
  /** Database sources stored at start (empty by default). */
  databaseSources?: SeedDatabaseSource[];
  /** When true, test_database_connection reports a failed connection. */
  databaseTestFails?: boolean;
  /** Lessons learned at start: validated cards of each rarity, one unmeasured, one candidate. */
  seedLessons?: boolean;
  /** Two finished bench runs of the reasoning comparison. */
  benchRuns?: boolean;
  /** Verdict the bench comparison returns for those two runs (default: noConclusion). */
  benchVerdict?: "better" | "worse" | "noConclusion" | "noCompaction" | "incomplete";
  /** Party state at start; inactive on "github.com/acme/app" with no invites or friends by default. */
  party?: SeedParty;
};

export type SeedParty = {
  /** Starts inside a Party named "feature" hosted by the local user. */
  active?: boolean;
  /** Fingerprint of the open repository (the workspace). */
  repoFingerprint?: string;
  localLogin?: string;
  /** Messages already in the shared chat (only used when active). */
  messages?: Array<{ id: string; senderLogin: string; kind: string; body: string; origin: string }>;
  invites?: Array<{ id: string; slug: string; fromLogin: string; repoFingerprint?: string }>;
  friends?: Array<{ id: string; login: string; status: "pending_in" | "pending_out" | "accepted"; online?: boolean }>;
};

export type SeedDatabaseSource = { id: string; name: string; connectionString: string };

export type SeedRepository = {
  id: string;
  name: string;
  url: string;
  enabled?: boolean;
  autoUpdate?: boolean;
  revision?: string;
  /** Skills as [name, description, relativePath]. */
  skills: Array<[string, string, string]>;
  /** Skill names that conflict with another source. */
  conflicts?: string[];
  warnings?: string[];
};

export function installTauriMock(options: MockOptions) {
  const WS = "/tmp/e2e-workspace";
  const model = { provider: "anthropic", name: "claude-sonnet-5" };
  const modes = { act: model, ask: model, plan: model, goal: model };
  const now = Date.now();
  const conv = (id: string, title: string, harness: "classic" | "rlm") => ({
    summary: { id, title, updatedAtMs: now, harness },
    saved: {
      id,
      workspaceId: WS,
      title,
      model,
      modeModelSettings: modes,
      systemPrompt: "",
      planWorkflow: { status: "idle" },
      goalWorkflow: { status: "idle" },
      history: [] as Array<{ role: string; parts: Array<{ type: string; text: string; meta?: Record<string, unknown> }> }>,
    },
  });
  const conversations = [conv("c-classic", "Classic chat", "classic")];
  const verifiedTurns: Record<string, (string | null)[]> = options.seedVerifiedTurns
    ? { "c-rlm-old": [...options.seedVerifiedTurns] }
    : {};
  if (options.seedClassic) {
    conversations[0].saved.history.push(
      { role: "user", parts: [{ type: "text", text: "quelle est la latence médiane ?" }] },
      { role: "assistant", parts: [{ type: "text", text: "Il faut charger runs.csv pour la calculer." }] },
    );
  }
  const bindings: Record<string, { worktreePath: string; sessionPath: string | null }> = {};
  if (options.seedRlm) {
    const seeded = conv("c-rlm-old", "Old RLM chat", "rlm");
    seeded.saved.history.push(
      { role: "user", parts: [{ type: "text", text: "question d'hier" }] },
      { role: "assistant", parts: [{ type: "text", text: "réponse persistée d'hier" }] },
      {
        role: "assistant",
        parts: [{
          type: "text",
          text: "The agent changed files in Ask mode: notes.md. Ask is an instruction, not a lock. Nothing was reverted.",
          meta: { mode_change_notice: true, ui_only: true },
        }],
      },
    );
    conversations.push(seeded);
    bindings["c-rlm-old"] = { worktreePath: "/tmp/e2e-workspace-claakecode-rlm-old", sessionPath: "/data/s.jsonl" };
  }
  const memories = [
    { id: "m-median", kind: "memory", title: "Median latency", content: "Use p50 on runs.csv, not the mean.", path: "general",
      scope: "global", scopeLabel: "Global", source: "agent", createdAt: "2026-10-03T10:00:00.000Z", updatedAt: "2026-10-03T10:00:00.000Z", version: 1 },
    { id: "m-csv", kind: "memory", title: "runs.csv encoding", content: "File is latin-1.", path: "general",
      scope: "c-rlm-old", scopeLabel: "Old RLM chat", source: "agent", createdAt: "2026-10-02T10:00:00.000Z", updatedAt: "2026-10-02T10:00:00.000Z", version: 1 },
  ];
  let account: { login: string; admin?: boolean } | null = options.account ?? null;
  const ticketBase = { kind: "bug", status: "new", fixedInVersion: null as string | null, messagingEnabled: false,
    login: "someone" as string | null, appVersion: "0.5.0", os: "macos aarch64", hasLogs: false, attachmentCount: 0, fixBranch: null };
  const tickets: any[] = options.seedTickets
    ? [
        { ...ticketBase, id: "t-old", description: "Le bouton Envoyer ne fait rien", createdAtMs: now - 5000, updatedAtMs: now - 5000 },
        { ...ticketBase, id: "t-done", description: "Crash au démarrage", status: "resolved", createdAtMs: now - 9000, updatedAtMs: now - 100, fixedInVersion: "0.5.1" },
      ]
    : [];
  // Git state of a ticket's fix branch; merging empties the commits ahead of main.
  let branchMerged = false;
  const branchStatus = (branch: string) => ({
    branch, defaultBranch: "main", exists: true, worktreePath: "/tmp/e2e-workspace-claakecode-rlm-old", merged: branchMerged,
    commits: branchMerged ? [] : [{ hash: "abc1234", subject: "fix: send button (ticket t-old)", date: "2026-12-01T10:00:00+00:00" }],
    files: branchMerged ? 0 : 1, insertions: branchMerged ? 0 : 3, deletions: 0, uncommitted: 0, mainClean: true,
  });
  // Ticket threads by id, shared by the owner and admin views.
  const ticketMessages: Record<string, any[]> = {};
  let statsCleared = false;
  let compactionReasoning = "default";
  let factoryRuns: unknown[] = [];
  let prices: any[] = [];
  let claakyOn = true;
  let stopRequested = false;

  // Database settings: in-memory state mirroring the backend store.
  let databaseSources: any[] = (options.databaseSources ?? []).map((s) => ({
    engine: "postgres", enabled: true, note: "", defaultSchema: "public", defaultRowLimit: 1000,
    defaultTimeoutMs: 30000, readOnly: false, requireConfirmationForDestructive: true,
    lastConnectionStatus: { status: "untested" }, credentialMode: "connectionString", ...s,
  }));
  let databaseActivity: any[] = [];
  const withoutStatus = (s: any) => JSON.stringify({ ...s, lastConnectionStatus: null });
  // Secrets live apart from the sources, like the private file of the backend: the UI only sees flags.
  const databaseSecrets: Record<string, Record<string, string>> = {};
  const splitDatabaseSecrets = (source: any) => {
    const stored = databaseSecrets[source.id] ?? {};
    const clear = source.clearSecrets ?? {};
    const next: Record<string, string> = {};
    const view = JSON.parse(JSON.stringify(source));
    delete view.clearSecrets;
    const fields = [
      ["password", view.fields, "password"],
      ["anonKey", view.supabaseRest, "anonKey"],
      ["serviceRoleKey", view.supabaseRest, "serviceRoleKey"],
    ] as const;
    for (const [key, holder, prop] of fields) {
      const value = holder?.[prop] || (clear[key] ? "" : stored[key]) || "";
      if (value) next[key] = value;
      if (holder) holder[prop] = "";
    }
    const url = /^(\w+:\/\/[^:@/]+:)([^@/]*)(@.*)$/.exec(view.connectionString ?? "");
    if (url) {
      const real = url[2] === "********" ? stored.connectionPassword : url[2];
      if (real) next.connectionPassword = real;
      view.connectionString = `${url[1]}********${url[3]}`;
    }
    databaseSecrets[source.id] = next;
    view.secretsSaved = {
      password: Boolean(next.password || next.connectionPassword),
      anonKey: Boolean(next.anonKey),
      serviceRoleKey: Boolean(next.serviceRoleKey),
    };
    return view;
  };
  databaseSources = databaseSources.map(splitDatabaseSecrets);

  // Skill repositories: in-memory state mirroring the backend manifest.
  type MockRepo = SeedRepository & { enabled: boolean; autoUpdate: boolean; revision: string };
  const repos: MockRepo[] = (options.skillRepositories ?? []).map((r) => ({
    enabled: true, autoUpdate: false, revision: "09c434ab73ca43761c5d8b0c5d341926c2fba710", ...r,
  }));
  const repoView = (r: MockRepo) => ({
    id: r.id, name: r.name, url: r.url, enabled: r.enabled, autoUpdate: r.autoUpdate, revision: r.revision,
    absolutePath: `/tmp/skill-repositories/${r.id}`,
    skills: r.skills.map(([name, description, relativePath]) => ({
      name, description, relativePath,
      absolutePath: `/tmp/skill-repositories/${r.id}/${relativePath}`,
      // A conflict exists only between two enabled repositories (both copies are flagged).
      conflict: r.enabled && repos.some((o) => o !== r && o.enabled && o.skills.some(([n]) => n === name)),
    })),
    warnings: r.warnings ?? [],
  });
  const findRepo = (id: string) => repos.find((r) => r.id === id);

  // Party: in-memory hub state mirroring the PartyStateView / PartyInvite / PartyFriend contract.
  const seedParty = options.party ?? {};
  const partyLocal = seedParty.localLogin ?? "octocat";
  const partyFingerprint = seedParty.repoFingerprint ?? "github.com/acme/app";
  const partyMember = (login: string, isHost: boolean) => ({
    login, branch: `party/feature/${login}`, harness: "classic", isHost, presence: "online", lastActivityMs: now,
  });
  let partyView: any = {
    active: !!seedParty.active, partyId: seedParty.active ? "p-1" : null, slug: seedParty.active ? "feature" : null,
    baseBranch: seedParty.active ? "main" : null, repoFingerprint: partyFingerprint, publishMode: "manual",
    maxAutoReplies: 3, autoRepliesUsed: 0, shareContextWithAgent: false,
    members: seedParty.active ? [partyMember(partyLocal, true)] : [],
    messages: (seedParty.messages ?? []).map((m) => ({ claimedFiles: [], createdAtMs: now, ...m })),
    connection: seedParty.active ? "connected" : "offline", keyReady: !!seedParty.active, localLogin: partyLocal,
    pendingInvites: [] as Array<{ login: string; expiresAtMs: number }>,
  };
  let partyInvites: any[] = (seedParty.invites ?? []).map((i) => ({
    partyId: `p-${i.id}`, repoFingerprint: partyFingerprint, expiresAtMs: now + 600_000, ...i,
  }));
  let partyFriends: any[] = (seedParty.friends ?? []).map((f) => ({ online: true, sameRepo: false, ...f }));

  const callbacks = new Map<number, (payload: unknown) => void>();
  const listeners = new Map<string, number[]>();
  let nextId = 1;
  const calls: Array<{ cmd: string; args: any }> = [];

  const bootstrap = (activeId: string) => ({
    workspace: { path: WS, name: "e2e-workspace" },
    conversations: conversations.map((c) => c.summary),
    activeConversation: conversations.find((c) => c.summary.id === activeId)!.saved,
    modeModelSettings: modes,
  });

  const emit = (event: string, payload: unknown) => {
    for (const id of listeners.get(event) ?? []) {
      callbacks.get(id)?.({ event, id, payload });
    }
  };

  let sequence = 0;
  const agentEvent = (conversationId: string, event: Record<string, unknown>) =>
    emit("agent-event", { workspaceId: WS, conversationId, sequence: ++sequence, event });

  const handlers: Record<string, (args: any) => unknown> = {
    system_language: () => "fr-FR",
    set_ui_language: () => null,
    check_for_update: () => ({ available: false }),
    updater_check: () => ({ available: false }),
    list_active_turns: () => [],
    list_configured_model_providers: () => ["anthropic"],
    list_installed_skills_command: () => [],
    list_skill_repositories_command: () => repos.map(repoView),
    set_skill_repository_enabled_command: ({ input }) => {
      const r = findRepo(input.id);
      if (r) r.enabled = input.enabled;
      return null;
    },
    set_skill_repository_auto_update_command: ({ input }) => {
      const r = findRepo(input.id);
      if (r) r.autoUpdate = input.autoUpdate;
      return null;
    },
    check_skill_repository_upstream_command: ({ input }) => {
      if (options.upstreamUnreachable) throw "Unable to reach the remote repository: network is unreachable";
      const r = findRepo(input.id)!;
      const remote = options.remoteRevisions?.[input.id] ?? r.revision;
      return { id: r.id, updateAvailable: remote !== r.revision, installedRevision: r.revision, remoteRevision: remote };
    },
    update_skill_repository_command: ({ input }) => {
      const r = findRepo(input.id)!;
      const previousRevision = r.revision;
      r.revision = options.remoteRevisions?.[input.id] ?? r.revision;
      return { repository: repoView(r), previousRevision, newRevision: r.revision, addedSkills: [], removedSkills: [], updated: previousRevision !== r.revision };
    },
    update_all_skill_repositories_command: () => {
      const reports: unknown[] = [];
      for (const r of repos.filter((x) => x.enabled)) {
        const remote = options.remoteRevisions?.[r.id] ?? r.revision;
        if (remote === r.revision) continue;
        const previousRevision = r.revision;
        r.revision = remote;
        reports.push({ repository: repoView(r), previousRevision, newRevision: remote, addedSkills: [], removedSkills: [], updated: true });
      }
      return { reports, errors: [] };
    },
    remove_skill_repository_command: ({ input }) => {
      const i = repos.findIndex((r) => r.id === input.id);
      if (i >= 0) repos.splice(i, 1);
      return null;
    },
    add_skill_repository_command: ({ input }) => {
      const id = `repo-${repos.length + 1}`;
      repos.push({ id, name: input.url.split("/").pop()!.replace(/\.git$/, ""), url: input.url, enabled: true, autoUpdate: false,
        revision: "09c434ab73ca43761c5d8b0c5d341926c2fba710", skills: [] });
      return repoView(repos[repos.length - 1]);
    },
    list_database_settings: () => ({ sources: databaseSources }),
    save_database_settings: ({ input }) => {
      databaseSources = input.settings.sources.map(splitDatabaseSecrets);
      const kept = new Set(databaseSources.map((s) => s.id));
      databaseActivity = databaseActivity.filter((a) => kept.has(a.sourceId));
      return { sources: databaseSources };
    },
    // Like the backend: the status is stored only when the tested draft is the stored source.
    test_database_connection: ({ input }) => {
      const ok = !options.databaseTestFails;
      const status = {
        status: ok ? "ok" : "error",
        message: ok ? "Connection successful — PostgreSQL 16.2" : "password authentication failed",
        timestampMs: Date.now(),
      };
      const stored = databaseSources.find((s) => s.id === input.source.id);
      const { clearSecrets: _clear, ...draft } = input.source;
      if (stored && withoutStatus(stored) === withoutStatus(draft)) {
        stored.lastConnectionStatus = status;
        emit("database-sources-changed", { activeCount: 1, sourceCount: databaseSources.length });
      }
      databaseActivity.push({ id: `a-${databaseActivity.length}`, sourceId: input.source.id, timestampMs: Date.now(),
        status: ok ? "success" : "error", operation: "read", queryPreview: "connection test" });
      return { ok, sourceId: input.source.id, sourceName: input.source.name, engine: input.source.engine,
        status: status.status, message: status.message, timestampMs: status.timestampMs, durationMs: 5 };
    },
    list_database_source_activity: ({ input }) =>
      databaseActivity.filter((a) => a.sourceId === input.sourceId),
    clear_database_source_activity: ({ input }) => {
      databaseActivity = databaseActivity.filter((a) => a.sourceId !== input.sourceId);
      return [];
    },
    list_mistral_models: () => [],
    list_openrouter_models: () => [],
    list_workspace_entries_command: () => [],
    watch_workspace_command: () => null,
    unwatch_workspace_command: () => null,
    open_workspace: () => bootstrap("c-classic"),
    list_conversations: () => conversations.map((c) => c.summary),
    load_conversation: ({ input }) =>
      conversations.find((c) => c.summary.id === input.conversationId)?.saved ?? null,
    create_rlm_conversation: () => {
      if (options.rlmCreateFails) {
        throw "RLM chat needs a git repository: it works in an isolated worktree";
      }
      const id = `c-rlm-${conversations.length}`;
      conversations.unshift(conv(id, "New RLM chat", "rlm"));
      bindings[id] = { worktreePath: `/tmp/e2e-workspace-claakecode-rlm-${id}`, sessionPath: null };
      return bootstrap(id);
    },
    rename_conversation: ({ input }) => {
      const c = conversations.find((x) => x.summary.id === input.conversationId);
      if (c) {
        c.summary.title = input.title;
        c.saved.title = input.title;
      }
      return conversations.map((x) => x.summary);
    },
    set_conversation_model_preference: ({ input }) => {
      const c = conversations.find((x) => x.summary.id === input.conversationId);
      if (c) c.saved.modeModelSettings = { ...c.saved.modeModelSettings, [input.mode]: input.model };
      return c?.saved.modeModelSettings ?? modes;
    },
    delete_conversation: ({ input }) => {
      const i = conversations.findIndex((x) => x.summary.id === input.conversationId);
      if (i >= 0) conversations.splice(i, 1);
      return bootstrap("c-classic");
    },
    get_rlm_binding: ({ input }) => bindings[input.conversationId] ?? null,
    get_conversation_learning: () => true,
    send_rlm_message: async ({ input }) => {
      const c = conversations.find((x) => x.summary.id === input.conversationId)!;
      c.saved.history.push({ role: "user", parts: [{ type: "text", text: input.text }] });
      const reply = `RLM reply to: ${input.text}`;
      // "slow" in the prompt streams long enough for the user to press Stop.
      const words = input.text.includes("slow") ? Array.from({ length: 400 }, (_, i) => `w${i}`) : reply.split(" ");
      stopRequested = false;
      agentEvent(input.conversationId, { type: "turn_started" });
      if (input.text.includes("python")) {
        const send = (event: Record<string, unknown>) => agentEvent(input.conversationId, event);
        const cell = (id: string, code: string, output: string, isError: boolean, meta?: object) => {
          send({ type: "tool_started", id, name: "ipython" });
          send({ type: "tool_ready", id, summary: code.split("\n")[0], args_pretty: JSON.stringify({ code }) });
          send({ type: "tool_finished", id, output, is_error: isError, file_changes: [], images: [], ...(meta ? { meta } : {}) });
        };
        send({ type: "rlm_agents", agents: [
          { id: "a1", name: "audit-core", model: "claude-sonnet-5-5", status: "running", activity: "ipython" },
          { id: "a2", name: "audit-front", model: "claude-sonnet-5-5", status: "completed", activity: null },
          ...(input.text.includes("together") ? [{ id: "a3", name: "audit-docs", model: "claude-sonnet-5-5", status: "error", activity: null }] : []),
        ] });
        cell("t1", "files = list(root.rglob('*.py'))\nprint(len(files))", "42", false);
        if (input.text.includes("long cell")) {
          send({ type: "tool_started", id: "t0", name: "ipython" });
          send({ type: "tool_ready", id: "t0", summary: "train()", args_pretty: JSON.stringify({ code: "train()" }) });
          await new Promise((r) => setTimeout(r, 1500));
          send({ type: "tool_finished", id: "t0", output: "ok", is_error: false, file_changes: [], images: [] });
        }
        cell("t2", "import missing_module", "ModuleNotFoundError: No module named 'missing_module'", true, { kernelRestarted: true });
        send({ type: "token_usage", provider: "anthropic", model: "claude-opus-5-6", context_window: 0, preferred_window: 900000, max_output_tokens: 0,
          usage: { input_tokens: 2000, output_tokens: 900, total_tokens: 64000, cache_read_tokens: 58000, cache_creation_tokens: 3100 } });
      }
      if (input.text.includes("huge context")) {
        agentEvent(input.conversationId, { type: "token_usage", provider: "anthropic", model: "claude-opus-5-6", context_window: 0, preferred_window: 900000, max_output_tokens: 0,
          usage: { input_tokens: 2, output_tokens: 201, total_tokens: 990000, cache_read_tokens: 988179, cache_creation_tokens: 1618 } });
      }
      agentEvent(input.conversationId, { type: "text_started" });
      for (const word of words) {
        await new Promise((r) => setTimeout(r, 20));
        if (stopRequested) {
          agentEvent(input.conversationId, { type: "text_finished" });
          agentEvent(input.conversationId, { type: "interrupted" });
          return null;
        }
        agentEvent(input.conversationId, { type: "text_chunk", delta: `${word} ` });
      }
      agentEvent(input.conversationId, { type: "text_finished" });
      agentEvent(input.conversationId, { type: "turn_finished", duration_ms: 120 });
      if (input.text.includes("python")) {
        if (input.text.includes("together")) {
          agentEvent(input.conversationId, { type: "rlm_agents", agents: [
            { id: "a1", name: "audit-core", model: "claude-sonnet-5-5", status: "completed", activity: null },
            { id: "a2", name: "audit-front", model: "claude-sonnet-5-5", status: "completed", activity: null },
            { id: "a3", name: "audit-docs", model: "claude-sonnet-5-5", status: "error", activity: null },
          ] });
        }
        const failed = input.text.includes("nocheck");
        agentEvent(input.conversationId, { type: "turn_verification", state: failed ? "failed" : "passed", command: "npm test", output: failed ? "1 failing" : "" });
        if (!failed) {
          (verifiedTurns[input.conversationId] ??= []).push("A");
          agentEvent(input.conversationId, { type: "turn_grade", grade: "A", ratio: 0.8, calibration: null, weight: "cache_misses" });
        }

      } else if (input.text.includes("failing")) {
        agentEvent(input.conversationId, { type: "turn_verification", state: "failed", command: "npm test", output: "1 failed" });
      }
      if (input.text.includes("compacted")) agentEvent(input.conversationId, { type: "context_compacted" });
      if (input.text.includes("context too big")) {
        agentEvent(input.conversationId, { type: "compaction_failed", message: "Summarization failed: 400" });
      }
      c.saved.history.push({ role: "assistant", parts: [{ type: "text", text: reply }] });
      return null;
    },
    stop_rlm_turn: () => {
      stopRequested = true;
      return null;
    },
    // The Compact button: "slow" in the instruction lasts until Stop, "empty" finds nothing to do.
    compact_conversation: async ({ input }) => {
      const c = conversations.find((x) => x.summary.id === input.conversationId)!;
      const send = (event: Record<string, unknown>) => agentEvent(input.conversationId, event);
      const instruction: string = input.instruction ?? "";
      stopRequested = false;
      send({ type: "turn_started" });
      send({ type: "tool_started", id: "context-compaction-1", name: "context_compaction" });
      for (let i = 0; i < (instruction.includes("slow") ? 400 : 30) && !stopRequested; i += 1) await new Promise((r) => setTimeout(r, 25));
      if (stopRequested) {
        send({ type: "interrupted" });
        return null;
      }
      if (instruction.includes("empty")) {
        send({ type: "turn_finished", duration_ms: null });
        throw "nothing to compact";
      }
      c.saved.history.push({ role: "user", parts: [{ type: "text", text: "", meta: { compaction_marker: true, ui_only: true, compacted_at_ms: Date.now() } }] });
      send({ type: "context_compacted" });
      send({ type: "turn_finished", duration_ms: null });
      return null;
    },
    estimate_context: () => ({
      usedTokens: 1200, contextWindow: 200000, preferredWindow: 200000, maxOutputTokens: 8000,
      inputTokens: 1000, outputTokens: 200, reasoningTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
      exact: true, error: null, breakdown: [],
    }),
    list_lessons: () => {
      if (!options.seedLessons) return [];
      const base = { sourceKind: "agent", evidence: "bench run", tags: [], runId: null, conversationId: null, createdAtMs: now, updatedAtMs: now - 86_400_000 };
      return [
        { ...base, id: "l1", title: "Epic: list files before editing", content: "Run ls before touching a path.", status: "validated", scoreWithout: 0.33, scoreWith: 0.83, benchRuns: 6 },
        { ...base, id: "l2", title: "Rare: read the error twice", content: "Read the full stack trace first.", status: "validated", scoreWithout: 0.5, scoreWith: 0.75, benchRuns: 8 },
        { ...base, id: "l3", title: "Common: name the test file", content: "Put tests next to the source.", status: "validated", scoreWithout: 0.6, scoreWith: 0.7, benchRuns: 10 },
        { ...base, id: "l4", title: "Imported without a score", content: "Seed lesson.", status: "validated", scoreWithout: null, scoreWith: null, benchRuns: 0 },
        { ...base, id: "l5", title: "Candidate: batch the edits", content: "Group edits per file.", status: "candidate", scoreWithout: null, scoreWith: null, benchRuns: 0 },
      ];
    },
    get_claaky_enabled: () => claakyOn,
    get_sandbox_enabled: () => true,
    get_verify_command: () => "",
    set_claaky_enabled: ({ enabled }) => { claakyOn = enabled; return null; },
    list_rlm_memories: () => memories.map((m) => ({ ...m })),
    edit_rlm_memory: ({ input }) => {
      const m = memories.find((x) => x.id === input.id);
      if (m) { m.title = input.title; m.content = input.content; m.source = "user"; m.version += 1; }
      return null;
    },
    delete_rlm_memory: ({ input }) => {
      const i = memories.findIndex((x) => x.id === input.id);
      if (i >= 0) memories.splice(i, 1);
      return null;
    },
    get_python_runtime_status: () => ({
      env: {
        venvPath: "/data/claakecode/prime/kernel-venv",
        installed: true,
        pythonVersion: "3.12.4",
        packages: [
          { name: "numpy", version: "2.1.0" },
          { name: "pandas", version: "2.2.3" },
        ],
        sizeBytes: 52428800,
      },
      running: true,
      activeSessions: 1,
      connectedProviders: ["anthropic", "openrouter"],
    }),
    restart_python_runtime: () => null,
    get_model_stats: ({ input }) => {
      const row = (harness: string, model: string, responses: number) => ({
        harness, provider: "anthropic", model, responses, conversations: 3,
        inputTokens: responses * 1000, promptTokens: responses * 4000, outputTokens: responses * 300,
        reasoningTokens: responses * 30, cacheReadTokens: responses * 3000, cacheCreationTokens: 0,
        toolCalls: responses, toolErrors: 1,
      });
      const rows = (statsCleared ? [] : [row("classic", "claude-sonnet-5", 42), row("classic", "claude-haiku-5", 7)])
        .filter((r) => !input?.harness || r.harness === input.harness);
      const measured = statsCleared ? [] : [{ ...row("classic", "claude-sonnet-5", 42),
        isSubagent: false, turns: 25, usageTurns: 25, errors: 1, interrupted: 2, rewrites: 1,
        medianDurationMs: 1500, medianFirstTokenMs: 300, medianTokensPerSecond: 200, speedSamples: 22,
      }].filter(r => !input?.harness || input.harness === r.harness);
      return { rows, measured, prices, totalResponses: rows.reduce((s, r) => s + r.responses, 0), minReliable: 20, sinceMs: null };
    },
    list_verified_turns: ({ conversationId }) => verifiedTurns[conversationId] ?? [],
    clear_model_stats: () => { statsCleared = true; return null; },
    get_active_benchmark_runs: () => [],
    get_bench_runs: () => (options.benchRuns ? [
      { engine: "earlyDropReasoning", startedAtMs: 1797000600000, input: 31000, passed: [true, true, true, false], compactions: 2 },
      { engine: "earlyKeepReasoning", startedAtMs: 1797000000000, input: 52000, passed: [true, true, true, false], compactions: 2 },
    ].map((run) => ({
      provider: "anthropic", model: "claude-opus-5-6", harness: "rlm", engine: run.engine, tags: ["bug"], startedAtMs: run.startedAtMs,
      stopped: false, apiCostUsd: run.input / 100000,
      outcomes: run.passed.map((passed, i) => ({ taskId: `task-${i}`, passed, compactions: run.compactions, toolRounds: 6, inputTokens: run.input,
        outputTokens: 1800, cacheReadTokens: 0, cacheCreationTokens: 0, promptTokens: run.input, usage: "complete", durationMs: 42000, error: null })),
    })) : []),
    compare_bench_runs: () => ({ verdict: options.benchVerdict ?? "noConclusion", firstCompactions: 8, secondCompactions: 8 }),
    get_compaction_reasoning: () => compactionReasoning,
    set_compaction_reasoning: (input: { choice: string }) => { compactionReasoning = input.choice; return null; },
    count_bench_tasks: () => 3,
    factory_list: () => factoryRuns,
    factory_start: (input: { workspace: string; mode: "feature" | "bug"; intent: string }) => {
      const run = { id: "run-1", workspace: input.workspace, mode: input.mode, intent: input.intent, state: "AwaitingPolicyApproval", activity: "", attempt: 0, reviewRounds: 0, artifact: "version = 1", question: "", error: "", verdict: "", branch: "factory/run-1", worktree: "", proof: "", policySha256: "abc" };
      factoryRuns = [run];
      return run;
    },
    factory_get_settings: () => ({ spec: "", implement: "", review: "", idleSeconds: 600 }),
    factory_set_settings: (input: { settings: unknown }) => input.settings,
    factory_policy: () => ({ exists: false, approved: false, sha256: "", content: "", error: "" }),
    get_subscription_quotas: () => [],
    get_model_usage_series: (input: { input: { buckets: { startAtMs: number; endAtMs: number }[] } }) =>
      input.input.buckets.map((b, i) => ({ ...b, turns: i % 3, promptTokens: (i % 5) * 4000, cacheReadTokens: (i % 5) * 2500, cacheCreationTokens: 0, outputTokens: (i % 4) * 600, estimatedCost: (i % 5) * 0.02, billedUsd: 0 })),
    // Desktop companion settings (Settings > Claaky): the backend always returns a full object.
    companion_get_settings: () => ({
      shortcut: "Control+Alt+Space", defaultMode: "ask", allowedModels: [], defaultModel: null, launchAtLogin: false,
    }),
    save_model_prices: ({ prices: next }) => { prices = next; return null; },
    remote_get_status: () => ({
      enabled: false, relayUrl: "https://relay.test", pcId: "pc-test", relayConnected: false, reachable: false,
      pairing: null, devices: [],
    }),
    // Account and tickets (Worker API behind the Rust commands).
    account_status: () => (account ? { signedIn: true, login: account.login, isAdmin: !!account.admin } : { signedIn: false, login: null, isAdmin: false }),
    account_sign_in: () => {
      account = { login: options.account?.login ?? "octocat", admin: options.account?.admin };
      return { signedIn: true, login: account.login, isAdmin: !!account.admin };
    },
    account_sign_out: () => { account = null; return { signedIn: false, login: null, isAdmin: false }; },
    ticket_logs_preview: () => "WARN claakecode: fake log line for [email]",
    ticket_create: ({ input }) => {
      const ticket = { ...ticketBase, id: `t${tickets.length + 1}`, kind: input.kind, description: input.description,
        status: "new", createdAtMs: now + tickets.length, updatedAtMs: now, login: null, hasLogs: input.includeLogs, attachmentCount: input.screenshotPaths.length };
      tickets.push(ticket);
      return ticket;
    },
    tickets_mine: () => [...tickets].reverse(),
    ticket_messages: ({ id }) => [...(ticketMessages[id] ?? [])],
    ticket_reply: () => null,
    admin_tickets_list: ({ status }) => tickets.filter((t) => !status || t.status === status),
    admin_ticket_get: ({ id }) => ({ ...tickets.find((t) => t.id === id), logs: "log line", attachments: [], messages: [...(ticketMessages[id] ?? [])] }),
    admin_ticket_update: ({ input }) => {
      const t = tickets.find((x) => x.id === input.id);
      if (t) {
        if (input.status) t.status = input.status;
        if (input.fixedInVersion !== undefined) t.fixedInVersion = input.fixedInVersion || null;
        if (input.messagingEnabled !== undefined) t.messagingEnabled = input.messagingEnabled;
      }
      return t;
    },
    admin_ticket_reply: () => null,
    // Like Rust: the branch comes from the conversation's worktree, never from the webview.
    admin_ticket_fix: ({ input }) => {
      if (options.ticketFixFails) throw "the RLM worktree is not on a branch";
      const binding = bindings[input.conversationId];
      if (!binding) throw "RLM conversation has no isolated worktree";
      const fixBranch = `claakecode/rlm-${input.conversationId}`;
      const t = tickets.find((x) => x.id === input.id);
      if (t) Object.assign(t, { status: "in_progress", fixBranch });
      return { ticketPath: `/tmp/.claakecode/tickets/${input.id}.md`, fixBranch, ticket: t };
    },
    admin_tickets_snapshot: () => ({ path: "/tmp/.claakecode/tickets/triage-1.md", count: tickets.filter((t) => t.status !== "resolved" && t.status !== "rejected").length }),
    ticket_branch_status: ({ input }) => branchStatus(input.branch),
    ticket_branch_diff: () => ({ diff: "diff --git a/src/send.ts b/src/send.ts\n+fixed", truncated: false }),
    ticket_branch_merge: ({ input }) => {
      branchMerged = true;
      return branchStatus(input.branch);
    },
    // Party: invitations, friends and the shared state (deterministic, no network).
    party_get_state: () => partyView,
    party_list_invites: () => partyInvites.map((i) => ({ ...i })),
    party_list_friends: () => partyFriends.map((f) => ({ ...f })),
    party_respond_invite: ({ inviteId, accept }) => {
      const invite = partyInvites.find((i) => i.id === inviteId);
      partyInvites = partyInvites.filter((i) => i.id !== inviteId);
      if (accept && invite) {
        if (invite.repoFingerprint !== partyFingerprint) throw "Cette invitation concerne un autre dépôt : ouvre le même dépôt (même remote origin) puis accepte.";
        partyView = { ...partyView, active: true, partyId: invite.partyId, slug: invite.slug, baseBranch: "main",
          members: [partyMember(invite.fromLogin, true), partyMember(partyLocal, false)], connection: "connected", keyReady: true };
      }
      return partyView;
    },
    party_invite: ({ login }) => {
      partyView = { ...partyView, pendingInvites: [...partyView.pendingInvites, { login, expiresAtMs: now + 600_000 }] };
      return partyView;
    },
    party_add_friend: ({ login }) => {
      partyFriends.push({ id: `f-${partyFriends.length + 1}`, login, status: "pending_out", online: false, sameRepo: false });
      return partyFriends.map((f) => ({ ...f }));
    },
    party_accept_friend: ({ friendId }) => {
      const friend = partyFriends.find((f) => f.id === friendId);
      if (friend) friend.status = "accepted";
      return partyFriends.map((f) => ({ ...f }));
    },
    party_update_presence: () => partyView,
    party_mark_seen: () => partyView,
    party_post_message: ({ kind, body, claimedFiles, origin }) => {
      partyView = { ...partyView, messages: [...partyView.messages, {
        id: `pm-${partyView.messages.length + 1}`, senderLogin: partyLocal, kind, body, claimedFiles, origin, createdAtMs: Date.now(),
      }] };
      return partyView;
    },
    create_conversation: () => {
      const id = `c-classic-${conversations.length}`;
      conversations.unshift(conv(id, "New chat", "classic"));
      return bootstrap(id);
    },
    "plugin:event|listen": ({ event, handler }) => {
      listeners.set(event, [...(listeners.get(event) ?? []), handler]);
      return handler;
    },
    "plugin:event|unlisten": () => null,
  };

  // Tests change server-side tickets, then push the desktop `tickets-changed` hint.
  (window as any).__mock = {
    calls, tickets, ticketMessages, emit,
    // Party hub data: tests change it, then push the matching event.
    party: { get invites() { return partyInvites; }, set invites(v) { partyInvites = v; }, get friends() { return partyFriends; }, set friends(v) { partyFriends = v; } },
  };
  (window as any).__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  (window as any).__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    transformCallback(cb: (p: unknown) => void) {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    },
    unregisterCallback(id: number) {
      callbacks.delete(id);
    },
    convertFileSrc: (path: string) => path,
    async invoke(cmd: string, args: any) {
      calls.push({ cmd, args });
      const handler = handlers[cmd];
      // Unknown commands resolve to null: the app treats them as "nothing configured".
      if (!handler) console.error(`[mock] unhandled ${cmd}`);
      return handler ? handler(args ?? {}) : null;
    },
  };
  // Most existing scenarios assert French copy; an explicit choice survives a reload.
  if (!localStorage.getItem("claakecode.language")) {
    localStorage.setItem("claakecode.language", "fr");
  }
  localStorage.setItem("claakecode.lastWorkspace", WS);
}
