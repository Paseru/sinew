import { test, surfaceOf } from '@e2e-dev/web';
import { expect } from 'e2e';
import { engine } from './engine';
import { installTauriMock, type MockOptions } from './tauriMock';

async function openApp(app: { open: (path: string) => Promise<unknown> }, options: MockOptions = {}) {
  // The page exists only after app.open, so: open, register the mock, reload. The mock must
  // run before any app script. The test transpiler injects `__name(...)` helpers into function
  // bodies; define it so the serialized function runs in the page.
  await app.open('/');
  const page = surfaceOf(engine)!.page();
  await page.addInitScript({
    content: `var __name = (f) => f; (${installTauriMock.toString()})(${JSON.stringify(options)});`,
  });
  if (process.env.E2E_DEBUG) {
    page.on('pageerror', (err: Error) => console.log('[pageerror]', err.message));
    page.on('console', (msg: any) => msg.type() === 'error' && console.log('[console]', msg.text()));
  }
  await page.reload();
}

// The RLM chat opens from the "RLM" tab next to "Chat" in the chat header.
const openRlmTab = (browser: any) => browser.locator('.chat-surface-tab[data-surface="rlm"]').first().tap();
const showRlmDetails = async () => {
  const page = surfaceOf(engine)!.page();
  await page.evaluate(() => { localStorage.setItem('claake.rlmDetails', 'on'); window.dispatchEvent(new Event('storage')); });
};
const openChatTab = (browser: any) => browser.locator('.chat-surface-tab[data-surface="chat"]').first().tap();

// The title bar also has a "Claaky" button (desktop companion): target the Settings section.
const openClaakySettings = () =>
  surfaceOf(engine)!.page().locator('nav[aria-label="Sections des réglages"] button', { hasText: /^\s*Claaky\s*$/ }).click();

const calls = (browser: any, cmd: string) =>
  browser.evaluate(
    (name: string) => {
      const args = (window as any).__mock.calls.filter((c: any) => c.cmd === name).map((c: any) => c.args);
      // Tauri serializes invoke arguments and omits optional fields set to undefined.
      return JSON.parse(JSON.stringify(args));
    },
    cmd,
  );

test('Language: switch to English in Settings and keep it after reload', async ({ app, browser }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  await page.locator('[title="Réglages"]').first().click();
  const english = page.getByRole('radio', { name: 'English' });
  await page.getByRole('radio', { name: 'Français' }).waitFor();
  expect(await page.locator('html').getAttribute('lang')).toBe('fr');
  expect(await page.getByRole('radio', { name: 'Français' }).getAttribute('aria-checked')).toBe('true');
  await page.screenshot({ path: '.e2e/shots/settings-fr.png' });

  await english.click();
  await page.getByRole('navigation', { name: 'Settings sections' }).waitFor();
  expect(await page.locator('html').getAttribute('lang')).toBe('en');
  expect(await english.getAttribute('aria-checked')).toBe('true');
  expect(await calls(browser, 'set_ui_language')).toEqual([{ language: 'fr' }, { language: 'en' }]);
  await page.screenshot({ path: '.e2e/shots/settings-en.png' });

  await page.reload();
  await page.locator('[title="Settings"]').first().waitFor();
  expect(await page.locator('html').getAttribute('lang')).toBe('en');
  expect(await calls(browser, 'set_ui_language')).toEqual([{ language: 'en' }]);
});

test('RLM chat: create, isolation banner, streamed reply, same model as classic chat', async ({ app, browser, screen }) => {
  await openApp(app);
  await expect(screen.getByText('Classic chat')).toBeVisible();

  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();

  // The isolation banner is shown and the RLM history only lists RLM conversations.
  await expect(screen.getByText('/tmp/e2e-workspace-claakecode-rlm-c-rlm-1')).not.toBeVisible();
  await screen.getByText('RLM · confiance locale').tap();
  await expect(screen.getByText('/tmp/e2e-workspace-claakecode-rlm-c-rlm-1')).toBeVisible();
  await expect(screen.getByText('Classic chat')).not.toBeVisible();

  const composer = browser.locator('textarea').first();
  await composer.fill('bonjour prime');
  await composer.press('Enter');

  await expect(screen.getByText('RLM reply to: bonjour prime', { exact: false })).toBeVisible();

  // The turn went to the RLM command (never the classic one) with the chat's selected model.
  const rlmSends = await calls(browser, 'send_rlm_message');
  expect(rlmSends).toHaveLength(1);
  expect(rlmSends[0].input.text).toBe('bonjour prime');
  expect(rlmSends[0].input.model).toMatchObject({ provider: 'anthropic' });
  expect(await calls(browser, 'send_message')).toHaveLength(0);
});

test('RLM chat: /factory starts a Factory run and never reaches the model', async ({ app, browser, screen }) => {
  await openApp(app);
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  await expect(screen.getByText('RLM · confiance locale')).toBeVisible();

  const composer = browser.locator('textarea').first();
  await composer.fill('/factory ajouter un export CSV');
  await composer.press('Enter');

  await expect(screen.getByText('ajouter un export CSV')).toBeVisible();
  const starts = await calls(browser, 'factory_start');
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({ mode: 'feature', intent: 'ajouter un export CSV' });
  expect(await calls(browser, 'send_rlm_message')).toHaveLength(0);
});

test('Settings: Factory section shows models and the repository policy', async ({ app, browser }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  await page.locator('[title="Réglages"]').first().click();
  await page.locator('nav[aria-label="Sections des réglages"] button', { hasText: /^\s*Factory\s*$/ }).click();
  await page.getByText('Modèle de spec').waitFor();
  await page.getByText('Politique du dépôt (.claake/factory.toml)').waitFor();
  expect((await calls(browser, 'factory_get_settings')).length).toBeGreaterThan(0);
  expect((await calls(browser, 'factory_policy')).length).toBeGreaterThan(0);
});

test('Settings: Usage page scrolls inside Settings', async ({ app }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  await page.setViewportSize({ width: 1100, height: 700 });
  await page.locator('[title="Réglages"]').first().click();
  await page.locator('nav[aria-label="Sections des réglages"] button', { hasText: /Usage/ }).first().click();
  const usage = page.locator('section.us');
  await usage.waitFor();
  await page.screenshot({ path: '.e2e/shots/usage-top.png' });
  const box = await usage.evaluate((el: HTMLElement) => ({ overflow: getComputedStyle(el).overflowY, client: el.clientHeight, scroll: el.scrollHeight }));
  expect(box.overflow).toBe('auto');
  await usage.evaluate((el: HTMLElement) => el.scrollTo(0, el.scrollHeight));
  await page.screenshot({ path: '.e2e/shots/usage-bottom.png' });
});

