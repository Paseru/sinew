export const SAFETY_TEXT = {
  fr: {
    title: "J'ai besoin de ton accord",
    app: (action: string, app: string) => `Claaky veut utiliser ${app} pour faire ceci : « ${action} ».`,
    code: "Claaky veut lancer un calcul sur ton ordinateur. Ce calcul pourrait ouvrir ou modifier d'autres fichiers que ceux du projet.",
    write: "Claaky veut enregistrer un document dans ton projet.",
    other: "Claaky veut faire une action qui demande ton accord.",
    detail: "Voir le détail",
    noDetail: "Rien de plus à montrer.",
    allow: "Autoriser",
    refuse: "Refuser",
    allowed: "C'est d'accord, je continue.",
    refused: "D'accord, je ne le fais pas.",
  },
  en: {
    title: "I need your approval",
    app: (action: string, app: string) => `Claaky wants to use ${app} to do this: "${action}".`,
    code: "Claaky wants to run a calculation on your computer. It could open or change files outside this project.",
    write: "Claaky wants to save a document in your project.",
    other: "Claaky wants to do something that needs your approval.",
    detail: "Show the details",
    noDetail: "Nothing more to show.",
    allow: "Allow",
    refuse: "Refuse",
    allowed: "Approved, I'm carrying on.",
    refused: "All right, I won't do it.",
  },
};

export type SafetyText = (typeof SAFETY_TEXT)["fr"];
