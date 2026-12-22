import type { Slice } from "../slices";
import { MethodsPage } from "./MethodsPage";

export const methodsSlice: Slice = {
  id: "methods",
  icon: "solar:notebook-bookmark-linear",
  label: { fr: "Méthodes", en: "Methods" },
  Component: MethodsPage,
};
