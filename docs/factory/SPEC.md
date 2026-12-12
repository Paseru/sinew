# Factory — spécification v0 (juge en Rust, exécution dans Prime)

Statut : v0 implémentée (L0 à L4, voir §14). L5 reste à faire. Branche : `plan/factory`. Prompt d'implémentation : [`PROMPT.md`](PROMPT.md).

## 1. But

Le dev relit l'**intention** (une spec courte et les tests d'acceptation) et l'**architecture** (des règles exécutables). Il ne relit pas le code. Un code est accepté quand des gardes déterministes passent, jamais parce qu'un modèle dit qu'il a fini.

La factory s'adresse à un dev, qu'il travaille seul ou en équipe. La politique de qualité est versionnée dans le dépôt. Seul, le dev la règle comme il veut ; en équipe, elle devient le standard partagé, et la CI exécute exactement les mêmes gardes avec le même binaire.

## 2. Principes non négociables

1. **Le juge est en Rust, côté hôte.** Machine à états, contrat figé, gardes, approbations et verdict vivent dans Claake Code, hors du processus Prime. Le modèle ne peut ni appeler, ni remplacer, ni modifier en mémoire la fonction qui décide.
2. **Les mains sont dans Prime.** Chaque étape créative (spec, tests, code, relecture) est une **session Prime neuve**, avec Python persistant, ouverte dans le worktree du run. Le modèle y travaille librement : la factory ne lui impose aucune méthode, seulement un résultat vérifiable.
3. **« Fini » est un booléen Rust.** Seule `verify()` décide. Il n'existe aucun canal par lequel un modèle déclare un run terminé.
4. **Le contrat est figé.** Au gel, on enregistre l'empreinte SHA-256 de chaque fichier de l'oracle et le commit de gel : tests d'acceptation, `.claake/factory.toml`, les fichiers listés dans `[contract].frozen` et l'infrastructure de test qui peut changer leur résultat (§4.1). Une modification après le gel fait échouer la garde `contract`.
5. **Le test est rouge d'abord, et pour la bonne raison** (§6.2).
6. **Celui qui vérifie n'a pas écrit.** Le relecteur est une session neuve, qui ne voit que la spec, le diff et le verdict. Son modèle est configurable, idéalement d'une autre famille.
7. **L'approbation est humaine.** Valider une spec, un contrat ou une politique, c'est cliquer dans l'interface Claake. Un modèle ne peut pas cliquer.
8. **Aucun markdown d'instruction.** Les consignes des sessions sont des constantes Rust courtes (`prompts.rs`), versionnées et testées. Pas de skill, pas de `SKILL.md`, pas de fichier d'étapes.
9. **L'état qui fait foi est dans la base SQLite de Claake.** Le dossier du run dans le worktree n'est qu'une copie lisible pour l'humain, jamais relue comme vérité.
10. **Une seule source de vérité pour les gardes.** La même crate fournit la bibliothèque utilisée par Claake et le binaire `claake-factory` utilisé par la CI.

## 3. Architecture

```
Composer RLM : /factory <intention>   (intercepté par l'UI, jamais envoyé au modèle)
        │
src-tauri/src/factory.rs        commandes Tauri, événements `factory-updated`
        │
claakecode-app/src/factory_host.rs   ┌─ Worker Prime : prime.rs (create_session, set_model, run_prompt)
        │                            ├─ exécution des gardes dans sandbox::wrap
        │                            └─ persistance : store.rs, table factory_runs
        │
crates/claakecode-factory       crate pure : politique, empreintes, gardes, JUnit,
  ├─ lib                        verify(), machine à états, types, prompts
  └─ bin claake-factory         `verify` et `policy-check` pour la CI
```

