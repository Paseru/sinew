import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openTaff } from './taffMock';

/** Fake files of the project "Classe", and what the fake agent writes in Creations during a turn. */
const MOCK = `
  const files = {
    Documents: [
      { path: 'Documents/Programme.pdf', name: 'Programme.pdf', kind: 'pdf', size: 52000, modifiedMs: 3000 },
      { path: 'Documents/notes.txt', name: 'notes.txt', kind: 'text', size: 24, modifiedMs: 2000 },
      { path: 'Documents/Élèves.xlsx', name: 'Élèves.xlsx', kind: 'sheet', size: 9000, modifiedMs: 1000 },
    ],
    Creations: [],
  };
  const all = () => [...files.Documents, ...files.Creations];
  const dto = (d) => ({ ...d, fullPath: '/home/e2e/Claake Taff/Projets/Classe/' + d.path });
  const realFetch = window.fetch.bind(window);
  window.fetch = (url, init) => String(url).endsWith('notes.txt') ? Promise.resolve(new Response('Penser aux sorties de juin.')) : realFetch(url, init);
  Object.assign(window.__taff.handlers, {
    taff_list_documents: ({ folder, sinceMs }) => files[folder].filter((d) => sinceMs === null || d.modifiedMs >= sinceMs).map(dto),
    taff_import_documents: ({ sources }) => sources.map((s, i) => {
      const name = s.split('/').pop();
      const doc = { path: 'Documents/' + name, name, kind: 'text', size: 10, modifiedMs: 5000 + i };
      files.Documents.unshift(doc);
      return dto(doc);
    }),
    taff_rename_document: ({ path, name }) => {
      const doc = all().find((d) => d.path === path);
      const ext = doc.name.slice(doc.name.lastIndexOf('.'));
      Object.assign(doc, { name: name + ext, path: 'Documents/' + name + ext });
    },
    taff_trash_document: ({ path }) => void (files.Documents = files.Documents.filter((d) => d.path !== path)),
    taff_open_document: () => null,
    taff_reveal_document: () => null,
    'plugin:dialog|open': () => ['/home/e2e/Bureau/Planning.txt'],
  });
  window.__taffDocs = files;
`;

const open = (app: any) => openTaff(app, { projects: [{ id: 'p1', name: 'Classe' }], tools: ['bash'] }, MOCK);
const calls = (page: any, cmd: string) => page.evaluate(`window.__taff.calls.filter((c) => c.cmd === '${cmd}').map((c) => c.args)`);

test('Taff documents: add, preview, rename and delete a document', async ({ app, screen, browser }) => {
  const page = await open(app);
  await screen.getByText('Classe', { exact: true }).first().tap();
  await screen.getByText('Documents', { exact: true }).tap();
  const rows = page.locator('.taff-docs__row');
  await expect(screen.getByText('Programme.pdf', { exact: true }).first()).toBeVisible();
  expect(await rows.count()).toBe(3);
  expect(await rows.first().innerText()).toContain('Programme.pdf');
  expect(await page.locator('.taff-docs').innerText()).not.toContain('/home/e2e');

  // The dev server answers with a web page here: the frame must hold a PDF blob, never the page itself.
  await rows.first().locator('.taff-docs__main').click();
  await expect(browser.locator('.taff-docs__preview iframe').first()).toBeVisible();
  expect(await page.locator('.taff-docs__preview iframe').getAttribute('src')).toMatch(/^blob:/);

  await rows.nth(1).locator('.taff-docs__main').click();
  await expect(screen.getByText('Penser aux sorties de juin.')).toBeVisible();
  await page.screenshot({ path: '.e2e/shots/taff-documents-light.png' });
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/taff-documents-dark.png' });
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'light')");

  await rows.nth(2).locator('.taff-docs__main').click();
  await expect(screen.getByText("Pas d'aperçu pour ce type de fichier.")).toBeVisible();

  await screen.getByText('Ajouter').tap();
  await expect(screen.getByText('Planning.txt', { exact: true }).first()).toBeVisible();
  expect(await rows.count()).toBe(4);
  expect(await calls(page, 'taff_import_documents')).toEqual([{ space: '/home/e2e/Claake Taff/Projets/Classe', sources: ['/home/e2e/Bureau/Planning.txt'] }]);

  await page.locator('[aria-label="Renommer : Élèves.xlsx"]').click();
  expect(await page.locator('.taff-dialog input').inputValue()).toBe('Élèves');
  await page.locator('.taff-dialog input').fill('Liste CM2');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await expect(screen.getByText('Liste CM2.xlsx', { exact: true }).first()).toBeVisible();

  await page.locator('[aria-label="Supprimer : notes.txt"]').click();
  await page.locator('.taff-dialog button[type="submit"]').click();
  await page.waitForTimeout(300);
  expect(await rows.count()).toBe(3);
  expect(await page.locator('.taff-docs').innerText()).not.toContain('notes.txt');
});

test('Taff documents: a turn shows a card for each new creation and the tab lists them', async ({ app, screen, browser }) => {
  const page = await open(app);
  await screen.getByText('Classe', { exact: true }).first().tap();
  const composer = browser.locator('.taff textarea').first();
  await composer.fill('Fais-moi une fiche');
  await composer.press('Enter');
  await expect(screen.getByText('Je travaille sur le résultat…')).toBeVisible();
  await page.evaluate(`window.__taffDocs.Creations.push({ path: 'Creations/Fiche.docx', name: 'Fiche.docx', kind: 'document', size: 3000, modifiedMs: Date.now() + 1000 })`);
  await page.evaluate('window.__taff.finish()');
  const card = page.locator('.taff-docs-cards__card');
  await expect(screen.getByText('Fiche.docx', { exact: true }).first()).toBeVisible();
  expect(await card.count()).toBe(1);
  await page.waitForTimeout(600);
  await page.screenshot({ path: '.e2e/shots/taff-documents-card-light.png' });
  await card.getByText('Ouvrir').click();
  await card.getByText('Voir dans le dossier').click();
  expect(await calls(page, 'taff_open_document')).toEqual([{ space: '/home/e2e/Claake Taff/Projets/Classe', path: 'Creations/Fiche.docx' }]);
  expect((await calls(page, 'taff_reveal_document')).length).toBe(1);

  await screen.getByText('Créations', { exact: true }).tap();
  await expect(screen.getByText('Fiche.docx', { exact: true }).last()).toBeVisible();
  expect(await page.locator('.taff-docs__row').count()).toBe(1);
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/taff-documents-creations-dark.png' });
});

test('Taff documents: the free conversations have the cards too, without tabs', async ({ app, screen, browser }) => {
  const page = await open(app);
  await page.evaluate(`window.__taff.handlers.taff_list_documents = ({ sinceMs }) => [{ path: 'Creations/Menu.pdf', name: 'Menu.pdf', kind: 'pdf', size: 1, modifiedMs: sinceMs + 1, fullPath: '/x' }]`);
  const composer = browser.locator('.taff textarea').first();
  await composer.fill('Un menu');
  await composer.press('Enter');
  await expect(screen.getByText('Je travaille sur le résultat…')).toBeVisible();
  await page.evaluate('window.__taff.finish()');
  await expect(screen.getByText('Menu.pdf', { exact: true }).first()).toBeVisible();
  expect(await page.locator('.taff-project [role="tab"]').count()).toBe(0);
});
