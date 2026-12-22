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
