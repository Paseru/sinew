import type { ComponentType } from "react";
import { ApplicationsPage } from "./apps/ApplicationsPage";
import { AutomationsPage } from "./automations/AutomationsPage";
import { CreationsTab, DocumentsTab } from "./documents/FolderView";
import { DOCUMENTS_TEXT } from "./documents/text";
import { PersonalMemory } from "./memory/PersonalMemory";
import { ProjectMemory } from "./memory/ProjectMemory";
import { methodsSlice } from "./methods";

/** What a slice receives: the open space (a project, or the free conversations). */
export type SliceProps = {
  spacePath: string;
  /** Null in the free conversations. */
  projectId: string | null;
  /** Puts a text in a new conversation of this space, without sending it. */
  startChat: (text: string) => void;
  /** Opens a conversation of any space, for example one made by an automation. */
  openConversation: (spacePath: string, id: string) => void;
};

export type Slice = {
  id: string;
  icon: string;
  label: { fr: string; en: string };
  Component: ComponentType<SliceProps>;
};

/** Tabs of a project, after "Conversations". One line per slice. */
export const PROJECT_TABS: Slice[] = [
  { id: "documents", icon: "solar:folder-linear", label: { fr: DOCUMENTS_TEXT.fr.documents, en: DOCUMENTS_TEXT.en.documents }, Component: DocumentsTab },
  { id: "creations", icon: "solar:magic-stick-3-linear", label: { fr: DOCUMENTS_TEXT.fr.creations, en: DOCUMENTS_TEXT.en.creations }, Component: CreationsTab },
  { id: "memory", icon: "solar:notebook-linear", label: { fr: "Mémoire", en: "Memory" }, Component: ProjectMemory },
];

/** Pages of the sidebar, above the settings. One line per slice. */
export const APP_PAGES: Slice[] = [
  methodsSlice,
  { id: "automations", icon: "solar:clock-circle-linear", label: { fr: "Automatisations", en: "Automations" }, Component: AutomationsPage },
  { id: "applications", icon: "solar:widget-4-linear", label: { fr: "Applications", en: "Applications" }, Component: ApplicationsPage },
  { id: "me", icon: "solar:user-linear", label: { fr: "Ce que Claaky sait de moi", en: "What Claaky knows about me" }, Component: PersonalMemory },
];
