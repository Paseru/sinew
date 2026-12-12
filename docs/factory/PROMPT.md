# Prompt d'implémentation de la factory

À coller dans un chat Claake Code ouvert sur ce dépôt, branche `plan/factory`.

---

Implémente la factory décrite dans `docs/factory/SPEC.md` : le juge en Rust côté hôte, les étapes créatives dans des sessions Prime. Lis la spec en entier avant d'écrire quoi que ce soit, puis lis le code qu'elle cite : `crates/claakecode-app/src/run_engine.rs` (gardes sur le disque, `run_bounded`), `crates/claakecode-app/src/sandbox.rs`, `crates/claakecode-app/src/prime.rs` (`create_session`, `set_model`, `run_prompt`), `crates/claakecode-app/src/store.rs`, `src-tauri/src/rlm.rs`, `src-tauri/src/git.rs` (`create_rlm_worktree`) et le composer du chat RLM côté React.

Règles :

1. **Avance lot par lot** (SPEC §11), dans l'ordre. Un lot = un commit (`feat(factory): Lx …`). Ne commence pas un lot tant que le précédent n'est pas vert.
2. **Arrête-toi après L0** et montre-moi `docs/factory/L0.md` : la réponse à chaque question de la §12, avec la preuve (commande lancée, sortie observée) et ta recommandation. J'arbitre avant L1.
3. **Tests d'abord** à chaque lot : écris les tests, montre qu'ils échouent pour la bonne raison, puis écris le code.
4. La crate `claakecode-factory` ne dépend ni de `claakecode-app` ni de Tauri. N'ajoute aucune dépendance absente de `Cargo.lock` sans me le demander. Reste compatible `rust-version = 1.80`.
5. **Aucun markdown d'instruction pour les modèles.** Les consignes des sessions vivent dans `prompts.rs`. Pas de skill, pas de `SKILL.md`.
6. **Aucun chemin ne permet à un modèle de déclarer un run fini ou d'approuver une étape.** Seul `verify()` décide, et seule l'UI approuve. Les commandes Tauri de la factory ne sont jamais exposées comme outils d'agent.
7. L'état qui fait foi est dans SQLite. Ne relis jamais le dossier du run dans le worktree comme une vérité.
8. Ne touche pas au comportement de `run_engine.rs`. Ne pousse rien, ne tague rien, ne publie rien.
9. Si la spec est ambiguë ou contredite par le code réel, arrête-toi et pose la question au lieu de deviner. Si tu dois t'écarter de la spec, mets la spec à jour dans le même commit et dis-le.
10. Mets à jour la carte de fichiers d'`AGENTS.md` pour chaque fichier créé.

À la fin de chaque lot, donne-moi : le commit, les tests ajoutés et leur résultat, et ce qui reste ouvert.