test('Settings: providers page has no rate-limit block', async ({ app, screen }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  await page.locator('[title="Réglages"]').first().click();
  await page.locator('nav[aria-label="Sections des réglages"] button', { hasText: /Fournisseurs/ }).first().click();
  await page.getByText('Anthropic').first().waitFor();
  await page.screenshot({ path: '.e2e/shots/providers.png' });
  await expect(screen.getByText('Limite de débit restante')).not.toBeVisible();
});

test('Title bar: no Remote or Models button, account avatar top-right, Remote lives in Settings', async ({ app, screen }) => {
  await openApp(app, { account: { login: 'octocat' } });
  const page = surfaceOf(engine)!.page();
  await page.locator('.titlebar__end .titlebar__avatar').waitFor();
  expect(await page.locator('.titlebar__btn', { hasText: /Remote|Modèles/ }).count()).toBe(0);
  // The avatar sits in the right-hand group, right of the brand.
  const avatar = await page.locator('.titlebar__account').boundingBox();
  const brand = await page.locator('.titlebar__brand').boundingBox();
  expect(avatar!.x).toBeGreaterThan(brand!.x);
  await page.screenshot({ path: '.e2e/shots/titlebar.png' });
  await page.locator('[title="Réglages"]').first().click();
  await page.locator('nav[aria-label="Sections des réglages"] button', { hasText: /Remote/ }).first().click();
  await expect(screen.getByText('Pilotez vos chats Claake Code', { exact: false })).toBeVisible();
});

test('RLM chat: creation failure is shown to the user', async ({ app, browser, screen }) => {
  await openApp(app, { rlmCreateFails: true });
  await expect(screen.getByText('Classic chat')).toBeVisible();
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  await expect(screen.getByText('needs a git repository', { exact: false })).toBeVisible();
});

test('Settings: persistent Python section shows the Prime environment', async ({ app, browser, screen }) => {
  await openApp(app);
  await expect(screen.getByText('Classic chat')).toBeVisible();
  await browser.locator('[title="Réglages"]').first().tap();
  await screen.getByRole('button', 'Python persistant', { exact: true }).tap();
  await expect(screen.getByRole('heading', 'Python persistant')).toBeVisible();
  await expect(screen.getByText('3.12.4')).toBeVisible();
  await expect(screen.getByText('En marche')).toBeVisible();
  await expect(screen.getByText('pandas')).toBeVisible();
  await surfaceOf(engine)!.page().screenshot({ path: '.e2e/shots/python-settings.png' });

  await screen.getByRole('button', 'Redémarrer').tap();
  expect(await calls(browser, 'restart_python_runtime')).toHaveLength(1);
});

test('Benchmark: compares keeping and dropping reasoning', async ({ app, browser, screen }) => {
  await openApp(app, { benchRuns: true });
  await browser.locator('[title="Réglages"]').first().tap();
  await screen.getByRole('button', 'Performance', { exact: false }).tap();
  const page = surfaceOf(engine)!.page();
  const duel = page.locator('.duel').first();
  await duel.locator('.duel-tags button').nth(1).click();
  // 3 tasks, 1 repetition, 2 sides: announced before any quota is used.
  expect(await page.locator('[data-testid="duel-runs"]').innerText()).toContain('6');
  await duel.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  // The form wraps inside its card, even in a narrow Settings pane.
  expect(await page.locator('.duel-form').evaluate((form: any) => form.scrollWidth <= form.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1500, height: 1300 });
  await duel.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await page.screenshot({ path: '.e2e/shots/duel-compaction.png' });
  expect(await calls(browser, 'start_bench_run')).toHaveLength(0);
});

const showsText = (page: any, selector: string, text: string) =>
  page.waitForFunction(([s, t]: string[]) => document.querySelector(s)?.textContent?.includes(t), [selector, text]);

async function openDuel(app: any, browser: any, screen: any, options: object) {
  await openApp(app, options);
  await browser.locator('[title="Réglages"]').first().tap();
  await screen.getByRole('button', 'Performance', { exact: false }).tap();
  const page = surfaceOf(engine)!.page();
  await page.locator('[data-testid="auto-tune"]').scrollIntoViewIfNeeded();
  return page;
}

test('Auto-tuning: a conclusive duel offers Apply, nothing changes before the click, undo and reset work', async ({ app, browser, screen }) => {
  const page = await openDuel(app, browser, screen, { benchRuns: true, benchVerdict: 'better' });
  await showsText(page, '[data-testid="auto-tune-advice"]', 'supprimer le raisonnement');
  expect(await page.locator('[data-testid="auto-tune"] li').count()).toBe(1);
  expect(await calls(browser, 'set_compaction_reasoning')).toHaveLength(0);
  await page.locator('[data-testid="auto-tune"] .duel-go').click();
  expect(await calls(browser, 'set_compaction_reasoning')).toEqual([{ choice: 'drop' }]);
  await showsText(page, '[data-testid="auto-tune-current"]', 'Supprimer le raisonnement');
  await showsText(page, '[data-testid="auto-tune-notice"]', 'Appliqué');
  await showsText(page, '[data-testid="auto-tune-advice"]', 'suppriment déjà');
  expect(await page.locator('[data-testid="auto-tune"] .duel-go').count()).toBe(0);
  await page.screenshot({ path: '.e2e/shots/auto-tune.png' });

  await page.getByRole('button', { name: 'Annuler', exact: true }).click();
  expect(await calls(browser, 'set_compaction_reasoning')).toEqual([{ choice: 'drop' }, { choice: 'default' }]);
  await showsText(page, '[data-testid="auto-tune-current"]', 'Défaut du moteur');

  await page.locator('[data-testid="auto-tune"] .duel-go').click();
  await page.getByRole('button', { name: 'Revenir au défaut du moteur' }).click();
  expect((await calls(browser, 'set_compaction_reasoning')).at(-1)).toEqual({ choice: 'default' });

  // Game layer off: the advice and Apply go away, the current setting stays.
  await page.evaluate(() => { localStorage.setItem('claake.gameLayer', 'off'); window.dispatchEvent(new Event('storage')); });
  expect(await page.locator('[data-testid="auto-tune-advice"], [data-testid="auto-tune"] li, [data-testid="auto-tune"] .duel-go').count()).toBe(0);
  expect(await page.locator('[data-testid="auto-tune-current"]').count()).toBe(1);
});