| Élément | Emplacement | Rôle |
|---|---|---|
| Crate `claakecode-factory` | `crates/claakecode-factory/` (nouveau membre du workspace) | Tout ce qui décide. Ne dépend ni de `claakecode-app` ni de Tauri, pour que le binaire de CI reste léger. Dépendances : `serde`, `serde_json`, `toml`, `sha2`, `quick-xml`, `tokio` (process, time), `anyhow`. Toutes sont déjà dans `Cargo.lock` : utiliser les versions du lock (par exemple `quick-xml` 0.42.0). Compatible `rust-version = 1.80`. |
| Hôte | `crates/claakecode-app/src/factory_host.rs` | Implémente le trait `Worker` avec `prime.rs`, injecte `sandbox::wrap` dans l'exécuteur de gardes, persiste l'état via `store.rs`. Reçoit le chemin du worktree en paramètre. |
| Commandes Tauri | `src-tauri/src/factory.rs` | `factory_start`, `factory_approve`, `factory_amend`, `factory_abort`, `factory_status`, `factory_list`, `factory_approve_policy`. |
| Interface | `src/components/chat/FactoryRunCard.tsx` | Carte de run dans le chat RLM : état, artefact à valider (spec, tests, commandes de la politique), boutons **Valider**, **Demander une modification**, **Arrêter**, verdict des gardes, preuve. |
| Worktree | `create_rlm_worktree` (`src-tauri/src/git.rs`), appelé par `src-tauri/src/factory.rs` | Chaque run a son worktree et sa branche `factory/<id>`, jamais le checkout de l'utilisateur. La fonction est `pub(super)` dans `src-tauri`, et `claakecode-app` ne peut pas dépendre de `src-tauri` : `factory.rs` crée le worktree et passe son chemin à `factory_host.rs`. |
| Moteur `run_engine.rs` | inchangé | Il continue de servir au chat classique. La factory reprend ses idées (gardes sur le disque, refus comptés, escalade) mais pas son format : ses étapes pointent vers des fichiers d'instructions, ce que la factory refuse. Si les deux exécuteurs de commandes divergent, on les factorisera en v1. |

### 3.1 Traits de la crate

```rust
/// Une étape créative jouée par un modèle. Implémenté par l'hôte avec Prime, et par un faux en test.
#[async_trait::async_trait] // ou fonction async dans un trait selon la toolchain : à trancher en L1
pub trait Worker {
    async fn run(&self, task: WorkerTask) -> anyhow::Result<WorkerOutcome>;
}

pub struct WorkerTask {
    pub run_id: String,
    pub role: Role,                 // Spec, Contract, Implement, Review
    pub attempt: u32,
    pub model: Option<String>,      // sélecteur exact provider/model, sinon modèle par défaut
    pub prompt: String,             // construit par prompts.rs à partir de fichiers du run
    pub worktree: PathBuf,
    pub output_file: PathBuf,       // où la session doit écrire son JSON
}

/// Exécute une commande de garde. L'hôte enveloppe dans le bac à sable ; la CI l'exécute tel quel.
pub trait CommandRunner {
    async fn run(&self, cmd: &str, cwd: &Path, timeout: Duration) -> CommandResult;
}
```

`async-trait` 0.1.89 est déjà dans `Cargo.lock`, comme dépendance transitive : on peut l'ajouter en dépendance directe à cette version. En 1.80, les fonctions async dans un trait sont stables mais pas utilisables en `dyn` : soit `async-trait`, soit des génériques. À trancher en L1.

## 4. Politique du projet : `.claake/factory.toml`

