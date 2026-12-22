import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openTaff } from './taffMock';

const calls = (page: any, cmd: string) => page.evaluate(`window.__taff.calls.filter((c) => c.cmd === '${cmd}').map((c) => c.args)`);

test('Claaky: one conversation that Claaky also writes in', async ({ app, screen, browser }) => {
  const page = await openTaff(app, { projects: [{ id: 'p1', name: 'Classe' }] });
  const row = page.locator('.taff-side__claaky li');
  await row.waitFor();
  expect(await row.innerText()).not.toContain('Nouveau');

  // Something new while the user is elsewhere: the row says so, and nothing opens by itself.
  await page.evaluate("window.__taff.claakySays('Julie attend ta réponse avant midi. Je te prépare un message ?')");
  await row.getByText('Nouveau').waitFor();
  expect(await page.locator('.taff-chat').innerText()).not.toContain('Julie');
  await page.waitForTimeout(400);
  await page.screenshot({ path: '.e2e/shots/claaky-news-light.png' });

  await row.locator('button').first().click();
  await expect(screen.getByText(/Julie attend ta réponse avant midi/)).toBeVisible();
  expect(await page.locator('.taff-chat').innerText()).not.toContain('Vérification');
  await page.waitForFunction("window.__taff.calls.some((c) => c.cmd === 'taff_companion_seen')");
  await page.waitForFunction("!document.querySelector('.taff-side__claaky').innerText.includes('Nouveau')");
  expect(await page.locator('.taff-side__chats li').count()).toBe(0);
  await page.screenshot({ path: '.e2e/shots/claaky-chat-light.png' });

  // While the conversation is open, the next message shows up on its own.
  await page.evaluate("window.__taff.claakySays('Ton rendez-vous de 15 h passe à 16 h.')");
  await expect(screen.getByText(/Ton rendez-vous de 15 h passe à 16 h/)).toBeVisible();

  // A new conversation never replaces this one: it opens among the others.
  await screen.getByText('Nouvelle conversation', { exact: true }).first().tap();
  await page.waitForFunction("document.querySelector('.taff-side__projects [data-active=true]')?.innerText.includes('Sans projet')");
  const composer = browser.locator('.taff textarea').first();
  await composer.fill('Autre chose');
  await composer.press('Enter');
  await page.waitForFunction("window.__taff.calls.some((c) => c.cmd === 'send_message')");
  const [sent]: any = await calls(page, 'send_message');
  expect(sent.input.workspacePath).toBe('/home/e2e/Claake Taff/Conversations');
});

test('Claaky: the user chooses what it watches', async ({ app, screen }) => {
  const page = await openTaff(app, {}, `window.__taff.handlers.taff_apps_list = () => ({ catalogue: [], spaces: [], connected: [
    { id: 'app-gmail', name: 'Gmail', signedIn: true, access: { everywhere: false, spaces: ['claaky'] } },
    { id: 'app-notion', name: 'Notion', signedIn: true, access: { everywhere: false, spaces: ['p1'] } },
  ] });`);
  await page.locator('.taff-side__claaky button').first().click();
  await page.locator('.taff-welcome__starts button', { hasText: 'Choisir ce que tu surveilles' }).click();
  const form = page.locator('.taff-follow');
  await form.getByText('Gmail').waitFor();
  expect(await form.innerText()).not.toContain('Notion');
  await form.locator('input[type="checkbox"]').check();
  await form.locator('input[type="time"]').fill('07:30');
  await form.locator('select').selectOption('4');
  await form.locator('textarea').fill('La sortie de juin');
  await form.locator('button[type="submit"]').click();
  await expect(screen.getByText("C'est noté.")).toBeVisible();
  expect(await calls(page, 'taff_companion_set')).toEqual([{ settings: { morning: 450, everyHours: 4, follow: 'La sortie de juin', english: false } }]);
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/claaky-follow-light.png' });

  await form.locator('button', { hasText: 'Faire le point maintenant' }).click();
  await expect(screen.getByText(/Le point arrive dans la conversation/)).toBeVisible();
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/claaky-follow-dark.png' });
});

