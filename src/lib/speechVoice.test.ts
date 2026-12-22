import assert from "node:assert/strict";
import { test } from "node:test";
import { plainSpeech, rankVoices } from "./speechVoice";

test("the most natural voice of the language comes first, novelty voices last", () => {
  const voice = (name: string, lang: string, voiceURI: string) => ({ name, lang, voiceURI });
  const voices = [
    voice("Eddy (French (France))", "fr-FR", "com.apple.eloquence.fr-FR.Eddy"),
    voice("Amélie", "fr-CA", "com.apple.voice.compact.fr-CA.Amelie"),
    voice("Thomas", "fr-FR", "com.apple.voice.compact.fr-FR.Thomas"),
    voice("Samantha", "en-US", "com.apple.voice.compact.en-US.Samantha"),
    voice("Chantal (Premium)", "fr-CA", "com.apple.voice.premium.fr-CA.Chantal"),
    voice("Audrey (Enhanced)", "fr-FR", "com.apple.voice.enhanced.fr-FR.Audrey"),
  ];
  assert.deepEqual(rankVoices(voices, "fr").map((entry) => entry.name.split(" ")[0]), ["Chantal", "Audrey", "Thomas", "Amélie", "Eddy"]);
  assert.deepEqual(rankVoices(voices, "en").map((entry) => entry.name), ["Samantha"]);
});

test("a written answer can be read when nothing was marked as spoken", () => {
  assert.equal(plainSpeech("**Oui.** Voici la [liste](https://x.fr) :\n\n- Bus\n- Musée\n\n```\ncode\n```"), "Oui. Voici la liste : Bus Musée");
  assert.ok(plainSpeech("Une phrase assez longue pour compter. ".repeat(30)).length <= 280);
  assert.equal(plainSpeech(""), "");
});
