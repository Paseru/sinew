import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openTaff } from './taffMock';

/** Fake memory files. `window.__memory.agentAdds(text)` plays the agent writing a bullet meanwhile. */
function installMemoryMock(seed: { goal: string; items: string[]; groups: { title: string; lines: string[] }[]; personal: string[] }) {
  const w = window as any;
  let version = 1;
  const project = { goal: seed.goal, items: [...seed.items], groups: seed.groups };
  let personal = [...seed.personal];
  const memory = () => ({ ...structuredClone(project), version: String(version) });
  w.__memory = { elsewhere: {} as Record<string, unknown>, agentAdds: (text: string) => { project.items.push(text); version++; } };
  Object.assign(w.__taff.handlers, {
    taff_space_memory: ({ spacePath }: any) => (spacePath.includes('/Projets/') ? memory() : { ...structuredClone(w.__memory.elsewhere[spacePath] ?? { goal: '', items: [], groups: [] }), version: '1' }),
    taff_save_space_memory: ({ spacePath, goal, items, version: seen }: any) => {
      if (!spacePath.includes('/Projets/')) return { saved: true, memory: { goal, items, groups: [], version: '2' } };
      if (seen !== String(version)) return { saved: false, memory: memory() };
      Object.assign(project, { goal, items });
      version++;
      return { saved: true, memory: memory() };
    },
    taff_personal_memory: () => [...personal],
    taff_save_personal_memory: ({ items }: any) => (personal = [...items]),
  });
}

const open = (app: any, seed: Partial<Parameters<typeof installMemoryMock>[0]> = {}) =>
  openTaff(app, { projects: [{ id: 'p1', name: 'Coaching' }] }, `(${installMemoryMock.toString()})(${JSON.stringify({
    goal: 'Préparer les séances.', items: ['Tutoie les joueurs', 'Réponses courtes'],
    groups: [{ title: 'Contacts', lines: ['Marie : comptable'] }], personal: [], ...seed,
  })});`);

const itemsOf = (page: any) => () => page.locator('.memory-list li > span').allInnerTexts();
const saves = (page: any) => page.evaluate("window.__taff.calls.filter((c) => c.cmd === 'taff_save_space_memory').map((c) => c.args)");

test('Taff memory: the user corrects what Claaky remembers about a project', async ({ app, browser }) => {
  const page = await open(app);
  const items = itemsOf(page);
  await page.locator('.taff-side .taff-row', { hasText: 'Coaching' }).first().locator('.taff-row__open').click();
  await page.getByRole('tab', { name: 'Mémoire' }).click();
  await expect(browser.locator('.memory textarea')).toHaveValue('Préparer les séances.');
  await expect(browser.locator('.memory-list')).toContainText('Tutoie les joueurs');
  await expect(browser.locator('.memory__group')).toContainText('Marie : comptable');
  await page.screenshot({ path: '.e2e/shots/taff-memory-light.png' });
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/taff-memory-dark.png' });

  await page.locator('[aria-label="Modifier : Réponses courtes"]').click();
  await page.locator('.taff-dialog input').fill('Réponses détaillées');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await page.locator('.memory-list > .taff-btn').click();
  await page.locator('.taff-dialog input').fill('Pas de jargon');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await page.locator('[aria-label="Supprimer : Tutoie les joueurs"]').click();
  await page.locator('.taff-dialog button[type="submit"]').click();
  await expect.poll(items).toEqual(['Réponses détaillées', 'Pas de jargon']);

  await page.locator('.memory textarea').fill('Suivre mes joueurs.');
  await page.locator('.memory__save button').click();
  await expect.poll(() => page.locator('.memory__save button').isDisabled()).toBe(true);
  const last = (await saves(page)).at(-1);
  expect({ space: last.spacePath.split('/').at(-1), goal: last.goal, items: last.items }).toEqual({ space: 'Coaching', goal: 'Suivre mes joueurs.', items: ['Réponses détaillées', 'Pas de jargon'] });
});

