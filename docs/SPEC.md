# Party — spécification v1 (amis, chat commun et agents coordonnés)

Statut : v1 en cours de conception et d'implémentation. Branche : `party`.

## 1. But

Permettre à **2 à 4 développeurs** qui travaillent sur le même dépôt de se retrouver dans une **Party** Claake Code (à la manière d'une liste d'amis et d'un groupe Xbox 360) :

- Ajouter des amis via leur compte GitHub Claake et voir qui est en ligne sur le **même dépôt** (sans exposer le nom des dépôts privés au serveur).
- Inviter jusqu'à **3 amis** (**4 membres maximum** par partie).
- Ouvrir un **chat commun de Party** partagé entre les membres, où chacun **décide explicitement** ce qu'il envoie au groupe et ce qu'il transmet à son agent.
- Travailler en parallèle sur des **copies isolées** de la branche (`party/<slug>/<login>`) puis fusionner en résolvant les conflits à plusieurs.
- **Un seul modèle économique et de sécurité** : chaque agent tourne 100 % localement sur la machine de son développeur, avec **ses propres clés/abonnements LLM et ses propres quotas**.

La v1 supporte **les deux chats** : **Chat classique** (`src-tauri/src/turns.rs`) et **Chat RLM** (`src-tauri/src/rlm.rs`), sur macOS, Windows et Linux.

## 2. Principes non négociables (anti sur-ingénierie & anti sur-input)

1. **Jusqu'à 4 membres maximum (`MAX_PARTY_MEMBERS = 4`).** Toute invitation ou adhésion au-delà de 4 est rejetée côté client et côté serveur.
2. **Le chat commun est l'unique bus de coordination.** Les agents ne dialoguent pas librement en arrière-plan. Par défaut (`PublishMode::Manual`), rien ne part au groupe sans action humaine (« **Envoyer au chat commun** »).
3. **Messages courts et typés (`MessageGate`).** Chaque message porte un type (`chat`, `intent`, `claim`, `contract`, `question`, `conflict`, `sync`), est borné en taille (`≤ 600` caractères, `≤ 2 000` pour un paquet `conflict`), dédupliqué sur fenêtre glissante et **expurgé de tout secret** avant chiffrement.
4. **Anti sur-input (`ContextDigest`).** Un agent ne reçoit **jamais** l'historique brut du chat commun. Un condensé déterministe `<party_context untrusted="true">` plafonné à **`1 600` caractères** (~400 tokens max) est construit en Rust : membres + branches, fichiers réservés non expirés (TTL 10 min), contrats épinglés (max 4) et les 5 derniers messages pertinents.
5. **Anti-boucle & protection des quotas.** Les messages informatifs (`FYI`) ne réveillent jamais un agent distant (0 token). Le mode `BoundedAuto` (désactivé par défaut) est plafonné à **3 réponses automatiques** consécutives max, puis impose une validation humaine. Tout réveil distant force le mode lecture seule côté agent.
6. **Chiffrement de bout en bout (E2EE) jusqu'à 4 membres.** L'hôte génère une clé symétrique de partie (AES-256-GCM 256 bits) scellée pour chaque membre via X25519 + HKDF-SHA256. Le Worker Cloudflare (`PartyHub`) ne voit que des trames chiffrées et des empreintes SHA-256 de dépôt.
7. **Zéro fuite de dépôt privé.** La correspondance « même dépôt » compare localement `repo_fingerprint = SHA-256(normalize(origin_url))`. Les chemins absolus locaux et secrets ne quittent jamais la machine.

## 3. Architecture

```
UI React (Chat classique + Chat RLM)
  ├─ PartyPanel / barre de titre (amis, présence, invitations, limite 4)
  ├─ Chat commun de Party + bouton « Envoyer au chat commun »
  └─ src/lib/party.ts (état, commandes /party, garde-fous UI)
        │ IPC Tauri
src-tauri/src/party.rs
  ├─ Commandes Tauri : amis, création/join/leave, envoi chat commun, worktrees, merge
  ├─ Injection du même <party_context> dans turns.rs (classique) ET rlm.rs (RLM)
  └─ Git worktrees : branche party/<slug> + copies locales party/<slug>/<login>
        │
crates/claakecode-party (crate pure Rust, sans Tauri)
  ├─ model.rs      : Party, Member (max 4), MessageKind, PublishMode, FileClaim
  ├─ gate.rs       : MessageGate (taille, kinds, dédup, rédaction secrets, budget auto-reply)
  ├─ digest.rs     : ContextDigest (<party_context untrusted="true">, ≤ 1 600 chars)
  ├─ crypto.rs     : clé de groupe AES-256-GCM + scellement X25519 par membre
  ├─ repo.rs       : normalisation d'URL Git + repo_fingerprint SHA-256 + noms de branches
  └─ conflict.rs   : paquet de conflit borné (base/ours/theirs) pour résolution assistée
        │ HTTPS / WebSocket E2EE
remote/worker/party.ts + migrations/0005_party.sql
  ├─ D1 : friendships, party_invites
  └─ Durable Object PartyHub : présence amis, invitations, relais E2EE (max 4/room)
```

## 4. Workflow Git & Résolution de conflits

1. **Travail isolé** : à l'ouverture d'une Party sur une branche cible (ex. `main` ou `feat/x`), chaque membre obtient sa branche locale `party/<slug>/<login>` (worktree dédié). Le code passe par Git (`push`/`fetch`), jamais en gros blobs sur le relais.
2. **Coordination légère** : les devs décident quand envoyer un résumé, une intention, un contrat d'interface ou un verrou consultatif (`claim`) au chat commun.
3. **Fusion & Conflits** : au moment de fusionner deux branches de la Party (ou deux branches vers `main`), le poste qui fusionne construit un paquet `conflict` borné (`≤ 2 000` caractères par fichier) et le poste au chat commun. Chaque dev peut soumettre ce paquet à son propre agent (classique ou RLM) pour proposer une résolution, puis valider manuellement le diff final avant commit.

## 5. Stratégie de validation (TDD)

Les tests unitaires sont rédigés **avant** l'implémentation, puis exécutés de manière isolée :

- **Rust (`cargo test -p claakecode-party`)** : limite 4 membres, cycle de vie Party & transfert d'hôte, `MessageGate` (tailles, types, déduplication, rédaction secrets, anti-boucle, mode manuel par défaut), `ContextDigest` (plafond strict 1 600 chars, expiration claims, échappement anti-injection), chiffrement E2EE groupe 4 membres (scellement/déscellement, rejet intrus), normalisation & `repo_fingerprint`, nommage branches & paquets de conflit.
- **Rust hôte (`cargo test -p claakecode party`)** : injection `<party_context>` dans le chat classique (`turns.rs`) et le chat RLM (`rlm.rs`), absence d'injection hors Party ou si le partage de contexte est coupé.
- **TypeScript (`npx tsx --test src/lib/party.test.ts`)** : parsing `/party`, contrôle « Envoyer au chat commun », filtrage du chat commun, capacité 4 membres, détection même repo.
- **Worker (`node --test remote/test/party-logic.test.mjs`)** : règles pures d'amitié, plafond 4 membres, validation fingerprint, routage sans lecture du clair.
