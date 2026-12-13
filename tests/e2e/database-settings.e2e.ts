import { test, surfaceOf } from '@e2e-dev/web';
import { expect } from 'e2e';
import { engine } from './engine';
import { installTauriMock, type MockOptions } from './tauriMock';

const SOURCE = { id: 'db-1', name: 'main', connectionString: 'postgres://u:secret@localhost:5432/app' };

async function openDatabaseSettings(app: { open: (path: string) => Promise<unknown> }, browser: any, screen: any, options: MockOptions = {}) {
  await app.open('/');
  const page = surfaceOf(engine)!.page();
  await page.addInitScript({
    content: `var __name = (f) => f; (${installTauriMock.toString()})(${JSON.stringify({ databaseSources: [SOURCE], ...options })});`,
  });
  await page.reload();
  await expect(screen.getByText('Classic chat')).toBeVisible();
  await browser.locator('[title="Réglages"]').first().tap();
  await screen.getByRole('button', 'Base de données', { exact: false }).first().tap();
  await expect(browser.locator('.settings-pane__detail-title-input')).toHaveValue('main');
}

const calls = (browser: any, cmd: string) =>
  browser.evaluate(
    // Tauri serializes invoke arguments and omits fields set to undefined.
    (name: string) =>
      JSON.parse(JSON.stringify((window as any).__mock.calls.filter((c: any) => c.cmd === name).map((c: any) => c.args))),
    cmd,
  );

test('Database settings: a successful test shows the ok tone in French', async ({ app, browser, screen }) => {
  await openDatabaseSettings(app, browser, screen);
  await screen.getByRole('button', 'Tester la connexion', { exact: true }).tap();
  const status = browser.locator('.settings-pane__status');
  await expect(status).toContainText('Connexion réussie');
  await expect(status).toHaveAttribute('data-tone', 'ok');
});

test('Database settings: a failed test shows the error tone and a French prefix', async ({ app, browser, screen }) => {
  await openDatabaseSettings(app, browser, screen, { databaseTestFails: true });
  await screen.getByRole('button', 'Tester la connexion', { exact: true }).tap();
  const status = browser.locator('.settings-pane__status');
  await expect(status).toContainText('Échec de la connexion');
  await expect(status).toHaveAttribute('data-tone', 'error');
});

test('Database settings: testing an edited draft keeps the edit', async ({ app, browser, screen }) => {
  await openDatabaseSettings(app, browser, screen);
  await browser.locator('.settings-pane__detail-title-input').fill('renamed');
  await screen.getByRole('button', 'Tester la connexion', { exact: true }).tap();
  await expect(browser.locator('.settings-pane__status')).toContainText('Connexion réussie');
  await expect(browser.locator('.settings-pane__detail-title-input')).toHaveValue('renamed');
  const tested = await calls(browser, 'test_database_connection');
  expect(tested.length).toBe(1);
  expect(tested[0].input.source.name).toBe('renamed');
});

test('Database settings: Saved stays visible after saving', async ({ app, browser, screen }) => {
  await openDatabaseSettings(app, browser, screen);
  await browser.locator('.settings-pane__detail-title-input').fill('renamed');
  await screen.getByRole('button', 'Enregistrer', { exact: true }).tap();
  const status = browser.locator('.settings-pane__status');
  await expect(status).toContainText('Enregistré');
  await expect(status).toHaveAttribute('data-tone', 'ok');
});

test('Database settings: an out-of-range limit is reported instead of being changed', async ({ app, browser, screen }) => {
  await openDatabaseSettings(app, browser, screen);
  await browser.locator('input[type="number"]').first().fill('50000');
  await screen.getByRole('button', 'Enregistrer', { exact: true }).tap();
  await expect(browser.locator('.settings-pane__status')).toContainText('entre 1 et 10000');
  expect(await calls(browser, 'save_database_settings')).toEqual([]);
});
