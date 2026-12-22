import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openTaff } from './taffMock';

/** Fake commands of the Applications slice: a sign-in the test moves forward by hand. */
function installAppsMock() {
  const w = window as any;
  const names: Record<string, string> = {};
  const connected = new Map<string, any>();
  const catalogue = [
    { id: 'notion', name: 'Notion', benefitFr: 'Retrouve et complète tes pages et tes notes.', benefitEn: 'x', category: 'notes', needsKey: false },
    { id: 'todoist', name: 'Todoist', benefitFr: 'Ajoute et range tes tâches du jour.', benefitEn: 'x', category: 'tasks', needsKey: false },
    { id: 'gmail', name: 'Gmail', benefitFr: 'Retrouve tes e-mails, prépare et envoie des réponses.', benefitEn: 'x', category: 'google', needsKey: true },
  ].map((app) => ({ ...app, serverId: `app-${app.id}` }));
  let login = 'idle';
  Object.assign(w.__taff.handlers, {
    taff_apps_list: () => ({
      connected: [...connected.values()],
      catalogue: catalogue.map((app) => ({ ...app, connected: connected.has(app.serverId) })),
      spaces: [{ id: 'free', name: '' }, { id: 'p1', name: 'Coaching' }],
    }),
    taff_apps_prepare: ({ input }: any) => {
      if (input.url !== undefined && !input.url.startsWith('https://')) return Promise.reject('address_invalid');
      const id = input.appId ? `app-${input.appId}` : 'app-custom-1';
      names[id] = input.appId ? catalogue.find((app) => app.id === input.appId)!.name : input.name;
      return id;
    },
    taff_apps_allow: ({ id, everywhere, spaces }: any) => {
      connected.set(id, { id, name: names[id], access: { everywhere, spaces }, signedIn: true });
      return { everywhere, spaces };
    },
    taff_apps_save_google_key: ({ id }: any) => {
      if (!id.trim().endsWith('.apps.googleusercontent.com')) return Promise.reject('key_invalid');
      catalogue.forEach((app) => (app.needsKey = false));
      return null;
    },
    taff_apps_remove: ({ id }: any) => void connected.delete(id),
    get_mcp_oauth_status: () => ({ connected: login === 'connected', connectionState: login === 'idle' ? 'disconnected' : login }),
    start_mcp_oauth_login_command: () => {
      login = 'connecting';
      return { loginId: 'l1', authUrl: 'https://example.com/login' };
    },
    cancel_mcp_oauth_login: () => {
      login = 'idle';
      return { connected: false, connectionState: 'disconnected' };
    },
    open_external_url_command: () => null,
  });
  w.__taff.setLogin = (state: string) => (login = state);
}

/** Waits until the text of `selector` contains `words` (or no longer does, with `present` false). */
async function seen(page: any, selector: string, words: string, present = true) {
  for (let i = 0; i < 40; i++) {
    const text: string = await page.locator(selector).first().innerText().catch(() => '');
    if (text.includes(words) === present) return;
    await page.waitForTimeout(150);
  }
  throw new Error(`${present ? 'Missing' : 'Still there'}: ${words}`);
}

const open = async (app: any) => {
  const page = await openTaff(app, { projects: [{ id: 'p1', name: 'Coaching' }] }, `(${installAppsMock.toString()})();`);
  await page.locator('.taff-side__page', { hasText: 'Applications' }).click();
  return page;
};

