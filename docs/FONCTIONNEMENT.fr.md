# Fonctionnement de TokenTracker (guide développeur)

Ce document explique comment TokenTracker est construit, pour vous permettre d'y ajouter des fonctionnalités sans casser l'existant. Il complète `CLAUDE.md` (source de référence des conventions, cf. `AGENTS.md`) et `CONTRIBUTING.md`. En cas de doute, le code fait foi : les chemins cités ci-dessous permettent de vérifier chaque point.

## 1. Vue d'ensemble

TokenTracker est un outil **local-first** : il lit les journaux que les outils de code IA écrivent déjà sur votre machine, en extrait uniquement des compteurs de tokens, des noms de modèles et des horodatages, puis les affiche dans un tableau de bord servi localement. Le cloud (classement, synchronisation multi-appareils) est facultatif et ne reçoit que des agrégats.

Le projet se compose de :

- une **CLI Node.js** (`src/`, CommonJS, Node ≥ 20), publiée sur npm sous le nom `tokentracker-cli` ;
- un **tableau de bord React** (`dashboard/`), servi par la CLI et par Vercel sur `www.tokentracker.cc` ;
- trois **applications natives** qui embarquent la CLI et le tableau de bord : macOS (`TokenTrackerBar/`), Windows (`TokenTrackerWin/`), Linux (`TokenTrackerLinux/`) ;
- des **backends cloud** : fonctions edge InsForge (`dashboard/edge-patches/`) et un worker Cloudflare (`cloudflare/`).

## 2. Flux de données

```
 CLI IA (Claude Code, Codex, Gemini…)
        │  fin de session / tour
        ▼
 hook installé par `tokentracker init`
 (SessionEnd dans settings.json, notify TOML dans config.toml, plugin, extension…)
        │
        ▼
 ~/.tokentracker/bin/notify.cjs  ── écrit tracker/notify.signal, lance en arrière-plan :
        │                           tracker.js sync --auto --from-notify --source <outil>
        ▼
 src/commands/sync.js  ── verrou tracker/sync.lock, lecture de tracker/cursors.json
        │  appelle les parse*Incremental de src/lib/rollout.js
        ▼
 ~/.tokentracker/tracker/queue.jsonl          (usage par source/modèle/demi-heure)
 ~/.tokentracker/tracker/project.queue.jsonl  (usage par projet)
        │
        ▼
 src/lib/local-api.js  ── /functions/tokentracker-*  servi par src/commands/serve.js (:7680)
        │
        ├──▶ dashboard/ (navigateur, ou webview des apps natives)
        ├──▶ TokenTrackerBar (barre des menus, widgets, compagnon)
        ├──▶ TokenTrackerWin / TokenTrackerLinux (zone de notification, compagnon pet.html)
        └─ ─▶ cloud (facultatif) : upload de la file vers le backend
```

Points importants :

