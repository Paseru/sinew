import { test, surfaceOf } from '@e2e-dev/web';
import { expect } from 'e2e';
import { engine } from './engine';
import { installTauriMock } from './tauriMock';

test('Settings no longer offers an Embeddings section', async ({ app, browser, screen }) => {
  await app.open('/');
  const page = surfaceOf(engine)!.page();
  await page.addInitScript({
    content: `var __name = (f) => f; (${installTauriMock.toString()})(${JSON.stringify({})});`,
  });
  await page.reload();
  await expect(screen.getByText('Classic chat')).toBeVisible();
  await browser.locator('[title="Réglages"]').first().tap();
  await expect(screen.getByText('Skills', { exact: false })).toBeVisible();
  await expect(screen.getByText('Embeddings', { exact: false })).not.toBeVisible();
  await expect(browser.locator('.settings-pane__nav-item--embedding')).not.toBeVisible();
});
