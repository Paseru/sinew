import { useCallback, useEffect, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { language, messages } from "./i18n";
import { api } from "./ipc";
import { extractSpoken } from "./spoken";
import { pickVoice, plainSpeech, readPause, readRate } from "./speechVoice";
import { CorrectionFailed, VoiceFinalQueue, WhisperPhrase, correctPhrase } from "./voiceLifecycle";
import {
  WHISPER_MODELS,
  engineLabel,
  readVoiceEngine,
  readVoiceGeminiModel,
  readWhisperModel,
  saveVoiceEngine,
  type WhisperModelId,
} from "./voiceSettings";
import {
  PARTIAL_EVERY_MS,
  PRE_ROLL_MS,
  PhraseDetector,
  TARGET_RATE,
  detectLanguage,
  interpretTranscript,
  joinDraft,
  resampleTo16k,
  rms,
  micErrorMessage,
  type VoiceCommand,
} from "./voiceLogic";

/** Confirms and downloads a local speech model if missing. False when the user declines. */
export async function ensureDictationModel(
  model: WhisperModelId,
  onProgress?: (fraction: number) => void,
): Promise<boolean> {
  const status = (await api.dictationModels()).find((m) => m.id === model);
  if (!status) throw new Error(`Unknown speech model: ${model}`);
  if (status.installed) return true;
  const mb = Math.round(status.sizeBytes / 1_000_000);
  const ok = window.confirm(messages().voice.confirmModelDownload(mb));
  if (!ok) return false;
  onProgress?.(0);
  const unlisten = await listen<{ model: string; received: number; total: number }>(
    "dictation-model-progress",
    (e) => {
      if (e.payload.model === model) onProgress?.(e.payload.total > 0 ? e.payload.received / e.payload.total : 0);
    },
  );
  try {
    await api.dictationDownloadModel(model);
  } finally {
    unlisten();
  }
  return true;
}

/** One bar of the voice bar's graph: the mic level, and whether it was the foreground voice. */
export type MeterBar = { level: number; voice: boolean };
const METER_BARS = 24;
const EMPTY_METER: MeterBar[] = Array.from({ length: METER_BARS }, () => ({ level: 0, voice: false }));

export type VoicePhase = "off" | "starting" | "listening" | "muted" | "hearing" | "transcribing" | "speaking";

type Options = {
  isBusy: boolean;
  lastAssistantText: () => string | null;
  send: (text: string) => void | Promise<void>;
  stop: () => void | Promise<void>;
  vocabulary?: () => string;
  /** Current composer text, kept at the start of the spoken message. */
  composerText: () => string;
  /** Shows the live transcript in the composer ("" once the message is sent). */
  onDraft: (text: string) => void;
  /**
   * A conversation: what the running turn already said aloud, in order, read as it comes. Without it, the report
   * is read once the turn is over.
   */
  said?: string[];
};

/** A conversation cannot wait two seconds at each sentence. */
const TALK_PAUSE_MS = 1300;

function beep(ctx: AudioContext, freqs: number[]) {
  const t0 = ctx.currentTime;
  freqs.forEach((freq, i) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const at = t0 + i * 0.14;
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(0.06, at + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.11);
    osc.connect(gain).connect(ctx.destination);
    osc.start(at);
    osc.stop(at + 0.12);
  });
}

function concat(frames: Float32Array[]): Float32Array {
  const merged = new Float32Array(frames.reduce((n, f) => n + f.length, 0));
  let offset = 0;
  for (const f of frames) {
    merged.set(f, offset);
    offset += f.length;
  }
  return merged;
}

