import { test } from '@e2e-dev/web';
import { expect } from 'e2e';
import { openTaff } from './taffMock';

/** A microphone the test switches on and off, a recogniser that hears `window.__words`, and a voice that is written down. */
const MOCK = `
  let gain, id = 0;
  window.__spoken = [];
  window.__mics = [];
  navigator.mediaDevices.getUserMedia = async () => {
    await window.__micGate;
    const ctx = new AudioContext();
    const tone = new OscillatorNode(ctx, { frequency: 440 });
    gain = new GainNode(ctx, { gain: 0.0005 });
    const out = ctx.createMediaStreamDestination();
    tone.connect(gain).connect(out);
    tone.start();
    window.__mics.push(out.stream);
    return out.stream;
  };
  window.__voice = (on) => { gain.gain.value = on ? 0.4 : 0.0005; };
  const voice = (name, voiceURI) => ({ name, lang: 'fr-FR', voiceURI, default: false, localService: true });
  const voices = [voice('Eddy', 'com.apple.eloquence.fr-FR.Eddy'), voice('Thomas', 'com.apple.voice.compact.fr-FR.Thomas'), voice('Audrey (Premium)', 'com.apple.voice.premium.fr-FR.Audrey')];
  window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
  let current = null;
  Object.defineProperty(window, 'speechSynthesis', { value: {
    getVoices: () => voices,
    get speaking() { return current !== null; },
    cancel: () => { current = null; },
    speak: (words) => { current = words; window.__spoken.push({ text: words.text, voice: words.voice?.name, rate: words.rate }); },
  } });
  window.__loseSpeech = () => { current = null; };
  window.__endOfSpeech = () => { const words = current; current = null; words?.onend?.(); };
  Object.assign(window.__taff.handlers, {
    speech_supported: () => true,
    speech_start: () => { const started = ++id; setTimeout(() => window.__taff.emit('speech-partial', { id: started, text: window.__words }), 150); return started; },
    speech_push: () => null,
    speech_finish: () => window.__words,
    speech_cancel: () => null,
  });
  /** Claaky writes \`text\` in the running turn. */
  window.__writes = (text) => {
    const { workspacePath, conversationId } = window.__taff.calls.filter((c) => c.cmd === 'send_message').at(-1).args.input;
    for (const event of [{ type: 'text_started' }, { type: 'text_chunk', delta: text }, { type: 'text_finished' }]) {
      window.__taff.emit('agent-event', { workspaceId: workspacePath, conversationId, event });
    }
  };
`;

test('Taff talk: speak, hear the answer while Claaky still works, then end', async ({ app }) => {
  const page = await openTaff(app, {}, MOCK);
  const dock = page.locator('.taff-talk');
  const spoken = () => page.evaluate('window.__spoken') as Promise<{ text: string; voice: string }[]>;
  const says = async (words: string) => {
    await page.evaluate(`window.__words = ${JSON.stringify(words)}; window.__voice(true)`);
    await dock.getByText(words).waitFor();
    await page.waitForTimeout(700);
    await page.evaluate('window.__voice(false)');
  };
  await page.locator('.composer__voice').click();
  await dock.getByText("Je t'écoute").waitFor();
  expect(await page.locator('.taff textarea').first().isVisible()).toBe(false);
  await page.waitForTimeout(500);
  await page.screenshot({ path: '.e2e/shots/talk-listening-light.png' });

  await says("Qu'est-ce que j'ai demain ?");
  await page.screenshot({ path: '.e2e/shots/talk-hearing-light.png' });
  await page.waitForFunction("window.__taff.calls.some((c) => c.cmd === 'send_message')");
  const sent: any = await page.evaluate("window.__taff.calls.find((c) => c.cmd === 'send_message').args.input");
  expect([sent.text, sent.voice, sent.use1mContext ?? null]).toEqual(["Qu'est-ce que j'ai demain ?", true, null]);

  // The first words are read while the turn goes on, the next ones wait for their end.
  await page.evaluate("window.__writes('<spoken>Je regarde ton agenda.</spoken>')");
  await page.waitForFunction('window.__spoken.length === 1');
  await page.evaluate("window.__writes('<spoken>Tu as deux rendez-vous.</spoken>\\n\\n- 9 h : dentiste\\n- 14 h : réunion')");
  await dock.getByText('Je te réponds').waitFor();
  await page.waitForTimeout(300);
  expect((await spoken()).length).toBe(1);
  await page.evaluate('window.__endOfSpeech()');
  await page.waitForFunction('window.__spoken.length === 2');
  expect(await spoken()).toEqual([
    { text: 'Je regarde ton agenda.', voice: 'Audrey (Premium)', rate: 1 },
    { text: 'Tu as deux rendez-vous.', voice: 'Audrey (Premium)', rate: 1 },
  ]);
  // On the screen, what was said is simply the beginning of the message.
  expect(await page.locator('.taff-chat').innerText()).toMatch(/Tu as deux rendez-vous\.\s+9 h : dentiste\s+14 h : réunion/);
  expect(await page.locator('.spoken-card').count()).toBe(0);
  await page.evaluate("document.documentElement.setAttribute('data-theme', 'dark')");
  await dock.locator('[aria-label="Réglages de la voix"]').click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: '.e2e/shots/talk-speaking-dark.png' });
  expect(await dock.locator('option').first().innerText()).toBe('Audrey (Premium)');
  expect(await dock.locator('select').first().innerText()).toMatch(/Audrey[\s\S]*Thomas[\s\S]*Eddy/);

  await dock.locator('button', { hasText: 'Interrompre' }).click();
  await dock.locator('button', { hasText: 'Terminer' }).click();
  await page.locator('.taff textarea').first().waitFor();
  expect(await dock.count()).toBe(0);
});

