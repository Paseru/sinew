/** Which voice reads the answers, how fast, and how long a pause ends what the user says. */

type Lang = "fr" | "en";
type Voice = Pick<SpeechSynthesisVoice, "name" | "lang" | "voiceURI">;

const FUNNY = /eloquence|speech\.synthesis\.voice|^(eddy|flo|grandma|grandpa|reed|rocko|sandy|shelley|albert|bad news|bahh|bells|boing|bubbles|cellos|good news|jester|organ|superstar|trinoids|whisper|wobble|zarvox|fred|junior|kathy|ralph)\b/i;

function quality(voice: Voice): number {
  const text = `${voice.voiceURI} ${voice.name}`;
  if (FUNNY.test(voice.voiceURI) || FUNNY.test(voice.name)) return 0;
  if (/premium/i.test(text)) return 4;
  if (/enhanced|améliorée|natural|neural/i.test(text)) return 3;
  return 1;
}

/** Voices of a language, the most natural first. */
export function rankVoices<V extends Voice>(voices: readonly V[], lang: Lang): V[] {
  const home = lang === "fr" ? "fr-fr" : "en-us";
  const score = (voice: V) => quality(voice) * 2 + (voice.lang.toLowerCase().replace("_", "-") === home ? 1 : 0);
  return voices.filter((voice) => voice.lang.toLowerCase().startsWith(lang)).sort((a, b) => score(b) - score(a));
}

const voiceKey = (lang: Lang) => `claake.speechVoice.${lang}`;
const RATE_KEY = "claake.speechRate";
const PAUSE_KEY = "claake.speechPause";

/** The voice chosen by the user while it is installed, else the best one. */
export function pickVoice<V extends Voice>(voices: readonly V[], lang: Lang): V | undefined {
  const ranked = rankVoices(voices, lang);
  const chosen = localStorage.getItem(voiceKey(lang));
  return ranked.find((voice) => voice.voiceURI === chosen) ?? ranked[0];
}
export const saveVoice = (lang: Lang, voiceURI: string) => localStorage.setItem(voiceKey(lang), voiceURI);

export const readRate = (): number => Number(localStorage.getItem(RATE_KEY)) || 1;
export const saveRate = (rate: number) => localStorage.setItem(RATE_KEY, String(rate));

/** Milliseconds, or null for the default of the mode. */
export const readPause = (): number | null => Number(localStorage.getItem(PAUSE_KEY)) || null;
export const savePause = (ms: number) => localStorage.setItem(PAUSE_KEY, String(ms));

/** Beginning of a written answer, ready to be read aloud when nothing was marked as spoken. */
export function plainSpeech(text: string): string {
  const words = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:[-*]|\d+[.)]|#+|>|\|.*)\s*/gm, "")
    .replace(/[*_`#|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const sentences = words.match(/[^.!?…]+(?:[.!?…]+|$)/g) ?? [];
  let said = "";
  for (const sentence of sentences) {
    if (said && (said + sentence).length > 280) break;
    said += sentence;
  }
  return said.trim();
}