test('Auto-tuning: an inconclusive duel gives no Apply button', async ({ app, browser, screen }) => {
  const page = await openDuel(app, browser, screen, { benchRuns: true });
  await showsText(page, '[data-testid="auto-tune-advice"]', 'Pas de recommandation');
  expect(await page.locator('[data-testid="auto-tune"] .duel-go').count()).toBe(0);
  expect(await calls(browser, 'set_compaction_reasoning')).toHaveLength(0);
});

test('Settings: model performance table, n warning and filters', async ({ app, browser, screen }) => {
  await openApp(app);
  await browser.locator('[title="Réglages"]').first().tap();
  await screen.getByRole('button', 'Performance', { exact: false }).tap();
  await expect(screen.getByRole('heading', 'Performance des modèles')).toBeVisible();
   await expect(browser.locator('.model-stats__table:not(.model-stats__measured) .model-stats__model').first()).toBeVisible();
  // 7 responses < 20: flagged; 42: not.
  expect(await browser.locator('tr[data-low="true"]').count()).toBe(1);
  await expect(screen.getByText('49 réponses au total', { exact: false })).toBeVisible();
  await surfaceOf(engine)!.page().screenshot({ path: '.e2e/shots/model-stats.png' });

  // Default period is 30 days, both harnesses; RLM filter shows the empty state.
  // Calls with startAtMs come from the usage bubble, not from this section.
  const sectionCalls = async () => (await calls(browser, 'get_model_stats')).filter((c: any) => !c.input.startAtMs);
  expect((await sectionCalls())[0]).toEqual({ input: { periodDays: 30, harness: null } });
  // The chat header "RLM" is a tab, so the only "RLM" button is the harness filter.
  await screen.getByRole('button', 'RLM', { exact: true }).tap();
  await expect(browser.locator('.model-stats__empty strong')).toBeVisible();
  const last = (await sectionCalls()).pop();
  expect(last).toEqual({ input: { periodDays: 30, harness: 'rlm' } });
});

test('Benchmark: prices, measured turns and safe clear', async ({ app, browser, screen }) => {
  await openApp(app);
  await browser.locator('[title="Réglages"]').first().tap();
  await screen.getByRole('button', 'Performance', { exact: false }).tap();
  await expect(screen.getByRole('heading', 'Tours mesurés')).toBeVisible();
  await browser.locator('.model-stats details summary').tap();
  await screen.getByRole('button', 'Ajouter un tarif').tap();
  const inputs = browser.locator('.model-stats__prices input');
  await inputs.nth(0).fill('anthropic');
  await inputs.nth(1).fill('claude-sonnet-5');
  await inputs.nth(2).fill('3');
  await inputs.nth(3).fill('15');
  await screen.getByRole('button', 'Enregistrer les tarifs').tap();
  await expect(screen.getByText('Coût estimé', { exact: true })).toBeVisible();
  expect(await calls(browser, 'save_model_prices')).toHaveLength(1);
  await screen.getByRole('button', 'Effacer les statistiques').tap();
  expect(await calls(browser, 'clear_model_stats')).toHaveLength(0);
  await screen.getByRole('button', 'Confirmer l’effacement').tap();
  await expect(screen.getByText('Aucun tour mesuré', { exact: false })).toBeVisible();
  expect(await calls(browser, 'clear_model_stats')).toHaveLength(1);
  expect(await calls(browser, 'delete_conversation')).toHaveLength(0);
});

test('Benchmark: sufficient samples shown in model picker', async ({ app, browser, screen }) => {
  await openApp(app);
  await browser.locator('.composer__picker[data-kind="model"] button').first().tap();
  await expect(screen.getByText('200 tok/s · n=22', { exact: false })).toBeVisible();
});

test('RLM chat screenshot', async ({ app, browser, screen }) => {
  await openApp(app);
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  const composer = browser.locator('textarea').first();
  await composer.fill('bonjour prime');
  await composer.press('Enter');
  await expect(screen.getByText('RLM reply to: bonjour prime', { exact: false })).toBeVisible();
  await surfaceOf(engine)!.page().screenshot({ path: '.e2e/shots/rlm-chat.png' });
});

test('RLM chat stays quiet by default: finished work folds, failures and progress stay visible', async ({ app, browser, screen }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  const composer = browser.locator('textarea').first();
  await composer.fill('count python files, long cell');
  await composer.press('Enter');
  // A hidden cell that is still running must not look like a frozen chat.
  await expect(screen.getByText('Travail en Python')).toBeVisible();
  await expect(screen.getByText('RLM reply to', { exact: false })).toBeVisible();
  await expect(screen.getByText('Travail en Python')).not.toBeVisible();

  expect(await page.locator('.rlm-usage').count()).toBe(0);
  expect(await page.getByText("files = list(root.rglob('*.py'))").count()).toBe(0);
  await expect(screen.getByText('import missing_module', { exact: false })).toBeVisible();
  await expect(browser.locator('.turn-grade[data-grade="A"]').first()).toBeVisible();

  const names = () => page.locator('.rlm-agents__name').allInnerTexts();
  expect(await names()).toEqual(['audit-core']);
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(page, theme);
    await page.waitForTimeout(200);
    await page.screenshot({ path: `.e2e/shots/rlm-quiet-${theme}.png` });
  }
  await setTheme(page, 'light');

  // The finished sub-agents unfold on click, then fold again.
  await screen.getByText('Sous-agents · 1 terminé').tap();
  expect(await names()).toEqual(['audit-core', 'audit-front']);
  await screen.getByText('Sous-agents · 1 terminé').tap();
  expect(await names()).toEqual(['audit-core']);
});

test('RLM chat says when the engine could not compact the conversation', async ({ app, browser, screen }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  const composer = browser.locator('textarea').first();
  await composer.fill('context too big');
  await composer.press('Enter');
  await expect(screen.getByText('RLM reply to', { exact: false })).toBeVisible();
  await expect(screen.getByText('Le résumé automatique du chat a échoué', { exact: false })).toBeVisible();
  await page.waitForTimeout(600);
  await page.screenshot({ path: '.e2e/shots/rlm-compaction-failed.png' });
});