test('Taff applications: connect one in the browser, allowed only where chosen', async ({ app }) => {
  const page = await open(app);
  await seen(page, '.taff-apps', 'Ajoute et range tes tâches du jour.');
  await page.screenshot({ path: '.e2e/shots/taff-apps-list-light.png' });

  await page.locator('.taff-apps__list li', { hasText: 'Notion' }).locator('button', { hasText: 'Connecter' }).click();
  await seen(page, '.taff-dialog', 'Où Claaky peut-il s\'en servir ?');
  await page.locator('.taff-dialog label', { hasText: 'Coaching' }).locator('input').check();
  await page.screenshot({ path: '.e2e/shots/taff-apps-choose-light.png' });
  await page.locator('.taff-dialog button[type="submit"]').click();
  await seen(page, '.taff-dialog', 'Une page s\'est ouverte dans ton navigateur');
  await page.screenshot({ path: '.e2e/shots/taff-apps-waiting-light.png' });
  expect(await page.evaluate("window.__taff.calls.some((c) => c.cmd === 'open_external_url_command')")).toBe(true);

  await page.evaluate("window.__taff.setLogin('connected')");
  const row = page.locator('.taff-apps__list li', { hasText: 'Notion' }).first();
  await seen(page, '.taff-apps', 'Dans : Conversations sans projet, Coaching');
  expect(await page.locator('.taff-apps__list li', { hasText: 'Notion' }).count()).toBe(1);
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/taff-apps-list-dark.png' });

  await row.locator('button', { hasText: 'Déconnecter' }).click();
  await page.locator('.taff-dialog button[type="submit"]').click();
  await seen(page, '.taff-apps', 'Dans :', false);
});

test('Taff applications: a cancelled or failed sign-in says so and connects nothing', async ({ app }) => {
  const page = await open(app);
  const button = (words: string) => page.locator('.taff-dialog button', { hasText: words });
  const start = async () => {
    await page.locator('.taff-apps__list li', { hasText: 'Todoist' }).locator('button', { hasText: 'Connecter' }).click();
    await button('Se connecter dans le navigateur').click();
    await seen(page, '.taff-dialog', 'Une page s\'est ouverte dans ton navigateur');
  };
  await start();
  await button('Annuler').click();
  await seen(page, '.taff-dialog', 'Rien n\'a été connecté.');
  await page.screenshot({ path: '.e2e/shots/taff-apps-cancelled-light.png' });
  await button('Fermer').click();

  await start();
  await page.evaluate("window.__taff.setLogin('error')");
  await seen(page, '.taff-dialog', 'Vérifie ta connexion internet');
  await button('Fermer').click();
  expect(await page.locator('.taff-apps button', { hasText: 'Déconnecter' }).count()).toBe(0);
  expect(await page.evaluate("window.__taff.calls.filter((c) => c.cmd === 'taff_apps_remove').length")).toBe(2);
});

test('Taff applications: an address added by hand must be https', async ({ app }) => {
  const page = await open(app);
  const field = (label: string) => page.locator('.taff-dialog label', { hasText: label }).locator('input');
  await page.locator('.taff-apps__other').click();
  await field('Nom').fill('Mon outil');
  await field('Adresse').fill('http://example.com');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await seen(page, '.taff-dialog', 'L\'adresse doit commencer par https://');
  await field('Adresse').fill('https://example.com/mcp');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await seen(page, '.taff-dialog', 'Une page s\'est ouverte dans ton navigateur');
});

test('Taff applications: Gmail is found by what it does and asks once for a Google key', async ({ app }) => {
  const page = await open(app);
  await page.locator('.taff-apps__search').fill('pronote');
  await seen(page, '.taff-apps', 'Aucune application pour « pronote »');
  await page.locator('.taff-apps__search').fill('e-mails');
  await seen(page, '.taff-apps', 'Todoist', false);
  await page.locator('.taff-apps__list li', { hasText: 'Gmail' }).locator('button', { hasText: 'Connecter' }).click();
  await seen(page, '.taff-dialog', 'Google demande une clé gratuite');

  const field = (label: string) => page.locator('.taff-dialog label', { hasText: label }).locator('input');
  await field('ID client').fill('abc');
  await field('Code secret').fill('GOCSPX-x');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await seen(page, '.taff-dialog', 'Ces codes ne vont pas.');
  await page.screenshot({ path: '.e2e/shots/taff-apps-key-light.png' });
  await field('ID client').fill('1-a.apps.googleusercontent.com');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await seen(page, '.taff-dialog', 'Où Claaky peut-il s\'en servir ?');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await seen(page, '.taff-dialog', 'Une page s\'est ouverte dans ton navigateur');
});
