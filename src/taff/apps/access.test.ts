import { test } from "node:test";
import assert from "node:assert/strict";
import { accessLabel } from "./access";
import { APPS_TEXT } from "./text";

const spaces = [{ id: "free", name: "" }, { id: "p1", name: "Classe A" }, { id: "p2", name: "Classe B" }];

test("the access sentence names the chosen spaces, and never an id", () => {
  const t = APPS_TEXT.fr;
  assert.equal(accessLabel(t, { everywhere: true, spaces: [] }, spaces), "Dans tous les projets");
  assert.equal(accessLabel(t, { everywhere: false, spaces: ["free", "p2"] }, spaces), "Dans : Conversations sans projet, Classe B");
  assert.equal(accessLabel(t, { everywhere: false, spaces: ["archived"] }, spaces), "Nulle part pour l'instant");
});
