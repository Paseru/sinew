import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openTaff } from './taffMock';

/** Fake backend of the automations: same shapes as the Tauri commands. */
const MOCK = `
  (() => {
    const w = window;
    const FREE = '/home/e2e/Claake Taff/Conversations';
    const next = Date.now() + 86400000;
    let counter = 0;
    const list = [{
      id: 'a-stopped', title: 'Courriels du soir', request: 'Résume mes courriels', spacePath: FREE,
      schedule: { repeat: { kind: 'daily' }, hour: 18, minute: 30 }, enabled: false, lastRunMs: Date.now() - 3600000,
      lastResult: 'failed', lastConversation: null, offReason: 'failures', nextRunMs: null,
    }];
    const find = (id) => list.find((a) => a.id === id);
    Object.assign(w.__taff.handlers, {
      taff_automations: () => structuredClone(list),
      taff_create_automation: ({ draft }) => {
        const automation = { ...draft, id: 'a-' + (++counter), enabled: true, lastRunMs: null, lastResult: null,
          lastConversation: null, offReason: null, nextRunMs: next };
        list.push(automation);
        return automation;
      },
      taff_update_automation: ({ id, draft }) => void Object.assign(find(id), draft),
      taff_enable_automation: ({ id, enabled }) => void Object.assign(find(id), { enabled, offReason: null, nextRunMs: enabled ? next : null }),
      taff_delete_automation: ({ id }) => void list.splice(list.findIndex((a) => a.id === id), 1),
      taff_run_automation: async ({ id }) => {
        const input = { workspacePath: find(id).spacePath };
        const [conversation] = await w.__TAURI_INTERNALS__.invoke('list_conversations', { input });
        Object.assign(find(id), { lastRunMs: Date.now(), lastResult: 'done', lastConversation: conversation.id });
        return 'started';
      },
    });
  })();
`;

const calls = (page: any, cmd: string) =>
  page.evaluate(`window.__taff.calls.filter((c) => c.cmd === '${cmd}').map((c) => c.args)`);

test('Taff automations: create, test, open the result, switch off and delete', async ({ app, screen, browser }) => {
  const page = await openTaff(app, {}, MOCK);
  await page.locator('.taff-side__page', { hasText: 'Automatisations' }).click();
  await expect(screen.getByText('Arrêtée après 3 échecs de suite', { exact: false })).toBeVisible();
  await expect(screen.getByText("L'application doit être ouverte", { exact: false })).toBeVisible();
  await expect(screen.getByText('abonnement', { exact: false })).toBeVisible();
  await page.screenshot({ path: '.e2e/shots/taff-automations-light.png' });

  await screen.getByText('Nouvelle automatisation').first().click();
  await page.locator('.taff-dialog input').first().fill('Planning de la semaine');
  await page.locator('.taff-dialog textarea').fill('Prépare le planning.');
  await page.locator('.taff-dialog select[aria-label="Quand ?"]').selectOption('weekly');
  await page.locator('.taff-dialog [aria-label="mardi"]').click();
  await page.screenshot({ path: '.e2e/shots/taff-automations-form-light.png' });
  await page.locator('.taff-dialog button[type="submit"]').click();
  await expect(screen.getByText('Chaque lundi et mardi à 08:00', { exact: false })).toBeVisible();
  const [created] = await calls(page, 'taff_create_automation');
  expect(created.draft).toEqual({
    title: 'Planning de la semaine', request: 'Prépare le planning.', spacePath: '/home/e2e/Claake Taff/Conversations',
    schedule: { repeat: { kind: 'weekly', days: [1, 2] }, hour: 8, minute: 0 },
  });

  await page.locator('.taff-auto li', { hasText: 'Planning de la semaine' }).getByText('Tester maintenant').click();
  await expect(screen.getByText("C'est parti", { exact: false })).toBeVisible();
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/taff-automations-dark.png' });

  await page.locator('.taff-auto li', { hasText: 'Planning de la semaine' }).getByText('Voir la conversation').click();
  await expect(browser.locator('.taff-chat')).toBeVisible();
  await page.locator('.taff-side__page', { hasText: 'Automatisations' }).click();

  await page.locator('[aria-label="Désactiver : Planning de la semaine"]').click();
  await page.waitForTimeout(300);
  expect(await page.locator('.taff-auto li').nth(1).innerText()).toContain('Désactivée');
  expect(await calls(page, 'taff_enable_automation')).toEqual([{ id: 'a-1', enabled: false }]);

  await page.locator('[aria-label="Supprimer : Planning de la semaine"]').click();
  await page.locator('.taff-dialog button[type="submit"]').click();
  await page.waitForTimeout(300);
  expect(await page.locator('.taff-auto').innerText()).not.toContain('Planning de la semaine');
});
