import { test, surfaceOf } from '@e2e-dev/web';
import { expect } from 'e2e';
import { engine } from './engine';
import { installTauriMock, type MockOptions } from './tauriMock';

// Party invitations and friends in the desktop UI, against the in-page Tauri mock.
async function openApp(app: { open: (path: string) => Promise<unknown> }, options: MockOptions) {
  await app.open('/');
  const page = surfaceOf(engine)!.page();
  await page.addInitScript({
    content: `var __name = (f) => f; (${installTauriMock.toString()})(${JSON.stringify(options)});`,
  });
  await page.reload();
  // Events are only delivered once the Party listeners are registered.
  await page.waitForFunction(() => {
    const calls = (window as any).__mock?.calls ?? [];
    return calls.some((c: any) => c.cmd === 'plugin:event|listen' && c.args.event === 'party-invite-received')
      && calls.some((c: any) => c.cmd === 'party_list_invites');
  });
  return page;
}

const calls = (page: any, cmd: string) =>
  page.evaluate(
    (name: string) =>
      JSON.parse(JSON.stringify((window as any).__mock.calls.filter((c: any) => c.cmd === name).map((c: any) => c.args))),
    cmd,
  );

const WORKSPACE = '/tmp/e2e-workspace';
const openPartyCenter = (page: any) => page.locator('[title^="Party Claake"]').first().click();
const openTab = (page: any, name: string) => page.getByRole('tab', { name }).click();
const invites = (page: any) => page.locator('.xblade-invite');
const rows = (page: any) => page.locator('.xblade-player-row');

test('Party invite: toast, "Voir" opens the center, accepting joins the Party', async ({ app }) => {
  const page = await openApp(app, { party: { invites: [] } });
  const invite = { id: 'i1', partyId: 'p-i1', slug: 'feature', fromLogin: 'alice', repoFingerprint: 'github.com/acme/app', expiresAtMs: Date.now() + 600_000 };
  await page.evaluate((i: any) => {
    const mock = (window as any).__mock;
    mock.party.invites = [i];
    mock.emit('party-invites', { invites: [i] });
    mock.emit('party-invite-received', i);
  }, invite);

  const toast = page.locator('.party-invite-toast');
  await toast.getByText("@alice t'invite dans la Party « feature »").waitFor();
  await toast.getByRole('button', { name: 'Voir' }).click();
  expect(await toast.count()).toBe(0);

  const card = invites(page);
  await card.getByText("@alice t'invite dans la Party « feature »").waitFor();
  const accept = card.getByRole('button', { name: 'Accepter' });
  expect(await accept.isEnabled()).toBe(true);
  await accept.click();

  await page.waitForFunction(() => (window as any).__mock.calls.some((c: any) => c.cmd === 'party_respond_invite'));
  expect(await calls(page, 'party_respond_invite')).toEqual([
    { workspacePath: WORKSPACE, inviteId: 'i1', accept: true, harness: 'classic' },
  ]);
  // A new Party opens on the shared chat; the roster is on the "Party" tab.
  await openTab(page, /^Party/);
  await rows(page).filter({ hasText: '@alice' }).waitFor();
  await rows(page).filter({ hasText: '@octocat' }).waitFor();
  expect(await rows(page).count()).toBe(2);
  expect(await invites(page).count()).toBe(0);
});

test('Party invite for another repository cannot be accepted but can be declined', async ({ app }) => {
  const page = await openApp(app, {
    party: { invites: [{ id: 'i2', slug: 'other', fromLogin: 'carol', repoFingerprint: 'github.com/acme/other' }] },
  });
  await openPartyCenter(page);
  const card = invites(page).filter({ hasText: '@carol' });
  await card.waitFor();
  expect(await card.getByRole('button', { name: 'Accepter' }).isDisabled()).toBe(true);
  await card.getByText('Ouvre le même dépôt').waitFor();

  await card.getByRole('button', { name: 'Refuser' }).click();
  await card.waitFor({ state: 'detached' });
  expect(await calls(page, 'party_respond_invite')).toEqual([
    { workspacePath: WORKSPACE, inviteId: 'i2', accept: false, harness: 'classic' },
  ]);
});