export function useVoiceMode(opts: Options) {
  const [phase, setPhase] = useState<VoicePhase>("off");
  const [muted, setMuted] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [level, setLevel] = useState(0);
  const [meter, setMeter] = useState<MeterBar[]>(EMPTY_METER);
  const [error, setError] = useState<string | null>(null);
  /** Shown until the next phrase when the last one gave no text. */
  const [notice, setNotice] = useState<string | null>(null);
  const [modelProgress, setModelProgress] = useState<number | null>(null);
  const [engineName, setEngineName] = useState<string | null>(null);
  /** From the end of the last phrase to its final text. */
  const [lastFinalMs, setLastFinalMs] = useState<number | null>(null);
  const canSpeak = typeof window !== "undefined" && "speechSynthesis" in window;

  const optsRef = useRef(opts);
  optsRef.current = opts;
  const phaseRef = useRef<VoicePhase>("off");
  const mutedRef = useRef(false);
  const deafenedRef = useRef(false);
  const lastSpokenRef = useRef<string | null>(null);
  /** Sentences of a conversation waiting for the current one to end. */
  const toSayRef = useRef<string[]>([]);
  const saidCountRef = useRef(0);
  /** What is being read. Without this reference, WebKit can drop the utterance and never tell its end. */
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const resourcesRef = useRef<{
    stream: MediaStream;
    ctx: AudioContext;
    node: ScriptProcessorNode;
    source: MediaStreamAudioSourceNode;
  } | null>(null);
  const detectorRef = useRef(new PhraseDetector());
  const preRollRef = useRef<Float32Array[]>([]);
  const phraseRef = useRef<Float32Array[]>([]);
  const generationRef = useRef(0);
  const inFlightRef = useRef(0);
  const messageRef = useRef(0);
  const draftShownRef = useRef(-1);
  const baseRef = useRef("");
  const whisperPhraseRef = useRef(new WhisperPhrase());
  const finalQueueRef = useRef(new VoiceFinalQueue());
  const sincePartialMsRef = useRef(0);
  const partialBusyRef = useRef(false);
  const engineRef = useRef<"apple" | "whisper">("whisper");
  const allowServerRef = useRef(false);
  const whisperModelRef = useRef<WhisperModelId>("base");
  /** Gemini model that corrects each Apple phrase, or null. */
  const correctionRef = useRef<string | null>(null);
  const speechChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const speechIdRef = useRef<number | null>(null);
  const unlistenRef = useRef<UnlistenFn[]>([]);
  const needsChoiceRef = useRef(false);
  const [needsChoice, setNeedsChoice] = useState(false);

  const changePhase = useCallback((next: VoicePhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const idlePhase = useCallback(() => (mutedRef.current ? "muted" : "listening"), []);

  const resetCapture = useCallback(() => {
    whisperPhraseRef.current.invalidatePartials();
    detectorRef.current.reset();
    preRollRef.current = [];
    phraseRef.current = [];
    setLevel(0);
  }, []);

  const resumeListening = useCallback(
    (sound = true) => {
      resetCapture();
      changePhase(idlePhase());
      const res = resourcesRef.current;
      if (sound && res && !mutedRef.current && !deafenedRef.current) beep(res.ctx, [660]);
    },
    [changePhase, idlePhase, resetCapture],
  );

  const speechEnded = useCallback(() => {
    utteranceRef.current = null;
    if (phaseRef.current !== "speaking") return;
    const next = toSayRef.current.shift();
    if (next) speakRef.current(next);
    else resumeListening();
  }, [resumeListening]);

  const speak = useCallback(
    (text: string) => {
      if (!canSpeak) return resumeListening();
      lastSpokenRef.current = text;
      window.speechSynthesis.cancel();
      const lang = detectLanguage(text, language());
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = lang === "fr" ? "fr-FR" : "en-US";
      const voice = pickVoice(window.speechSynthesis.getVoices(), lang);
      if (voice) utterance.voice = voice;
      utterance.rate = readRate();
      utterance.onend = utterance.onerror = () => {
        if (utteranceRef.current === utterance) speechEnded();
      };
      utteranceRef.current = utterance;
      resetCapture();
      changePhase("speaking");
      window.speechSynthesis.speak(utterance);
    },
    [canSpeak, changePhase, resetCapture, resumeListening, speechEnded],
  );

  const speakRef = useRef(speak);
  speakRef.current = speak;

  // WebKit sometimes loses the end of a reading: the microphone would stay deaf.
  useEffect(() => {
    if (phase !== "speaking") return;
    let silentTicks = 0;
    const timer = window.setInterval(() => {
      const { speaking, pending } = window.speechSynthesis;
      silentTicks = speaking || pending ? 0 : silentTicks + 1;
      if (silentTicks === 3) speechEnded();
    }, 500);
    return () => window.clearInterval(timer);
  }, [phase, speechEnded]);

  const stopSpeaking = useCallback(() => {
    if (phaseRef.current !== "speaking") return;
    toSayRef.current = [];
    utteranceRef.current = null;
    window.speechSynthesis.cancel();
    resumeListening();
  }, [resumeListening]);

  const repeat = useCallback(() => {
    if (lastSpokenRef.current && !deafenedRef.current) speak(lastSpokenRef.current);
  }, [speak]);

  /** Explicit request (▶ on a report card): plays even when sound is off. */
  const read = useCallback(
    (text: string) => {
      if (phaseRef.current !== "off" && phaseRef.current !== "starting") speak(text);
    },
    [speak],
  );

  const toggleDeafen = useCallback(() => {
    const next = !deafenedRef.current;
    deafenedRef.current = next;
    setDeafened(next);
    if (next && phaseRef.current === "speaking") {
      toSayRef.current = [];
      utteranceRef.current = null;
      window.speechSynthesis.cancel();
      resumeListening(false);
    }
  }, [resumeListening]);

  const release = useCallback(() => {
    generationRef.current += 1;
    finalQueueRef.current = new VoiceFinalQueue();
    toSayRef.current = [];
    utteranceRef.current = null;
    if (canSpeak) window.speechSynthesis.cancel();
    const res = resourcesRef.current;
    resourcesRef.current = null;
    if (res) {
      res.node.onaudioprocess = null;
      res.node.disconnect();
      res.source.disconnect();
      res.stream.getTracks().forEach((t) => t.stop());
      void res.ctx.close();
    }
    unlistenRef.current.forEach((unlisten) => unlisten());
    unlistenRef.current = [];
    if (engineRef.current === "apple") {
      speechIdRef.current = null;
      void api.speechCancel().catch(() => {});
    }
    resetCapture();
  }, [canSpeak, resetCapture]);

  const exit = useCallback(() => {
    release();
    setError(null);
    setNotice(null);
    mutedRef.current = false;
    setMuted(false);
    deafenedRef.current = false;
    setDeafened(false);
    needsChoiceRef.current = false;
    setNeedsChoice(false);
    setModelProgress(null);
    setEngineName(null);
    setLastFinalMs(null);
    changePhase("off");
  }, [changePhase, release]);

  const runCommand = useCallback(
    (command: VoiceCommand) => {
      if (command === "stop") void optsRef.current.stop();
      else if (command === "repeat") repeat();
      else exit();
    },
    [exit, repeat],
  );

  const transcribeText = useCallback(async (samples: Float32Array, partial = false) => {
    const vocabulary = optsRef.current.vocabulary?.();
    const result = await api.transcribeAudio(samples, whisperModelRef.current, partial, vocabulary || undefined);
    if (result.skipped) throw new Error("partial skipped");
    return result.text;
  }, []);

  /** Puts `voiceText` in the composer after the text typed before speaking. */
  const showDraft = useCallback((voiceText: string) => {
    draftShownRef.current = messageRef.current;
    optsRef.current.onDraft(joinDraft(baseRef.current, voiceText));
  }, []);

  /** Drops the phrase being heard and gives the composer back its typed text. */
  const abandonPhrase = useCallback(() => {
    if (draftShownRef.current === messageRef.current) optsRef.current.onDraft(baseRef.current);
    messageRef.current += 1;
  }, []);

  /** Runs Speech-framework calls in order: start, pushes, then finish or cancel. */
  const queueSpeech = useCallback(<T,>(call: () => Promise<T>) => {
    const next = speechChainRef.current.then(call);
    speechChainRef.current = next.catch(() => {});
    return next;
  }, []);

  const onSpeechFailure = useCallback(
    (e: unknown) => {
      const message = e instanceof Error ? e.message : String(e);
      if (message === "dictation_disabled") {
        abandonPhrase();
        speechIdRef.current = null;
        void queueSpeech(() => api.speechCancel());
        needsChoiceRef.current = true;
        setNeedsChoice(true);
      } else if (message === "speech_denied") {
        setError(messages().voice.speechDenied);
      } else if (message === "speech_unavailable") {
        setError(messages().voice.speechUnavailable);
      } else {
        setError(message);
      }
    },
    [abandonPhrase, queueSpeech],
  );

  const pushSpeech = useCallback(
    (frames: Float32Array[], sampleRate: number) => {
      const samples = resampleTo16k(concat(frames), sampleRate);
      void queueSpeech(() => api.speechPush(samples));
    },
    [queueSpeech],
  );

  const finalize = useCallback(
    async (base: string, transcript: Promise<string>, message: number, endedAt: number) => {
      const generation = generationRef.current;
      inFlightRef.current += 1;
      try {
        const text = await finalQueueRef.current.enqueue(transcript);
        if (generation !== generationRef.current) return;
        setLastFinalMs(Math.round(performance.now() - endedAt));
        if (!text.trim()) setNotice(messages().voice.nothingHeard);
        // A new phrase may already own the composer: only touch it if not.
        const ownsComposer = messageRef.current === message;
        const input = interpretTranscript(text, optsRef.current.said !== undefined);
        if (input.kind === "message") {
          void optsRef.current.send(joinDraft(base, input.text));
          if (ownsComposer) optsRef.current.onDraft("");
        } else {
          if (ownsComposer) optsRef.current.onDraft(base);
          if (input.kind === "command") {
            runCommand(input.command);
            if (input.command === "exit") return;
            if (input.command === "repeat" && phaseRef.current === "speaking") return;
          }
        }
      } catch (e) {
        if (generation !== generationRef.current) return;
        if (e instanceof CorrectionFailed) {
          if (messageRef.current === message) optsRef.current.onDraft(joinDraft(base, e.fallback));
          setNotice(messages().voice.correctionFailed);
        } else {
          if (messageRef.current === message) optsRef.current.onDraft(base);
          onSpeechFailure(e);
        }
      } finally {
        inFlightRef.current -= 1;
      }
      if (generation === generationRef.current && inFlightRef.current === 0 && phaseRef.current === "transcribing") {
        resumeListening(false);
      }
    },
    [onSpeechFailure, resumeListening, runCommand],
  );

  const partial = useCallback(
    (samples: Float32Array) => {
      const generation = generationRef.current;
      const message = messageRef.current;
      const phrase = whisperPhraseRef.current;
      partialBusyRef.current = true;
      void phrase.partial(
        transcribeText(samples, true),
        () => generation === generationRef.current && message === messageRef.current,
        showDraft,
      )
        .catch(() => {})
        .finally(() => {
          partialBusyRef.current = false;
        });
    },
    [showDraft, transcribeText],
  );

  const onFrame = useCallback(
    (input: Float32Array, sampleRate: number) => {
      const current = phaseRef.current;
      if (mutedRef.current || needsChoiceRef.current) return;
      if (current !== "listening" && current !== "hearing" && current !== "transcribing") return;
      const apple = engineRef.current === "apple";
      const frame = new Float32Array(input);
      const frameMs = (frame.length / sampleRate) * 1000;
      const levelNow = rms(frame);
      const detector = detectorRef.current;
      const event = detector.push(levelNow, frameMs);
      const shown = Math.min(1, levelNow * 8);
      setLevel(detector.voiced ? shown : 0);
      setMeter((bars) => [...bars.slice(1 - METER_BARS), { level: shown, voice: detector.voiced }]);
      // Whisper gets silence outside the foreground voice, so background chatter never reaches it.
      // Apple gets the whole phrase: zeroed gaps garbled its words on quiet mics.
      const heard = apple || detector.gateOpen ? frame : new Float32Array(frame.length);
      if (event === "start") {
        setNotice(null);
        messageRef.current += 1;
        // While the previous message is still being transcribed, the composer shows its draft.
        baseRef.current = inFlightRef.current > 0 ? "" : optsRef.current.composerText();
        whisperPhraseRef.current = new WhisperPhrase();
        sincePartialMsRef.current = 0;
        phraseRef.current = [...preRollRef.current, frame];
        changePhase("hearing");
        if (apple) {
          const message = messageRef.current;
          speechIdRef.current = null;
          const vocabulary = optsRef.current.vocabulary?.() || undefined;
          void queueSpeech(() => api.speechStart(vocabulary, allowServerRef.current))
            .then((id) => {
              if (message === messageRef.current) speechIdRef.current = id;
            })
            .catch(onSpeechFailure);
          pushSpeech(phraseRef.current, sampleRate);
        }
        return;
      }
      if (!detectorRef.current.inPhrase && event === null) {
        preRollRef.current.push(frame);
        const keep = Math.ceil(PRE_ROLL_MS / frameMs);
        if (preRollRef.current.length > keep) preRollRef.current.splice(0, preRollRef.current.length - keep);
        return;
      }
      phraseRef.current.push(heard);
      if (apple) {
        if (event === "end") {
          pushSpeech([heard], sampleRate);
          speechIdRef.current = null;
          const endedAt = performance.now();
          const heardPhrase = queueSpeech(() => api.speechFinish());
          const model = correctionRef.current;
          const phraseSamples = model ? resampleTo16k(concat(phraseRef.current), sampleRate) : null;
          const transcript =
            model && phraseSamples
              ? correctPhrase(heardPhrase, async (appleText) => (await api.geminiTranscribe(phraseSamples, model, appleText)).text)
              : heardPhrase;
          resetCapture();
          changePhase("transcribing");
          void finalize(baseRef.current, transcript, messageRef.current, endedAt);
        } else if (event === "discard") {
          speechIdRef.current = null;
          void queueSpeech(() => api.speechCancel());
          abandonPhrase();
          resetCapture();
          changePhase(inFlightRef.current > 0 ? "transcribing" : idlePhase());
        } else {
          // One request covers the whole phrase, so "split" needs nothing here.
          pushSpeech([heard], sampleRate);
        }
        return;
      }
      if (event === "split") {
        whisperPhraseRef.current.split(transcribeText(resampleTo16k(concat(phraseRef.current), sampleRate)));
        phraseRef.current = [];
        sincePartialMsRef.current = 0;
      } else if (event === "end") {
        const endedAt = performance.now();
        const samples = resampleTo16k(concat(phraseRef.current), sampleRate);
        const transcript = whisperPhraseRef.current.finish(transcribeText(samples));
        resetCapture();
        changePhase("transcribing");
        void finalize(baseRef.current, transcript, messageRef.current, endedAt);
      } else if (event === "discard") {
        abandonPhrase();
        resetCapture();
        changePhase(inFlightRef.current > 0 ? "transcribing" : idlePhase());
      } else {
        sincePartialMsRef.current += frameMs;
        const live = WHISPER_MODELS.find((m) => m.id === whisperModelRef.current)?.livePartials ?? false;
        if (live && sincePartialMsRef.current >= PARTIAL_EVERY_MS && !partialBusyRef.current && inFlightRef.current === 0) {
          sincePartialMsRef.current = 0;
          partial(resampleTo16k(concat(phraseRef.current), sampleRate));
        }
      }
    },
    [abandonPhrase, changePhase, finalize, idlePhase, onSpeechFailure, partial, pushSpeech, queueSpeech, resetCapture, transcribeText],
  );

  const start = useCallback(async () => {
    if (phaseRef.current !== "off") return;
    const talk = optsRef.current.said !== undefined;
    detectorRef.current = new PhraseDetector(readPause() ?? (talk ? TALK_PAUSE_MS : undefined));
    setError(null);
    changePhase("starting");
    // The user can leave during any wait below: what is already open must then close.
    const generation = generationRef.current;
    const left = () => generation !== generationRef.current;
    const opened: (() => void)[] = [];
    const closeAll = () => opened.splice(0).forEach((close) => close());
    try {
      const engine = readVoiceEngine();
      const apple = engine !== "whisper" && (await api.speechSupported());
      engineRef.current = apple ? "apple" : "whisper";
      allowServerRef.current = engine === "apple-server";
      whisperModelRef.current = readWhisperModel();
      correctionRef.current = null;
      if (apple && engine === "apple-gemini") {
        if (!(await api.getGeminiApiProviderStatus()).connected) throw new Error(messages().voice.geminiKeyMissing);
        correctionRef.current = readVoiceGeminiModel();
      }
      setEngineName(engineLabel(engine, apple, whisperModelRef.current, correctionRef.current ?? readVoiceGeminiModel()));
      if (apple) {
        opened.push(
          await listen<{ id: number; text: string }>("speech-partial", (e) => {
            if (e.payload.id === speechIdRef.current) showDraft(e.payload.text);
          }),
        );
        opened.push(
          await listen<{ id: number; code: string }>("speech-error", (e) => {
            if (e.payload.id === speechIdRef.current) onSpeechFailure(new Error(e.payload.code));
          }),
        );
      } else {
        const ready = await ensureDictationModel(whisperModelRef.current, setModelProgress);
        if (left()) return;
        setModelProgress(null);
        if (!ready) return changePhase("off");
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      opened.push(() => stream.getTracks().forEach((track) => track.stop()));
      const ctx = new AudioContext();
      opened.push(() => void ctx.close());
      // Created after awaits, so outside the click gesture: WebKit may start it suspended.
      await ctx.resume();
      if (left()) return closeAll();
      const source = ctx.createMediaStreamSource(stream);
      // Keep the voice band: drops hum and rumble (AC, fans, desk knocks) and hiss above speech.
      const highpass = new BiquadFilterNode(ctx, { type: "highpass", frequency: 100 });
      const lowpass = new BiquadFilterNode(ctx, { type: "lowpass", frequency: 7000 });
      const node = ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = (e) => onFrame(e.inputBuffer.getChannelData(0), ctx.sampleRate);
      source.connect(highpass).connect(lowpass).connect(node);
      node.connect(ctx.destination);
      // The microphone went away (headphones unplugged): take the one that is there now.
      stream.getAudioTracks()[0].onended = () => {
        exitRef.current();
        void startRef.current();
      };
      // Another app, or the sleep of the computer, can suspend the sound.
      ctx.onstatechange = () => {
        if (ctx.state !== "running" && ctx.state !== "closed") void ctx.resume().catch(() => {});
      };
      if (apple) unlistenRef.current = opened.slice(0, 2);
      resourcesRef.current = { stream, ctx, node, source };
      resumeListening();
    } catch (e) {
      closeAll();
      if (left()) return;
      release();
      setModelProgress(null);
      setError(micErrorMessage(e, messages().voice));
      changePhase("off");
    }
  }, [changePhase, onFrame, onSpeechFailure, release, resumeListening, showDraft]);
  const startRef = useRef(start);
  startRef.current = start;
  const exitRef = useRef(exit);
  exitRef.current = exit;

  /** Answer to "Dictation is disabled": open Settings, allow Apple servers, or use Whisper. */
  const chooseEngine = useCallback(
    (choice: "settings" | "apple-server" | "whisper") => {
      needsChoiceRef.current = false;
      setNeedsChoice(false);
      if (choice === "settings") {
        void api.speechOpenSettings();
      } else if (choice === "apple-server") {
        saveVoiceEngine("apple-server");
        allowServerRef.current = true;
      } else {
        saveVoiceEngine("whisper");
        exit();
        void start();
      }
    },
    [exit, start],
  );

  /**
   * Muting mid-phrase is a pause: what was said stays in the composer, unsent, and the next
   * phrase continues it (its base is the composer text), so silence after resuming sends it all.
   */
  const pausePhrase = useCallback(() => {
    const base = baseRef.current;
    const message = messageRef.current;
    const generation = generationRef.current;
    let transcript: Promise<string>;
    if (engineRef.current === "apple") {
      speechIdRef.current = null;
      transcript = queueSpeech(() => api.speechFinish());
    } else {
      const rate = resourcesRef.current?.ctx.sampleRate ?? TARGET_RATE;
      const samples = resampleTo16k(concat(phraseRef.current), rate);
      transcript = whisperPhraseRef.current.finish(transcribeText(samples));
    }
    void transcript
      .then((text) => {
        if (generation !== generationRef.current || message !== messageRef.current) return;
        optsRef.current.onDraft(joinDraft(base, text));
      })
      .catch(() => {});
  }, [queueSpeech, transcribeText]);

  const toggleMute = useCallback(() => {
    if (phaseRef.current === "off" || phaseRef.current === "starting") return;
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    if (detectorRef.current.inPhrase) pausePhrase();
    resetCapture();
    const current = phaseRef.current;
    if (current === "listening" || current === "hearing" || current === "muted") changePhase(next ? "muted" : "listening");
  }, [changePhase, pausePhrase, resetCapture]);

  const say = useCallback((text: string) => {
    lastSpokenRef.current = text;
    if (deafenedRef.current) return;
    if (phaseRef.current === "speaking") toSayRef.current.push(text);
    else speak(text);
  }, [speak]);

  const said = opts.said;
  useEffect(() => {
    if (!said) return;
    // Fewer sentences than before: a new turn. While voice mode is off, nothing is kept for later.
    const from = phaseRef.current === "off" || phaseRef.current === "starting" ? said.length : Math.min(saidCountRef.current, said.length);
    saidCountRef.current = said.length;
    said.slice(from).forEach(say);
  }, [said, say]);

  const wasBusyRef = useRef(opts.isBusy);
  useEffect(() => {
    const was = wasBusyRef.current;
    wasBusyRef.current = opts.isBusy;
    if (!was || opts.isBusy) return;
    const res = resourcesRef.current;
    if (!res || phaseRef.current === "off" || phaseRef.current === "starting") return;
    const text = optsRef.current.lastAssistantText();
    if (optsRef.current.said) {
      const plain = optsRef.current.said.length === 0 && text ? plainSpeech(text) : "";
      if (plain && plain !== lastSpokenRef.current) say(plain);
      return;
    }
    const spoken = text ? extractSpoken(text) : null;
    // An interrupted turn may end without a new report: never re-read the previous one.
    const fresh = spoken && spoken !== lastSpokenRef.current ? spoken : null;
    if (deafenedRef.current) {
      if (fresh) lastSpokenRef.current = fresh;
      return;
    }
    beep(res.ctx, [660, 880]);
    if (fresh) speak(fresh);
  }, [opts.isBusy, say, speak]);

  useEffect(() => {
    if (phase === "off") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "m") {
        e.preventDefault();
        toggleMute();
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        toggleDeafen();
      } else if (e.key === "Escape" && phaseRef.current === "speaking") {
        e.preventDefault();
        stopSpeaking();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [phase, stopSpeaking, toggleDeafen, toggleMute]);

  useEffect(() => release, [release]);

  return {
    active: phase !== "off",
    phase,
    /** The composer shows a live transcript that is not yet validated (sent). */
    drafting: phase === "hearing" || phase === "transcribing",
    muted,
    deafened,
    level,
    meter,
    error,
    notice,
    modelProgress,
    engineName,
    lastFinalMs,
    canSpeak,
    start,
    exit,
    toggleMute,
    toggleDeafen,
    stopSpeaking,
    repeat,
    read,
    needsChoice,
    chooseEngine,
  };
}
