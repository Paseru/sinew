import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openTaff } from './taffMock';

const MOCK = `
  let sources = [
    { id: 'arXiv:2310.08560', title: 'MemGPT: Towards LLMs as Operating Systems', url: 'https://arxiv.org/abs/2310.08560', readMs: 1766000000000 },
    { id: 'https://docs.example.com/cache', title: 'Prompt caching', url: 'https://docs.example.com/cache', readMs: 1765000000000 },
  ];
  const automations = [];
  Object.assign(window.__taff.handlers, {
    taff_sources: ({ space }) => space.endsWith('Agents') ? sources : [],
    taff_remove_source: ({ id }) => void (sources = sources.filter((s) => s.id !== id)),
    taff_automations: () => automations,
    taff_create_automation: ({ draft }) => { automations.push({ id: 'a1', ...draft }); return automations[0]; },
    open_external_url_command: () => null,
  });
`;
const PROJECTS = [{ id: 'r1', name: 'Agents', kind: 'research' as const }, { id: 'p1', name: 'Classe' }];
const calls = (page: any, cmd: string) => page.evaluate(`window.__taff.calls.filter((c) => c.cmd === '${cmd}').map((c) => c.args)`);

test('Research: its own topics and questions, apart from the everyday projects', async ({ app, screen, browser }) => {
  const page = await openTaff(app, { projects: PROJECTS, tools: ['search_papers'] }, MOCK);
  const side = page.locator('.taff-side');
  await side.getByText('Classe').waitFor();
  expect(await side.innerText()).not.toContain('Agents');

  await screen.getByText('Recherche', { exact: true }).tap();
  await side.getByText('Agents').waitFor();
  expect(await side.innerText()).toMatch(/Sujets[\s\S]*Questions rapides/);
  expect(await side.innerText()).not.toContain('Classe');
  await page.waitForTimeout(500);
  await page.screenshot({ path: '.e2e/shots/research-light.png' });

  await page.locator('.taff-welcome__starts button', { hasText: 'Vérifier' }).click();
  const composer = browser.locator('.taff textarea').first();
  await expect(composer).toHaveValue(/Cette affirmation est-elle vraie/);
  await composer.press('Enter');
  await expect(screen.getByText('Je cherche dans les articles…')).toBeVisible();
  const sent: any = await calls(page, 'send_message');
  expect(sent[0].input.workspacePath).toBe('/home/e2e/Claake Taff/Recherche');
  await page.evaluate('window.__taff.finish()');

  await page.locator('[aria-label="Nouveau sujet"]').click();
  await page.locator('.taff-dialog input').fill('Évaluation');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await side.getByText('Évaluation').waitFor();
  expect(((await calls(page, 'taff_create_project')) as any)[0].kind).toBe('research');

  // Each mode comes back to the space it left.
  await screen.getByText('Taff', { exact: true }).tap();
  await side.getByText('Classe').waitFor();
  expect(await page.locator('.taff-project').count()).toBe(0);
  await screen.getByText('Recherche', { exact: true }).tap();
  await page.locator('.taff-project h1', { hasText: 'Évaluation' }).waitFor();
});

test('Research: the sources really read, and a weekly watch in one click', async ({ app, screen }) => {
  const page = await openTaff(app, { mode: 'research', projects: PROJECTS }, MOCK);
  await screen.getByText('Agents', { exact: true }).first().tap();
  await screen.getByText('Sources', { exact: true }).tap();
  const rows = page.locator('.taff-sources li');
  await rows.first().waitFor();
  expect(await rows.count()).toBe(2);
  await rows.first().locator('.taff-sources__open').click();
  expect(await calls(page, 'open_external_url_command')).toEqual([{ input: { url: 'https://arxiv.org/abs/2310.08560' } }]);

  await page.locator('.taff-sources button', { hasText: 'Suivre ce sujet chaque semaine' }).click();
  await expect(screen.getByText('Suivi chaque semaine : réglable dans Automatisations.')).toBeVisible();
  const [created]: any = await calls(page, 'taff_create_automation');
  expect(created.draft.title).toBe('Veille : Agents');
  expect(created.draft.spacePath).toBe('/home/e2e/Claake Taff/Projets/Agents');
  expect(created.draft.schedule).toEqual({ repeat: { kind: 'weekly', days: [1] }, hour: 8, minute: 0 });
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/research-sources-dark.png' });

  await page.locator('[aria-label="Retirer de la liste : Prompt caching"]').click();
  await page.waitForFunction("document.querySelectorAll('.taff-sources li').length === 1");
});

test('Research: an answer shows the citations that nobody opened', async ({ app, screen, browser }) => {
  const page = await openTaff(app, { mode: 'research', projects: PROJECTS }, MOCK);
  await screen.getByText('Agents', { exact: true }).first().tap();
  const composer = browser.locator('.taff textarea').first();
  await composer.fill('Compare arXiv:2310.08560 et arXiv:2401.00001');
  await composer.press('Enter');
  await expect.poll(async () => ((await calls(page, 'send_message')) as any).length).toBe(1);
  await page.evaluate('window.__taff.finish()');
  await expect(browser.locator('.taff-unread')).toHaveText('Cité sans avoir été ouvert, à vérifier : arXiv:2401.00001');
  await page.waitForTimeout(400);
  await page.screenshot({ path: '.e2e/shots/research-unread-light.png' });
});