test('RLM context meter: the real size over the limit, then cleared by the compaction', async ({ app, browser }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  const meter = page.locator('.context-meter');
  expect(await meter.getAttribute('data-status')).toBe('empty');
  const composer = browser.locator('textarea').first();
  await composer.fill('huge context');
  await composer.press('Enter');
  await page.getByLabel('Contexte 110 %').waitFor();
  await meter.hover();
  await meter.getByText('Seuil dépassé', { exact: false }).waitFor();
  const inside = await meter.locator('.context-meter__segments').evaluate((bar) =>
    [...bar.children].every((part) => part.getBoundingClientRect().right <= bar.getBoundingClientRect().right + 1));
  expect(inside).toBe(true);
  await page.waitForTimeout(400);
  await page.screenshot({ path: '.e2e/shots/rlm-context-over.png' });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.waitForTimeout(400);
  await page.screenshot({ path: '.e2e/shots/rlm-context-over-dark.png' });

  await composer.fill('huge context, then compacted');
  await composer.press('Enter');
  await page.locator('.context-meter[data-status="empty"]').waitFor();
  await meter.hover();
  await meter.getByText('Contexte compacté', { exact: false }).waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: '.e2e/shots/rlm-context-compacted.png' });
});

test('RLM chat: the Compact button keeps the messages, leaves a mark and wakes nothing else', async ({ app, browser, screen }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  const button = page.locator('.composer__compact');
  await button.waitFor();
  expect(await button.isDisabled()).toBe(true);
  const composer = browser.locator('textarea').first();
  await composer.fill('huge context');
  await composer.press('Enter');
  await page.getByLabel('Contexte 110 %').waitFor();
  await expect(browser.locator('.composer__send-label', { hasText: 'Envoyer' }).first()).toBeVisible();

  const compactWith = async (instruction: string) => {
    await button.click();
    await page.locator('.compact-pill__input').fill(instruction);
    await page.locator('.compact-pill__input').press('Enter');
    await page.getByText('Compactage du contexte…').waitFor();
    await page.locator('.compact-pill').waitFor({ state: 'detached' });
  };
  // Nothing to compact: a sentence, and no card left spinning.
  await compactWith('empty');
  await page.getByText('Rien à compacter pour l\'instant', { exact: false }).waitFor();
  await page.locator('.tool-card__spinner').waitFor({ state: 'detached' });
  // Says what it does for as long as it lasts. Stop gives the chat back at once.
  await compactWith('slow');
  expect(await button.isDisabled()).toBe(true);
  await page.waitForTimeout(500);
  await page.screenshot({ path: '.e2e/shots/rlm-compact-running.png' });
  expect(await page.getByText('Compactage du contexte…').isVisible()).toBe(true);
  await browser.locator('.composer__send-label', { hasText: 'Arrêter' }).first().tap();
  await expect(browser.locator('.composer__send-label', { hasText: 'Envoyer' }).first()).toBeVisible();
  await page.locator('.tool-card__spinner').waitFor({ state: 'detached' });
  expect(await page.locator('.compaction-marker').count()).toBe(0);

  await compactWith('garde les décisions');
  await page.locator('.compaction-marker').waitFor();
  await page.locator('.context-meter[data-status="empty"]').waitFor();
  await expect(screen.getByText('RLM reply to', { exact: false })).toBeVisible();
  const sent = await calls(browser, 'compact_conversation');
  expect(sent.map((args: any) => args.input.instruction)).toEqual(['empty', 'slow', 'garde les décisions']);
  await page.waitForTimeout(400);
  await page.screenshot({ path: '.e2e/shots/rlm-compact-done.png' });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.waitForTimeout(400);
  await page.screenshot({ path: '.e2e/shots/rlm-compact-done-dark.png' });
});

test('Settings: RLM details brings cells, usage and finished sub-agents back, and survives a reload', async ({ app, browser, screen }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  await page.locator('[title="Réglages"]').first().click();
  await page.locator('nav[aria-label="Sections des réglages"] button', { hasText: /^\s*Outils/ }).first().click();
  const toggle = page.getByLabel('Détails RLM');
  expect(await toggle.isChecked()).toBe(false);
  await toggle.click();
  await page.screenshot({ path: '.e2e/shots/rlm-details-setting.png' });
  await page.reload();
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  await expect(screen.getByText('/tmp/e2e-workspace-claakecode-rlm-c-rlm-1')).toBeVisible();
  const composer = browser.locator('textarea').first();
  await composer.fill('count python files');
  await composer.press('Enter');
  await expect(screen.getByText('RLM reply to', { exact: false })).toBeVisible();
  await page.locator('.rlm-usage').waitFor();
  await page.getByText("files = list(root.rglob('*.py'))").first().waitFor();
  expect(await page.locator('.rlm-agents__name').allInnerTexts()).toEqual(['audit-core', 'audit-front']);
});

test('RLM chat shows Python cells, sub-agents and token usage', async ({ app, browser, screen }) => {
  await openApp(app);
  await showRlmDetails();
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  const composer = browser.locator('textarea').first();
  await composer.fill('count python files');
  await composer.press('Enter');
  await expect(screen.getByText('RLM reply to', { exact: false })).toBeVisible();
  const page = surfaceOf(engine)!.page();
  await page.screenshot({ path: '.e2e/shots/rlm-activity.png' });
  // The sub-agent also visits Claaky's room (game layer): look in the strip.
  await page.locator('.rlm-agents').getByText('audit-core', { exact: false }).waitFor();
  await page.getByText("files = list(root.rglob('*.py'))").first().click();
  await expect(screen.getByText('print(len(files))', { exact: false })).toBeVisible();
  await page.waitForTimeout(600);
  await page.screenshot({ path: '.e2e/shots/rlm-activity-open.png' });
  await expect(browser.locator('.turn-grade[data-grade="A"]').first()).toBeVisible();
  await expect(browser.locator('.turn-grade[data-grade="A"] .turn-ghost[role="img"]').first()).toHaveAttribute(
    'aria-label',
    /0\.8x ta médiane/,
  );
  // Prime owns the RLM context: the app never compacts it by itself.
  expect(await calls(browser, 'compact_conversation')).toHaveLength(0);
});

