- Couche jeu, note de tour (lot 4a) : un tour vérifié (classique ou RLM) qui a modifié des fichiers reçoit une note S/A/B/C, calculée sans modèle dans `crates/claakecode-app/src/turn_grade.rs`. Coût = entrée + 0,1·cache lu + 1,25·cache écrit + 5·sortie (agent principal + sous-agents mesurés), comparé à la médiane des tours vérifiés précédents du même harness et de la même taille (lignes modifiées : 1-20, 21-100, 101-400, plus) : S ≤ 0,5×, A ≤ 1×, B ≤ 2×, C au-delà ; moins de 5 tours dans la tranche = « calibrage n/5 », sans note ; un tour rouge ou non vérifié n'a ni note ni pénalité. Stocké dans `model_turns.record_json` (`verified`, `changedLines`, `costUnits`, `grade`, anciens enregistrements lisibles). Chat classique : la dernière vérification après édition (`verify_command`) décide, `agent/turn.rs`. Chat RLM : `src-tauri/src/rlm_verify.rs` lance la même commande (`run_engine::judge`, bac à sable, 120 s) dans le worktree à la fin d'un tour normal qui a modifié des fichiers (arbre git avant/après via un index temporaire, `worktree_tree`) ; tâche propre, ni le daemon ni `state.rlm` tenus, annulée par Stop ou un nouveau message ; résultat montré dans le chat (`turn_verification`), jamais renvoyé au modèle. Événements `turn_verification` et `turn_grade` ; UI `TurnGradeBlocks.tsx` (badge + infobulle, bloc vert/rouge), répartition `GradeDistribution.tsx` dans Réglages → Performance (`ModelStatsReport.grades`). Réglage « Couche jeu » (localStorage `claake.gameLayer`, `useGameLayer()` dans `src/lib/gameLayer.ts`) : masque badge et répartition, la vérification et le stockage continuent. Tests : `cargo test -p claakecode-app turn_grade`, `npx tsx --test src/lib/turnGrade.test.ts src/lib/gameLayer.test.ts`.
Code map:
- Party v1 (amis, chat commun, jusqu'à 6 devs, chats classique + RLM + Mobile) : spec `docs/SPEC.md` ; crate pure `crates/claakecode-party` (modèle max 6 membres, présence `online`/`afk`/`offline` 5 min, accusés de lecture stricts `seen_by`, porte anti-sur-input `MessageGate`, condensé `<party_context untrusted="true">` ≤ 1 600 car., `build_agent_action_prompt` pour agir sur son code local, E2EE groupe X25519+AES-256-GCM, empreinte SHA-256 du dépôt, paquets de conflit) ; hôte `src-tauri/src/party.rs` branché dans `turns.rs` (classique) et `rlm.rs` (RLM) ; Worker `remote/worker/party.ts` + `party-logic.ts` + migration `remote/migrations/0005_party.sql` (DO `PartyHub` WebSocket `/v1/party/ws`, tampon de rattrapage, `party_presence`, `party_seen`) ; Desktop UI `src/components/PartyPanel.tsx` (`PartyCenterView`, `PartyPipCard`, `PartyBanner`), `src/components/PartySection.tsx` (Réglages → Party), `src/lib/party.ts`, `src/styles/party.css` dans `Workspace.tsx`, `EditorPane.tsx` et `SettingsPane.tsx` ; Mobile UI `remote/app/src/screens/PartyTab.tsx` + `remote/app/src/party/partyClient.ts` dans `remote/app/src/App.tsx`. Tests unitaires : `cargo test -p claakecode-party`, `cargo test -p claakecode party`, `npx tsx --test src/lib/party.test.ts`, `node --test remote/test/party-logic.test.mjs`.
- Desktop GitHub sign-in: `src-tauri/src/account.rs` creates a cryptographic nonce, checks it on the loopback callback, and sends it at token exchange. `remote/worker/ask.ts` carries it in the cookie-validated OAuth state; `accounts.ts` binds the one-time code hash to that nonce. Tests: account parser/loopback unit tests and `remote/test/tickets.test.mjs` (nonce echo, missing/mismatched nonce, cross-flow code swap); web Ask sign-in stays cookie-based.
- Tableau de bord modèles : `ModelDashboard.tsx` (+ `styles/model-dashboard.css`) en tête de Réglages → Performance des modèles (bouton « Modèles » de la barre de titre) : KPI tokens/tours/dépense réelle/coût estimé/cache/erreurs, barres tokens et coûts par modèle, donut d'usage, nuage vitesse/latence, classement benchmark-v2. Dépense réelle = `Usage.cost_usd` (OpenRouter `usage.cost`) agrégée dans `model_turns.rs` (`billed_usd`/`billed_turns`, tour compté seulement si toutes ses réponses ont un coût). Benchmark actif `src-tauri/src/benchmark.rs` : 9 cas notés en 5 catégories (`verify_case`, tests). Compte : `AccountButton.tsx` dans la barre de titre, session gardée par `account.rs`.
- Prix et quotas : `models.json` porte le prix API public par modèle (`pricing` : entrée/sortie/cache, tranche `longContext`), rafraîchi par `node scripts/sync-model-prices.mjs` depuis models.dev ; `catalog::pricing` + `model_turns::effective_pricing` (tarif utilisateur prioritaire) → `api_cost_usd` par tour. Quotas d'abonnement : `claakecode_anthropic::fetch_subscription_quota` (`GET api.anthropic.com/api/oauth/usage`, bêta `oauth-2025-04-20`) et `claakecode_openai::fetch_subscription_quota` (`GET chatgpt.com/backend-api/wham/usage`), commande `get_subscription_quotas` (`src-tauri/src/quotas.rs`), UI `SubscriptionQuotas.tsx` (jauges 5 h/semaine, courbe de consommation, projection, conso locale du créneau).
- Usage : état partagé `src/lib/usageStore.ts` (un seul sondage des quotas toutes les 2 min, historique des % dans localStorage `claakecode:quota-history`, préférences `claakecode:usage-prefs`). Bulle persistante `UsageBubble.tsx` (anneaux 5 h / semaine, montée dans `Workspace.tsx`), réglages `UsageSection.tsx` (section « usage » de `SettingsPane`). Duel : `HarnessDuel.tsx` dans `ModelStatsSection`, lance `start_bench_run` (`bench_runs.rs`) sur deux côtés au choix, « Classique vs RLM » ou « RLM : garder vs retirer le raisonnement après compaction » (`BenchRunReport.engine` = `prime::CompactionProfile` : `standard` ou compaction précoce 30 000 / 6 000 tokens avec `compaction.dropKeptThinking` vrai/faux, écrit dans le dossier agent du bench, jamais celui de l'utilisateur) ; `TaskOutcome.compactions` compte les `compaction_end` de la session principale, `compare_bench_runs` (`bench::compare_arms`) donne le verdict (aucune compaction d'un côté = ne prouve rien) ; `BenchRunReport.api_cost_usd` = borne haute au prix API.
- Marque : le logo vectoriel `ClaakeCodeMark.tsx` (SVG tracé depuis `claakecode-logo.png`, couleur `--logo`) représente le produit partout — barre de titre, en-tête de barre latérale, accueil, état vide de l'éditeur quand Claaky est désactivé (`EditorPane.tsx` → `.brand-tile`), écran de démarrage (`App.tsx`), Réglages → À propos. Claaky (mascotte) reste dans le chat (en-tête, réflexion, planification), dans sa chambre 3D au centre quand aucun fichier n'est ouvert (`ClaakyEmpty.tsx`), son compagnon et ses réglages, et dans l'illustration de l'accueil.
- Accueil (switch de dossier) : `Welcome.tsx` en écran partagé — colonne type formulaire (boutons contour, fil d'Ariane, titre, champs « récents » soulignés, CTA sombre, note) + panneau `WelcomeArt.tsx` : canvas mosaïque LED, scène d'automne vive composée autour de Claaky (gros rocher bleu derrière lui, panaches dorés, buissons rouges, cumulus), calques 144×180 dans `src/assets/welcome/` générés par `scripts/welcome-art/generate_welcome_art.py` (sprite source `claaky-idle.png`) ; Claaky ré-éclairé (soleil chaud, ciel, rebond orangé, volume), feuilles posées sur lui, pré-incrusté avant la mosaïque dans `claaky0/1.png`, pieds dans les feuilles (`front.png`) ; animations : révélation tramée Bayer, nuages qui défilent, Claaky qui sautille, fleurs dorées qui scintillent (`sparkle.png`), feuilles qui tombent, rafale au clic. Peu de texte (fil d'Ariane, titre, récents avec chemins `~/…`, CTA). Espacements aérés dans `soft-ui.css` (barre de titre 44 px, `trafficLightPosition.y = 22`).
- Motion design du chat : `src/styles/chat-motion.css` (importé après `soft-ui.css` dans `src/main.tsx`) — entrée des 6 derniers messages (fondu + flou, bulle utilisateur à ressort), point « live » en fin de réponse via `.chat-body[data-phase]` (`ChatPane.tsx`), shimmer « Thinking », balayage des outils en cours via `.tool-card[data-status][data-tool]` (`ToolCard.tsx`), halo conique autour du composer pendant un tour (`.composer--selector-locked`), pilule glissante Chat/RLM (`ChatSurface.tsx`, variables `--ind-x/--ind-w`) ; tout est coupé sous `prefers-reduced-motion`.
- Design system « Soft » (refonte UI, inspirée des listes iOS) : jetons clair/sombre en tête de `src/styles.css` (clair par défaut via `src/lib/theme.ts`), couche composants `src/styles/soft-ui.css` importée après dans `src/main.tsx` (barre de titre en pilule flottante `.titlebar__pill` dans `Workspace.tsx`, contrôles segmentés, composer flottant, bulles utilisateur à droite), avatars générés `src/components/BlobAvatar.tsx` (+ `shortRelativeTime`) utilisés par `ConversationList.tsx` et `Welcome.tsx` (Claaky 2D en héros), thèmes Monaco alignés dans `src/lib/monacoThemes.ts`, feux macOS recentrés (`trafficLightPosition.y = 22`, barre de 48 px).
- IDE natif sans LLM : revue du diff avant commit (`git.rs` `git_file_diff_command`, `GitDiffDialog.tsx`), diagnostics automatiques `tsc`/`cargo check` après changement de fichier (`diagnostics.rs`, `ProblemsPanel.tsx`, marqueurs Monaco dans `EditorPane.tsx`, activation explicite par workspace) et hooks locaux configurables (`ide_hooks.rs`, `IdeHooksSection.tsx`, réglages dans le dossier de données de l'app, jamais lus depuis le dépôt) ; exécution bornée partagée dans `ide_process.rs`. Plans : `.claakecode/plans/plan-ide-*.md`.
- Moteur Whisper local (Windows, Linux, et macOS si choisi) pour le mode vocal : PCM mono 16 kHz envoyé en octets bruts ; `src-tauri/src/dictation.rs` télécharge `ggml-base-q5_1.bin` (en-tête `x-whisper-prompt` = vocabulaire, filtre d'hallucinations) au premier usage dans le dossier de données (SHA-256 épinglé) et transcrit via `whisper-rs` (Metal seulement sur Apple Silicon : faux résultats sur Mac Intel) ; Linux active le micro WebKitGTK (`allow_microphone`) ; `src-tauri/Info.plist` (NSMicrophoneUsageDescription), `Entitlements.plist`, macOS 10.15 minimum ; CI : cmake, libclang, `GGML_NATIVE=OFF`.
- Mode vocal (le dev dirige l'agent à la voix, dans tout chat : classique, RLM, Claaky) : `src/lib/useVoiceMode.ts` (bouton micro du composer `VoiceMicButton` = activer, puis pause/reprise ⌘⇧M avec un halo qui suit la voix (la pause garde la phrase en cours dans la zone de saisie sans l'envoyer, la reprise la continue) ; bouton casque visible en mode vocal = couper la voix de l'agent ⌘⇧D ; ✕ de la barre vocale = quitter ; transcription en direct dans la zone de saisie, envoi après 2 s de silence ; sur macOS la reconnaissance passe par le framework Speech d'Apple via `src-tauri/src/speech.rs` (local si la Dictée est activée, sinon choix : serveurs Apple ou Whisper, retenu sous `claake.voiceEngine`), ailleurs par Whisper ; bruit ambiant : filtre 100 Hz–7 kHz, `PhraseDetector` ne suit que la voix au premier plan (au-dessus du fond sonore suivi en continu et proche du pic de la phrase), le reste est envoyé en silence à la reconnaissance et les 2 s de silence = 2 s sans voix au premier plan, graphique `voice-meter` dans la barre ; transcription en cours en italique estompé (`data-voice-draft`) jusqu'à l'envoi ; `speech.rs` garde un seul `SFSpeechRecognizer` et annule par `endAudio()` (jamais `task.cancel()`, qui fuit une connexion assistantd : refus après ~20, kAFAssistantErrorDomain 7) ; parler pendant un tour l'interrompt, commandes « stop » / « répète » / « passe à l'écrit », lecture `speechSynthesis` du compte rendu en fin de tour, Échap) ; fonctions pures testées dans `src/lib/voiceLogic.ts` et `src/lib/spoken.ts` (`npx tsx --test src/lib/voice.test.ts`) ; UI `src/components/chat/VoiceBar.tsx` (barre vocale, carte « Synthèse » à la place du bloc `<spoken>`) ; indicateur `voice` → note `VOICE_TURN_NOTE` (`src-tauri/src/voice.rs`) ajoutée au prompt système du tour (`turns.rs`, `companion_chat.rs`) ou en préfixe RLM (`rlm.rs`).
- Site vitrine (`claakecode-web/`) : thème Soft aligné sur l'app (tokens clairs de `src/styles.css`, polices système, pilules, cartes arrondies colorées aux teintes des blobs) ; la première carte rejoue la scène d'accueil (`assets/welcome/*.png`, copiées de `src/assets/welcome/`, pixelisées, Claaky qui sautille en CSS). Version 0.3.0 mentionnée dans `index.html`, `llms.txt`.
- Release `v0.2.15` : notes dans `.github/release-notes/v0.2.15.md` ; versions Rust, npm et Tauri alignées.
- Chat RLM (`src-tauri/src/rlm.rs`) : nom Prime stable et distinct par conversation, reprise du transcript via `sessionPath` inchangée ; `prime.rs` masque le nom dans le diagnostic de collision.
- `scripts/verify-updater-release.mjs` : vérifie les archives et signatures publiées, exige les quatre cibles desktop, réconcilie `latest.json` et épingle les URL au tag avant publication (`release.yml`). Tests : `node --test scripts/verify-updater-release.test.mjs`.
- Release `v0.2.12` : notes dans `.github/release-notes/v0.2.12.md` ; versions workspace Rust, npm et Tauri alignées.
- Arrêt RLM Prime (`crates/claakecode-app/src/prime.rs`) : marqueur partagé `daemon.socket` abandonné ; nettoyage limité aux superviseurs orphelins (PPID 1, même utilisateur, groupe propre, socket privé `ccp-<12 hex>/d.sock`), revalidation avant signal et suppression de leur dossier. Arrêt gracieux borné à 3 s au total, groupe vérifié dans Drop et enfants directs relevés/revalidés pour les workers détachés. Tests Unix : groupe shell, arrêt sans réponse, filtrage des candidats. Vérification réelle des PGID Prime encore requise si `ps` est interdit par le sandbox.
- Compaction du chat classique principal : automatique désactivée (`auto_compact: false`) uniquement dans `src-tauri/src/turns.rs`, y compris le secours sur dépassement de contexte ; commande manuelle conservée. Sous-agents, équipes, benchmarks et moteur RLM Prime inchangés.
- `.github/workflows/release.yml` : build macOS universel sur `macos-15-intel` explicite pour contourner la saturation du parc ARM64 ; cibles Intel et Apple Silicon conservées.
- Correctif Mistral streaming : `crates/claakecode-mistral/src/wire.rs` accepte texte ou fragments structurés ; `stream.rs` sépare thinking/texte et teste les formats, outils et usages.
- Settings Skills : `src/components/SettingsPane.tsx` garde la bibliothèque et l’éditeur prioritaires, avec gestion Git repliable en pied de page ; `src/styles.css` borne son défilement indépendamment.
- Dépôts de skills Git : `crates/claakecode-app/src/skill.rs` lit l’en-tête des SKILL.md avec `serde_yaml` (`>`/`|`, repli tolérant si YAML invalide) ; `skill_repository.rs` ignore les dossiers cachés (sauf dépôt qui n’a que ça), dédoublonne les copies internes (« doublon ignoré »), et met à jour par clone neuf validé (`auto_update` par dépôt, `update_all_in`) ; tests dans `skill_repository_{tests,security_tests,update_tests}.rs` (+ recette réseau ponytail `--ignored`) et fixtures `crates/claakecode-app/tests/fixtures/ponytail/` ; tâche de fond démarrage + 6 h et commandes dans `src-tauri/src/conversations.rs` / `lib.rs` (événement `skill-repositories-updated`) ; UI (interrupteur mise à jour auto, badge, « Tout mettre à jour », notification) dans `SettingsPane.tsx`. Mise à jour auto = génération en attente (`Record.pending`, fichiers changés), appliquée seulement via accept/discard (A4).
- Claake Ask via le Mac : `remote/app/src/ask/models.ts` choisit le canal chiffré du Mac pour ChatGPT connecté (clés API via Worker). `protocol/client.ts` suit les capacités de présence et les flux SSE base64 corrélés ; `src-tauri/src/remote.rs` valide le fournisseur, borne les appels, découpe les octets et annule les flux ; `Provider::stream_subscription` réutilise le client OpenAI et son jeton OAuth partagé, avec destination Codex fixe. Protocole documenté dans `remote/README.md`. Tests : `remote/test/fake-pc.test.mjs`, `remote/test/mac-provider-client.test.mjs`, unités remote/OpenAI.
- Catalogue de modèles distant : `models.json` (racine, aussi embarqué dans le binaire) ; `crates/claakecode-core/src/catalog.rs` valide (niveaux de thinking limités à ceux transmis fidèlement par chaque adaptateur), fusionne (distant gagne, `hidden` masque, ordre du fichier) et sert les limites aux crates providers (secours prudent par provider) ; `crates/claakecode-app/src/model_catalog.rs` télécharge une fois par lancement (3 s, tâche de fond dans `src-tauri/src/lib.rs`) puis émet `model-catalog-updated` ; cache SQLite `model_catalog` ; UI : `src/lib/models.ts` (`applyModelCatalog`, `startModelCatalogSync`, `useModelCatalogVersion`, `fallbackModelEntry` ; thinking piloté par le catalogue) vérifié par `scripts/check-models.mjs`, bulle compagnon qui garde mode/modèle choisis, `remote/app/src/state.ts` ; CI `.github/workflows/models-catalog.yml`.
- Popup « nouveaux modèles » : `src/lib/modelAnnouncements.ts` (état localStorage `claakecode:model-announcements:v1` : ids déjà vus + en attente, base silencieuse au 1er lancement) alimenté par `applyModelCatalog` dans `src/lib/models.ts` ; `src/components/NewModelsPopup.tsx/.css` (dialog natif, monté dans `src/App.tsx`) ; tests dans `scripts/check-models.mjs`. Le skill `add-models` est privé (`~/.claakecode/skills/add-models`), jamais dans `src-tauri/bundled-skills` (test `shipped_bundle_is_valid…`).
- Factory UI (L4) : `src/lib/factory.ts` (types IPC, `parseFactoryCommand`, `runActions`, `useFactoryRuns`, événement `factory-updated`) interceptée dans `Workspace.tsx` (`interceptFactoryCommand`, aussi appelée par `ChatPane` via `onSlashCommand` avant le message optimiste) pour `/factory` et `/factory-bug` dans un chat RLM ; cartes `chat/FactoryRunCard.tsx` + `chat/FactoryRuns.tsx` (sous `RlmBanner`), réglages `FactorySection.tsx` (modèles par étape, inactivité 60–3600 s, politique `.claake/factory.toml`), styles `styles/factory.css`, tests `npx tsx --test src/lib/factory.test.ts`.
- Factory backend : crate `crates/claakecode-factory` (politique `.claake/factory.toml`, oracle et empreintes, garde red, JUnit, `verify()`, machine à états `machine.rs`, consignes `prompts.rs`, binaire CI `claake-factory verify|policy-check`) ; hôte `claakecode-app/src/factory_host.rs` (`SandboxRunner`, `UsageTotals`) ; `src-tauri/src/factory.rs` (commandes `factory_*`, orchestration des étapes, approbations, preuve, runs dans la table SQLite `factory_runs`, réglages `factory.settings`) ; `src-tauri/src/factory_git.rs` (worktree `factory/<id>`, diff, commit, zones d'écriture, arbre propre) ; sessions Prime via `rlm::factory_prompt`. Tests : `cargo test -p claakecode-factory` et `cargo test -p claakecode factory`.
- L'agent doit garder à jour cette carte simple des fichiers à chaque création, suppression, renommage, déplacement ou modification.

.
├── .gitignore
├── AGENTS.md
├── Cargo.lock
├── Cargo.toml
├── docs — notes et plans (déplacés de la racine)
│   ├── factory/ — factory du chat RLM (juge Rust côté hôte, étapes créatives en sessions Prime, gardes déterministes) : SPEC.md (spécification v0, lots L0–L5), PROMPT.md (prompt d'implémentation), L0.md (vérifications et décisions)
│   ├── recapitulatif-release-v0.2.12.md — bilan du correctif RLM, de la compaction du chat et de la release, avec limites et vérifications restantes
│   ├── model-benchmark-plan.md — feuille de route performance modèles P0 filtres/intégrité, P1 métriques/comparabilité/qualité, P2 benchmark actif sécurisé (B5) + confidentialité
│   ├── plansNouvellesFeatures.md — plan : benchmark de performance des modèles (B1–B4/B6 faits, B5 phase 2 optionnelle) + mascotte Claaky (C1–C5 faits, version 2D)
│   ├── claaky2d/ — prototype du Claaky 2D : claaky2d.js/.css (dessin + poses), preview.html (planche animée), shoot.mjs (rend claaky2d-preview.png via Playwright)
│   ├── plansPrimeAgent.md — plan complet par features : intégration Prime Agent, Auto Compute, Python persistant, chat RLM, mémoire/apprentissage et UI/UX
│   ├── EDIT_TOOL_COMPARISON.md — comparaison des outils d'édition
│   ├── EmbeddingFeatures.md — spec des providers d'embeddings, NON implémentée (l'écran Réglages › Embedding a été retiré)
│   └── FeatureProd.md — plan de développement des providers Prod
├── claakecode-web — site vitrine statique (Vercel)
│   ├── index.html — accueil ; section #rlm « RLM chat » animée au scroll (rlmRender(p, pre) pur : prélude « RLM » 3D, champ de points canvas, 5 scènes dont onglets Chat|RLM et Auto Compute, compteur roulant, tilt souris, repli mouvement réduit)
│   ├── styles.css — styles du site, dont le bloc .rlm-*
│   └── llms.txt — résumé pour les LLM, inclut le chat RLM
├── films/claaky — teaser vidéo reproductible (montre l'ancien Claaky 3D ; assets/ contient l'illustration de référence du Claaky 2D) : BRIEF.md, BEATMAP.md, film.html (three.js, window.seek(t)), probe.mjs ; probe/sheet.jpg = quatre compositions à valider avant rendu MP4
├── index.html
├── LICENSE
├── package-lock.json
├── package.json
├── README.md
├── remote — Claake Remote : app iPhone (PWA) et relais Cloudflare (Worker + Durable Object), voir remote/README.md
│   ├── README.md
│   ├── package.json — dev (vite), build, relay (wrangler dev), test, check (tsc), deploy
│   ├── wrangler.toml — Worker : assets dist/, Durable Object Relay (SQLite), VAPID_SUBJECT ; clés VAPID en secrets
│   ├── vite.config.ts — build de l'app vers dist/ (cible safari16)
│   ├── app — app iPhone React, style iOS, en français
│   │   ├── index.html
│   │   ├── public — sw.js (cache réseau d'abord, notifications), manifest.webmanifest, icons/
│   │   └── src — App.tsx (pile d'écrans), state.ts (useRemote), protocol/ (crypto, client WebSocket, types), screens/, chat/, ui/
│   ├── worker — index.ts (relais : trames chiffrées, une socket par iPhone, pong sans réveil), push.ts (Web Push VAPID)
│   └── test — push, relay et fake-pc .test.mjs ; fake-pc.mjs (faux Mac) ; wrangler.mjs (lance wrangler dev)
├── refero-heroes
│   ├── errors.json
│   ├── metadata.json
│   └── screenshots
│       ├── 001-auros.png
│       ├── 002-gsap.png
│       ├── 003-your-workplace-has-the-answer-just-ask-dala-for-it.png
│       ├── 004-structured.png
│       ├── 005-jeton.png
│       ├── 006-air.png
│       ├── 007-reflect-notes.png
│       ├── 008-ditto.png
│       ├── 009-linear.png
│       └── 010-apple.png
├── test-stop.md
├── scripts
│   ├── capture-refero-heroes.mjs
│   ├── prepare-sidecars.mjs
│   └── prepare-prime-sidecar.mjs — moteur du chat RLM : compile prime-agent au SHA épinglé + uv épinglé (SHA-256 vérifié), lipo universel ; opt-in CLAAKECODE_BUNDLE_PRIME=1 ou `npm run prepare-prime`
├── spikes
│   └── prime-acp — spike P0 jetable : pilotage de prime-agent en sidecar (ACP et protocole daemon v7) et ADR
│       ├── README.md — résultats, pièges, ADR P0
│       ├── acp_spike.py — client ACP stdio, 8 scénarios (in-process et daemon)
│       └── daemon_spike.py — client direct du protocole daemon v7 : récursion RLM, collect, kill, vérification des orphelins
├── tsconfig.json
├── tsconfig.node.json
├── vite.config.ts
├── .github
│   ├── assets
│   │   ├── architecture.png
│   │   ├── harness.png
│   │   ├── hero.png
│   │   ├── modes.png
│   │   ├── screenshot.png
│   │   └── swarm.png
│   └── workflows
│       ├── ci.yml — sur chaque PR et main : cargo test --workspace (+ bubblewrap pour le test du bac à sable Linux), clippy (erreurs seules), tsc, tests voix et scripts, check-models
│       └── release.yml
├── crates
│   ├── claakecode-anthropic
│   │   ├── Cargo.toml
│   │   └── src
│   │       ├── auth.rs
│   │       ├── client.rs
│   │       ├── lib.rs
│   │       ├── model_info.rs
│   │       ├── stream.rs
│   │       └── wire.rs
│   ├── claakecode-app
│   │   ├── Cargo.toml
│   │   └── src
│   │       ├── agent.rs
│   │       ├── agent
│   │       │   ├── assistant_message.rs
│   │       │   ├── approval.rs — approbation par outil : request_approval bloque via le canal des questions (id « approval:<tool_call_id> »), réponses once/turn/rejet
│   │       │   ├── cancel.rs
│   │       │   ├── clean_context.rs
│   │       │   ├── compaction.rs
│   │       │   ├── context.rs
│   │       │   ├── events.rs
│   │       │   ├── history.rs
│   │       │   ├── mode.rs
│   │       │   ├── tests.rs
│   │       │   ├── tool_dispatch.rs
│   │       │   ├── tool_preflight.rs
│   │       │   ├── tool_summary.rs
│   │       │   └── turn.rs
│   │       ├── bash.rs
│   │       ├── bench.rs — lots D4/D5 : tâches de banc (bench/tasks/<id>/task.json + repo/), run_task avec le vrai harness ; promotion_verdict durci (validée si ≥ MIN_NET_WINS=2 réussites de plus sur les tâches ciblées et pas de perte de 2 sur les tâches témoins, rejetée si perte, sinon reste candidate = non concluante), control_tasks (tâches témoins hors tags) ; tests
│   │       ├── compact.rs
│   │       ├── database.rs
│   │       ├── database_tool.rs
│   │       ├── edit.rs — edit_file tout ou rien (restauration si une écriture échoue)
│   │       ├── glob.rs
│   │       ├── grep.rs
│   │       ├── image.rs
│   │       ├── lib.rs
│   │       ├── lessons.rs — lot D2 : table lessons (migration v13), CRUD, statuts candidate/validated/rejected, lessons_prompt_block injecté dans les deux harness ; tests
│   │       ├── mcp.rs
│   │       ├── model_stats.rs — benchmark B1 : agrégation des `token_usage` de l'historique par harness/provider/modèle (réponses, tokens, cache via prompt_tokens normalisé, outils en erreur), export CSV, tests
│   │       ├── powershell.rs
│   │       ├── prime_memory.rs — lecture/édition/suppression atomiques du harness Prime (global + session-artifacts), tests ; commandes list/edit/delete_rlm_memory
│   │       ├── prime.rs — boundary daemon Prime v7 : lifecycle Sidecar (start/stop, env minimal), mapping session_event → PrimeEvent → AgentEvent (RlmStream), create_session(_with sessionPath pour rouvrir)/set_model/run_prompt/abort_session, write_auth_file (auth.json 0600, access token seul), sync_auth_file (tâche `keep_auth_current` de `rlm.rs`, toutes les 30 s tant que le sidecar tourne : réécrit auth.json seulement si les identifiants ont changé), connexion persistante send/receive, PI_PACKAGE_DIR vers Resources/prime quand prime-agent-runtime (sources Python du noyau, copiées par scripts/prepare-prime-sidecar.mjs) n'est pas à côté du binaire, commandes JSONL bornées, timeout, correlation, erreurs expurgées et tests (attach/événements/refus/EOF/limites)
│   │       ├── python.rs
│   │       ├── question.rs
│   │       ├── read.rs
│   │       ├── run_engine.rs — lots C1-C2 : graphe d'étapes (Graph/Step/Guard/Run), validation, advance_with, step_instruction, system_block, run_path ; gardes jugées sur disque (judge/advance/head_commit) ; Verdict.recovered (D3) ; branché dans agent/turn.rs en fin de tour (C4), sur update_goal (C5) ; agent/test_support.rs = ScriptedProvider pour tester la boucle sans modèle ; tests
│   │       ├── sandbox.rs — lot A2a : bac à sable d'écriture macOS (sandbox-exec) et Linux (bwrap, lot A2b : compile, test d’isolation vert sous Linux, pas encore essayé dans l’app packagée) pour bash, python et les gardes Command ; interrupteur global set_enabled, réglage sandbox_enabled ; tests
│   │       ├── skill.rs — outil skill + priority_skill_section : le skill « CLAAKE.md » est injecté en tête du prompt de tout agent
│   │       ├── model_turns.rs — mesures locales sans contenu, collecte run_turn (classique/sous-agents) et RLM, agrégats médians, effacement et tarifs manuels ; migration store v12
│   │       ├── store.rs — SQLite ; colonne harness classic/rlm (migration v10) ; model_stats(since_ms, harness) pour le benchmark ; table model_turns v12 ; réglages learning_enabled + learning_disabled_conversations (D1)
│   │       ├── subagent.rs
│   │       ├── team.rs
│   │       ├── team
│   │       │   ├── agent_turns.rs
│   │       │   ├── context.rs
│   │       │   ├── descriptors.rs
│   │       │   ├── launch.rs
│   │       │   ├── live.rs
│   │       │   ├── messaging.rs
│   │       │   ├── model.rs
│   │       │   ├── render.rs
│   │       │   ├── session.rs
│   │       │   ├── status_stop.rs
│   │       │   ├── task_board.rs
│   │       │   └── tests.rs
│   │       ├── text.rs
│   │       ├── todo.rs
│   │       ├── tool_names.rs
│   │       ├── tool_run.rs
│   │       ├── web.rs
│   │       ├── write.rs
│   │       └── workspace.rs
│   ├── claakecode-core
│   │   ├── Cargo.toml
│   │   └── src
│   │       ├── error.rs
│   │       ├── lib.rs
│   │       ├── message.rs
│   │       ├── model.rs
│   │       ├── provider.rs
│   │       ├── stream.rs
│   │       └── tool.rs
│   ├── claakecode-google
│   │   ├── Cargo.toml
│   │   └── src
│   │       ├── auth.rs
│   │       ├── client.rs
│   │       ├── lib.rs
│   │       ├── model_info.rs
│   │       ├── stream.rs
│   │       └── wire.rs
│   ├── claakecode-kimi
│   │   ├── Cargo.toml
│   │   └── src
│   │       ├── auth.rs
│   │       ├── client.rs
│   │       ├── lib.rs
│   │       ├── model_info.rs
│   │       ├── stream.rs
│   │       └── wire.rs
│   ├── claakecode-openai
│   │   ├── Cargo.toml
│   │   └── src
│   │       ├── auth.rs
│   │       ├── client.rs
│   │       ├── lib.rs
│   │       ├── model_info.rs
│   │       ├── responses_stream.rs
│   │       ├── stream.rs
│   │       ├── websocket.rs — transport OpenAI WebSocket ; erreurs HTTP avec statut, transport et message de secours si corps vide ; tests locaux de classification
│   │       └── wire.rs
│   └── claakecode-openrouter
│       ├── Cargo.toml
│       └── src
│           ├── auth.rs
│           ├── client.rs
│           ├── lib.rs
│           ├── model_info.rs
│           ├── stream.rs
│           └── wire.rs
├── src-tauri
│   ├── Cargo.toml
│   ├── binaries
│   │   └── .gitkeep
│   ├── build.rs
│   ├── tauri.sidecars.conf.json
│   ├── tauri.prime.conf.json — sidecars macOS/Linux : rg + prime-agent + uv (chat RLM)
│   ├── tauri.conf.json
│   ├── tauri.windows.conf.json
│   ├── Info.plist — NSMicrophoneUsageDescription, NSSpeechRecognitionUsageDescription (mode vocal)
│   ├── Entitlements.plist — micro pour un build signé (hardened runtime)
│   ├── capabilities
│   │   └── default.json
│   ├── gen
│   │   └── schemas
│   │       ├── acl-manifests.json
│   │       ├── capabilities.json
│   │       ├── desktop-schema.json
│   │       └── macOS-schema.json
│   ├── icons
│   │   ├── 128x128.png
│   │   ├── 128x128@2x.png
│   │   ├── 32x32.png
│   │   ├── 64x64.png
│   │   ├── Square107x107Logo.png
│   │   ├── Square142x142Logo.png
│   │   ├── Square150x150Logo.png
│   │   ├── Square284x284Logo.png
│   │   ├── Square30x30Logo.png
│   │   ├── Square310x310Logo.png
│   │   ├── Square44x44Logo.png
│   │   ├── Square71x71Logo.png
│   │   ├── Square89x89Logo.png
│   │   ├── StoreLogo.png
│   │   ├── icon.icns
│   │   ├── icon.ico
│   │   ├── icon.png
│   │   ├── nsis-sidebar.bmp
│   │   ├── source.svg
│   │   ├── android
│   │   │   ├── mipmap-anydpi-v26
│   │   │   │   └── ic_launcher.xml
│   │   │   ├── mipmap-hdpi
│   │   │   │   ├── ic_launcher.png
│   │   │   │   ├── ic_launcher_foreground.png
│   │   │   │   └── ic_launcher_round.png
│   │   │   ├── mipmap-mdpi
│   │   │   │   ├── ic_launcher.png
│   │   │   │   ├── ic_launcher_foreground.png
│   │   │   │   └── ic_launcher_round.png
│   │   │   ├── mipmap-xhdpi
│   │   │   │   ├── ic_launcher.png
│   │   │   │   ├── ic_launcher_foreground.png
│   │   │   │   └── ic_launcher_round.png
│   │   │   ├── mipmap-xxhdpi
│   │   │   │   ├── ic_launcher.png
│   │   │   │   ├── ic_launcher_foreground.png
│   │   │   │   └── ic_launcher_round.png
│   │   │   ├── mipmap-xxxhdpi
│   │   │   │   ├── ic_launcher.png
│   │   │   │   ├── ic_launcher_foreground.png
│   │   │   │   └── ic_launcher_round.png
│   │   │   └── values
│   │   │       └── ic_launcher_background.xml
│   │   └── ios
│   │       ├── AppIcon-20x20@1x.png
│   │       ├── AppIcon-20x20@2x-1.png
│   │       ├── AppIcon-20x20@2x.png
│   │       ├── AppIcon-20x20@3x.png
│   │       ├── AppIcon-29x29@1x.png
│   │       ├── AppIcon-29x29@2x-1.png
│   │       ├── AppIcon-29x29@2x.png
│   │       ├── AppIcon-29x29@3x.png
│   │       ├── AppIcon-40x40@1x.png
│   │       ├── AppIcon-40x40@2x-1.png
│   │       ├── AppIcon-40x40@2x.png
│   │       ├── AppIcon-40x40@3x.png
│   │       ├── AppIcon-512@2x.png
│   │       ├── AppIcon-60x60@2x.png
│   │       ├── AppIcon-60x60@3x.png
│   │       ├── AppIcon-76x76@1x.png
│   │       ├── AppIcon-76x76@2x.png
│   │       └── AppIcon-83.5x83.5@2x.png
│   └── src
│               ├── benchmark.rs — benchmark actif opt-in, plafond budgétaire, arrêt et résultats séparés `active_benchmark_runs`
│       ├── bench_runs.rs — commandes du banc et des leçons ; validate_lesson : 5 + 5 essais sur les tâches ciblées, 2 + 2 sur jusqu'à 3 tâches témoins, série partielle ou en erreur = statut inchangé
        ├── context.rs (poids du skill CLAAKE.md inclus)

│       ├── conversations.rs
│       ├── dictation.rs — moteur Whisper local : modèle téléchargé au premier usage, transcription, micro Linux
│       ├── voice.rs — VOICE_TURN_NOTE : consigne du compte rendu `<spoken>` en mode vocal
│       ├── speech.rs — reconnaissance vocale en direct macOS (framework Speech, objc2-speech)
│       ├── git.rs
│       ├── lib.rs
│       ├── main.rs
│       ├── models.rs
│       ├── platform.rs
│       ├── providers.rs
│       ├── remote.rs
│       ├── (tests/e2e/ — e2e.config.ts, tauriMock.ts, rlm-chat.e2e.ts : tests navigateur du chat RLM (onglet RLM, état vide, Auto Compute, Stop, réouverture), skill-repositories.e2e.ts : dépôts de skills (ajout ponytail 6 skills, conflit, mise à jour auto, « Tout mettre à jour », erreur réseau, suppression), `npm run test:e2e`)
│       ├── rlm.rs — commandes Tauri du chat RLM : worktree isolé par conversation, sidecar Prime, credentials partagés avec le chat de base (OAuth Anthropic/OpenAI rafraîchis par Claake + clés API), modèle (set_model), tour unique (active_turns), historique persisté, reprise via sessionPath obligatoire ; politique appendSystemPrompt native de mémoire locale/globale et refinement evidence-gated (sans fine-tuning ni moteur mémoire parallèle), Stop, get_rlm_binding
│       ├── state.rs
│               ├── stats.rs — `get_model_stats` / `get_model_usage_series` exactes par buckets / export / effacement / prix

│       ├── swarm.rs
│       ├── terminal.rs
│       ├── tests.rs
│       ├── turns.rs (system_prompt_for_workspace : base rules CLAAKE.md en premier)
│       ├── updater.rs
│       ├── workflow.rs
│       └── workspace.rs
└── src
    ├── App.tsx
    ├── main.tsx
    ├── styles.css
    ├── types.ts
    ├── vite-env.d.ts
    ├── components
    │   ├── ConversationList.tsx — liste de la sidebar, filtrée par onglet (Chat/RLM), prop emptyLabel
    │   ├── EditorPane.tsx
    │   ├── FileTree.tsx
    │   ├── GitPanel.tsx
    │   ├── RemotePanel.tsx
    │   ├── SearchPane.tsx
    │   ├── ClaakeCodeMark.tsx
    │   ├── DatabaseSettingsSection.tsx
    │   ├── SettingsPane.tsx
│   ├── ModelStatsSection.tsx — Settings « Performance » : historique distinct des séries exactes calendaires quotidiennes/mensuelles, filtres et tarifs
│   ├── MeasuredModelTable.tsx — médianes, débit de tour, erreurs/interruption/réécriture, sous-agents et coût estimé
│   ├── ModelPricesEditor.tsx — grille de tarifs manuels par million de tokens, validation et estimation
    │   ├── SinewDesignDialog.tsx
    │   ├── SinewMark.tsx
    │   ├── Splitter.tsx
    │   ├── TerminalPanel.tsx
    │   ├── UpdateBadge.tsx
    │   ├── UpdaterLockScreen.tsx
    │   ├── Welcome.tsx
    │   ├── WindowControls.tsx
    │   ├── claaky/ — compagnon Claaky : Claaky.tsx (SVG 2D d'après films/claaky/assets/image_6e11fda6-…webp : corps crème menthe, oreilles feuilles, bille, virgule au ventre, yeux anime ; volume pâte mat par calques de dégradés ≥ 48 px, aucun filtre SVG (lents sous WebKit) ; 7 poses CSS ; remplace les loaders), claakyAgentState.ts (état de l'agent → pose : working/thinking/planning/done/error), ClaakyEmpty.tsx (écran vide « Que faisons-nous ? »), ClaakySettingsSection.tsx (vignettes fixes sans éclairage, seul le grand aperçu est animé), useClaakyEnabled.ts ; claakyVisibility.ts (un IntersectionObserver et un listener visibilitychange partagés, pause hors écran/fenêtre masquée, nettoyage à la dernière désinscription) ; Claaky est mémoïsé, aucun filtre SVG nulle part, loaders <40 px : seul le rebond du corps s'anime
    │   ├── Workspace.tsx — inclut l'onglet actif Chat/RLM (historiques séparés par harness), création selon l'onglet et le bouton Auto Compute (chat agent → nouveau chat RLM)
    │   └── chat
    │       ├── AIThinkingBlock.tsx
    │       ├── ChatPane.tsx — props headTabs / headActions / belowHead pour les onglets et actions d'en-tête ; résumé benchmark dans le sélecteur pour n≥20 tours réussis
    │       ├── ChatSurface.tsx — onglets « Chat | RLM », état vide RLM, transcript et prompt Auto Compute, LEARN_PROMPT (bouton « Apprendre de ce chat »)
    │       ├── RlmBanner.tsx — bandeau « confiance locale » du chat RLM (worktree isolé, pas de sandbox)
    │   (PythonRuntimeSection.tsx — section Settings « Python persistant » : état moteur Prime, venv, packages, redémarrage, liste « Mémoire de l'agent » (portée globale/par chat, modifier, supprimer ; via list/edit/delete_rlm_memory) ; via get_python_runtime_status / restart_python_runtime, backend prime::inspect_python_env)
    │       ├── DotmSquare2.tsx
    │       ├── DotmSquare5.tsx
    │       ├── FileChangeBlock.tsx
    │       ├── Markdown.tsx
    │       ├── MermaidDiagram.tsx
    │       ├── PlanningNextMoveBlock.tsx
    │       ├── Questionnaire.tsx
    │       ├── TodoStrip.tsx
    │       ├── ToolCard.tsx
    │       ├── dotmatrix-core.tsx
    │       ├── dotmatrix-hooks.ts
    │       └── stream.ts
    ├── lib
    │   ├── databaseSettings.ts
    │   ├── fileIcon.ts
    │   ├── ipc.ts
    │   ├── language.ts
    │   ├── models.ts
    │   ├── recents.ts
    │   └── tools.ts
