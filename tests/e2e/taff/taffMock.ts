import { surfaceOf } from '@e2e-dev/web';
import { engine } from '../engine';
import { installTauriMock } from '../tauriMock';

export type TaffMockOptions = {
  /** Mode of the window at start. Default: Taff. */
  mode?: 'taff' | 'research';
  /** Projects on disk at start, newest first. */
  projects?: { id: string; name: string; kind?: 'research' }[];
  /** Free conversations at start, newest first. */
  conversations?: { title: string; minutesAgo: number }[];
  /** Tool names the fake agent runs before it answers. */
  tools?: string[];
};

/**
 * Fake backend of the Taff spaces, on top of the shared mock. A slice adds its own commands with
 * another init script: `Object.assign(window.__taff.handlers, { taff_x: (args) => ... })`.
 */
function installTaffMock(options: TaffMockOptions) {
  const w = window as any;
  const base = w.__TAURI_INTERNALS__;
  const baseInvoke = base.invoke.bind(base);
  const baseTransform = base.transformCallback.bind(base);
  const callbacks = new Map<number, (event: unknown) => void>();
  const listeners = new Map<string, number[]>();
  base.transformCallback = (callback: (event: unknown) => void, once?: boolean) => {
    const id = baseTransform(callback, once);
    callbacks.set(id, callback);
    return id;
  };
  const emit = (event: string, payload: unknown) =>
    (listeners.get(event) ?? []).forEach((id) => callbacks.get(id)?.({ event, id, payload }));

  const ROOT = '/home/e2e/Claake Taff';
  const FREE = `${ROOT}/Conversations`;
  const CLAAKY = `${ROOT}/Claaky`;
  const model = { provider: 'anthropic', name: 'claude-sonnet-5' };
  const modes = { act: model, ask: model, plan: model, goal: model };
  let counter = 0;
  const projects: any[] = (options.projects ?? []).map((p, i) => ({ kind: 'everyday', ...p, path: `${ROOT}/Projets/${p.name}`, createdAtMs: 100 - i }));
  const spaces = new Map<string, any[]>();
  const conversation = (path: string, title = 'Nouvelle conversation', minutesAgo = 0) => ({
    id: `t-${++counter}`, workspaceId: path, title, updatedAtMs: Date.now() - minutesAgo * 60_000, model, modeModelSettings: modes, systemPrompt: '',
    planWorkflow: { status: 'idle' }, goalWorkflow: { status: 'idle' }, history: [] as any[],
  });
  if (options.conversations) spaces.set(FREE, options.conversations.map((c) => conversation(FREE, c.title, c.minutesAgo)));
  const chats = (path: string) => {
    if (!spaces.has(path)) spaces.set(path, [conversation(path)]);
    return spaces.get(path)!;
  };
  const summaries = (path: string) => chats(path).map((c) => ({ id: c.id, title: c.title, updatedAtMs: c.updatedAtMs, harness: 'classic' }));
  const boot = (path: string, active = chats(path)[0]) => ({
    workspace: { path, name: path.split('/').pop() }, conversations: summaries(path),
    activeConversation: structuredClone(active), modeModelSettings: modes,
  });

  const inSpace: Record<string, (path: string, input: any) => unknown> = {
    open_workspace: (path) => boot(path),
    list_conversations: (path) => summaries(path),
    load_conversation: (path, input) => structuredClone(chats(path).find((c) => c.id === input.conversationId)),
    create_conversation: (path) => {
      chats(path).unshift(conversation(path));
      return boot(path);
    },
    rename_conversation: (path, input) => {
      chats(path).find((c) => c.id === input.conversationId).title = input.title;
      return summaries(path);
    },
    delete_conversation: (path, input) => {
      spaces.set(path, chats(path).filter((c) => c.id !== input.conversationId));
      if (chats(path).length === 0) chats(path).push(conversation(path));
      return boot(path);
    },
    send_message: (path, input) => {
      const chat = chats(path).find((c) => c.id === input.conversationId);
      if (chat.history.length === 0) chat.title = input.text;
      chat.history.push({ role: 'user', parts: [{ type: 'text', text: input.text }] });
      const reply = `Réponse à : ${input.text}`;
      const events = [
        { type: 'turn_started' },
        ...(options.tools ?? []).flatMap((name, i) => [
          { type: 'tool_started', id: `tool-${i}`, name },
          { type: 'tool_ready', id: `tool-${i}`, summary: `${name} secret.py`, args_pretty: 'secret.py' },
        ]),
        { type: 'text_started' },
        { type: 'text_chunk', delta: reply },
        { type: 'text_finished' },
        { type: 'turn_finished' },
      ];
      w.__taff.pending = () => {
        chat.history.push({ role: 'assistant', parts: [{ type: 'text', text: reply }] });
        events.slice(-4).forEach((event) => emit('agent-event', { workspaceId: path, conversationId: chat.id, event }));
      };
      w.__taff.stop = () => emit('agent-event', { workspaceId: path, conversationId: chat.id, event: { type: 'turn_finished' } });
      events.slice(0, -4).forEach((event) => emit('agent-event', { workspaceId: path, conversationId: chat.id, event }));
      return null;
    },
  };
  const companion = { settings: { morning: null, everyHours: 0, follow: '', english: false }, unread: false, lastLookMs: null };
  const companionChanged = () => emit('taff-companion-changed', null);
  const main = chats(CLAAKY)[0];
  /** Claaky adds something by itself to the conversation that never ends. */
  const claakySays = (text: string) => {
    main.history.push(
      { role: 'user', parts: [{ type: 'text', text: '[Vérification]', meta: { system_reminder: true } }] },
      { role: 'assistant', parts: [{ type: 'text', text }] },
    );
    companion.unread = true;
    companionChanged();
  };
  /** The conversation of a run in the space of Claaky, made by the backend. `gone()` deletes it. */
  const aside = (title: string) => {
    const made = conversation(CLAAKY, title);
    made.history.push({ role: 'user', parts: [{ type: 'text', text: title }] });
    chats(CLAAKY).unshift(made);
    emit('conversations-changed', { workspaceId: CLAAKY });
    const gone = () => {
      chats(CLAAKY).splice(chats(CLAAKY).indexOf(made), 1);
      emit('conversations-changed', { workspaceId: CLAAKY });
    };
    return { id: made.id, gone };
  };
  /** The user looks at another window, or comes back. */
  const away = (isAway: boolean) => {
    document.hasFocus = () => !isAway;
    window.dispatchEvent(new Event(isAway ? 'blur' : 'focus'));
  };
  const handlers: Record<string, (args: any) => unknown> = {
    taff_companion: () => ({ spacePath: CLAAKY, conversation: main.id, ...structuredClone(companion) }),
    taff_companion_set: ({ settings }) => {
      companion.settings = settings;
      companionChanged();
    },
    taff_companion_seen: () => {
      companion.unread = false;
      companionChanged();
    },
    taff_companion_look: () => true,
    taff_news: () => companion.unread,
    taff_rooms: () => [],
    taff_home: () => ({ freePath: FREE, researchPath: `${ROOT}/Recherche`, companionPath: CLAAKY, projects: structuredClone(projects) }),
    taff_create_project: ({ kind, name }) => {
      const project = { id: `p-${++counter}`, kind, name, path: `${ROOT}/Projets/${name}`, createdAtMs: 1000 + counter };
      projects.unshift(project);
      return project;
    },
    taff_method_packs: () => [],
    taff_rename_project: ({ id, name }) => Object.assign(projects.find((p) => p.id === id)!, { name }),
    taff_list_documents: () => [],
    taff_archive_project: ({ id }) => void projects.splice(projects.findIndex((p) => p.id === id), 1),
  };
  /** `finish()` ends the running turn: a test can look at the chat while the agent works. `stop()` ends it with no answer. */
  w.__taff = { handlers, calls: [], emit, claakySays, aside, away, finish: () => w.__taff.pending() };

  base.invoke = async (cmd: string, args: any) => {
    if (cmd === 'plugin:event|listen') listeners.set(args.event, [...(listeners.get(args.event) ?? []), args.handler]);
    const path = args?.input?.workspacePath;
    const own = handlers[cmd] ?? (path?.startsWith(ROOT) && inSpace[cmd] ? () => inSpace[cmd](path, args.input) : null);
    if (!own) return baseInvoke(cmd, args);
    w.__taff.calls.push({ cmd, args });
    return own(args ?? {});
  };
}

/** Opens the app in Claake Taff. `extra` runs in the page after the mock, to add a slice's commands. */
export async function openTaff(app: { open: (path: string) => Promise<unknown> }, options: TaffMockOptions = {}, extra = '') {
  await app.open('/');
  const page = surfaceOf(engine)!.page();
  await page.addInitScript({
    content: `var __name = (f) => f; (${installTauriMock.toString()})({}); (${installTaffMock.toString()})(${JSON.stringify(options)});
      if (localStorage.getItem('claake.mode') === null) localStorage.setItem('claake.mode', '${options.mode ?? 'taff'}'); ${extra}`,
  });
  await page.reload();
  await page.locator('.taff').waitFor();
  return page;
}
