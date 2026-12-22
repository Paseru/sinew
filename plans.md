# Claake Taff — plan de travail et de reprise

Claake Taff est une deuxième interface de Claake Code, pour les personnes qui ne codent pas (profs, coachs,
administrations, particuliers). Même application, même moteur, un bouton Code / Taff en haut de la fenêtre.
**Ce fichier suffit pour reprendre le travail. Mettre à jour le tableau à chaque fusion.**

## Branches

`main` ← `project/taff` (intégration) ← `work/taff-<tranche>` (une branche par fonctionnalité)

1. Partir de `project/taff`, travailler dans un worktree `/tmp/claake-wt/taff-<tranche>`.
2. Tests verts sur la branche, puis fusion `--no-ff` dans `project/taff`.
3. Quand toutes les tranches de la v1 sont fusionnées : série complète sur `project/taff`, essai de l'app réelle,
   puis fusion dans `main` **avec l'accord de William**. Rien n'est poussé ni publié sans son accord.

## État

| Tranche | Branche | Contenu | État |
|---|---|---|---|
| Socle | `work/taff-shell` | Bouton Code/Taff, projets, conversations, chat simple, prompt de Claaky | fusionné |
| Mémoire | `work/taff-memory` | Onglet Mémoire du projet, mémoire personnelle | fusionné |
| Documents | `work/taff-documents` | Onglets Documents et Créations, import, aperçu, cartes dans le chat | fusionné |
| Bureautique | `work/taff-office` | Lire et créer Word, Excel, PDF en Rust, sans Python installé | fusionné |
| Sécurité | `work/taff-safety` | Isolation entre projets, accords avant les actions sensibles | fusionné |
| Applications | `work/taff-apps` | Catalogue MCP simple, connexion, accès par projet | fusionné |
| Méthodes | `work/taff-methods` | Façons de faire réutilisables, modèles par métier | fusionné |
| Automatisations | `work/taff-automations` | Demandes planifiées, rattrapage, plafond | fusionné |

Série complète verte le 22 décembre 2026 sur `cc9de83` : types, 113 tests unitaires, 771 tests Rust, clippy, 84 e2e.
**Prochaine étape : l'essai de la vraie app par William, puis son accord avant `main`.**

À publier avec Taff (choix de William) : la compaction de Sonnet 5.5 et 5.6 dans les chats RLM. Correctif `517636ba`, branche
locale `claake/sonnet-thinking-off` du moteur (`/tmp/claake-audit/prime`), 313 tests verts, ni poussé ni épinglé, pas encore vu
dans un vrai chat. L'app d'essai contient encore le moteur de la 0.7.4.

Après la v1 : page Aujourd'hui, versions des créations, réunions enregistrées, recherche globale, espaces partagés
(Party), modèles locaux, réglages réduits à l'essentiel, RLM dans Taff.

## Architecture : tranches verticales

Une tranche possède ses données, ses règles, ses écrans, ses textes et ses tests. Elle ne lit pas l'intérieur d'une autre.

| Couche | Emplacement |
|---|---|
| Règles, fichiers, tests rapides (sans Tauri) | `crates/claakecode-taff/src/<tranche>.rs` |
| Commandes Tauri fines | `src-tauri/src/taff/<tranche>.rs`, déclarées dans `src-tauri/src/lib.rs` |
| Écrans, `api.ts`, `text.ts` (fr/en), CSS | `src/taff/<tranche>/` |
| Tests e2e | `tests/e2e/taff/<tranche>.e2e.ts`, avec `openTaff` de `taffMock.ts` |

Points d'accroche communs, une ligne par tranche :

- `src/taff/slices.ts` : `PROJECT_TABS` (onglets d'un projet) et `APP_PAGES` (pages de la barre latérale).
- `src-tauri/src/taff/mod.rs` : `system_prompt` assemble les sections envoyées à l'agent.
- `SimpleChat` dans `src/components/chat/ChatPane.tsx` : seul lien entre le chat partagé et Taff.

## Données

```text
~/Claake Taff/
  Conversations/            conversations sans projet
  Projets/<nom>/            .claake.json (id, titre, date), AGENTS.md (mémoire), Documents/, Creations/
  Archives/                 projets archivés, jamais supprimés par l'app
```

Les conversations restent dans la base SQLite, rangées par chemin de dossier. Un projet renommé garde donc son dossier.

## Décisions

- **Tout ce qui décide est en Rust.** L'affichage reste en React : le chat, la voix et les réglages existants sont en
  React, et les réécrire en Rust (Leptos, Dioxus) doublerait l'interface sans rien apporter à l'utilisateur.
- **Chat classique, pas RLM, dans la v1.** Le RLM tourne en « confiance locale », hors du bac à sable. C'est trop
  risqué pour ce public. À revoir quand le moteur Prime saura rester dans un dossier.
- **Pas de compaction suivie d'une relance automatique** : dans Taff, le résumé du chat ne renvoie pas de message.
- Code reste monté derrière Taff : terminaux et fichiers non enregistrés survivent au changement de mode.
- Direction artistique « vert noisette » : seulement par les variables CSS de `src/taff/taff.css`.

## À prouver avant toute distribution

- **Bac à sable macOS de Taff** : le profil compile, mais aucune commande n'a encore tourné dedans (un agent est déjà dans
  un bac à sable, et macOS ne permet pas de les imbriquer). Depuis le Terminal, ce test doit passer **sans afficher « skipped »** :

  ```sh
  cd /tmp/claake-wt/taff && touch crates/*/src/lib.rs && CARGO_TARGET_DIR=~/ClaakeCode/sinew/target cargo test -p claakecode-app --lib confined -- --nocapture
  ```

  `sh /tmp/claake-audit/essai-taff.sh` fait ce test puis ouvre l'app d'essai (construite par `/tmp/claake-audit/build-taff.sh`).
- **Bac à sable Linux de Taff** : seuls les arguments de `bwrap` sont testés, jamais une vraie commande.
- **Vraie app** : créer un projet, demander un petit calcul en Python, joindre un document, voir l'aperçu d'un PDF, supprimer
  un document et le retrouver dans la corbeille.
- **Bureautique** : ouvrir dans Word, Excel et Aperçu un fichier créé par Claaky (seul LibreOffice a été essayé).
- **Automatisations** : en laisser une se déclencher à l'heure prévue.

Limites connues : un serveur MCP installé sur l'ordinateur tourne hors du bac à sable (l'accord est sa seule limite), le réseau
reste ouvert aux commandes, et les dossiers temporaires sont partagés entre les projets.
Un PDF créé par Claaky ne contient que les lettres d'Europe de l'Ouest (les autres deviennent `?`, et Claaky le dit). Un CSV est écrit
avec `;`, comme l'attend Excel en français. L'aperçu d'un PDF passe par un `blob:` : une page web nommée `.pdf` ne peut pas s'exécuter.

## Vérifier

- `cargo test -p claakecode-taff` (quelques secondes), puis `cargo test --workspace --locked`.
- `npx tsx --test src/taff/*/*.test.ts src/lib/*.test.ts`, `npx tsc --noEmit`, `npx e2e run --grep Taff`.
- Avec le harnais RLM : `tb.checks([...], repo=...)`. Les branches partagent le dossier `target` : faire
  `touch src-tauri/src/lib.rs crates/*/src/lib.rs` avant de lancer Rust, sinon de vieux fichiers faussent le résultat.