test('Claaky: nothing can be written before the right conversation is there', async ({ app, browser }) => {
  // The run of an automation is the latest conversation of the space, and the disk is slow.
  const page = await openTaff(app, {}, `
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'load_conversation') await new Promise((go) => { window.__go = go; });
      return invoke(cmd, args);
    };
    window.__taff.aside('Courses du soir');`);
  await page.locator('.taff-side__claaky button').first().click();
  await page.waitForFunction('window.__go');
  expect(await page.locator('.taff-chat').isVisible()).toBe(false);
  await page.evaluate('window.__go()');
  await page.locator('.taff-chat').waitFor({ state: 'visible' });
  const composer = browser.locator('.taff textarea').first();
  await composer.fill('Bonjour');
  await composer.press('Enter');
  await page.waitForFunction("window.__taff.calls.some((c) => c.cmd === 'send_message')");
  const [sent]: any = await calls(page, 'send_message');
  const main = await page.evaluate('window.__taff.handlers.taff_companion().conversation');
  expect(sent.input.conversationId).toBe(main);
});

test('Claaky: a message stays new until the user is there', async ({ app, screen }) => {
  const page = await openTaff(app);
  const row = page.locator('.taff-side__claaky li');
  await row.locator('button').first().click();
  await page.locator('.taff-chat').waitFor({ state: 'visible' });
  await page.evaluate("window.__taff.away(true); window.__taff.claakySays('Il est 14 h : appelle Paul.')");
  await expect(screen.getByText(/appelle Paul/)).toBeVisible();
  await row.getByText('Nouveau').waitFor();
  // A second message while the user is still away shows up too.
  await page.evaluate("window.__taff.claakySays('Paul vient de répondre.')");
  await expect(screen.getByText(/Paul vient de répondre/)).toBeVisible();
  expect(await calls(page, 'taff_companion_seen')).toEqual([]);

  // On another page of Taff, being there is not reading.
  await page.locator('.taff-side__page', { hasText: 'Automatisations' }).click();
  await page.evaluate('window.__taff.away(false)');
  await page.waitForTimeout(300);
  expect(await calls(page, 'taff_companion_seen')).toEqual([]);
  await row.locator('button').first().click();
  await page.waitForFunction("!document.querySelector('.taff-side__claaky').innerText.includes('Nouveau')");

  // In Claake Code, only a dot says it.
  const taff = page.locator('.app-mode button', { hasText: 'Taff' });
  await page.locator('.app-mode button', { hasText: 'Code' }).click();
  await page.locator('.taff').waitFor({ state: 'detached' });
  expect(await taff.getAttribute('data-news')).toBe(null);
  await page.evaluate("window.__taff.claakySays('Réunion dans dix minutes.')");
  await page.locator('.app-mode button[data-news]').waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/claaky-dot-code.png' });
  await taff.click();
  await page.locator('.taff-side__claaky').getByText('Nouveau').waitFor();
});

test('Claaky: a run that waits for the user opens, then its answer is in the long conversation', async ({ app, screen }) => {
  const page = await openTaff(app, {}, `
    const run = window.__taff.aside('Commander les fournitures');
    window.__run = run;
    window.__taff.handlers.taff_automations = () => [{ id: 'a1', title: 'Fournitures', request: 'Commande.', spacePath: '/home/e2e/Claake Taff/Claaky',
      schedule: { repeat: { kind: 'daily' }, hour: 9, minute: 0 }, enabled: true, lastRunMs: Date.now(), lastResult: null, lastConversation: run.id,
      offReason: null, nextRunMs: Date.now() + 3600000 }];`);
  await page.locator('.taff-side__page', { hasText: 'Automatisations' }).click();
  await page.locator('.taff-auto li').getByText('Voir la conversation').click();
  await page.locator('.taff-chat').getByText('Commander les fournitures').waitFor();
  await page.evaluate("window.__taff.claakySays('Les fournitures sont commandées.'); window.__run.gone()");
  await expect(screen.getByText(/Les fournitures sont commandées/)).toBeVisible();
  await page.waitForFunction("window.__taff.calls.some((c) => c.cmd === 'taff_companion_seen')");
});
