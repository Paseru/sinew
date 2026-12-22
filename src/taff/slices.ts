import type { ComponentType } from "react";
import { AutomationsPage } from "./automations/AutomationsPage";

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
export const PROJECT_TABS: Slice[] = [];

/** Pages of the sidebar, above the settings. One line per slice. */
export const APP_PAGES: Slice[] = [
  { id: "automations", icon: "solar:clock-circle-linear", label: { fr: "Automatisations", en: "Automations" }, Component: AutomationsPage },
];
