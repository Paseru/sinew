import type { CatalogueApp } from "./api";

const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Applications whose name or description contains every typed word; accents and case do not matter. */
export function findApps(apps: CatalogueApp[], typed: string): CatalogueApp[] {
  const words = plain(typed).split(/\s+/).filter(Boolean);
  return apps.filter((app) => {
    const text = plain(`${app.name} ${app.benefitFr} ${app.benefitEn}`);
    return words.every((word) => text.includes(word));
  });
}
