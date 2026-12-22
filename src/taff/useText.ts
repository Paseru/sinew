import { useLanguage } from "../lib/i18n";

/** Copy of one slice in the current language. Each slice keeps its own texts next to its screens. */
export function useText<T>(text: { fr: T; en: T }): T {
  return text[useLanguage()];
}