test('Taff memory: what the agent wrote meanwhile is never overwritten', async ({ app, browser }) => {
  const page = await open(app);
  const items = itemsOf(page);
  await page.locator('.taff-side .taff-row', { hasText: 'Coaching' }).first().locator('.taff-row__open').click();
  await page.getByRole('tab', { name: 'Mémoire' }).click();
  await expect(browser.locator('.memory-list li').first()).toBeVisible();
  expect(await items()).toHaveLength(2);

  await page.evaluate("window.__memory.agentAdds('Séance le jeudi'); window.dispatchEvent(new Event('focus'))");
  await expect.poll(items).toHaveLength(3);

  await page.evaluate("window.__memory.agentAdds('Équipe U15')");
  await page.locator('.memory-list > .taff-btn').click();
  await page.locator('.taff-dialog input').fill('Pas de jargon');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await expect(browser.locator('.memory__notice')).toContainText('Claaky venait de modifier sa mémoire');
  await expect.poll(items).toEqual(['Tutoie les joueurs', 'Réponses courtes', 'Séance le jeudi', 'Équipe U15']);
});

test('Taff memory: the personal page lists what holds in every project', async ({ app, browser }) => {
  const page = await open(app);
  const items = itemsOf(page);
  await page.locator('.taff-side__page', { hasText: 'Ce que Claaky sait de moi' }).click();
  await expect(browser.locator('.memory-list__empty')).toContainText('Ajoute ce que Claaky doit savoir sur toi');
  await page.screenshot({ path: '.e2e/shots/taff-personal-empty-light.png' });
  await page.locator('.memory-list > .taff-btn').click();
  await page.locator('.taff-dialog input').fill('Je suis professeur de sport');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await expect.poll(items).toEqual(['Je suis professeur de sport']);
  await page.screenshot({ path: '.e2e/shots/taff-personal-light.png' });
});

test('Taff memory: what was kept outside of the projects can be corrected too', async ({ app, browser }) => {
  const page = await open(app);
  await page.evaluate(`Object.assign(window.__memory.elsewhere, {
    '/home/e2e/Claake Taff/Claaky': { goal: '', items: ['Paul est mon collègue'], groups: [] },
  })`);
  await page.locator('.taff-side__page', { hasText: 'Ce que Claaky sait de moi' }).click();
  await expect(browser.locator('.memory')).toContainText('Retenu en parlant avec Claaky');
  // Nothing was kept in the free conversations: no empty section for them.
  await expect(browser.locator('.memory')).not.toContainText('conversations sans projet');
  await page.screenshot({ path: '.e2e/shots/taff-personal-kept-light.png' });
  await page.locator('[aria-label="Supprimer : Paul est mon collègue"]').click();
  await page.locator('.taff-dialog button[type="submit"]').click();
  await expect.poll(async () => (await saves(page)).map(({ spacePath, items }: any) => [spacePath.split('/').at(-1), items])).toEqual([['Claaky', []]]);
});

test('Taff memory: the chat tells what Claaky just kept', async ({ app, browser }) => {
  const page = await open(app, { items: [] });
  await page.locator('.taff-side .taff-row', { hasText: 'Coaching' }).first().locator('.taff-row__open').click();
  await page.locator('.composer textarea').fill('Retiens que la séance est le jeudi');
  await page.locator('.composer textarea').press('Enter');
  await expect.poll(() => page.evaluate("window.__taff.calls.some((c) => c.cmd === 'send_message')")).toBe(true);
  await page.evaluate(`(() => {
    const { input } = window.__taff.calls.find((c) => c.cmd === 'send_message').args;
    const send = (event) => window.__taff.emit('agent-event', { workspaceId: input.workspacePath, conversationId: input.conversationId, event });
    const lines = [{ kind: 'context', text: '## À retenir' }, { kind: 'added', text: '- Séance le jeudi' }];
    send({ type: 'tool_started', id: 'keep', name: 'edit_file' });
    send({ type: 'tool_finished', id: 'keep', output: 'ok', is_error: false, file_changes: [{ relativePath: 'AGENTS.md', kind: 'modified', summary: '', binary: false, truncated: false, lines }] });
    window.__memory.agentAdds('Séance le jeudi');
    window.__taff.finish();
  })()`);
  await expect(browser.locator('.memory-kept')).toContainText('Claaky a retenu : Séance le jeudi');
  await page.screenshot({ path: '.e2e/shots/taff-kept-light.png' });
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/taff-kept-dark.png' });
  await page.locator('.memory-kept button').click();
  await expect(browser.locator('.memory-list')).toContainText('Séance le jeudi');
});