- `notify.cjs` est généré par `buildNotifyHandler()` dans `src/commands/init.js` (écrit par `writeNotifyHandler()`). Il n'utilise que des modules Node intégrés et ne doit jamais bloquer l'outil appelant : il lance `sync` en tâche de fond puis rend la main.
- Les outils **passifs** (Cursor, Kiro, Zed, Goose, Qoder…) n'ont pas de hook : leurs données sont lues à chaque `sync`, quel qu'en soit le déclencheur (hook d'un autre outil, `tokentracker sync`, démarrage de `serve`, actualisation des applications natives).
- Malgré le schéma Mermaid du README (« SQLite local »), le stockage principal est le fichier **`queue.jsonl`**, en ajout seul. SQLite n'intervient qu'en lecture, pour les sources qui stockent leurs données ainsi (`src/lib/sqlite-reader.js`).
- Les chemins sont centralisés dans `src/lib/tracker-paths.js` (`~/.tokentracker/{tracker,bin,cache}`) ; `resolveQueuePath()` de `src/lib/local-api.js` pointe sur `~/.tokentracker/tracker/queue.jsonl`.

### Format d'une entrée de file

```json
{
  "hour_start": "2026-04-05T14:00:00Z",
  "source": "claude",
  "model": "claude-opus-4-6",
  "input_tokens": 0, "output_tokens": 0,
  "cached_input_tokens": 0, "cache_creation_input_tokens": 0,
  "reasoning_output_tokens": 0,
  "total_tokens": 0, "conversation_count": 1
}
```

Créneaux d'une demi-heure en UTC (`toUtcHalfHourStart()` dans `rollout.js`). Le fichier est en ajout seul : les lecteurs retiennent **la dernière entrée** pour chaque triplet `(source, model, hour_start)`. Ne réécrivez jamais la file en place sans passer par une écriture atomique (voir les migrations de réparation dans `sync.js`).

## 3. Rôle des dossiers

| Dossier / fichier | Rôle |
|---|---|
| `bin/tracker.js` | Point d'entrée : gestion de `--debug` et du proxy, puis `src/cli.js` |
| `src/cli.js` | Aiguillage des commandes : `serve` (par défaut sans argument), `init`, `sync`, `status`, `diagnostics`, `doctor`, `uninstall`, `device-login`, `wrapped`, `sessions` |
| `src/commands/init.js` | Installation des hooks et plugins de chaque outil, génération de `notify.cjs` |
| `src/commands/sync.js` | Orchestration de la synchronisation : un bloc par fournisseur, agrégation des totaux, migrations de réparation, envoi cloud |
| `src/commands/serve.js` | Serveur HTTP local (port 7680, 7681 sous WSL), fichiers statiques du tableau de bord + API locale |
| `src/commands/status.js`, `uninstall.js` | État des intégrations, désinstallation des hooks |
| `src/lib/rollout.js` | Tous les analyseurs (`parse*Incremental`, 48 à ce jour) et l'écriture dans la file |
| `src/lib/local-api.js` | Handler `createLocalApiHandler()` des routes `/functions/tokentracker-*` |
| `src/lib/pricing/` | Moteur de coûts : `index.js`, `matcher.js`, `litellm-fetcher.js`, `curated-overrides.json`, `seed-snapshot.json` |
| `src/lib/*-hook.js`, `*-config.js` | Installation des hooks par outil (`grok-hook.js`, `omp-hook.js`, `claude-config.js`, `gemini-config.js`…) |
| `src/lib/*-limits.js`, `usage-limits.js` | Quotas fournisseurs (page Limites) |
| `dashboard/src/` | Application React (pages, composants, i18n, pont natif) |
| `dashboard/edge-patches/` | Fonctions edge InsForge du cloud (classement, compte, facturation) |
| `cloudflare/worker/`, `cloudflare/migrations/` | Worker Cloudflare (`api.tokentracker.cc` : auth, facturation, agrégats horaires) et migrations SQL |
| `TokenTrackerBar/` | App macOS Swift (XcodeGen) : `Services/` (contrôleurs), `Views/` (SwiftUI), `TokenTrackerWidget/` (WidgetKit) |
| `TokenTrackerWin/` | App Windows .NET 8 (WinForms + WPF + WebView2) |
| `TokenTrackerLinux/` | App Linux Tauri (`src-tauri/`, Rust) |
| `test/` | Tests Node (`node --test`), dont les tests d'architecture et de parité des prix |
| `scripts/` | Validations, synchronisation des versions, outils d'exploitation |

Les applications natives n'implémentent pas leur propre analyse : elles lancent la CLI embarquée (`EmbeddedServer/`, ignoré par Git et construit par `TokenTrackerBar/scripts/bundle-node.sh`, `TokenTrackerWin/scripts/bundle-node.ps1`, `TokenTrackerLinux/scripts/bundle-node-linux.sh`) avec `serve`, puis affichent le tableau de bord dans une webview. macOS utilise le port fixe `Constants.serverPort` (7680, 7681 en Debug) ; Windows choisit un port de bouclage libre, car le service `DoSvc` occupe souvent 7680 (`TokenTrackerWin/ServerManager.cs`).

## 4. Normalisation des tokens et calcul des coûts

Chaque analyseur doit produire des colonnes au sens canonique :

| Colonne | Contenu |
|---|---|
| `input_tokens` | Entrée **hors cache** uniquement |
| `cached_input_tokens` | Lectures du cache |
| `cache_creation_input_tokens` | Écritures du cache |
| `output_tokens` | Sortie |
| `reasoning_output_tokens` | Raisonnement ; pour Codex, acode, every-code, OmO, Cline et Muse, c'est un sous-ensemble déjà inclus dans `output_tokens` |
| `total_tokens` | Somme informative |

Pièges connus :

- L'`input` de Codex et every-code **inclut** le cache : le recopier tel quel multiplie le coût par 6 à 7. Vérifiez toujours la sémantique sur des données brutes et le tableau de facturation du fournisseur.
- Les champs du type `contextTokensUsed` sont généralement des instantanés, pas des cumuls.
- Pour dédupliquer les messages Claude et assimilés, utilisez `claudeMessageDedupKey()`.

Le coût est calculé par `computeRowCost()` dans `src/lib/pricing/index.js`, à partir de `input + output + cached_input + cache_creation + reasoning_output`, **jamais** de `total_tokens`. Une source qui ne remplit que `total_tokens` affichera donc 0 $. Le prix d'un modèle est résolu par `getModelPricing()` : d'abord `curated-overrides.json` (sections `exact`, `alias`, `source_exact`, `fuzzy`, en USD par million de tokens), puis le catalogue LiteLLM (téléchargé depuis `raw.githubusercontent.com`, cache disque de 24 h, repli sur `seed-snapshot.json`). Un modèle inconnu vaut 0 $ et apparaît comme « non tarifé ».

## 5. Recettes courantes

### Ajouter un fournisseur

1. Écrire `parse<Outil>Incremental()` dans `src/lib/rollout.js`, en s'inspirant de `parseGeminiIncremental` ou `parseClaudeIncremental` : lecture incrémentale via `cursors`, normalisation (section 4), puis `enqueueTouchedBuckets()` vers `queuePath`. L'exporter dans le `module.exports` du fichier.
2. L'appeler dans `src/commands/sync.js` (bloc protégé par `sourceAllowed("<source>")`, avec `warnProviderParseFailure` en cas d'erreur) et l'ajouter à l'agrégation des totaux.
3. Si l'outil accepte un hook : installation dans `src/commands/init.js` (ou un nouveau `src/lib/<outil>-hook.js`), retrait dans `src/commands/uninstall.js`. Les hooks appellent `notify.cjs --source <outil>`. L'installation doit être idempotente.
4. Signaler l'état dans `src/commands/status.js`.
5. Ajouter l'icône dans `dashboard/src/ui/dashboard/components/ProviderIcon.jsx` (`PROVIDER_ICON_MAP`, clé `source.toUpperCase()`).
6. Ajouter un test avec un échantillon anonymisé dans `test/`, puis la ligne du tableau « Outils IA pris en charge » dans `README.md` et ses traductions.

