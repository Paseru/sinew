import type { ComponentType } from "react";
import { ApplicationsPage } from "./apps/ApplicationsPage";

/** What a slice receives: the open space (a project, or the free conversations). */
export type SliceProps = {
  spacePath: string;
  /** Null in the free conversations. */
  projectId: string | null;
  /** Puts a text in a new conversation of this space, without sending it. */
  startChat: (text: string) => void;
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
  { id: "applications", icon: "solar:widget-4-linear", label: { fr: "Applications", en: "Applications" }, Component: ApplicationsPage },
];
