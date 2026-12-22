import assert from "node:assert/strict";
import { test } from "node:test";
import type { CatalogueApp } from "./api";
import { findApps } from "./search";

test("an application is found by its name or what it does, without accents", () => {
  const app = (name: string, benefitFr: string) => ({ name, benefitFr, benefitEn: "" }) as CatalogueApp;
  const apps = [app("Gmail", "Retrouve tes e-mails"), app("Otter.ai", "Retrouve ce qui s'est dit dans tes réunions")];
  const names = (typed: string) => findApps(apps, typed).map((found) => found.name);
  assert.deepEqual(names(""), ["Gmail", "Otter.ai"]);
  assert.deepEqual(names("REUNIONS retrouve"), ["Otter.ai"]);
  assert.deepEqual(names("pronote"), []);
});