Règle absolue : ne lire et ne stocker **que** des compteurs, des modèles et des horodatages, jamais de prompt, de réponse ni de code.

### Ajouter le prix d'un modèle

Ajoutez l'entrée dans `src/lib/pricing/curated-overrides.json`, **et** dans le bloc de prix canonique de `dashboard/edge-patches/tokentracker-leaderboard-refresh.ts`, recopié à l'identique dans les quatre autres fonctions edge (account-daily, account-summary, account-model-breakdown, leaderboard-profile). `test/edge-pricing-parity.test.js` échoue à la moindre divergence. Déployez ensuite les fonctions edge modifiées (voir `docs/cloud-edge-pricing-coverage.md`).

### Ajouter un endpoint local

Ajoutez une branche `if (p === "/functions/tokentracker-<nom>")` dans le handler de `createLocalApiHandler()` (`src/lib/local-api.js`), sur le modèle de `tokentracker-usage-summary`. Les lignes de la file passent par `normalizeQueueRow()`. Pour un endpoint qui modifie l'état, contrôlez l'origine de bouclage (`hasAllowedLoopbackOrigin()`) et bornez la taille du corps (`readBodyLimited()`). Pour tester des changements de `src/`, utilisez `node bin/tracker.js serve` : `npm run dashboard:dev` utilise une API simulée.

### Ajouter une page au tableau de bord

