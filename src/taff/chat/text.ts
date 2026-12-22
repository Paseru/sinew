export const CHAT_TEXT = {
  fr: {
    title: "On travaille sur quoi ?",
    sub: "Pose une question, ou demande un document, un tableau, un calcul.",
    placeholder: "Écris ou dicte ta demande…",
    steps: {
      think: "Je réfléchis…",
      wait: "J'attends ta réponse…",
      read: "Je lis les documents…",
      write: "Je prépare le document…",
      compute: "Je travaille sur le résultat…",
      web: "Je cherche sur Internet…",
      image: "Je crée une image…",
      papers: "Je cherche dans les articles…",
      source: "Je lis une source…",
    },
  },
  en: {
    title: "What are we working on?",
    sub: "Ask a question, or ask for a document, a table, a calculation.",
    placeholder: "Write or dictate your request…",
    steps: {
      think: "Thinking…",
      wait: "Waiting for your answer…",
      read: "Reading the documents…",
      write: "Preparing the document…",
      compute: "Working on the result…",
      web: "Searching the web…",
      image: "Creating an image…",
      papers: "Searching the papers…",
      source: "Reading a source…",
    },
  },
};

export type Step = keyof typeof CHAT_TEXT.fr.steps;