test('RLM chat: Stop interrupts the turn through the RLM command', async ({ app, browser, screen }) => {
  await openApp(app);
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  const composer = browser.locator('textarea').first();
  await composer.fill('slow answer please');
  await composer.press('Enter');
  await expect(screen.getByText('w5', { exact: false })).toBeVisible();
  await browser.locator('.composer__send-label', { hasText: 'Arrêter' }).first().tap();
  await expect(browser.locator('.composer__send-label', { hasText: 'Envoyer' }).first()).toBeVisible();
  const stops = await calls(browser, 'stop_rlm_turn');
  expect(stops.length).toBeGreaterThanOrEqual(1);
  // The classic stop must never be used for an RLM conversation.
  expect(await calls(browser, 'stop_turn')).toHaveLength(0);
  // The stream really stopped: the last word never arrives.
  await new Promise((r) => setTimeout(r, 500));
  expect(await browser.locator('text=w399').count()).toBe(0);
});

test('RLM chat: reopening a saved conversation restores history and banner', async ({ app, browser, screen }) => {
  await openApp(app, { seedRlm: true });
  await expect(screen.getByText('Classic chat')).toBeVisible();
  // Separate histories: the RLM conversation lives under the RLM tab only.
  await expect(screen.getByText('Old RLM chat')).not.toBeVisible();
  await openRlmTab(browser);
  await screen.getByText('Old RLM chat').tap();
  await expect(screen.getByText("réponse persistée d'hier")).toBeVisible();
  // The Ask/Plan warning saved with the chat is still there after a restart.
  await expect(screen.getByText('The agent changed files in Ask mode: notes.md', { exact: false })).toBeVisible();
  await screen.getByText('RLM · confiance locale').tap();
  await expect(screen.getByText('/tmp/e2e-workspace-claakecode-rlm-old')).toBeVisible();
  // Switching back to the Chat tab restores the classic conversation, without the RLM banner.
  await openChatTab(browser);
  await expect(screen.getByText('Classic chat')).toBeVisible();
  await expect(screen.getByText('RLM · confiance locale')).not.toBeVisible();
});

test('RLM tab: empty state, then back to the agent chat', async ({ app, browser, screen }) => {
  await openApp(app);
  await expect(screen.getByText('Classic chat')).toBeVisible();
  await openRlmTab(browser);
  await expect(screen.getByText('Aucun chat RLM')).toBeVisible();
  await expect(browser.locator('.rlm-empty__cta')).toBeVisible();
  // Nothing is created just by opening the tab (a worktree is created only on demand).
  expect(await calls(browser, 'create_rlm_conversation')).toHaveLength(0);
  await surfaceOf(engine)!.page().screenshot({ path: '.e2e/shots/rlm-empty.png' });
  await openChatTab(browser);
  await expect(screen.getByText('Classic chat')).toBeVisible();
});

test('Auto Compute: one click hands the agent chat to a new RLM chat', async ({ app, browser, screen }) => {
  await openApp(app, { seedClassic: true });
  await expect(screen.getByText('Classic chat')).toBeVisible();
  await screen.getByRole('button', 'Auto Compute', { exact: false }).tap();

  // The RLM tab is now active on a new conversation titled after the source chat.
  await expect(screen.getByText('RLM · confiance locale')).toBeVisible();
  const row = '.conv-row[data-active="true"]';
  await expect(browser.locator(`${row} .conv-row__title`, { hasText: 'Classic chat' })).toBeVisible();
  await expect(browser.locator(`${row} .conv-row__sub`, { hasText: 'Auto Compute' })).toBeVisible();
  await expect(screen.getByText('RLM reply to: Auto Compute', { exact: false })).toBeVisible();
  // The handed-over message itself is visible as the first user message.
  const firstUser = await browser.evaluate(() => (document.querySelector('.chat-body') as HTMLElement).innerText);
  expect(firstUser.startsWith('Auto Compute from the agent chat')).toBe(true);

  const sends = await calls(browser, 'send_rlm_message');
  expect(sends).toHaveLength(1);
  expect(sends[0].input.text).toContain('quelle est la latence médiane ?');
  expect(sends[0].input.text).toContain('Il faut charger runs.csv');
  expect(sends[0].input.model).toMatchObject({ provider: 'anthropic' });
  expect(await calls(browser, 'send_message')).toHaveLength(0);
  await surfaceOf(engine)!.page().screenshot({ path: '.e2e/shots/auto-compute.png' });

  // The agent chat is untouched and still one click away.
  await openChatTab(browser);
  await expect(screen.getByText('Il faut charger runs.csv', { exact: false })).toBeVisible();
});

test('Settings: agent memory is listed, editable and deletable', async ({ app, browser, screen }) => {
  await openApp(app);
  await browser.locator('[title="Réglages"]').first().tap();
  await screen.getByRole('button', 'Python persistant', { exact: true }).tap();
  await expect(screen.getByText('Median latency')).toBeVisible();
  await expect(screen.getByText('runs.csv encoding')).toBeVisible();
  await surfaceOf(engine)!.page().screenshot({ path: '.e2e/shots/rlm-memory.png' });

  await screen.getByRole('button', 'Modifier').first().tap();
  await browser.locator('.rlm-memory__edit textarea').fill('Use p50, never the mean.');
  await screen.getByRole('button', 'Enregistrer').tap();
  await expect(screen.getByText('Use p50, never the mean.')).toBeVisible();
  expect(await calls(browser, 'edit_rlm_memory')).toHaveLength(1);

  const memory = surfaceOf(engine)!.page().locator('.rlm-memory__item').filter({ hasText: 'Median latency' });
  await memory.getByRole('button', { name: 'Supprimer', exact: true }).click();
  await memory.getByRole('button', { name: 'Confirmer la suppression', exact: true }).click();
  expect(await calls(browser, 'delete_rlm_memory')).toHaveLength(1);
});

test('Learn button: asks the RLM agent to consolidate through its memory API', async ({ app, browser, screen }) => {
  await openApp(app, { seedRlm: true });
  await openRlmTab(browser);
  await screen.getByText('Old RLM chat').tap();
  await browser.locator('button.chat-head__action', { hasText: 'Apprendre de ce chat' }).tap();
  const sent = await calls(browser, 'send_rlm_message');
  expect(sent).toHaveLength(1);
  expect(sent[0].input.text).toContain('rlm.harness');
  expect(sent[0].input.text).toContain('Never store secrets');
});