Créez le composant dans `dashboard/src/pages/` et déclarez-le en `React.lazy()` dans `dashboard/src/App.jsx`. Exception : `NativeAuthCallbackPage` doit rester importée de façon statique (elle capture `insforge_code` avant que le SDK ne l'efface de l'URL). Les pages intégrées à `AppLayout` utilisent `flex flex-col flex-1` comme conteneur externe (cf. `LimitsPage.jsx`, `SettingsPage.jsx`). Les composants partagés vont dans `dashboard/src/ui/dashboard/components/`.

### Ajouter un texte d'interface

Aucun texte en dur : `npm run validate:ui-hardcode` le refuse. Voir la section 6.

## 6. Internationalisation

**Tableau de bord**

- Le texte anglais de référence se trouve dans `dashboard/src/content/copy.csv` (colonnes `key,module,page,component,slot,text,notes,status`), exposé au code via le module virtuel `virtual:tokentracker-copy-registry` (`dashboard/scripts/copy-registry-plugin.mjs`).
- Les traductions sont dans `dashboard/src/content/i18n/<locale>/{core,dashboard,marketing}.json` (objets plats clé → texte), pour `zh`, `zh-TW`, `ja`, `ko`, `de` et `fr`. `dashboard/src/lib/copy.ts` fusionne les trois fichiers de chaque langue.
- Dans le code : `copy("ma.cle", { param })`. Ordre de résolution : traduction de la langue active, puis texte anglais de `copy.csv`, puis la clé elle-même (avec un avertissement en développement).
- Détection de la langue : `dashboard/src/lib/locale-tag.ts` (`FR_LOCALE = "fr"`, toute balise `fr-*`). Pour ajouter une langue, il faut une constante et une règle à cet endroit, les trois fichiers JSON et l'entrée correspondante dans `LOCALE_REGISTRIES` de `copy.ts`.
- `npm run validate:copy` vérifie le registre ; `npm run validate:locale` (`scripts/validate-locale-coverage.cjs`) ne contrôle la couverture que pour `zh` et `zh-TW` : pensez à compléter `fr` à la main.

**Applications natives**

- macOS : `TokenTrackerBar/TokenTrackerBar/Utilities/Strings.swift` et `TokenTrackerBar/TokenTrackerWidget/Views/WidgetStrings.swift`. Chaque texte passe par `t(en, zhCN, zhTW, ja, ko, fr)` : un nouveau texte exige les six arguments.
- Windows : `TokenTrackerWin/TrayStrings.cs` et `TokenTrackerWin/UpdateStrings.cs` (un enregistrement par langue, choisi par `For(locale)` ; la langue est résolue dans `NativeLocalization.cs`, `FrenchLocale = "fr"`). Ajouter un champ oblige à compléter chaque langue.

## 7. Le compagnon de bureau (pet)

