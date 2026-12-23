import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openTaff } from './taffMock';

const DECISIONS = `Object.assign(window.__taff.handlers, { answer_question: () => null, reject_question: () => null });`;

/** Sends a message, then makes the fake agent ask for an approval of `name`. */
async function askApproval(page: any, browser: any, name: string, summary: string, args: unknown) {
  const composer = browser.locator('.taff textarea').first();
  await composer.fill('Préviens les parents.');
  await composer.press('Enter');
  await page.waitForFunction("window.__taff.calls.some((c) => c.cmd === 'send_message')");
  await page.evaluate(`(() => {
    const { workspacePath, conversationId } = window.__taff.calls.find((c) => c.cmd === 'send_message').args.input;
    const send = (event) => window.__taff.emit('agent-event', { workspaceId: workspacePath, conversationId, event });
    send({ type: 'tool_started', id: 'a1', name: ${JSON.stringify(name)} });
    send({ type: 'tool_ready', id: 'a1', summary: ${JSON.stringify(summary)}, args_pretty: ${JSON.stringify(JSON.stringify(args))} });
    send({ type: 'approval_requested', id: 'a1', name: ${JSON.stringify(name)}, detail: '{}' });
  })()`);
}

test('Taff approval: an email is readable before it goes out, then the answer', async ({ app, screen, browser }) => {
  const page = await openTaff(app, {}, DECISIONS);
  await askApproval(page, browser, 'mcp__gmail__send_message', 'Gmail · send_message', {
    to: ['parents@ecole.fr'], subject: 'Sortie de vendredi', body: 'Bonjour,\nLa sortie est maintenue. Pensez au pique-nique.',
  });
  await expect(screen.getByText('Claaky veut utiliser Gmail pour faire ceci : « Envoyer un e-mail ».')).toBeVisible();
  const card = page.locator('.taff-approval');
  expect(await page.locator('.taff-main').innerText()).not.toMatch(/send_message|mcp__|[{}]/);
  expect(await card.locator('dl').innerText()).toMatch(/À\s+parents@ecole\.fr\s+Objet\s+Sortie de vendredi\s+Message\s+Bonjour,/);
  await page.waitForTimeout(600);
  await page.screenshot({ path: '.e2e/shots/taff-approval-light.png' });
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await page.waitForTimeout(300);
  await page.screenshot({ path: '.e2e/shots/taff-approval-dark.png' });
  await screen.getByText('Autoriser', { exact: true }).tap();
  await expect(screen.getByText("C'est d'accord, je continue.")).toBeVisible();
  const answer: any = await page.evaluate("window.__taff.calls.find((c) => c.cmd === 'answer_question').args");
  expect(JSON.stringify(answer)).toContain('"approval:a1"');
  expect(JSON.stringify(answer)).toContain('once');
});

test('Taff approval: refusing a calculation tells the backend', async ({ app, screen, browser }) => {
  const page = await openTaff(app, {}, DECISIONS);
  await askApproval(page, browser, 'python', 'script', { code: 'print(1)' });
  await screen.getByText('Refuser', { exact: true }).tap();
  await expect(screen.getByText("D'accord, je ne le fais pas.")).toBeVisible();
  expect(await page.evaluate("window.__taff.calls.some((c) => c.cmd === 'reject_question')")).toBe(true);
  expect(await page.evaluate("window.__taff.calls.some((c) => c.cmd === 'answer_question')")).toBe(false);
});

test('Taff: a failure is told in plain words, with the way out', async ({ app, browser }) => {
  const page = await openTaff(app);
  const composer = browser.locator('.taff textarea').first();
  await composer.fill('Bonjour');
  await composer.press('Enter');
  await expect.poll(() => page.evaluate("window.__taff.calls.some((c) => c.cmd === 'send_message')")).toBe(true);
  const fails = (message: string) => page.evaluate(`(() => {
    const { input } = window.__taff.calls.find((c) => c.cmd === 'send_message').args;
    window.__taff.emit('agent-event', { workspaceId: input.workspacePath, conversationId: input.conversationId, event: { type: 'error', message: ${JSON.stringify(message)} } });
  })()`);
  await fails('network error: error sending request for url (https://api.anthropic.com/v1/messages)');
  await expect(browser.locator('.taff-trouble')).toHaveText('La connexion s\'est coupée. Vérifie ton accès à Internet, puis réessaie.');
  await fails('auth error: Anthropic login expired. Please reconnect Anthropic in Settings > Providers.');
  await expect(browser.locator('.taff-trouble')).toContainText('Claaky ne peut pas utiliser ton abonnement');
  expect(await page.locator('.taff').innerText()).not.toMatch(/anthropic|error|login/i);
  await page.waitForTimeout(400);
  await page.screenshot({ path: '.e2e/shots/taff-trouble-light.png' });
  await page.locator('.taff-trouble button').click();
  await expect(browser.locator('.taff-side__page[data-active="true"], .taff-side__page[aria-current="page"]')).toContainText('Réglages');
});