test('Claaky: empty editor greets, quick start opens a chat, Settings can turn him off', async ({ app, browser, screen }) => {
  await openApp(app);
  await expect(screen.getByText('Que faisons-nous ?')).toBeVisible();
  await new Promise((r) => setTimeout(r, 1500));
  await surfaceOf(engine)!.page().screenshot({ path: '.e2e/shots/claaky-empty.png' });

  await screen.getByRole('button', 'Calculer avec Claaky (RLM)').tap();
  expect(await calls(browser, 'create_rlm_conversation')).toHaveLength(1);

  await browser.locator('[title="Réglages"]').first().tap();
  await openClaakySettings();
  await expect(screen.getByText('Afficher Claaky', { exact: false })).toBeVisible();
  await new Promise((r) => setTimeout(r, 1200));
  await surfaceOf(engine)!.page().screenshot({ path: '.e2e/shots/claaky-settings.png' });
  // The companion block below reuses the toggle class: target Claaky's own checkbox by its label.
  await surfaceOf(engine)!.page().getByRole('checkbox', { name: 'Afficher Claaky et lui donner la parole' }).click();
  expect(await calls(browser, 'set_claaky_enabled')).toEqual([{ enabled: false }]);
});

test('Claaky follows the agent: working during a turn, done after, and every pose renders', async ({ app, browser, screen }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  await page.evaluate(() => {
    (window as any).__claakyStates = [];
    new MutationObserver(() => {
      const el = document.querySelector('.chat-head__claaky');
      const st = el?.getAttribute('data-state');
      const seen = (window as any).__claakyStates;
      if (st && seen[seen.length - 1] !== st) seen.push(st);
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-state'], childList: true });
  });
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  const composer = browser.locator('textarea').first();
  await composer.fill('bonjour claaky');
  await composer.press('Enter');
  await expect(screen.getByText('RLM reply to: bonjour claaky', { exact: false })).toBeVisible();
  await new Promise((r) => setTimeout(r, 800));
  const seen: string[] = await page.evaluate(() => (window as any).__claakyStates);
  expect(seen).toContain('working');
  expect(seen).toContain('done');
  // The 26 px header Claaky is flat: clay filters only from 48 px (GPU cost in long histories).
  const head = await page.evaluate(() => ({
    found: document.querySelectorAll('.chat-head__claaky').length,
    filters: document.querySelectorAll('.chat-head__claaky filter').length,
  }));
  expect(head.found).toBe(1);
  expect(head.filters).toBe(0);

  await browser.locator('[title="Réglages"]').first().tap();
  await openClaakySettings();
  const thumbnails = await page.evaluate(() => ({
    static: document.querySelectorAll('.claaky-settings__states svg[data-static="true"]').length,
    filters: document.querySelectorAll('.claaky-settings__states filter').length,
  }));
  expect(thumbnails.static).toBe(7);
  expect(thumbnails.filters).toBe(0);
  for (const [label, state] of [['Code', 'working'], ['Terminé', 'done'], ['Erreur', 'error'], ['Dort', 'sleeping']] as const) {
    await screen.getByRole('button', `Voir la pose : ${label}`).tap();
    await page.waitForFunction((st) => document.querySelector('.claaky-settings__preview .claaky')?.getAttribute('data-state') === st, state);
    await new Promise((r) => setTimeout(r, label === 'Terminé' ? 450 : 1100));
    await page.locator('.claaky-settings__preview').screenshot({ path: `.e2e/shots/claaky-pose-${label}.png` });
  }
});

test('Claaky 3D room: sprite canvas on the empty screen (no WebGL, no SVG filter), animation stays smooth', async ({ app }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  // Since the 3D room (311f530) the empty screen draws pre-rendered sprite sheets on a 2D canvas;
  // it becomes visible once its assets are loaded (otherwise it falls back to the SVG Claaky).
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.claaky-empty canvas.claaky-room__canvas') as HTMLCanvasElement | null;
    return !!canvas && canvas.style.opacity === '1';
  });
  const dom = await page.evaluate(() => ({
    canvases: document.querySelectorAll('.claaky-empty canvas.claaky-room__canvas').length,
    fallback: document.querySelectorAll('.claaky-empty svg.claaky').length,
    filters: document.querySelectorAll('.claaky-empty filter').length,
  }));
  expect(dom.canvases).toBe(1);
  expect(dom.fallback).toBe(0);
  expect(dom.filters).toBe(0);
  // Frame pacing while Claaky animates: count rAF frames for 3 s.
  // Passed as a string: the test bundler injects a `__name` helper into named functions, absent in the page.
  const stats: { fps: number; long: number } = await page.evaluate(`new Promise((resolve) => {
    let frames = 0, long = 0, last = performance.now();
    const t0 = last;
    function tick(t) {
      frames++;
      if (t - last > 50) long++;
      last = t;
      if (t - t0 < 3000) requestAnimationFrame(tick);
      else resolve({ fps: (frames * 1000) / (t - t0), long });
    }
    requestAnimationFrame(tick);
  })`);
  console.log('claaky 3D room frame pacing', JSON.stringify(stats));
  expect(stats.fps).toBeGreaterThan(20);
});


// Settings sections are buttons in the sections nav; the title bar has other buttons with similar names.
const openSection = async (name: RegExp) => {
  const page = surfaceOf(engine)!.page();
  await page.locator('[title="Réglages"]').first().click();
  await page.locator('nav[aria-label="Sections des réglages"] button', { hasText: name }).click();
  return page;
};
const count = (page: any, testId: string) => page.getByTestId(testId).count();

test('Report a bug without an account: send, logs preview and "Mes tickets"', async ({ app, browser }) => {
  await openApp(app);
  const page = await openSection(/^\s*Signaler un bug\s*$/);
  await page.getByText('Sans compte, seul cet ordinateur peut suivre le ticket.').waitFor();
  // Logs are opt-in: the preview only appears once the box is checked.
  expect(await count(page, 'logs-preview')).toBe(0);
  await page.getByPlaceholder("Que s'est-il passé ? Qu'attendiez-vous ?").fill('Le bouton Envoyer ne répond pas');
  await page.getByLabel('Joindre les logs').check();
  await page.getByText('fake log line').waitFor();
  await page.locator('section').getByRole('button', { name: 'Envoyer', exact: true }).click();
  await page.getByText('Signalement envoyé. Merci.').waitFor();
  await page.getByTestId('my-ticket').first().waitFor();
  expect(await count(page, 'my-ticket')).toBe(1);
  expect(await page.getByTestId('my-ticket').first().textContent()).toContain('Envoyé');
  const sent = await calls(browser, 'ticket_create');
  expect(sent).toEqual([{ input: { kind: 'bug', description: 'Le bouton Envoyer ne répond pas', screenshotPaths: [], includeLogs: true } }]);
});

