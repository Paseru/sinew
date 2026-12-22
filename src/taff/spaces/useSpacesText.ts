import { useAppMode } from "../appMode";
import { useText } from "../useText";
import { SPACES_TEXT } from "./text";

/** In research, a project is a topic. The other words stay the same. */
const TOPICS_TEXT = {
  fr: {
    projects: "Sujets",
    noProject: "Questions rapides",
    newProject: "Nouveau sujet",
    dialogTitle: "Créer un sujet",
    namePlaceholder: "Compression de contexte, évaluation d'agents…",
    goal: "Que veux-tu savoir ?",
    goalPlaceholder: "Je veux réduire le coût en tokens de mes agents sans perdre en réussite.",
    goalHint: "Claaky s'en souviendra dans chaque conversation du sujet.",
    create: "Créer le sujet",
    renameProject: "Renommer le sujet",
    archive: "Archiver le sujet",
    archiveConfirm: (name: string) => `Archiver « ${name} » ? Le sujet quitte la liste. Ses documents restent sur l'ordinateur.`,
  },
  en: {
    projects: "Topics",
    noProject: "Quick questions",
    newProject: "New topic",
    dialogTitle: "Create a topic",
    namePlaceholder: "Context compression, agent evaluation…",
    goal: "What do you want to know?",
    goalPlaceholder: "I want to cut the token cost of my agents without losing success rate.",
    goalHint: "Claaky will remember it in every conversation of the topic.",
    create: "Create the topic",
    renameProject: "Rename the topic",
    archive: "Archive the topic",
    archiveConfirm: (name: string) => `Archive "${name}"? The topic leaves the list. Its documents stay on the computer.`,
  },
};

export function useSpacesText() {
  const base = useText(SPACES_TEXT);
  const topics = useText(TOPICS_TEXT);
  return useAppMode() === "research" ? { ...base, ...topics } : base;
}
