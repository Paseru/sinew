import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openTaff } from './taffMock';

/** A project where the fake agent has just made a page, and a fake sharing server. */
const MOCK = `
  const page = "<body style='margin:0;padding:56px;background:#f6f1e4;font:26px/1.5 system-ui'><h1>Quiz des fractions</h1><p>Combien font 1/2 + 1/4 ?</p>";
  const creations = [];
  let link = null;
  let others = [{ id: 'old', name: 'Planning de juin.pdf' }];
  // The app adds its own ending to the address: the open comment hides it.
  window.__TAURI_INTERNALS__.convertFileSrc = (path, scheme) => scheme === 'claake-page' ? 'data:text/html;charset=utf-8,' + encodeURIComponent(page) + '<!--' : path;
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.__copied = text; } } });
  Object.assign(window.__taff.handlers, {
    taff_list_documents: ({ folder, sinceMs }) => folder === 'Documents' ? [] : creations.filter((d) => sinceMs === null || d.modifiedMs >= sinceMs),
    taff_links: () => ({ current: link, others }),
    taff_share: () => window.__offline ? Promise.reject('offline') : (link = { id: 'new', url: 'https://partage.test/abc#cle', upToDate: true }),
    taff_unshare: ({ id }) => { if (id === 'new') link = null; else others = others.filter((o) => o.id !== id); },
  });
  window.__pages = { creations, change: () => (link.upToDate = false) };
`;

test('Taff pages: a page is shown in the chat, opened, shared, updated and stopped', async ({ app, screen, browser }) => {
  const page = await openTaff(app, { projects: [{ id: 'p1', name: 'Classe' }] }, MOCK);
  await screen.getByText('Classe', { exact: true }).first().tap();
  const composer = browser.locator('.taff textarea').first();
  await composer.fill('Fais un quiz sur les fractions');
  await composer.press('Enter');
  await page.waitForFunction("window.__taff.calls.some((c) => c.cmd === 'send_message')");
  await page.evaluate("window.__pages.creations.push({ path: 'Creations/Quiz des fractions.html', name: 'Quiz des fractions.html', kind: 'page', size: 900, modifiedMs: Date.now() + 1000, fullPath: '/x/Quiz.html' })");
  await page.evaluate('window.__taff.finish()');

  const card = page.locator('.taff-page-card');
  await card.waitFor();
  const small = card.locator('iframe');
  // No access to the app: the frame may run scripts, but never as part of this window.
  expect(await small.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-modals');
  expect(await card.innerText()).not.toMatch(/html/i);
  await page.waitForTimeout(600);
  await page.screenshot({ path: '.e2e/shots/taff-page-card-light.png' });

  await card.locator('button', { hasText: 'Ouvrir' }).click();
  await page.frameLocator('.taff-viewer iframe').getByText('Combien font').waitFor();
  await page.screenshot({ path: '.e2e/shots/taff-page-viewer-light.png' });
  await page.locator('.taff-viewer > header button', { hasText: 'Partager' }).click();

  const dialog = page.locator('.taff-dialog');
  const press = (words: string) => dialog.locator('button', { hasText: words }).first().click();
  await page.evaluate('window.__offline = true');
  await press('Créer le lien');
  await dialog.getByText('Vérifie ta connexion, puis réessaie.').waitFor();
  await page.evaluate('window.__offline = false');
  await press('Créer le lien');
  await press('Copier le lien');
  await dialog.getByText('Lien copié').waitFor();
  expect(await page.evaluate('window.__copied')).toBe('https://partage.test/abc#cle');
  await page.screenshot({ path: '.e2e/shots/taff-page-share-light.png' });

  await dialog.locator('summary').click();
  await dialog.locator('li button').click();
  await dialog.getByText('Partage arrêté.').waitFor();
  expect(await dialog.locator('li').count()).toBe(0);
  await press('Arrêter le partage');
  await dialog.locator('button', { hasText: 'Créer le lien' }).waitFor();
  expect(await page.evaluate("window.__taff.calls.filter((c) => c.cmd === 'taff_unshare').map((c) => c.args.id)")).toEqual(['old', 'new']);
});

test('Taff pages: a changed page offers to update its link', async ({ app, screen }) => {
  const page = await openTaff(app, { projects: [{ id: 'p1', name: 'Classe' }] }, MOCK);
  await page.evaluate("window.__pages.creations.push({ path: 'Creations/Quiz.html', name: 'Quiz.html', kind: 'page', size: 900, modifiedMs: 1000, fullPath: '/x/Quiz.html' })");
  await screen.getByText('Classe', { exact: true }).first().tap();
  await screen.getByText('Créations', { exact: true }).tap();
  await page.locator('[aria-label="Partager : Quiz.html"]').click();
  const dialog = page.locator('.taff-dialog');
  await dialog.locator('button', { hasText: 'Créer le lien' }).click();
  await dialog.locator('button', { hasText: 'Copier le lien' }).waitFor();
  expect(await dialog.locator('button', { hasText: 'Mettre à jour' }).count()).toBe(0);
  await page.evaluate("document.querySelector('.taff-dialog').close()");
  await page.evaluate("window.__pages.change(); document.documentElement.setAttribute('data-theme', 'dark')");
  await page.locator('[aria-label="Partager : Quiz.html"]').click();
  await dialog.getByText('Le lien montre encore l\'ancienne version.').waitFor();
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/taff-page-update-dark.png' });
  await dialog.locator('button', { hasText: 'Mettre à jour' }).click();
  expect(await page.evaluate("window.__taff.calls.filter((c) => c.cmd === 'taff_share').length")).toBe(2);
});