test('Tickets admin: hidden for a normal account, visible for a super admin who changes a status', async ({ app, browser }) => {
  await openApp(app, { account: { login: 'octocat' }, seedTickets: true });
  let page = await openSection(/^\s*Compte\s*$/);
  await page.getByText('Connecté en tant que octocat').waitFor();
  expect(await page.locator('nav[aria-label="Sections des réglages"] button', { hasText: /^\s*Tickets\s*$/ }).count()).toBe(0);

  await openApp(app, { account: { login: 'admin-user', admin: true }, seedTickets: true });
  page = await openSection(/^\s*Tickets\s*$/);
  await page.getByTestId('admin-ticket').first().waitFor();
  expect(await count(page, 'admin-ticket')).toBe(2);
  await page.getByLabel('Rechercher').fill('Crash');
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="admin-ticket"]').length === 1);
  await page.getByLabel('Rechercher').fill('');
  await page.getByTestId('admin-ticket').filter({ hasText: 'Le bouton Envoyer' }).click();
  await page.getByTestId('admin-ticket-detail').waitFor();
  await page.getByTestId('admin-ticket-detail').getByLabel('Statut').selectOption('seen');
  await page.waitForFunction(() => (window as any).__mock.calls.some((c: any) => c.cmd === 'admin_ticket_update'));
  expect(await calls(browser, 'admin_ticket_update')).toEqual([{ input: { id: 't-old', status: 'seen' } }]);
  await page.getByRole('button', { name: 'Corriger' }).click();
  // The fix starts in a new RLM chat; the app then links that chat's worktree branch to the ticket.
  await expect(browser.locator('textarea').first()).toHaveValue('/fix-bug t-old /tmp/.claakecode/tickets/t-old.md');
  const created = await browser.evaluate(() => (window as any).__mock.calls.findIndex((c: any) => c.cmd === 'create_rlm_conversation'));
  const fixed = await browser.evaluate(() => (window as any).__mock.calls.findIndex((c: any) => c.cmd === 'admin_ticket_fix'));
  expect(created).toBeLessThan(fixed);
  expect(await calls(browser, 'admin_ticket_fix')).toEqual([{ input: { id: 't-old', conversationId: 'c-rlm-1' } }]);
});

test('Tickets admin: a fix that cannot link its branch says so and queues nothing', async ({ app, browser, screen }) => {
  await openApp(app, { account: { login: 'admin-user', admin: true }, seedTickets: true, ticketFixFails: true });
  const page = await openSection(/^\s*Tickets\s*$/);
  await page.getByTestId('admin-ticket').filter({ hasText: 'Le bouton Envoyer' }).click();
  await page.getByRole('button', { name: 'Corriger' }).click();
  await expect(screen.getByText("le ticket n'est pas lié à cette branche", { exact: false })).toBeVisible();
  expect(await browser.locator('textarea').first().inputValue()).toBe('');
});

const setTheme = (page: any, theme: 'light' | 'dark') =>
  page.evaluate((t: string) => document.documentElement.setAttribute('data-theme', t), theme);

test('Game layer: lesson cards get a rarity from the measured gain, candidates lie face down, switch off gives the plain list', async ({ app }) => {
  await openApp(app, { seedLessons: true });
  const page = await openSection(/^\s*Python persistant\s*$/);
  await page.locator('.lesson-card').first().waitFor();
  const cards: Array<{ title: string; rarity: string | null; faceDown: boolean; gain: string | null; buttons: number }> = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('.lesson-card')).map((el) => ({
      title: el.querySelector('strong')!.textContent!,
      rarity: el.getAttribute('data-rarity'),
      faceDown: el.getAttribute('data-face-down') === 'true',
      gain: el.querySelector('.lesson-card__gain')?.textContent ?? null,
      // Edit, validate and delete: native buttons, reachable with Tab.
      buttons: Array.from(el.querySelectorAll('button')).filter((b) => b.tabIndex >= 0).length,
    })),
  );
  expect(cards.map((c) => c.rarity)).toEqual(['epic', 'rare', 'common', null, null]);
  expect(cards.map((c) => c.faceDown)).toEqual([false, false, false, false, true]);
  expect(cards[1].gain).toBe('+25 points, 8 essais');
  expect(cards[3].gain).toBeNull();
  expect(cards.every((c) => c.buttons >= 3)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 1500 });
  await page.evaluate(() => document.getElementById('lessons-title')!.scrollIntoView({ block: 'start' }));
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(page, theme);
    await page.waitForTimeout(200);
    await page.screenshot({ path: `.e2e/shots/lesson-cards-${theme}.png` });
  }

  await page.evaluate(() => localStorage.setItem('claake.gameLayer', 'off'));
  await page.reload();
  await page.locator('[title="Réglages"]').first().click();
  await page.locator('nav[aria-label="Sections des réglages"] button', { hasText: /^\s*Python persistant\s*$/ }).click();
  await page.locator('.rlm-memory__item').first().waitFor();
  expect(await page.locator('.lesson-card').count()).toBe(0);
  expect(await page.locator('section[aria-labelledby="lessons-title"] .rlm-memory__item').count()).toBe(5);
  await setTheme(page, 'light');
  await page.setViewportSize({ width: 1280, height: 720 });
});

test('Game layer: the ghost of the median sits beside a verified turn and leaves with the switch off', async ({ app, browser, screen }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  const composer = browser.locator('textarea').first();
  await composer.fill('count python files');
  await composer.press('Enter');
  await expect(screen.getByText('RLM reply to', { exact: false })).toBeVisible();
  await expect(browser.locator('.turn-ghost').first()).toBeVisible();
  expect(await page.locator('.turn-ghost__median').first().evaluate((el) => (el as HTMLElement).style.left)).toBe('50%');
  expect(await page.locator('.turn-ghost__turn').first().evaluate((el) => (el as HTMLElement).style.left)).toBe('40%');

  await page.evaluate(() => localStorage.setItem('claake.gameLayer', 'off'));
  await page.reload();
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  await composer.fill('count python files');
  await composer.press('Enter');
  await expect(screen.getByText('RLM reply to', { exact: false })).toBeVisible();
  expect(await page.locator('.turn-grade').count()).toBe(0);
  expect(await page.locator('.turn-ghost').count()).toBe(0);
});