```toml
version = 1

[contract]
# "python", "node" ou "rust". Fixe les règles de la garde red (§6.2) et l'infrastructure de test par défaut (§4.1). Obligatoire.
ecosystem = "python"
# Dossiers des tests d'acceptation, écrits par la factory et figés au gel (préfixes de chemin, pas de globs).
acceptance_paths = ["tests/acceptance"]
# Commande qui lance UNIQUEMENT les tests d'acceptation et écrit un rapport JUnit XML.
acceptance_cmd = "uv run pytest tests/acceptance -q --junitxml={junit}"
# Commande qui compile les tests d'acceptation sans les lancer, avec des diagnostics structurés (§6.2).
# Obligatoire en rust et en node avec TypeScript vérifié ; absente en python.
# compile_cmd = "cargo test --no-run --message-format=json"
# Autres fichiers de l'oracle, figés au gel en plus des tests, de ce fichier et des défauts de §4.1.
frozen = [".importlinter", "pyrightconfig.json"]
# Fichiers surveillés en plus des défauts de §4.1 : modifiables, mais chaque changement demande une approbation.
watched = []
# Installe l'environnement dans un arbre propre, avant la vérification finale (§5, Integrate).
setup = "uv sync --frozen"

[[guard]]
name = "tests"          # suite complète : rien de ce qui passait ne doit casser
run = "uv run pytest -q"
timeout = 600

[[guard]]
name = "types"
run = "uv run pyright"
timeout = 300

[[guard]]
name = "architecture"
run = "uv run lint-imports"
timeout = 120

[[guard]]
name = "lint"
run = "uv run ruff check ."
timeout = 120

[budget]
max_attempts = 4        # tentatives d'implémentation avant escalade
max_review_rounds = 2   # allers-retours relecture → implémentation

[models]                # sélecteurs exacts provider/model ; vides = modèle par défaut de Claake
spec = ""
implement = ""
review = ""             # recommandé : une autre famille que implement
```

Règles :
- Désérialisation avec `deny_unknown_fields`. Une clé inconnue, une garde sans `run`, un nom en double, un timeout hors de 1 à 900 s, une `version` ≠ 1, un `ecosystem` absent ou inconnu, ou un `compile_cmd` absent en rust arrêtent tout avec un message clair. Aucune valeur par défaut silencieuse.
- `{junit}` est remplacé par un chemin dans le dossier du run. Le rapport JUnit est la seule façon de lire un résultat de test, pas la sortie console. pytest (`--junitxml`), vitest (`--reporter=junit --outputFile`), jest (jest-junit), node:test (`--test-reporter=junit --test-reporter-destination={junit}`, vérifié avec Node 22) et cargo-nextest le produisent tous.
- Une garde passe si le code de sortie vaut 0. La sortie complète est conservée ; seules ses 4 000 dernières lignes repartent vers la session suivante.
- **Confiance :** la politique exécute des commandes venues du dépôt. Au premier run sur un dépôt, et à chaque changement de son empreinte, le run s'arrête en `AwaitingPolicyApproval`. La carte montre les commandes, et le dev les valide d'un clic. L'empreinte approuvée est gardée dans SQLite, par dépôt.

### 4.1 Infrastructure de test

Un test d'acceptation peut passer sans que l'oracle change, si on modifie ce qui l'exécute : un `conftest.py` qui réécrit les résultats, une config du lanceur, un plugin ajouté en dépendance. La factory range donc l'infrastructure de test en deux groupes. Les défauts sont une constante Rust par écosystème ; la politique peut en ajouter (`frozen`, `watched`), pas en retirer.

| Écosystème | Figé au gel (garde `contract`) | Surveillé (approbation) |
|---|---|---|
| python | `conftest.py` dans un dossier de `acceptance_paths` ou dans un de ses parents jusqu'à la racine ; `pytest.ini` | `pyproject.toml`, `setup.cfg`, `tox.ini` |
| node | `vitest.config.*`, `jest.config.*` | `package.json`, `vite.config.*`, `tsconfig*.json` |
| rust | `.cargo/config.toml`, `.config/nextest.toml` | `Cargo.toml` (crates et workspace) |

