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

test('Taff approval: a plain sentence, the details on demand, then the answer', async ({ app, screen, browser }) => {
  const page = await openTaff(app, {}, DECISIONS);
  await askApproval(page, browser, 'mcp__gmail__send_email', 'Gmail · send_email', {
    to: ['parents@ecole.fr'], subject: 'Sortie de vendredi', body: 'Bonjour,\nLa sortie est maintenue. Pensez au pique-nique.',
  });
  await expect(screen.getByText('Claaky veut utiliser Gmail pour faire ceci : « Send email ».')).toBeVisible();
  const card = page.locator('.taff-approval');
  expect(await page.locator('.taff-main').innerText()).not.toMatch(/send_email|mcp__|[{}]/);
  expect(await card.locator('dl').isVisible()).toBe(false);
  await page.waitForTimeout(600);
  await page.screenshot({ path: '.e2e/shots/taff-approval-light.png' });
  await card.locator('summary').click();
  await expect(screen.getByText('Sortie de vendredi')).toBeVisible();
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
