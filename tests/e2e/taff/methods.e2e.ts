import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openTaff } from './taffMock';

/** Fake backend of the methods slice. Rules are tested in Rust; this only has to behave like a small store. */
function installMethodsMock() {
  const w = window as any;
  const methods: any[] = [];
  let counter = 0;
  const packs = [
    { id: 'teaching', title: 'Enseignement', description: '', methodTitles: ['Contrôle ou évaluation', 'Préparation d\'une séance'] },
    { id: 'coaching', title: 'Coaching sportif', description: '', methodTitles: ['Séance d\'entraînement'] },
  ];
  const installed = new Set<string>();
  w.__taff.leftOut = [] as string[];
  Object.assign(w.__taff.handlers, {
    taff_methods: () => ({ methods: structuredClone(methods), leftOut: w.__taff.leftOut, maxMethodChars: 2000, maxPromptChars: 8000 }),
    taff_save_method: ({ draft }: any) => {
      const found = methods.find((m) => m.id === draft.id);
      if (found) return Object.assign(found, draft);
      const method = { ...draft, id: `m-${++counter}`, enabled: true };
      methods.push(method);
      return method;
    },
    taff_set_method_enabled: ({ id, enabled }: any) => void (methods.find((m) => m.id === id).enabled = enabled),
    taff_delete_method: ({ id }: any) => void methods.splice(methods.findIndex((m) => m.id === id), 1),
    taff_method_packs: () => packs.map((p) => ({ ...p, installed: installed.has(p.id) })),
    taff_install_pack: ({ packId }: any) => {
      installed.add(packId);
      if (packId === 'teaching') {
        methods.push({ id: `m-${++counter}`, title: 'Contrôle ou évaluation', when: 'Quand je demande un contrôle.', how: 'A4, sur 20.', enabled: true, projectId: null });
      }
    },
    taff_method_from_reply: () => ({ title: 'Compte rendu', when: 'Après une réunion.', how: 'Une page, actions en tableau.', projectId: null }),
  });
}
const withMethods = `(${installMethodsMock.toString()})();`;
const calls = (page: any, cmd: string) => page.evaluate(`window.__taff.calls.filter((c) => c.cmd === '${cmd}').map((c) => c.args)`);

test('Méthodes: install a template, edit, switch off, use and delete a method', async ({ app, screen, browser }) => {
  const page = await openTaff(app, {}, withMethods);
  await screen.getByText('Méthodes').tap();
  await expect(screen.getByText('Rien pour l\'instant.', { exact: false })).toBeVisible();
  await page.screenshot({ path: '.e2e/shots/taff-methods-empty-light.png' });

  await page.locator('[aria-label="Ajouter : Enseignement"]').click();
  await expect(browser.locator('.taff-methods__list li', { hasText: 'Contrôle ou évaluation' }).first()).toBeVisible();
  expect(await page.locator('[aria-label="Déjà ajouté : Enseignement"]').isDisabled()).toBe(true);

  await page.locator('[aria-label="Modifier : Contrôle ou évaluation"]').click();
  await page.locator('.taff-dialog input').first().fill('Contrôle de maths');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await expect(browser.locator('.taff-methods__list li', { hasText: 'Contrôle de maths' }).first()).toBeVisible();
  await page.screenshot({ path: '.e2e/shots/taff-methods-light.png' });
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/taff-methods-dark.png' });

  await page.locator('[aria-label="Activer « Contrôle de maths »"]').click();
  await expect(browser.locator('.taff-methods__list li[data-off]').first()).toBeVisible();
  expect(await page.locator('.taff-methods__list li[data-off] button', { hasText: 'Utiliser' }).count()).toBe(0);
  await page.locator('[aria-label="Activer « Contrôle de maths »"]').click();
  await page.locator('.taff-methods__list li', { hasText: 'Contrôle de maths' }).getByText('Utiliser').click();
  await expect(browser.locator('.taff textarea').first()).toBeVisible();
  expect(await page.locator('.taff textarea').first().inputValue()).toBe('Utilise ma façon de faire « Contrôle de maths ».');

  await screen.getByText('Méthodes').tap();
  await page.locator('[aria-label="Supprimer : Contrôle de maths"]').click();
  await page.locator('.taff-dialog button[type="submit"]').click();
  await expect(screen.getByText('Rien pour l\'instant.', { exact: false })).toBeVisible();
});

test('Méthodes: methods that do not fit in the prompt are named', async ({ app, screen, browser }) => {
  const page = await openTaff(app, {}, `${withMethods} window.__taff.handlers.taff_install_pack({ packId: 'teaching' });`);
  await page.evaluate("window.__taff.leftOut = ['m-1']");
  await screen.getByText('Méthodes').tap();
  await expect(browser.locator('.taff-methods__warning')).toContainText('Claaky n\'utilise pas « Contrôle ou évaluation »');
});

test('Retenir cette façon de faire: the form opens filled, and nothing is saved before the click', async ({ app, screen, browser }) => {
  const page = await openTaff(app, {}, withMethods);
  expect(await page.locator('.taff-remember').count()).toBe(0);
  const composer = browser.locator('.taff textarea').first();
  await composer.fill('Fais le compte rendu de la réunion.');
  await composer.press('Enter');
  await page.evaluate('window.__taff.finish()');
  await expect(screen.getByText('Réponse à : Fais le compte rendu de la réunion.')).toBeVisible();
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/taff-remember-light.png' });

  await screen.getByText('Retenir cette façon de faire').tap();
  await page.evaluate('window.__taff.finish()');
  await expect(browser.locator('.taff-dialog input').first()).toBeVisible();
  expect(await page.locator('.taff-dialog input').first().inputValue()).toBe('Compte rendu');
  expect(await page.locator('.taff-dialog textarea').inputValue()).toBe('Une page, actions en tableau.');
  expect(await calls(page, 'taff_save_method')).toEqual([]);
  await page.screenshot({ path: '.e2e/shots/taff-remember-form-light.png' });

  await page.locator('.taff-dialog button[type="submit"]').click();
  await page.locator('.taff-dialog').waitFor({ state: 'detached' });
  expect(await calls(page, 'taff_save_method')).toHaveLength(1);
});

test('Retenir cette façon de faire: a stopped turn frees the button', async ({ app, screen, browser }) => {
  const page = await openTaff(app, {}, withMethods);
  const composer = browser.locator('.taff textarea').first();
  await composer.fill('Fais le compte rendu de la réunion.');
  await composer.press('Enter');
  await page.evaluate('window.__taff.finish()');
  await screen.getByText('Retenir cette façon de faire').tap();
  await page.evaluate('window.__taff.stop()');
  await expect(screen.getByText('Claaky n\'a pas pu écrire cette façon de faire.', { exact: false })).toBeVisible();
  expect(await page.locator('.taff-remember button', { hasText: 'Retenir' }).isEnabled()).toBe(true);
});

test('A new project can start from a template, for this project only', async ({ app, screen, browser }) => {
  const page = await openTaff(app, {}, withMethods);
  await browser.locator('[aria-label="Nouveau projet"]').tap();
  await page.locator('.taff-dialog input').fill('Classe de CM2');
  await page.locator('.taff-dialog select').selectOption('teaching');
  await page.screenshot({ path: '.e2e/shots/taff-new-project-pack-light.png' });
  await screen.getByText('Créer le projet').tap();
  await expect(browser.locator('.taff-project h1')).toHaveText('Classe de CM2');
  const [install] = await calls(page, 'taff_install_pack');
  expect(install).toMatchObject({ packId: 'teaching', lang: 'fr' });
  expect(install.projectId).toMatch(/^p-/);
});
