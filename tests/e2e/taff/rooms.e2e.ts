import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openTaff } from './taffMock';

/** A fake server of discussions, in the page. */
const MOCK = `
  const rooms = [];
  const messages = new Map();
  const changed = () => window.__taff.emit('taff-rooms-changed', null);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { window.__copied = text; } } });
  const say = (id, message) => {
    const list = messages.get(id);
    list.push({ n: list.length + 1, at: Date.now(), mine: false, ...message });
    const room = rooms.find((r) => r.id === id);
    room.last = list.at(-1);
    if (!room.last.mine) room.unread += 1;
    changed();
  };
  const open = (name, owner) => {
    const id = 'r' + (rooms.length + 1);
    rooms.unshift({ id, name, myName: 'William', link: 'https://partage.test/s/' + id + '#cle&' + name, owner, line: 'online', unread: 0, last: null });
    messages.set(id, []);
    changed();
    return id;
  };
  Object.assign(window.__taff.handlers, {
    taff_rooms: () => structuredClone(rooms),
    taff_room_messages: ({ id }) => structuredClone(messages.get(id) ?? []),
    taff_room_create: ({ name }) => open(name, true),
    taff_room_join: ({ link }) => link.startsWith('https://partage.test/s/') ? open('Réunion', false) : Promise.reject('link_invalid'),
    taff_room_send: ({ id, kind, text, note }) => say(id, { mine: true, name: 'William', kind, text, ...(note && { note }) }),
    taff_room_seen: ({ id }) => { const room = rooms.find((r) => r.id === id); if (room?.unread) { room.unread = 0; changed(); } },
    taff_room_leave: ({ id }) => { rooms.splice(rooms.findIndex((r) => r.id === id), 1); changed(); },
  });
  window.__rooms = { say, open };
`;
const calls = (page: any, cmd: string) => page.evaluate(`window.__taff.calls.filter((c) => c.cmd === '${cmd}').map((c) => c.args)`);

test('Taff discussions: an answer of Claaky goes to a colleague, who replies', async ({ app, screen, browser }) => {
  const page = await openTaff(app, {}, MOCK);
  const composer = browser.locator('.taff textarea').first();
  await composer.fill('Propose un horaire de départ');
  await composer.press('Enter');
  await page.waitForFunction("window.__taff.calls.some((c) => c.cmd === 'send_message')");
  expect(await page.locator('.taff-answer').count()).toBe(0);
  await page.evaluate('window.__taff.finish()');
  await page.locator('.taff-answer').waitFor();
  await page.waitForTimeout(400);
  await page.screenshot({ path: '.e2e/shots/rooms-answer-light.png' });

  await page.locator('.taff-answer button', { hasText: 'Envoyer à un collègue' }).click();
  const dialog = page.locator('.taff-dialog');
  await dialog.locator('label', { hasText: 'Sujet' }).locator('input').fill('Sortie de juin');
  await dialog.locator('label', { hasText: 'Ton prénom' }).locator('input').fill('William');
  await dialog.locator('textarea').fill('Ça te va ?');
  await dialog.locator('button[type="submit"]').click();
  await dialog.getByText('Copie le lien d\'invitation').waitFor();
  await dialog.locator('button', { hasText: 'Inviter' }).click();
  await page.waitForFunction("window.__copied === 'https://partage.test/s/r1#cle&Sortie de juin'");
  const [sent]: any = await calls(page, 'taff_room_send');
  expect(sent).toEqual({ id: 'r1', kind: 'claaky', text: 'Réponse à : Propose un horaire de départ', note: 'Ça te va ?' });
  await dialog.locator('button', { hasText: 'OK' }).click();

  // The colleague answers while the user is still in the conversation.
  await page.evaluate("window.__rooms.say('r1', { kind: 'joined', name: 'Julie', text: '' }); window.__rooms.say('r1', { kind: 'text', name: 'Julie', text: 'Oui, mais plutôt 9 h 30.' })");
  const link = page.locator('.taff-side__page', { hasText: 'Discussions' });
  await link.locator('.taff-side__count').waitFor();
  await link.click();
  await expect(screen.getByText('Oui, mais plutôt 9 h 30.', { exact: true }).last()).toBeVisible();
  await page.waitForFunction("!document.querySelector('.taff-side__count')");
  await page.waitForTimeout(400);
  await page.screenshot({ path: '.e2e/shots/rooms-page-light.png' });

  await page.locator('.taff-room textarea').fill('Parfait');
  await page.locator('.taff-room textarea').press('Enter');
  await page.waitForFunction("document.querySelectorAll('.taff-room article').length === 3");
  await page.locator('.taff-room article', { hasText: 'plutôt 9 h 30' }).locator('header button').click();
  await expect(browser.locator('.taff textarea').first()).toHaveValue(/Julie m'écrit : « Oui, mais plutôt 9 h 30\. »/);
});

test('Taff discussions: join with a link, then leave', async ({ app, screen }) => {
  const page = await openTaff(app, {}, MOCK);
  await page.locator('.taff-side__page', { hasText: 'Discussions' }).click();
  await page.waitForTimeout(300);
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/rooms-empty-dark.png' });
  await page.locator('.taff-rooms__none button', { hasText: 'Rejoindre avec un lien' }).click();
  const field = (label: string) => page.locator('.taff-dialog label', { hasText: label }).locator('input');
  await field('Lien').fill('https://exemple.fr');
  await field('Ton prénom').fill('William');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await expect(screen.getByText("Ce lien n'est pas une invitation complète. Copie-le en entier.")).toBeVisible();
  await field('Lien').fill('https://partage.test/s/r9#cle&R');
  await page.locator('.taff-dialog button[type="submit"]').click();
  await page.locator('.taff-room h2', { hasText: 'Réunion' }).waitFor();

  // A message that arrives while the user looks at another window stays new until they come back.
  await page.evaluate("window.__taff.away(true); window.__rooms.say('r1', { kind: 'text', name: 'Julie', text: 'On commence ?' })");
  await expect(screen.getByText('On commence ?', { exact: true }).last()).toBeVisible();
  await page.locator('.taff-side__count').waitFor();
  await page.evaluate('window.__taff.away(false)');
  await page.locator('.taff-side__count').waitFor({ state: 'detached' });

  await page.locator('.taff-room > header button', { hasText: 'Quitter' }).click();
  await page.locator('.taff-dialog button[type="submit"]').click();
  await page.locator('.taff-rooms__none').waitFor();
});