test('Game layer: sub-agents share one goal and the room celebrates only a verified turn', async ({ app, browser, screen }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  await page.locator('.claaky-empty canvas.claaky-room__canvas').waitFor();
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  const composer = browser.locator('textarea').first();
  const coop = page.locator('.claaky-room__coop');

  // The check fails: the sub-agents are counted, nobody is celebrated.
  await composer.fill('count python files together nocheck');
  await composer.press('Enter');
  await coop.waitFor();
  await expect(screen.getByText('RLM reply to: count python files together nocheck', { exact: false })).toBeVisible();
  await page.waitForTimeout(600);
  expect(await coop.innerText()).toBe('Même objectif · 2 terminés · 1 échec');
  expect(await coop.locator('strong').count()).toBe(0);

  // The check passes: celebrated, with an honest note about individual shares.
  await composer.fill('count python files together');
  await composer.press('Enter');
  await coop.locator('strong').waitFor();
  expect(await coop.innerText()).toContain('Résultat vérifié. La part de chaque agent n\'est pas mesurée.');
  // One Claaky lives in the room (the canvas): sub-agents never add more.
  expect(await page.locator('.claaky-room svg.claaky').count()).toBe(0);
  expect(await coop.innerText()).not.toMatch(/\d+\s*(points?|pts|série)/i);
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(page, theme);
    await page.waitForTimeout(200);
    await page.screenshot({ path: `.e2e/shots/claaky-coop-${theme}.png` });
  }
  await setTheme(page, 'light');

  // A new turn clears the celebration until its own check passes.
  await composer.fill('slow count');
  await composer.press('Enter');
  await page.waitForFunction(() => !document.querySelector('.claaky-room__coop strong'));

  await page.evaluate(() => localStorage.setItem('claake.gameLayer', 'off'));
  await page.reload();
  await page.locator('.claaky-empty canvas.claaky-room__canvas').waitFor();
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  await composer.fill('count python files together');
  await composer.press('Enter');
  await page.locator('.rlm-agents').getByText('2 terminés · 1 échec', { exact: false }).waitFor();
  await page.waitForTimeout(600);
  expect(await page.locator('.claaky-room__coop').count()).toBe(0);
});

test('Game layer: verified turns open Dungeon rooms in Claaky\'s room, a failed check opens none, the switch hides them', async ({ app, browser, screen }) => {
  await openApp(app);
  const page = surfaceOf(engine)!.page();
  await page.locator('.claaky-empty canvas.claaky-room__canvas').waitFor();
  expect(await page.locator('.claaky-room__dungeon').count()).toBe(0);
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  const composer = browser.locator('textarea').first();
  const send = async (text: string) => {
    await composer.fill(text);
    await composer.press('Enter');
    await expect(screen.getByText(`RLM reply to: ${text}`, { exact: false })).toBeVisible();
  };
  const rooms = page.locator('.claaky-room__room:not([data-state="shut"])');

  await send('count python files');
  await rooms.first().waitFor();
  expect(await rooms.count()).toBe(1);
  expect(await rooms.first().getAttribute('data-grade')).toBe('A');
  expect(await page.locator('.claaky-room__dungeon-hint').count()).toBe(0);

  await send('failing check please');
  await page.locator('.claaky-room__dungeon-hint').waitFor();
  expect(await rooms.count()).toBe(1);

  await send('count python files again');
  await page.waitForFunction(() => document.querySelectorAll('.claaky-room__room:not([data-state="shut"])').length === 2);
  expect(await page.locator('.claaky-room__dungeon-hint').count()).toBe(0);
  await page.screenshot({ path: '.e2e/shots/claaky-dungeon.png' });

  await page.evaluate(() => localStorage.setItem('claake.gameLayer', 'off'));
  await page.reload();
  await page.locator('.claaky-empty canvas.claaky-room__canvas').waitFor();
  await openRlmTab(browser);
  await browser.locator('.rlm-empty__cta').tap();
  await send('count python files');
  await page.waitForTimeout(600);
  expect(await page.locator('.claaky-room__dungeon').count()).toBe(0);
});

test('Game layer: reopening a saved RLM chat after a restart brings its Dungeon rooms back', async ({ app, browser, screen }) => {
  await openApp(app, { seedRlm: true, seedVerifiedTurns: ['S', null, 'B'] });
  const page = surfaceOf(engine)!.page();
  await page.locator('.claaky-empty canvas.claaky-room__canvas').waitFor();
  expect(await page.locator('.claaky-room__dungeon').count()).toBe(0);
  await openRlmTab(browser);
  await screen.getByText('Old RLM chat').tap();
  await expect(screen.getByText("réponse persistée d'hier")).toBeVisible();
  const rooms = page.locator('.claaky-room__room:not([data-state="shut"])');
  await page.waitForFunction(() => document.querySelectorAll('.claaky-room__room:not([data-state="shut"])').length === 3);
  expect(await rooms.evaluateAll((els) => els.map((el) => el.getAttribute('data-grade')))).toEqual(['S', 'none', 'B']);
  expect(await page.locator('.claaky-room__dungeon-hint').count()).toBe(0);

  // Reload the window: the stored turns are read again, not kept in the page.
  await page.reload();
  await page.locator('.claaky-empty canvas.claaky-room__canvas').waitFor();
  await openRlmTab(browser);
  await screen.getByText('Old RLM chat').tap();
  await page.waitForFunction(() => document.querySelectorAll('.claaky-room__room:not([data-state="shut"])').length === 3);

  await page.evaluate(() => localStorage.setItem('claake.gameLayer', 'off'));
  await page.reload();
  await page.locator('.claaky-empty canvas.claaky-room__canvas').waitFor();
  await openRlmTab(browser);
  await screen.getByText('Old RLM chat').tap();
  await expect(screen.getByText("réponse persistée d'hier")).toBeVisible();
  await page.waitForTimeout(600);
  expect(await page.locator('.claaky-room__dungeon').count()).toBe(0);
});
