import { useEffect, useState } from "react";
import { useLanguage } from "../../lib/i18n";
import { pickVoice, rankVoices, readPause, readRate, savePause, saveRate, saveVoice } from "../../lib/speechVoice";
import { useText } from "../useText";
import { TALK_TEXT } from "./text";

const PAUSES = { short: 900, normal: 1300, long: 2200 };

/** The voice, its speed, and the pause that ends a sentence. */
export function TalkSettings() {
  const t = useText(TALK_TEXT);
  const language = useLanguage();
  const [voices, setVoices] = useState(() => window.speechSynthesis.getVoices());
  useEffect(() => {
    // The list can arrive after the first call.
    const load = () => setVoices(window.speechSynthesis.getVoices());
    window.speechSynthesis.addEventListener?.("voiceschanged", load);
    return () => window.speechSynthesis.removeEventListener?.("voiceschanged", load);
  }, []);
  const [chosen, setChosen] = useState(() => pickVoice(voices, language)?.voiceURI ?? "");
  const [rate, setRate] = useState(readRate);
  const [pause, setPause] = useState(() => readPause() ?? PAUSES.normal);
  const ranked = rankVoices(voices, language);
  const listen = () => {
    const words = new SpeechSynthesisUtterance(t.sample);
    const voice = pickVoice(voices, language);
    if (voice) words.voice = voice;
    words.lang = language === "fr" ? "fr-FR" : "en-US";
    words.rate = rate;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(words);
  };
  return (
    <div className="taff-talk__settings">
      {ranked.length === 0 ? <p>{t.noVoice}</p> : (
        <label>
          {t.voice}
          <select value={chosen || ranked[0].voiceURI} onChange={(event) => {
            setChosen(event.target.value);
            saveVoice(language, event.target.value);
          }}>
            {ranked.map((voice) => <option key={voice.voiceURI} value={voice.voiceURI}>{voice.name}</option>)}
          </select>
        </label>
      )}
      <label>
        {t.rate}
        <span className="taff-talk__rate">
          <small>{t.slower}</small>
          <input type="range" min={0.7} max={1.4} step={0.1} value={rate} onChange={(event) => {
            setRate(Number(event.target.value));
            saveRate(Number(event.target.value));
          }} />
          <small>{t.faster}</small>
        </span>
      </label>
      <label>
        {t.pause}
        <select value={pause} onChange={(event) => {
          setPause(Number(event.target.value));
          savePause(Number(event.target.value));
        }}>
          {(Object.keys(PAUSES) as (keyof typeof PAUSES)[]).map((name) => <option key={name} value={PAUSES[name]}>{t.pauses[name]}</option>)}
        </select>
      </label>
      <button type="button" className="taff-btn" onClick={listen}>{t.try}</button>
      <p>{t.better}</p>
    </div>
  );
}
