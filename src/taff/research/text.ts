export const RESEARCH_TEXT = {
  fr: {
    title: "Qu'est-ce qu'on cherche ?",
    sub: "Je cherche dans les articles, le code et la documentation. Je lis ce qui compte, et je cite mes sources.",
    placeholder: "Pose une question sur l'IA ou le logiciel…",
    starts: [
      { label: "État de l'art", text: "Fais l'état de l'art sur ce sujet : " },
      { label: "Comparer", text: "Compare ces deux approches avec des chiffres mesurés : " },
      { label: "Vérifier", text: "Cette affirmation est-elle vraie ? Cherche des preuves et des résultats qui la contredisent : " },
      { label: "Expérience", text: "Propose la plus petite expérience qui tranche cette question : " },
    ],
    sourcesHint: "Tout ce que Claaky a vraiment ouvert pour ce sujet.",
    empty: "Rien pour le moment. Les articles et les pages que Claaky lit apparaîtront ici.",
    unread: "Cité sans avoir été ouvert, à vérifier :",
    readOn: (date: string) => `lu le ${date}`,
    remove: "Retirer de la liste",
    failed: "Impossible d'afficher les sources.",
    retry: "Réessayer",
    follow: "Suivre ce sujet chaque semaine",
    followed: "Suivi chaque semaine : réglable dans Automatisations.",
    followFailed: "Le suivi n'a pas pu être créé. Réessaie dans un instant.",
    watchTitle: (topic: string) => `Veille : ${topic}`,
    watchRequest: `Cherche les nouveautés des 7 derniers jours sur ce sujet : articles, code, annonces.
Ne garde que ce qui change quelque chose par rapport à ce que nous savons déjà. Lis ces sources avant d'en parler.
Pour chacune : ce qui est nouveau, si c'est mesuré ou seulement annoncé, et ce que cela change pour ce sujet.
S'il n'y a rien d'important, dis-le en une phrase.`,
  },
  en: {
    title: "What are we looking for?",
    sub: "I search papers, code and documentation. I read what matters, and I cite my sources.",
    placeholder: "Ask a question about AI or software…",
    starts: [
      { label: "State of the art", text: "Give me the state of the art on this topic: " },
      { label: "Compare", text: "Compare these two approaches with measured numbers: " },
      { label: "Check", text: "Is this claim true? Look for evidence and for results that contradict it: " },
      { label: "Experiment", text: "Propose the smallest experiment that settles this question: " },
    ],
    sourcesHint: "Everything Claaky really opened for this topic.",
    empty: "Nothing yet. The papers and pages Claaky reads will show up here.",
    unread: "Cited without being opened, to be checked:",
    readOn: (date: string) => `read on ${date}`,
    remove: "Remove from the list",
    failed: "The sources could not be shown.",
    retry: "Try again",
    follow: "Follow this topic every week",
    followed: "Followed every week: change it in Automations.",
    followFailed: "It could not be created. Try again in a moment.",
    watchTitle: (topic: string) => `Watch: ${topic}`,
    watchRequest: `Find what is new on this topic in the last 7 days: papers, code, announcements.
Keep only what changes something compared with what we already know. Read these sources before you talk about them.
For each one: what is new, whether it was measured or only announced, and what it changes for this topic.
If nothing matters, say so in one sentence.`,
  },
};