- **macOS** : rendu natif SwiftUI dans `TokenTrackerBar/TokenTrackerBar/Views/ClawdCompanionView.swift`. L'énumération `ClawdState` définit les états (`idleLiving`, `idleLook`, `idleDoze`, `sleeping`, `workingTyping`, `workingThinking`, `workingUltrathink`, `workingJuggling`, `workingWizard`, `workingOverheated`, `happy`, `disconnected`, `error`, `yawning`, `waking`, et les états du mode mini `mini*`). La fenêtre flottante est gérée par `Services/DesktopPetWindowController.swift`.
- **Windows et Linux** : la page web `dashboard/pet.html` → `dashboard/src/pet.jsx`, chargée par `TokenTrackerWin/PetWindow.cs` (`/pet.html?app=1`) et `TokenTrackerLinux/src-tauri/src/pet.rs`. L'hôte natif pousse les données via les globales `window.__ttPet*` (`__ttPetStats`, `__ttPetLimits`, `__ttPetConnected`…) et des événements `pet:*`. macOS ne charge jamais `pet.html`.
- La logique d'état côté web est dans `dashboard/src/lib/pet-personality.js` : `resolvePetState()` gère les états urgents (surchauffe, déconnexion, saisie/synchronisation, célébration, sommeil à 0 token) et `pickPetAmbientState()` tire un état d'ambiance selon les tokens du jour, le nombre de modèles et la série. Personnages intégrés : `PET_CHARACTER_IDS` (`clawd`, `bot`, `sprout`, `byte`, `ember`), avec trois moteurs de rendu (`clawd` en SVG sous `dashboard/public/clawd/`, `vector` pour `bot`, `atlas` pour les planches de sprites et les compagnons importés).
- **Animation « agent au travail » (macOS)** : le hook Claude Code `UserPromptSubmit` (ajouté à `CLAUDE_USAGE_EVENTS` dans `src/lib/claude-config.js`) fait écrire à `notify.cjs` le fichier `~/.tokentracker/tracker/agent-activity.json` (`{ sessions: { <session_id>: { source, active, at } } }`, jamais de prompt). `Stop`/`SessionEnd` repassent la session à `active: false`, et une session sans `Stop` expire après 15 min. L'app le surveille (`StatusBarController.refreshAgentActivity`, parseur `Models/AgentActivity.swift`) : 1 session active → `workingTyping`, ≥ 2 → `workingJuggling`. Toute écriture dans `queue.jsonl` (tous les autres agents, via leur sync) déclenche en plus 12 s de travail (`DashboardViewModel.noteAgentBurst`). Les hooks existants doivent être réinstallés (`tokentracker init`) pour recevoir `UserPromptSubmit`. Pas encore branché sur Windows/Linux (`pet.jsx`).
- Tout changement de comportement doit rester cohérent entre `ClawdCompanionView.swift` et `pet.jsx` (le commentaire d'en-tête de `pet.jsx` indique que son comportement reproduit celui du compagnon macOS).

## 8. Commandes utiles

```bash
npm test                              # node --test test/*.test.js
node --test test/<nom>.test.js        # un seul fichier de test
npm run ci:local                      # tests + toutes les validations + build du dashboard
npm run dashboard:dev                 # Vite sur :5173 avec API locale simulée
npm run dashboard:build               # build vers dashboard/dist/
npm --prefix dashboard test           # tests Vitest du dashboard
npm --prefix dashboard run typecheck  # tsc --noEmit
npm run validate:copy                 # registre copy.csv
npm run validate:locale               # couverture zh / zh-TW
npm run validate:ui-hardcode          # aucun texte d'interface en dur
npm run validate:guardrails           # garde-fous d'architecture
npm run validate:versions             # cohérence des numéros de version
node bin/tracker.js serve --no-sync   # serveur local sur :7680, sans sync au démarrage
node bin/tracker.js status --json     # état des intégrations
```

Après une modification de `sync.js` ou du schéma des curseurs, lancez `sync` deux fois de suite : la seconde exécution révèle les pollutions d'état. Après une modification de `TokenTrackerBar/project.yml` : `(cd TokenTrackerBar && xcodegen generate && ruby scripts/patch-pbxproj-icon.rb)`.

## 9. Cycle de release

- Tout changement sous `src/` ou `dashboard/` doit être publié **à la fois** sur npm et dans les trois applications natives, puisque chacune embarque une copie de la CLI et du tableau de bord.
- Version : modifiez uniquement `package.json`, via `npm version <X.Y.Z|patch|minor>` (ou `npm run sync-versions` après une modification manuelle). `scripts/sync-versions.cjs` propage la version dans les fichiers listés par `scripts/version-files.cjs` (`project.yml`, `.csproj`, fichiers Linux/Tauri, `PKGBUILD`).
- `git push origin main` lance le workflow `ci.yml`. Si ce commit précis passe la CI, `npm-publish.yml` publie la nouvelle version sur npm. Ne poussez jamais le tag local `vX.Y.Z` : le workflow de release le crée lui-même.
- Applications : `gh workflow run "release (macOS + Windows + Linux)" -f version=X.Y.Z` (`.github/workflows/release-dmg.yml`). Une release brouillon est créée, puis les jobs macOS, Windows (`release-windows.yml`) et Linux tournent en parallèle. Le job `publish` vérifie la présence des six fichiers (`TokenTrackerBar.dmg`, `TokenTracker-win-x64.zip`, `TokenTracker-Setup.exe`, `TokenTracker-linux-x86_64.AppImage`, `.deb`, `.rpm`) avant de rendre la release publique et de notifier le tap Homebrew. `-f publish=false` laisse la release à l'état de brouillon pour validation.
- Commits en anglais, au format conventionnel (`feat:`, `fix:`…) ; notes de version sur une seule ligne en anglais.
