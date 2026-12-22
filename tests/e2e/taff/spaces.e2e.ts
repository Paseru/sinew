import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openTaff } from './taffMock';

test('Taff: a question in the free conversations shows words only', async ({ app, screen, browser }) => {
  const page = await openTaff(app, { tools: ['bash'] });
  await expect(screen.getByText('On travaille sur quoi ?')).toBeVisible();
  await page.screenshot({ path: '.e2e/shots/taff-home-light.png' });
  const composer = browser.locator('.taff textarea').first();
  await composer.fill('Combien font 3 classes de 27 ?');
  await composer.press('Enter');
  await expect(screen.getByText('Je travaille sur le résultat…')).toBeVisible();
  await page.evaluate('window.__taff.finish()');
  await expect(screen.getByText('Réponse à : Combien font 3 classes de 27 ?')).toBeVisible();
  expect(await page.locator('.taff-main').innerText()).not.toContain('secret.py');
  expect(await page.locator('.taff .composer__picker[data-kind="mode"]').isVisible()).toBe(false);
  expect(await page.locator('.taff-side__chats').innerText()).toContain('Combien font 3 classes');
  await page.screenshot({ path: '.e2e/shots/taff-chat-light.png' });
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/taff-chat-dark.png' });
});

test('Taff: create, rename then archive a project', async ({ app, screen, browser }) => {
  const page = await openTaff(app, { projects: [{ id: 'p1', name: 'Coaching' }] });
  await browser.locator('[aria-label="Nouveau projet"]').tap();
  await page.locator('.taff-dialog input').fill('Classe de CM2');
  await page.locator('.taff-dialog textarea').fill('Préparer mes cours.');
  await screen.getByText('Créer le projet').tap();
  await expect(browser.locator('.taff-project h1')).toHaveText('Classe de CM2');
  expect(await page.evaluate("window.__taff.calls.find((c) => c.cmd === 'taff_create_project').args")).toEqual({
    kind: 'everyday', name: 'Classe de CM2', goal: 'Préparer mes cours.',
  });

  const row = (name: string) => page.locator('.taff-side .taff-row', { hasText: name }).first();
  await row('Classe de CM2').hover();
  await page.locator('[aria-label="Renommer : Classe de CM2"]').first().click();
  await page.locator('.taff-dialog input').fill('CM2 2027');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await expect(browser.locator('.taff-project h1')).toHaveText('CM2 2027');

  await row('CM2 2027').hover();
  await page.locator('[aria-label="Archiver le projet : CM2 2027"]').click();
  await page.locator('.taff-dialog button[type="submit"]').click();
  await expect(screen.getByText('On travaille sur quoi ?')).toBeVisible();
  expect(await page.locator('.taff-side').innerText()).not.toContain('CM2 2027');
  expect(await page.locator('.taff-side').innerText()).toContain('Coaching');
});

test('The conversations look the same in Taff and in Code', async ({ app, screen, browser }) => {
  const page = await openTaff(app, {
    projects: [{ id: 'p1', name: 'Classe de CM2' }, { id: 'p2', name: 'Coaching' }],
    conversations: [
      { title: 'Préparer la réunion de rentrée', minutesAgo: 0 },
      { title: 'Exercices sur les fractions pour jeudi', minutesAgo: 12 },
      { title: 'Lettre aux parents', minutesAgo: 190 },
      { title: 'Budget de la sortie', minutesAgo: 1600 },
      { title: 'Idées de jeux de cour', minutesAgo: 14000 },
    ],
  });
  await expect(screen.getByText('Lettre aux parents')).toBeVisible();
  await browser.locator('.taff textarea').first().fill('Bonjour');
  await browser.locator('.taff textarea').first().press('Enter');
  await expect(browser.locator('.taff-side__chats .conv-row__spinner')).toBeVisible();
  await page.locator('.taff-side__chats .conv-row').nth(2).hover();
  await page.screenshot({ path: '.e2e/shots/taff-side-light.png' });
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/taff-side-dark.png' });
  await page.evaluate("window.__taff.finish(); document.documentElement.setAttribute('data-theme', 'light')");

  const look = (list: string) => page.evaluate(`(() => {
    const row = document.querySelector('${list} .conv-row[data-active="true"]');
    const css = (el, names) => names.map((name) => getComputedStyle(el)[name]);
    const [box, list] = [row.getBoundingClientRect(), row.closest('.sidebar__body').getBoundingClientRect()];
    return [
      [box.height, box.left - list.left, list.right - box.right],
      css(row, ['minHeight', 'padding', 'gap', 'borderRadius', 'boxShadow']),
      css(row.querySelector('.conv-row__title'), ['fontFamily', 'fontSize', 'fontWeight']),
      css(row.querySelector('.conv-row__time'), ['fontSize']),
      css(row.querySelector('.conv-row__sub'), ['fontSize']),
      Boolean(row.querySelector('.conv-row__avatar svg')),
    ];
  })()`);
  const inTaff = await look('.taff-side__chats');
  await page.locator('.taff .app-mode button').first().click();
  await expect(browser.locator('.app-code .conv-row[data-active="true"]')).toBeVisible();
  await page.screenshot({ path: '.e2e/shots/code-side-light.png' });
  expect(inTaff).toEqual(await look('.app-code'));
});

test('The switch goes from Taff to Code and back without losing the draft in Code', async ({ app, screen, browser }) => {
  const page = await openTaff(app);
  await expect(screen.getByText('On travaille sur quoi ?')).toBeVisible();
  await page.locator('.taff .app-mode button').first().click();
  await expect(screen.getByText('Classic chat')).toBeVisible();
  await page.locator('.app-code textarea').first().fill('brouillon');
  await page.locator('.app-code .app-mode button').nth(1).click();
  await expect(screen.getByText('On travaille sur quoi ?')).toBeVisible();
  await page.locator('.taff .app-mode button').first().click();
  expect(await page.locator('.app-code textarea').first().inputValue()).toBe('brouillon');
});
