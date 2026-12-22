import type { ComponentType } from "react";
import { ApplicationsPage } from "./apps/ApplicationsPage";
import { AutomationsPage } from "./automations/AutomationsPage";
import { CreationsTab, DocumentsTab } from "./documents/FolderView";
import { FollowTab } from "./companion/FollowTab";
import { COMPANION_TEXT } from "./companion/text";
import { DOCUMENTS_TEXT } from "./documents/text";
import { PersonalMemory } from "./memory/PersonalMemory";
import { ProjectMemory } from "./memory/ProjectMemory";
import { methodsSlice } from "./methods";
import { SourcesTab } from "./research/SourcesTab";
import { DiscussionsPage } from "./rooms/DiscussionsPage";

/** What a slice receives: the open space (a project, or the free conversations). */
export type SliceProps = {
  spacePath: string;
  /** Null in the free conversations. */
  projectId: string | null;
  /** Puts a text in a new conversation of this space, without sending it. */
  startChat: (text: string) => void;
  /** Opens a conversation of any space, for example one made by an automation. */
  openConversation: (spacePath: string, id: string) => void;
  /** Opens a page of the sidebar. */
  openPage: (id: string) => void;
};

export type Slice = {
  id: string;
  icon: string;
  label: { fr: string; en: string };
  Component: ComponentType<SliceProps>;
  researchOnly?: boolean;
  /** Hidden in conversations that belong to no project. */
  projectOnly?: boolean;
};

/** Tabs of a project, after "Conversations". One line per slice. */
export const PROJECT_TABS: Slice[] = [
  { id: "sources", icon: "solar:book-bookmark-linear", label: { fr: "Sources", en: "Sources" }, Component: SourcesTab, researchOnly: true },
  { id: "documents", icon: "solar:folder-linear", label: { fr: DOCUMENTS_TEXT.fr.documents, en: DOCUMENTS_TEXT.en.documents }, Component: DocumentsTab },
  { id: "creations", icon: "solar:magic-stick-3-linear", label: { fr: DOCUMENTS_TEXT.fr.creations, en: DOCUMENTS_TEXT.en.creations }, Component: CreationsTab },
  { id: "memory", icon: "solar:notebook-linear", label: { fr: "Mémoire", en: "Memory" }, Component: ProjectMemory, projectOnly: true },
];

/** Tabs of the conversation with Claaky, after the conversation itself. */
export const COMPANION_TABS: Slice[] = [
  { id: "follow", icon: "solar:eye-linear", label: { fr: COMPANION_TEXT.fr.tab, en: COMPANION_TEXT.en.tab }, Component: FollowTab },
];

/** Pages of the sidebar, above the settings. One line per slice. */
export const APP_PAGES: Slice[] = [
  { id: "discussions", icon: "solar:chat-round-line-linear", label: { fr: "Discussions", en: "Discussions" }, Component: DiscussionsPage },
  methodsSlice,
  { id: "automations", icon: "solar:clock-circle-linear", label: { fr: "Automatisations", en: "Automations" }, Component: AutomationsPage },
  { id: "applications", icon: "solar:widget-4-linear", label: { fr: "Applications", en: "Applications" }, Component: ApplicationsPage },
  { id: "me", icon: "solar:user-linear", label: { fr: "Ce que Claaky sait de moi", en: "What Claaky knows about me" }, Component: PersonalMemory },
];
