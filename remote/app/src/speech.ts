// Reads the agent aloud with the iPhone's own voices (no network).
import { rankVoices } from "../../../src/lib/speechVoice";

let current: SpeechSynthesisUtterance | null = null;
let waiting: string[] = [];

export function speak(text: string, onEnd?: () => void) {
  stopSpeaking();
  say(text, onEnd);
}

/** Reads `text` after what is being read. */
export function speakNext(text: string) {
  if (current) waiting.push(text);
  else say(text);
}

function say(text: string, onEnd?: () => void) {
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = "fr-FR";
  const [voice] = rankVoices(speechSynthesis.getVoices(), "fr");
  if (voice) utterance.voice = voice;
  utterance.onend = utterance.onerror = () => {
    if (current !== utterance) return;
    current = null;
    const next = waiting.shift();
    if (next) say(next);
    onEnd?.();
  };
  current = utterance;
  speechSynthesis.speak(utterance);
}

export function stopSpeaking() {
  current = null;
  waiting = [];
  speechSynthesis.cancel();
}

export const speechSupported = () => "speechSynthesis" in window;