test('Party friends: inviting an accepted friend shows the pending invitation', async ({ app }) => {
  const page = await openApp(app, {
    party: { active: true, friends: [{ id: 'f1', login: 'bob', status: 'accepted' }] },
  });
  await openPartyCenter(page);
  await openTab(page, /^Amis/);
  const bob = rows(page).filter({ hasText: '@bob' });
  await bob.getByRole('button', { name: 'Inviter', exact: true }).click();
  expect(await calls(page, 'party_invite')).toEqual([{ workspacePath: WORKSPACE, login: 'bob' }]);

  // The click returns to the roster, where the sent invitation is listed.
  await rows(page).filter({ hasText: '@bob' }).getByText('invitation envoyée').waitFor();
  await openTab(page, /^Amis/);
  const sent = rows(page).filter({ hasText: '@bob' }).getByRole('button', { name: 'Invitation envoyée' });
  await sent.waitFor();
  expect(await sent.isDisabled()).toBe(true);
});

test('Party invite badge follows the invites list and the party-invites event', async ({ app }) => {
  const make = (id: string, from: string) => ({ id, partyId: `p-${id}`, slug: 's', fromLogin: from, repoFingerprint: 'github.com/acme/app', expiresAtMs: Date.now() + 600_000 });
  const page = await openApp(app, { party: { invites: [make('a', 'alice'), make('b', 'bob')] } });
  const badge = page.locator('.party-invite-badge');
  await badge.getByText('2', { exact: true }).waitFor();

  await page.evaluate((i: any) => (window as any).__mock.emit('party-invites', { invites: [i] }), make('a', 'alice'));
  await badge.getByText('1', { exact: true }).waitFor();

  await page.evaluate(() => (window as any).__mock.emit('party-invites', { invites: [] }));
  await badge.waitFor({ state: 'detached' });
});

test('Party friends: accepting an incoming friend request calls party_accept_friend', async ({ app }) => {
  const page = await openApp(app, { party: { friends: [{ id: 'f9', login: 'dave', status: 'pending_in' }] } });
  await openPartyCenter(page);
  await openTab(page, /^Amis/);
  const dave = rows(page).filter({ hasText: '@dave' });
  await dave.getByRole('button', { name: 'Accepter' }).click();
  expect(await calls(page, 'party_accept_friend')).toEqual([{ friendId: 'f9' }]);
  // Once accepted, the request button is gone; without a Party the friend cannot be invited yet.
  const invite = dave.getByRole('button', { name: 'Inviter', exact: true });
  await invite.waitFor();
  expect(await invite.isDisabled()).toBe(true);
});

const openChat = async (page: any) => {
  await openPartyCenter(page);
  await page.getByRole('tab', { name: 'Chat commun' }).click();
};

test('Party chat: messages show truthfully whether an agent post was approved', async ({ app }) => {
  const msg = (id: string, origin: string) => ({ id, senderLogin: 'octocat', kind: 'intent', body: `status ${id}`, origin });
  const page = await openApp(app, {
    party: { active: true, messages: [msg('a', 'human'), msg('b', 'agent_posted'), msg('c', 'agent_draft_approved')] },
  });
  await openChat(page);
  const bubble = (id: string) => page.locator('.xblade-bubble').filter({ hasText: `status ${id}` });
  await bubble('b').waitFor();
  expect(await bubble('a').getByTestId('party-origin-badge').count()).toBe(0);
  await bubble('b').getByText('Agent · non approuvé').waitFor();
  expect(await bubble('b').getByTestId('party-origin-badge').getAttribute('data-approved')).toBe('false');
  await bubble('c').getByText('Agent · approuvé').waitFor();
  expect(await bubble('c').getByTestId('party-origin-badge').getAttribute('data-approved')).toBe('true');
});

test('Party chat: the approved marker needs a click on the unchanged agent draft', async ({ app }) => {
  const page = await openApp(app, { seedClassic: true, party: { active: true } });
  await openChat(page);
  const box = page.locator('textarea.xblade-textarea');
  const send = page.locator('.xblade-composer__row').getByRole('button', { name: 'Envoyer', exact: true });

  // Typed text is the user's own.
  await box.fill('hello team');
  await send.click();
  // The agent draft, sent unchanged, is approved by that click.
  await page.getByRole('button', { name: 'Synthèse agent' }).click();
  await send.click();
  // An edited draft is the user's text again.
  await page.getByRole('button', { name: 'Synthèse agent' }).click();
  await box.fill('Il faut charger runs.csv pour la calculer. Edited.');
  await send.click();
  // The banner button sends the agent summary as is, on an explicit click.
  await page.getByRole('button', { name: 'Envoyer au chat commun' }).click();

  await page.waitForFunction(() => (window as any).__mock.calls.filter((c: any) => c.cmd === 'party_post_message').length === 4);
  const posts = await calls(page, 'party_post_message');
  expect(posts.map((p: any) => p.origin)).toEqual(['human', 'agent_draft_approved', 'human', 'agent_draft_approved']);
});