- **Figé** : comme l'oracle. Un fichier absent au gel est figé comme absent : le créer ensuite fait échouer la garde `contract`.
- **Surveillé** : ces fichiers mêlent dépendances et config de test, donc `Implement` peut avoir besoin de les changer. Si l'un d'eux a changé depuis le gel, le run passe en `AwaitingInfraApproval` après un `verify()` vert. La carte montre leur diff, et le dev valide ou demande une modification.
- Ce qui est ignoré par git (`.venv`, `node_modules`, un `sitecustomize.py` dans l'environnement) n'a pas d'empreinte. C'est pourquoi la vérification finale se fait dans un arbre propre, réinstallé par `setup` (§5, Integrate).

## 5. Machine à états

```
            ┌──────────── amend ────────────┐
            ▼                               │
start ─► Spec ─► AwaitingSpecApproval ──────┤
                       │ approve (UI)       │
                       ▼                    │
                   Contract ─► garde red ─► AwaitingContractApproval
                                                  │ approve (UI) → gel
                                                  ▼
                            ┌──────────────► Implement ◄─────────────┐
                            │  verify() rouge,   │ verify() vert      │
                            └─ tentative < max ──┘                    │
                                                 ▼                    │
                                              Review ── constat bloquant, tour < max
                                                 │ approuvé
                                                 ▼
                                             Integrate ─► Done

Entre Implement et Review : AwaitingInfraApproval, seulement si un fichier surveillé (§4.1) a changé depuis le gel.

Sorties de côté : Escalated { question } (budget épuisé, sortie de session invalide deux fois, ambiguïté).
                  Le dev répond dans l'UI : le run reprend l'étape qui a escaladé, avec la réponse en entrée
                  et le budget de cette étape remis à zéro. Sinon, il arrête le run.
                  Aborted
```

Les états sont un `enum` Rust. Les transitions sont une fonction pure `fn step(state, event) -> (state, Vec<Effect>)`, testable sans Prime ni disque. L'hôte exécute les effets : lancer une session, exécuter les gardes, commiter, persister.

| État | Exécutant | Ce qui se passe | Garde de sortie |
|---|---|---|---|
| Spec | session `spec` | À partir de l'intention et d'une lecture du dépôt, écrit `spec.json` : objectif, comportements observables, hors périmètre, questions ouvertes. | JSON valide. On passe toujours en `AwaitingSpecApproval`, avec les questions s'il y en a. |
| AwaitingSpecApproval | dev, dans l'UI | Lit la spec. **Valider** ou **Demander une modification** (texte libre, transmis à la session suivante). | — |
| Contract | session `contract` | Écrit les tests d'acceptation sous `acceptance_paths`, au moins un par comportement de la spec. | Rien d'écrit hors de `acceptance_paths` et du dossier de sortie, puis **garde red** (§6.2). |
| AwaitingContractApproval | dev, dans l'UI | Lit les tests. **Valider** déclenche le gel : commit des tests sur la branche, empreintes de l'oracle et nombre de cas de test enregistrés dans SQLite. | — |
| Implement | session `implement` | Écrit le code de production. Au retour, Rust appelle `verify()`. En cas d'échec, la tentative suivante reçoit les raisons. | `verify()` vert, puis `AwaitingInfraApproval` si un fichier surveillé a changé, sinon `Review`. Rouge : tentative +1, et au-delà de `max_attempts` → `Escalated`. |
| AwaitingInfraApproval | dev, dans l'UI | La carte montre le diff des fichiers surveillés (§4.1). **Valider** passe en `Review`. **Demander une modification** renvoie en `Implement` avec le texte. | — |
| Review | session `review`, neuve | Reçoit la spec, `git diff <gel>...HEAD` et le verdict. Écrit `review.json` : `approve` (bool) et `findings` (`file`, `line`, `severity` ∈ blocking/minor, `reason`). | Arbre git identique avant et après, à part le fichier de sortie. Un constat `blocking` renvoie en `Implement` avec ses findings, dans la limite de `max_review_rounds`. |
| Integrate | Rust | Commit sur `factory/<id>` (`feat:` ou `fix:` + intention), contrôle de l'oracle contre le commit de gel, puis `verify()` final dans un **arbre propre** : un worktree temporaire extrait de ce commit, où `setup` réinstalle l'environnement. Rien d'ignoré par git ne vient donc des sessions. Vert : écriture de la preuve. Rouge : le commit est annulé et le run repart en `Implement` avec les raisons. **Jamais de push.** | Commit créé, vérification finale verte, worktree du run propre. |
| Escalated | dev, dans l'UI | La carte montre la question et les dernières raisons d'échec. **Répondre** (`factory_amend`) reprend l'étape qui a escaladé, avec un budget remis à zéro. **Arrêter** termine le run. | — |

Mode `bug` (`/factory-bug <description>`) : l'étape Spec devient « reproduire » (comportement attendu contre comportement observé), et le contrat est un test qui reproduit le bug. Le reste est identique.

## 6. Gardes

### 6.1 `verify(policy, run: Option<&FrozenContract>) -> Verdict`

Ordre d'exécution, arrêt à la première garde rouge (`--all` force tout) :
1. `policy` : la politique est valide (et approuvée, côté hôte).
2. `contract` (si gel) : empreintes de l'oracle identiques à celles enregistrées (infrastructure figée comprise, et fichiers absents au gel toujours absents), et `git diff --name-only <gel>` ne contient aucun fichier de l'oracle.
3. `acceptance` (si gel) : `acceptance_cmd` passe, le JUnit ne contient que des succès, et le nombre de cas est égal à celui du gel. Un cas `skipped` compte comme un échec.
4. Chaque `[[guard]]`, dans l'ordre du fichier.

`Verdict { ok: bool, results: Vec<GuardResult> }`, avec pour chaque garde `name`, `ok`, `duration`, `exit_code`, `summary` (queue de sortie) et `log_path`.

Les commandes s'exécutent depuis l'hôte Claake avec `bash -lc` (le PATH de connexion du dev, donc `npx`, `cargo`, `uv` sont trouvés), dans `sandbox::wrap` sur macOS et Linux. **Windows n'est pas pris en charge en v0**, comme les gardes de commande actuelles.

### 6.2 Garde red (au gel uniquement)

`acceptance_cmd` doit échouer, pour une raison qui veut dire « le code n'existe pas encore ». Les règles sont des constantes Rust, une par `ecosystem`.

**Cas 1 : les tests s'exécutent** (rapport JUnit présent). Le JUnit doit montrer :
- au moins un cas de test ;
- aucun cas en succès ;
- chaque échec est une `failure` d'assertion, ou une `error` de code manquant (python : `ImportError`, `ModuleNotFoundError`, `AttributeError`, `NameError`, `NotImplementedError` ; node et rust : liste à figer en L1, avec un test par type) ;
- aucune erreur de collecte ou de syntaxe.

Node 22 range ses échecs sous `type="testCodeFailure"` : la vraie cause (`AssertionError`, `TypeError`…) est dans le message, et le parseur doit la lire là.

**Cas 2 : les tests ne compilent pas** (rust, ou node avec TypeScript vérifié). Il n'y a pas de JUnit : la garde lance `compile_cmd` et lit ses diagnostics structurés. Elle passe si :
- chaque erreur est située dans un fichier de `acceptance_paths` ;
- chaque erreur a un code de symbole manquant : rust `E0425`, `E0432`, `E0433`, `E0412`, `E0599`, `E0609` ; TypeScript `TS2304`, `TS2305`, `TS2307`, `TS2339`, `TS2551`.

Toute autre erreur (syntaxe, type incompatible comme `E0308`) fait échouer la garde. Le contrat n'a donc pas besoin de stubs dans le code de production, et sa zone d'écriture reste `acceptance_paths`.

En cas d'échec, l'étape `contract` est rejouée avec les raisons (même budget que Implement).

## 7. Sessions Prime (les mains)

- Une session par étape : `prime::create_session(socket, worktree, "factory-<id>-<role>", None)`, puis `set_model` si la politique en fixe un, puis `run_prompt(..., max_idle)`. Les tentatives suivantes de la même étape continuent dans la même session, avec un nouveau prompt : Spec après une demande de modification, Contract après une garde red ratée, Implement après un `verify()` rouge ou un retour de relecture. La session garde son contexte, et on évite un démarrage à froid du kernel (~60 s mesurées au spike P0) à chaque tentative. Une session neuve remplace la précédente si elle a planté ou dépassé son contexte.
- **Review est toujours une session neuve**, à chaque tour : le relecteur ne voit jamais la transcription de l'implémenteur.
- Une session **rend son résultat dans un fichier JSON** du dossier de sortie (`.claake/factory/<id>/out/<role>-<n>.json`), jamais dans sa réponse texte. Rust le désérialise avec `deny_unknown_fields`. Un fichier absent ou invalide compte comme une tentative ratée ; deux d'affilée → `Escalated`.
- Après chaque session, Rust relit le disque et git et vérifie les **zones d'écriture** du rôle :
  - Spec et Review : uniquement leur fichier de sortie ;
  - Contract : `acceptance_paths` et son fichier de sortie ;
  - Implement : tout sauf l'oracle.
  Une écriture hors zone est annulée (`git checkout` / `git clean` ciblés sur les chemins fautifs) et compte comme une tentative ratée.
- Seul Rust commite. Avant chaque session et chaque garde, Rust note `HEAD` et toutes les refs (`git for-each-ref`). Après, si elles ont changé (commit, amend, reset, branche ou tag créés) : `HEAD` est remis par `git reset --soft`, les refs créées sont supprimées, les refs modifiées sont restaurées, et la session compte comme une tentative ratée. Le travail reste dans l'arbre pour la tentative suivante.
- Rust additionne les événements `AgentEvent::TokenUsage` reçus par `run_prompt` pour chaque session : tokens par type, durée, et coût au prix API du catalogue (le calcul de la page Usage). Ils vont dans la preuve.
- Les prompts sont des constantes de `prompts.rs`, une par rôle, de moins de 40 lignes chacune. Ils disent le rôle, les fichiers d'entrée, les interdits (ne pas toucher l'oracle, ne pas commiter, ne pas pousser) et le format de sortie exact. Les données variables (spec, raisons d'échec, diff) sont passées dans des fichiers du dossier du run, référencés par leur chemin.
- Python persistant, sous-agents et mémoire de Prime restent disponibles dans chaque session : la factory contraint le résultat, pas la façon de travailler.

## 8. Surfaces

**Interface (le seul moyen de lancer et d'approuver) :**
- `/factory <intention>` et `/factory-bug <description>` dans le composer RLM, interceptés par l'UI, jamais envoyés au modèle.
- La carte de run affiche l'état, les tentatives, l'artefact à valider, le dernier verdict et la preuve, avec les boutons Valider, Demander une modification et Arrêter, et Répondre quand le run a escaladé.

**Commandes Tauri :** `factory_start(workspace, mode, intent)`, `factory_approve(run_id)`, `factory_amend(run_id, text)`, `factory_abort(run_id)`, `factory_status(run_id)`, `factory_list(workspace)`, `factory_approve_policy(workspace, sha256)`. `factory_amend` sert aussi à répondre à un `Escalated` et à refuser un changement d'infrastructure. Elles ne sont exposées qu'à l'UI, pas aux outils des agents.

**CLI pour la CI**, sans Claake ni Prime :

```
claake-factory verify [--policy .claake/factory.toml] [--all] [--json]
claake-factory policy-check
```

Codes de sortie : 0 vert, 1 garde rouge, 2 politique invalide ou erreur d'usage. En CI, `verify` tourne sans contrat gelé : la politique et les gardes, plus les tests d'acceptation comme tests ordinaires.

## 9. Preuve

`proof.json`, gardé dans SQLite et copié dans `.claake/factory/<id>/proof.json` : `run_id`, `mode`, `intent`, `spec_sha256`, `oracle` (chemins et empreintes), `freeze_commit`, `acceptance_cases`, `attempts`, `review_rounds`, `models` (par étape), `usage` (par session : tokens, durée, coût au prix API), `infra_changes` (fichiers surveillés modifiés et approbation), `final_verdict` (celui de l'arbre propre), `review` (approve + findings), `commit`, `base`, `approvals` (horodatage de chaque clic), `started_at`, `finished_at`. C'est ce que porte une pull request en équipe.

## 10. Modèle de menace

Ce que la v0 empêche :
- le modèle qui modifie un test, la politique ou une config de l'oracle pour passer ;
- le modèle qui saute une étape ou se déclare fini ;
- le modèle qui imite une approbation humaine ;
- le relecteur qui corrige au lieu de relire ;
- le modèle qui change l'infrastructure de test pour faire passer les tests (§4.1) ;
- le modèle qui modifie l'environnement ignoré par git (`.venv`, `node_modules`) : la vérification finale se fait dans un arbre propre ;
- le modèle qui commite ou réécrit l'historique malgré la consigne (contrôle de `HEAD` et des refs, §7).

Ce que la v0 n'empêche pas : une session Prime qui attaque **délibérément** Claake. Prime tourne sans restriction, sous le même utilisateur système, et pourrait écrire dans le dossier de données de Claake ou réécrire l'historique git. Atténuation v0 : à `Integrate`, l'oracle est recontrôlé contre le commit de gel et les empreintes SQLite. Piste v1, à évaluer en L0 : confiner le sidecar Prime au worktree avec le bac à sable d'écriture existant (`sandbox.rs`).

Les gardes aussi ont une limite : `sandbox::wrap` laisse écrire le dossier git commun du dépôt principal, nécessaire aux worktrees. Une commande de garde ou un test peut donc y toucher. Le contrôle des refs après chaque garde (§7) le détecte pour tout le dépôt, mais ne l'empêche pas.

Un code qui triche par cas particulier (il reconnaît les entrées des tests) n'est pas bloqué par les gardes : c'est le rôle du relecteur. Le score de mutation viendra plus tard (§13).

## 11. Lots de livraison

| Lot | Contenu | Fini quand |
|---|---|---|
| L0 | Vérifications, sans code de production (§12, questions 1 à 4 et 7). | Réponses dans `docs/factory/L0.md`, avec la preuve et une décision pour chaque point. |
| L1 | Crate `claakecode-factory` : politique, empreintes, infrastructure figée et surveillée par écosystème (§4.1), `CommandRunner`, parseur JUnit, garde red avec diagnostics de compilation (§6.2), `verify()`, binaire `claake-factory`. | `cargo test -p claakecode-factory` vert, sur des dépôts git temporaires (`tempfile`) et des JUnit et diagnostics factices, dont un `conftest.py` créé après le gel, un `E0425` accepté et un `E0308` refusé. |
| L2 | Machine à états pure (`step`), effets, budgets, sorties de session typées, zones d'écriture, contrôle de `HEAD` et des refs, `prompts.rs`. Faux `Worker` scripté. | Tests de toutes les transitions, dont `Escalated` puis réponse, `AwaitingInfraApproval`, falsification de l'oracle, écriture hors zone, session qui commite, relecteur qui modifie un fichier, reprise après redémarrage simulé. |
| L3 | Hôte : `factory_host.rs` (Worker Prime, bac à sable, vérification finale en arbre propre avec `setup`, coût par session), table `factory_runs` et migration dans `store.rs`, commandes Tauri (dont la création du worktree dans `factory.rs`). | Tests Rust de l'hôte avec un faux Worker ; un run réel lancé depuis un test ignoré (`--ignored`) sur un petit dépôt Python d'exemple. |
| L4 | Interface : interception des commandes slash, `FactoryRunCard.tsx`, événements. Carte de fichiers d'`AGENTS.md`. | `tsc` et CI verts ; un run complet en mode feature mené à la main dans l'app. |
| L5 | Essai sur ce dépôt : le même ticket traité par `/fix-bug` et par `/factory-bug`, comparé avec le duel de `HarnessDuel` / bench. Le Rust demande `cargo nextest` (question 7) ; sinon, l'essai porte sur la partie TypeScript. | Tableau comparatif (réussite, coût, durée) dans `docs/factory/L5.md`. |

Tests : `cargo test`, sans réseau ni modèle, sauf les tests marqués `#[ignore]` qui demandent le vrai sidecar.

## 12. Questions ouvertes

1. **Sessions Prime depuis l'hôte.** Confirmer que `create_session` + `set_model` + `run_prompt` suffisent pour une session neuve dans un worktree donné, et qu'on peut renvoyer un prompt à la même session pour la tentative suivante. Le code envoie bien `waitForRlmQuiescence: true`, mais `run_prompt` rend aussi la main après `max_idle` sans événement : vérifier qu'un outil long et silencieux ne coupe pas une session. Mesurer le démarrage à froid du kernel (~60 s mesurées au spike P0).
2. **Interception des commandes slash** dans le composer RLM : où le faire pour qu'aucun texte ne parte vers Prime.
3. **Bac à sable des gardes** : vérifier que `sandbox::wrap` laisse les outils de test écrire là où ils en ont besoin (caches, `/tmp`, `node_modules/.vite`).
4. **Confinement du sidecar** (§10) : faisable en v0 ou repoussé en v1 ?
5. **Modèles par défaut** : imposer une famille différente pour `review` dès la v0 ?
6. **Distribution du binaire de CI** pour une équipe : `cargo install --git`, ou un artefact joint aux releases de Claake Code.
7. **JUnit pour Rust** : `cargo nextest` n'est pas installé sur la machine de dev actuelle. L'installer (nouvel outil, aussi en CI), ou limiter L5 à TypeScript. `node --test --test-reporter=junit` fonctionne déjà avec Node 22.

## 13. Hors périmètre v0

Score de mutation (ajoutable plus tard comme simple `[[guard]]` sur le diff : mutmut, Stryker, cargo-mutants), tests de propriétés, modes refactor et évolution d'architecture, runs parallèles, registre de plusieurs factories, factories qui s'appellent entre elles, préférences du dev, Windows.

## 14. Écarts de l'implémentation v0

- **Pas de trait `Worker` ni de pilote générique dans la crate.** La crate garde ce qui décide : politique, oracle, gardes, `verify()`, et la machine à états pure (`machine.rs`, transitions seulement). L'orchestration des étapes est dans `src-tauri/src/factory.rs`, qui appelle Prime par `rlm::factory_prompt`, car le choix du fournisseur et les identifiants sont dans `src-tauri`. Conséquence : pas de test d'orchestration avec un faux Worker en v0.
- **Modèles :** Contract utilise le modèle de `spec`. Ordre de choix : `[models]` de la politique, puis Réglages › Factory, puis le modèle du mode Act.
- **Un seul run actif à la fois dans l'app**, et un seul run non terminé par dépôt.
- **La politique doit être commitée** avant de lancer un run : le worktree part de `HEAD`, et la politique approuvée doit être celle de `HEAD`.
- **Stockage :** chaque run est un JSON dans la table `factory_runs` (`id`, `workspace`, `payload`). L'empreinte de politique approuvée est un réglage `factory.policy:<dépôt>`.
- **Redémarrage :** un run qui était en cours passe en `Escalated` (« interrompu »). Le dev vérifie le worktree, puis répond pour reprendre l'étape.
- **Réglages › Factory :** modèle par étape (avertissement si la relecture utilise le même fournisseur que l'implémentation), délai d'inactivité d'une session (60 à 3600 s, 600 par défaut), politique du projet ouvert (création d'un modèle python, node ou rust, validation, retrait de l'approbation).