test('Taff talk: a one-word answer is sent, and the microphone can be switched off', async ({ app }) => {
  const page = await openTaff(app, {}, MOCK);
  const dock = page.locator('.taff-talk');
  await page.locator('.composer__voice').click();
  await dock.getByText("Je t'écoute").waitFor();
  await page.locator('[aria-label="Couper le micro"]').click();
  await dock.getByText('Micro coupé').waitFor();
  await page.evaluate("window.__words = 'Oui'; window.__voice(true)");
  await page.waitForTimeout(900);
  expect(await page.evaluate("window.__taff.calls.some((c) => c.cmd === 'speech_start')")).toBe(false);
  await page.evaluate('window.__voice(false)');
  await page.locator('[aria-label="Rallumer le micro"]').click();
  await page.waitForTimeout(400);
  await page.evaluate('window.__voice(true)');
  await page.waitForTimeout(900);
  await page.evaluate('window.__voice(false)');
  await page.waitForFunction("window.__taff.calls.some((c) => c.cmd === 'send_message')");
  expect(await page.evaluate("window.__taff.calls.find((c) => c.cmd === 'send_message').args.input.text")).toBe('Oui');
});

test('Taff talk: a microphone unplugged, a lost end of reading, a start given up', async ({ app }) => {
  const page = await openTaff(app, {}, MOCK);
  const dock = page.locator('.taff-talk');
  const listening = dock.getByText("Je t'écoute");
  await page.locator('.composer__voice').click();
  await listening.waitFor();
  await page.evaluate("window.__mics[0].getAudioTracks()[0].dispatchEvent(new Event('ended'))");
  await page.waitForFunction('window.__mics.length === 2');
  await listening.waitFor();

  const composerSends = async () => page.evaluate("window.__taff.calls.some((c) => c.cmd === 'send_message')");
  await page.waitForTimeout(500);
  await page.evaluate("window.__words = 'Bonjour'; window.__voice(true)");
  await page.waitForTimeout(900);
  await page.evaluate('window.__voice(false)');
  await expect.poll(composerSends).toBe(true);
  await page.evaluate("window.__writes('<spoken>Bonjour William.</spoken>')");
  await dock.getByText('Je te réponds').waitFor();
  await page.evaluate('window.__loseSpeech(); window.__taff.stop()');
  await listening.waitFor();

  await dock.locator('button', { hasText: 'Terminer' }).click();
  await page.evaluate('window.__micGate = new Promise((open) => (window.__openGate = open))');
  await page.locator('.composer__voice').click();
  await dock.locator('button', { hasText: 'Terminer' }).click();
  await page.evaluate('window.__openGate()');
  await page.waitForFunction('window.__mics.length === 3');
  await expect.poll(() => page.evaluate('window.__mics[2].getAudioTracks()[0].readyState')).toBe('ended');
  expect(await dock.count()).toBe(0);
});
