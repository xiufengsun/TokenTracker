<div align="center">

# Token Tracker

[English](./README.md) · [简体中文](./README.zh-CN.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Türkçe](./README.tr.md) · **Français**

### Suivez chaque token d'IA, puis donnez vie à votre utilisation

Un tableau de bord précis et local-first de l'utilisation et du coût des tokens pour **50 outils de code IA**, avec en prime un compagnon de bureau, **4 widgets natifs** et **15 parcours de succès**. Ni compte cloud, ni clé API, ni configuration.

[![version npm](https://img.shields.io/npm/v/tokentracker-cli.svg?color=blue)](https://www.npmjs.com/package/tokentracker-cli)
[![téléchargements npm](https://img.shields.io/npm/dm/tokentracker-cli.svg?color=brightgreen)](https://www.npmjs.com/package/tokentracker-cli)
[![Homebrew](https://img.shields.io/github/v/release/xiufengsun/TokenTracker?label=brew&color=F8B73E&logo=homebrew&logoColor=white)](https://github.com/xiufengsun/homebrew-tokentracker)
[![Licence: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://opensource.org/licenses/MIT)
[![CLI](https://img.shields.io/badge/CLI-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-lightgrey.svg)](https://www.npmjs.com/package/tokentracker-cli)
[![app macOS](https://img.shields.io/badge/macOS%20app-menu%20bar%20%2B%20widgets-lightgrey.svg?logo=apple&logoColor=white)](https://github.com/xiufengsun/TokenTracker/releases/latest)
[![app Windows](https://img.shields.io/badge/Windows%20app-system%20tray-lightgrey.svg?logo=windows&logoColor=white)](https://github.com/xiufengsun/TokenTracker/releases/latest)
[![Étoiles GitHub](https://img.shields.io/github/stars/xiufengsun/TokenTracker?style=social)](https://github.com/xiufengsun/TokenTracker/stargazers)
[![Présenté dans 阮一峰周刊 #393](https://img.shields.io/badge/Featured%20in-%E9%98%AE%E4%B8%80%E5%B3%B0%E5%91%A8%E5%88%8A%20%23393-FF6B35?logo=rss&logoColor=white)](https://github.com/ruanyf/weekly/blob/master/docs/issue-393.md)
[![tokens de l'auteur](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=0652839f-d19f-4f67-af85-6b7675875443&metric=tokens&compact=1&label=author%20tokens)](https://github.com/xiufengsun/TokenTracker)

<br/>

<strong>📊 Découvrez le tableau de bord des tokens en action</strong>

<br/><br/>

<video src="https://github.com/user-attachments/assets/3275979d-bbed-4639-83e2-8b7d83bed6af" controls muted playsinline poster="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/dashboard-light.png" width="820"></video>

<br/><br/>

<table>
<tr>
<td width="58%"><img src="docs/screenshots/pet.png" alt="Compagnon de bureau TokenTracker animé par votre activité réelle de code IA" /></td>
<td width="42%"><img src="docs/screenshots/widgets-overview.png" alt="Widgets de bureau TokenTracker pour l'utilisation, la heatmap, les modèles et les limites" /></td>
</tr>
<tr>
<td><strong>🐾 Un compagnon de bureau vivant</strong><br/>Il code, fête vos séries, suit votre curseur et se repose quand vous vous reposez.</td>
<td><strong>🧩 Quatre widgets natifs</strong><br/>Utilisation, heatmap d'activité, modèles les plus utilisés et limites d'utilisation en un coup d'œil.</td>
</tr>
</table>

<p>
  <img src="dashboard/public/achievements/token-titan.png" alt="Succès Titan des tokens" width="64" />
  <img src="dashboard/public/achievements/streak.png" alt="Succès Série" width="64" />
  <img src="dashboard/public/achievements/multitool.png" alt="Succès Multitool" width="64" />
  <img src="dashboard/public/achievements/night-owl.png" alt="Succès Oiseau de nuit" width="64" />
  <img src="dashboard/public/achievements/project-devotion.png" alt="Succès Dévouement au projet" width="64" />
</p>

<strong>🏆 Débloquez des succès selon votre façon réelle de coder.</strong>

<br/><br/>

<strong>🎬 Découvrez TokenTracker</strong>

<br/><br/>

<video src="https://github.com/user-attachments/assets/efb89086-b7d7-4cb6-ae3c-3a6cb50188d2" controls muted playsinline poster="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/intro-film-poster.png" width="820">
  <img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/intro-film-poster.png" alt="Film de présentation de TokenTracker" width="820" />
</video>

<br/><br/>

⭐ **Si TokenTracker vous fait gagner du temps, [ajoutez-lui une étoile sur GitHub](https://github.com/xiufengsun/TokenTracker) : cela aide d'autres développeurs à le découvrir.**

<br/>

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/M4M11XSNWD)

</div>

---

Ce projet est testé avec BrowserStack.

---

## ⚡ Démarrage rapide

> **Prérequis** : Node.js **20+** (la CLI fonctionne sous macOS, Linux et Windows ; l'application de bureau native est disponible pour macOS (barre des menus), Windows (zone de notification) et Linux (AppImage, zone de notification). La lecture des tokens Cursor utilise la commande système `sqlite3` lorsqu'elle est disponible, et se rabat sinon sur `node:sqlite` avec les versions de Node qui le prennent en charge).

```bash
npx tokentracker-cli
```

C'est tout. La première exécution installe les hooks, synchronise vos données et ouvre le tableau de bord à l'adresse `http://localhost:7680`.

**Ce que vous obtenez en 30 secondes :**
- 📊 Un tableau de bord local sur `localhost:7680`, avec les tendances d'utilisation, la répartition par modèle et l'analyse des coûts
- 🔌 Des hooks détectés automatiquement pour chaque outil IA pris en charge installé sur votre machine
- 🏠 Local-first : les journaux sont analysés sur votre machine, sans compte ni clé API
- 🧩 *En option :* un onglet Compétences qui permet de parcourir plus de 250 compétences publiques et de les synchroniser entre Claude · Codex · Grok · Antigravity · Gemini · OpenCode · Hermes

> **Vous préférez une application de bureau native ?**
> - **macOS** : [téléchargez `TokenTrackerBar.dmg`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTrackerBar.dmg), puis glissez-le dans Applications. Vous obtenez une icône d'état dans la barre des menus, des widgets de bureau et le tableau de bord dans une WKWebView.
> - **Windows** : [téléchargez `TokenTracker-Setup.exe`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTracker-Setup.exe), puis lancez l'installateur par utilisateur (aucun droit administrateur requis). Il s'agit d'une application de zone de notification, avec le tableau de bord dans WebView2. Une archive zip portable est aussi disponible sur la [page des versions](https://github.com/xiufengsun/TokenTracker/releases/latest).
> - **Linux** : [téléchargez `TokenTracker-linux-x86_64.AppImage`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTracker-linux-x86_64.AppImage), rendez-le exécutable avec `chmod +x`, puis lancez-le. Il s'agit d'une application de zone de notification, avec le tableau de bord dans une fenêtre WebKitGTK. Elle embarque ses propres GTK et WebKit : elle n'a donc besoin de rien d'autre de votre distribution qu'une glibc récente. Sous GNOME, l'icône de la zone de notification nécessite toutefois l'[extension AppIndicator](https://extensions.gnome.org/extension/615/appindicator-support/). Des paquets `.deb` et `.rpm` sont également proposés sur la [page des versions](https://github.com/xiufengsun/TokenTracker/releases/latest) : ils utilisent les bibliothèques `webkit2gtk-4.1`, `gtk3` et appindicator de la distribution, si bien que le `.deb` ne s'installe pas sous Debian 12 (utilisez l'AppImage dans ce cas).

Installez la CLI globalement pour raccourcir les commandes :

```bash
npm i -g tokentracker-cli

tokentracker              # Ouvrir le tableau de bord
tokentracker sync         # Synchronisation manuelle
tokentracker status       # Vérifier l'état des hooks
tokentracker status --json     # Résumé lisible par machine (pipe vers jq, ingestion par agents IA)
tokentracker status --light    # Tableau ASCII simple (CI / SSH, pas de spinner)
tokentracker doctor       # Vérification de santé
```

### 🍺 Homebrew (macOS)

Vous préférez `brew` ? Installez directement, sans étape `tap` supplémentaire :

```bash
# App macOS barre de menu (DMG)
brew install --cask xiufengsun/tokentracker/tokentracker

# CLI seulement
brew install xiufengsun/tokentracker/tokentracker
```

Mettez à jour avec `brew upgrade --cask xiufengsun/tokentracker/tokentracker`. Le tap est mis à jour automatiquement dans l'heure qui suit chaque nouvelle version.

### 🐧 Linux (AppImage, `.deb`, `.rpm`)

Chaque version est publiée dans les trois formats. L'AppImage est un fichier unique et autonome, sans gestionnaire de paquets :

```bash
chmod +x TokenTracker-linux-x86_64.AppImage
./TokenTracker-linux-x86_64.AppImage
```

Vous pouvez aussi passer par votre gestionnaire de paquets :

```bash
sudo apt install ./TokenTracker-linux-x86_64.deb    # Debian / Ubuntu
sudo dnf install ./TokenTracker-linux-x86_64.rpm    # Fedora / RHEL
```

> **Debian 12 :** le `.deb` dépend de `libappindicator3-1`, que bookworm a abandonné au profit de `libayatana-appindicator3-1` ; `apt` refuse donc de l'installer. Utilisez l'AppImage.

Les trois formats embarquent leur propre environnement Node et le tableau de bord. L'AppImage embarque en plus GTK3, WebKitGTK et appindicator : c'est pourquoi elle pèse environ 120 Mo et ne s'installe nulle part. Le `.deb` et le `.rpm` utilisent à la place les bibliothèques `webkit2gtk-4.1`, `gtk3` et appindicator de la distribution, pour environ 55 Mo. L'application est testée sous Arch avec KDE Plasma. Sous GNOME, l'icône de la zone de notification nécessite l'[extension AppIndicator](https://extensions.gnome.org/extension/615/appindicator-support/), et un clic sur l'icône ouvre le menu plutôt que la fenêtre (limitation de libayatana-appindicator).

Un `PKGBUILD` Arch pour une installation locale avec pacman se trouve dans `TokenTrackerLinux/packaging/arch/tokentracker-linux` : consultez [`TokenTrackerLinux/README.md`](TokenTrackerLinux/README.md). Il n'est pas publié sur l'AUR.

---


## ✨ Fonctionnalités

- 🔌 **50 outils IA pris en charge d'emblée** : Claude Code, Codex CLI, AStudio, Cursor, Gemini CLI, Antigravity, Kiro, OpenCode, OpenSquilla, OpenClaw, Every Code, Hermes Agent, GitHub Copilot, Kimi Code, CodeBuddy, WorkBuddy, WorkBuddy AI, Grok Build, oh-my-pi, OmO, pi, free-pi, Dots, Prime Agent, Craft Agents, Reasonix, Muse Code, Kilo CLI, Kilo Code, Roo Code, Zed Agent, Goose, Droid, Mimo Code, DuMate, ZCode, Qoder, AnythingLLM Desktop, Claude Science, DeepSeek Harness, TRAE Work CN, LM Studio, Unsloth Studio, Devin CLI, Cline, MiniMax Code, Command Code, DeepAI Code, Capy, TRAE
- 🏠 **Local-first** : tout s'exécute sur votre machine. Les journaux sont analysés localement, sans compte ni clé API.
- 🚀 **Aucune configuration** : les hooks s'installent automatiquement au premier lancement. Vous passez de rien au tableau de bord en 30 secondes.
- 📊 **Un beau tableau de bord** : tendances d'utilisation, répartition des coûts par modèle, heatmap d'activité façon GitHub, attribution par projet
- 🖥️ **Application de bureau native** : barre des menus macOS (avec widgets) et zone de notification Windows, chacune avec un serveur intégré et le tableau de bord dans une webview native
- 🐾 **Compagnon de bureau** : un compagnon en pixel art animé par votre activité de code réelle. Il travaille quand vous travaillez, fête vos séries et dort quand vous vous reposez
- 🎨 **4 widgets de bureau** : épinglez Utilisation / Heatmap d'activité / Modèles les plus utilisés / Limites d'utilisation sur votre bureau
- 🏆 **15 parcours de succès** : transformez l'utilisation quotidienne, les séries, les outils, les modèles et les jalons en badges à collectionner et à partager
- 📈 **Limites d'utilisation en temps réel** : fenêtres de quota Claude / Codex / Cursor / Gemini / Kimi / Kiro / Grok / Copilot / Antigravity / ZCode / OpenCode Go / Qoder / Qoder CN / Command Code / Ark Coding Plan / Ark Agent Plan / Devin, avec conservation du dernier état valide lorsqu'une application locale du fournisseur est temporairement fermée
- **Passerelles de crédits personnalisées** : dans le tableau de bord local, ouvrez **Paramètres → Utilisation et limites → Service de crédit personnalisé** pour connecter une passerelle compatible avec l'API d'utilisation par modèle. Le tableau de bord et la Dynamic Island de macOS affichent l'utilisation des crédits par jour, par semaine et par mois. Dépliez la carte du tableau de bord pour voir jusqu'à 31 jours de crédits facturés ou estimés.
- 🟢 **Page État des services** : état opérationnel et incidents en direct, issus de 8 pages de statut officielles de fournisseurs
- 💰 **Moteur de coûts** : plus de 2 200 modèles tarifés via [LiteLLM](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json) (actualisation automatique quotidienne), complétés par des tarifs sélectionnés à la main pour des outils de niche (Kiro, Cursor Composer, Kimi, CodeBuddy hy3). Grâce au cache disque de 24 h et à l'instantané hors ligne embarqué, les montants en USD restent exacts sans connexion Internet. Les modèles dont l'éditeur n'a pas publié de tarif (par exemple Tencent hy3-preview) sont suivis en tokens, mais affichent un coût de 0 $ jusqu'à la publication d'un tarif.
- 🌐 **Classement mondial facultatif** : comparez-vous aux développeurs du monde entier ; réorganisez les colonnes par glisser-déposer pour vous concentrer sur les fournisseurs qui vous intéressent (sur inscription, connexion requise pour participer)
- 🔄 **Vue de compte multi-appareils** : la synchronisation cloud facultative fusionne l'utilisation de vos machines (portable, poste fixe, serveur) dans une seule vue. Elle est désactivée par défaut ; le suivi local reste indépendant.
- 🧩 **Onglet Compétences facultatif** : parcourez plus de 250 compétences publiques issues de `anthropics/skills`, `ComposioHQ/awesome-claude-skills`, `skills.sh` et de tout dépôt GitHub que vous ajoutez ; synchronisez-les entre Claude / Codex / Grok / Antigravity / Gemini / OpenCode / Hermes avec des cibles nommées et une annulation en un clic
- 🔒 **Confidentialité avant tout** : seules des métriques d'utilisation locales sont traitées (nombres de tokens, horodatages et noms de modèles). Les prompts, les réponses et le code ne quittent jamais votre machine.

---

## 🖼️ Aperçu

<table>
<tr>
<td width="50%">

**Tableau de bord** : tendances d'utilisation, répartition par modèle, analyse des coûts

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/dashboard-light.png" alt="Tableau de bord" />

</td>
<td width="50%">

**Widgets de bureau** : épinglez votre utilisation sur le bureau

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/widgets-overview.png" alt="Widgets de bureau" />

</td>
</tr>
<tr>
<td width="50%">

**Application de barre des menus** : compagnon Clawd animé et panneaux natifs

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/menubar.gif" alt="Application de barre des menus" />

</td>
<td width="50%">

**Classement mondial** : comparez-vous aux développeurs du monde entier

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/leaderboard.png" alt="Classement" />

</td>
</tr>
<tr>
<td colspan="2">

**Gestionnaire de compétences** : parcourez plus de 250 compétences publiques issues de GitHub et de `skills.sh`, installez-les une seule fois et synchronisez-les vers Claude / Codex / AStudio / Grok / Antigravity / Gemini / OpenCode / Hermes. Activation par cible, annulation en un clic, aucune copie manuelle de fichiers.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/skills.png" alt="Gestionnaire de compétences" />

</td>
</tr>
<tr>
<td colspan="2">

**Compagnon de bureau** : un compagnon en pixel art qui flotte sur votre bureau et réagit à votre consommation réelle de tokens. Il code quand vous codez, fête vos séries et dort quand vous vous reposez. Importez des compagnons de la communauté depuis [codex-pets.net](https://codex-pets.net) à partir d'un lien ou d'un fichier `.codex-pet.zip` ; les compagnons V2 tournent même la tête pour suivre votre curseur dans 16 directions. Disponible sous macOS, sous Windows et sur le web.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/pet.png" alt="Compagnon de bureau" />

</td>
</tr>
<tr>
<td colspan="2">

**Succès** : 15 parcours transforment les jalons d'utilisation, les séries, les outils et les modèles en badges à collectionner, avec une progression visible avant chaque déblocage.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/achievements.png" alt="Succès TokenTracker" />

</td>
</tr>
</table>

---

## 🔌 Outils IA pris en charge

| Outil | Détection | Méthode |
|---|---|---|
| **Claude Code** | ✅ Auto | Hook SessionEnd dans `settings.json` |
| **Codex CLI** | ✅ Auto | Hook notify TOML dans `config.toml` |
| **AStudio** | ✅ Auto | Hook notify TOML dans `config.toml` |
| **Cursor** | ✅ Auto | API + jeton d'authentification lu dans SQLite |
| **Kiro** | ✅ Auto | Lecture hybride SQLite + JSONL |
| **Gemini CLI** | ✅ Auto | Hook SessionEnd |
| **OpenCode** | ✅ Auto | Système de plugins + SQLite |
| **OpenSquilla** | ✅ Auto | Lecteur SQLite passif de l'utilisation finalisée des modèles, depuis l'application Desktop (`%APPDATA%\@opensquilla\desktop-electron\opensquilla\state\sessions.db`) ou la CLI (`~/.opensquilla/state/sessions.db`) ; seuls les horodatages, les identifiants de modèles et les compteurs de tokens sont lus. Chemin modifiable avec `TOKENTRACKER_OPENSQUILLA_DB` |
| **OpenClaw** | ✅ Auto | Plugin de session |
| **Every Code** | ✅ Auto | Hook notify TOML |
| **Hermes Agent** | ✅ Auto | Table des sessions SQLite (`~/.hermes/state.db`) |
| **GitHub Copilot App / CLI** | ✅ Auto | Utilisation unifiée par requête dans SQLite (`~/.copilot/session-store.db`) ; l'ancienne base de l'application sert de référence initiale |
| **GitHub Copilot Chat extension / legacy CLI** | ✅ Auto | Exportateur de fichiers OpenTelemetry (`COPILOT_OTEL_FILE_EXPORTER_PATH`) |
| **Kimi Code** | ✅ Auto | Lecteur passif de `wire.jsonl` (`~/.kimi/sessions/**/wire.jsonl`) |
| **oh-my-pi (Pi Coding Agent)** | ✅ Auto | Lecteur passif (`~/.omp/agent/sessions/**/*.jsonl`) + extension notify gérée, écrite par `tokentracker init` dans `~/.omp/agent/extensions/tokentracker-notify.ts` pour une synchronisation quasi temps réel (elle n'est pas écrite si un fichier non géré du même nom existe déjà, et `tokentracker uninstall` la supprime tant qu'elle reste gérée) |
| **CodeBuddy** (Tencent) | ✅ Auto | Hook SessionEnd dans `~/.codebuddy/settings.json` (fork de Claude Code) |
| **WorkBuddy** (Tencent) | ✅ Auto | Hook SessionEnd dans `~/.workbuddy/settings.json` (fork de Claude Code) + analyse passive de `projects/**/*.jsonl` |
| **WorkBuddy AI** | ✅ Auto | Version internationale : hooks et utilisation passive sous `~/.workbuddy-ai` ; chemin modifiable avec `WORKBUDDY_AI_HOME` |
| **Grok Build** (xAI) | ✅ Auto | Hook SessionEnd + analyse passive de `updates.jsonl` / `signals.json` (`~/.grok/sessions/**/`) |
| **Kilo CLI** (kilo.ai) | ✅ Auto | Lecteur SQLite passif (`~/.local/share/kilo/kilo.db`, schéma dérivé d'OpenCode) |
| **Kilo Code** (extension VS Code) | ✅ Auto | Lecteur passif de `ui_messages.json` (globalStorage de Cursor/Code/CodeBuddy/Windsurf) |
| **Antigravity** | ✅ Auto | Lecteur passif des transcriptions (`~/.gemini/{antigravity,antigravity-ide,antigravity-insiders,antigravity-cli}/brain/**/transcript.jsonl`, ainsi que les profils T3 Code dans `~/.t3/userdata/providers/antigravity/*/antigravity-acp/`) ; consultez [identifiants de quota et configuration du trousseau Linux](docs/antigravity-limits.md). Désactivez la consultation du quota avec `TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA=1` |
| **OmO** | ✅ Auto | Lecteur passif (`~/.omo/agent/sessions/**/*.jsonl`, transcriptions des sous-agents comprises). Même format de session qu'oh-my-pi, mais avec une racine d'installation, un espace de curseurs et une étiquette de source distincts : les deux outils peuvent donc être suivis côte à côte. Les tokens de raisonnement sont comptés comme un sous-ensemble de la sortie (convention Codex) et ne sont jamais facturés deux fois |
| **pi** (`@mariozechner/pi-coding-agent`) | ✅ Auto | Lecteur passif (`~/.pi/agent/sessions/**/*.jsonl`, transcriptions des forks pi-subagents intégrées) + navigateur de sessions (reprise via `pi --session <id>`) |
| **free-pi** (`npx free-pi-cli`) | ✅ Auto | Lecteur passif des sessions au format pi (`~/.free-pi/agent/sessions/<projet>/*.jsonl`) ; les tokens sont attribués à la source distincte `free-pi`. |
| **Dots** | ✅ Auto | Pris en charge via la séparation par fournisseur de pi (source `pi-dots`, même lecteur passif), sans hook distinct ; uniquement Dots Studio via pi, pas l'utilisation des dots personnels de ChatGPT |
| **Prime Agent** | ✅ Auto | Lecteur passif limité aux métadonnées d'utilisation (`~/.prime/agent/sessions/*.jsonl` ; lit l'utilisation, le modèle, le fournisseur et l'horodatage, jamais les prompts ni les réponses) |
| **Craft Agents** | ✅ Auto | Lecteur passif de sessions (`~/.craft-agent` + journaux de session de l'espace de travail) |
| **Reasonix** | ✅ Auto | Lecteur passif de télémétrie (`~/.reasonix/**/*.jsonl.telemetry.json`) |
| **Muse Code** | ✅ Auto | Lecteur passif de sessions (`~/.local/share/muse/sessions/**/session.jsonl` ; chemin modifiable avec `TOKENTRACKER_MUSE_HOME`) |
| **Roo Code** (extension VS Code) | ✅ Auto | Lecteur passif de `ui_messages.json` (`rooveterinaryinc.roo-cline`) |
| **Zed Agent** | ✅ Auto | Lecteur SQLite passif (`threads.db`, tous fournisseurs : service hébergé `zed.dev` comme clés personnelles) |
| **Goose** (Block) | ✅ Auto | Lecteur SQLite passif (`sessions.db`, deltas cumulatifs) |
| **Droid** (Factory) | ✅ Auto | Lecteur passif de sessions (`~/.factory/sessions/**/settings.json`, deltas cumulatifs) |
| **Mimo Code** (mimocode) | ✅ Auto | Lecteur SQLite passif (`~/.local/share/mimocode/mimocode.db`, schéma dérivé d'OpenCode ; seuls les tours propres à mimo sont comptés, l'historique Claude/claude-mem recopié est exclu) |
| **DuMate** (Baidu) | Auto | Lecteur SQLite OpenCode passif (`%APPDATA%/qianfan-desktop-app/qianfan_desk_xdg/*/data/opencode/opencode.db`) ; source `dumate` indépendante, avec déduplication des copies laissées par une réinstallation. Chemin modifiable avec `TOKENTRACKER_DUMATE_HOME`. Consultez [collecte DuMate](docs/dumate.md) |
| **ZCode** (Z.ai) | ✅ Auto | Lecteur SQLite passif (`~/.zcode/cli/db/db.sqlite`, schéma dérivé d'OpenCode ; seuls les tours Z.ai/BigModel GLM sont comptés, les sous-agents Claude/Codex/Gemini intégrés sont exclus) |
| **Qoder** | ✅ Auto | Lecteur SQLite passif (`Qoder/SharedClientCache/cache/db/local.db` ; lit le `token_info` de l'assistant, isole l'entrée en cache et ne lit jamais le texte des prompts ni des réponses), ainsi que les limites Plan Credits et Ultimate Free Calls issues de la session locale de Qoder. Pour Qoder Desktop 0.4.x, les limites sont obtenues en analysant la fin de ses fichiers locaux `main.log`/`renderer.log` à la recherche du résumé d'utilisation du compte (consultez [limites de Qoder Desktop](docs/qoder-desktop-limits.md)). Qoder CN (国内版, `QoderCN/SharedClientCache/cache/db/local.db`) est suivi comme une source à part entière, avec un quota provenant de `qoder.com.cn`. |
| **LM Studio** | ✅ Auto | Lecteur passif et récursif de `~/.lmstudio/server-logs/**/*.log` ; ne lit que les identifiants de réponse finale, les modèles, les horodatages et les compteurs scalaires `usage` des enregistrements Chat Completions et Responses API. Les identifiants de réponse dupliqués sont dédupliqués ; le contenu des prompts et des réponses n'est jamais conservé. Ces enregistrements du serveur de développement couvrent l'inférence locale et LM Link, sans coût d'API marginal, mais pas la facturation de Bionic Secure Cloud. |
| **Unsloth Studio** | ✅ Auto | Lecteur SQLite passif de `$UNSLOTH_STUDIO_HOME/studio.db` (par défaut `~/.unsloth/studio/studio.db`). Ne lit que les métadonnées scalaires `contextUsage` et les `api_usage_events`, qui ne contiennent aucun contenu ; les prompts, réponses, pièces jointes, sujets d'API, identifiants et métriques d'entraînement sont exclus. Les routes locales restent gratuites, tandis que les routes vers des fournisseurs payants connus utilisent le modèle qui a réellement répondu pour estimer le coût des tokens. |
| **AnythingLLM Desktop** | ✅ Auto | Lecteur SQLite passif (`anythingllm-desktop/storage/anythingllm.db` ; ne lit que les métriques de tokens par message, jamais les prompts ni les réponses) |
| **Devin CLI** (Cognition) | ✅ Auto | Lecteur SQLite passif (`$XDG_DATA_HOME/devin/cli/sessions.db`, par défaut `~/.local/share/devin/cli/sessions.db` ; lit les métriques d'utilisation par requête, dédupliquées par `request_id` pour que les copies issues d'un replay, d'un fork ou d'une compaction ne soient jamais comptées deux fois, en s'appuyant sur le modèle de génération enregistré ; ne lit jamais les prompts, les réponses ni `cogs_json`). Les modèles Devin (`swe-2`, `swe-2-high`, `compactor`) n'ont pour l'instant aucun tarif connu : leurs tokens sont comptés, mais exclus des estimations en dollars. Un montant de 0 $ ne signifie donc pas que l'utilisation est gratuite. Aucun répertoire de données Windows natif n'est connu ; une installation WSL est lue via `\\wsl$`. |
| **Cline** (CLI v3 / app desktop) | ✅ Auto | Lecteur passif (`~/.cline/data/sessions/<id>/*.messages.json`). Les `metrics` par tour sont des deltas d'utilisation dans lesquels `inputTokens` inclut déjà les lectures et écritures du cache, et `outputTokens` inclut déjà le raisonnement : le préfixe en cache est donc soustrait et le raisonnement n'est jamais facturé deux fois. Le `cost` que Cline indique pour chaque appel est repris tel quel lorsqu'il est présent. Les modèles de passerelle `cline-free/*` et `cline-pass/*` sont tarifés à 0 $. Le format globalStorage de l'extension VS Code n'est pas lu. Variables de chemin, par ordre de priorité : `TOKENTRACKER_CLINE_SESSIONS_DIR`, `TOKENTRACKER_CLINE_DATA_DIR`, `TOKENTRACKER_CLINE_HOME`, `CLINE_SESSION_DATA_DIR`, `CLINE_DATA_DIR` ou `CLINE_DIR` |
| **MiniMax Code** | ✅ Auto | Lecteur passif (`~/.minimax/v2/sessions/YYYY/MM/DD/<session>/messages.jsonl`). Déduplique sur `message_id`, enregistre pour chaque message le modèle amont vers lequel la requête a été routée, et ignore `usage.cost`, toujours nul, au profit de la tarification normale. Répertoire modifiable avec `TOKENTRACKER_MINIMAX_HOME` |
| **Command Code** | ✅ Auto | Lecteur passif de sessions (`~/.commandcode/projects/<cwd-slug>/<session-id>.jsonl` ; les instantanés `*.checkpoints.jsonl` et les fichiers annexes `.prompts.` sont ignorés). Analyse les transcriptions localement et en extrait une sélection de métadonnées d'utilisation, dont les nombres de tokens et l'estimation de coût `costUsd` affichée par la CLI. Token Tracker calcule toutefois le coût avec sa propre table de prix partagée. Les lectures et les écritures du cache sont soustraites de l'entrée, qui les inclut, pour éviter de les compter deux fois. Token Tracker ne conserve ni n'envoie le contenu des prompts, des réponses ou du code. Répertoire modifiable avec `TOKENTRACKER_COMMANDCODE_HOME` |
| **DeepAI Code** | ✅ Auto | Lecteur passif des sessions au format pi qu'embarque DeepAI Code (`~/.deepai-code/userdata/deepai/pi/*/sessions/**/*.jsonl`). Applique le contrat d'utilisation de pi (entrée en cache indiquée séparément, `usage.reasoning` compté comme un sous-ensemble de la sortie et jamais ajouté deux fois), avec un espace de curseurs `deepai` isolé, distinct de celui de `pi`. DeepAI facture via son abonnement et l'application indique toujours `usage.cost.total = 0` : ce bloc de coût est donc ignoré et la tarification normale du modèle s'applique. Seuls les compteurs de tokens, les identifiants de modèles et les horodatages sont lus. Racine modifiable avec `TOKENTRACKER_DEEPAI_CODE_USERDATA` ou `TOKENTRACKER_DEEPAI_CODE_AGENT_DIR` |
| **Claude Science** | ✅ Auto | Lecteur SQLite passif (`~/.claude-science/operon-cli.db` ; ne lit que les compteurs de tokens de la table `frames`, jamais les prompts, les artefacts ni le contenu des recherches). Il n'existe pas de version Windows native : sous Windows, l'application tourne dans WSL et ses données y sont lues. |
| **DeepSeek Harness** | ✅ Auto | Lecteur passif de sessions (`~/.dsh/sessions/**/session[.vN].jsonl[.zstd]` ; analyse l'en-tête de session et les événements de l'assistant, et gère la décompression zstd multi-trames). Alimente aussi le navigateur de sessions avec une ligne par session : les sessions de sous-agents sont rattachées à leur session parente, un fork initialisé à partir d'une session existante apparaît comme une branche, et les messages rejoués sont attribués au journal qui les a créés, afin qu'un fork ne facture jamais deux fois les tokens de sa session parente dans le navigateur de sessions |
| **TRAE (international)** | ✅ Auto | Métadonnées d'utilisation locales de TRAE / TRAE SOLO, chiffrées avec SQLCipher et lues par défaut avec la clé partagée de l'application ; la variable `TOKENTRACKER_TRAE_SQLCIPHER_KEY` permet de la remplacer. Aucun appel à l'API de l'éditeur. Consultez [configuration et limites](docs/trae.md). |
| **TRAE Work CN** | ✅ Auto | **Activation explicite requise : définissez `TOKENTRACKER_TRAE_CN_USAGE=1`.** La lecture de l'utilisation transmet l'autorisation de connexion stockée localement à l'API interne de TRAE ; rien n'est donc envoyé tant que vous ne l'activez pas. Une fois l'option activée, lors d'une synchronisation éligible au premier plan et si une authentification locale TRAE Work CN existe, l'utilisation des tokens par session est lue depuis l'application macOS / Windows connectée localement. Cette API interne peut changer |
| **Doubao** (bureau 豆包) | ✅ Limites uniquement | Réutilise la session locale de l'application de bureau Doubao : déchiffre son magasin de cookies Chromium (`~/Library/Application Support/Doubao/**/Cookies`, déverrouillé via l'élément de trousseau `Doubao Safe Storage` — macOS demande une autorisation unique) et appelle les points de terminaison de quota d'abonnement de Doubao. Affiche les fenêtres de crédits 5 h / 7 jours / mois du forfait. Doubao n'expose aucune comptabilité au niveau des jetons, ce fournisseur n'ajoute donc aucune consommation de jetons. Remplaçable via `DOUBAO_COOKIE` (cookie manuel, prioritaire) ou `DOUBAO_HOME` (répertoire de données). Voir [Limites Doubao](docs/doubao-limits.md) |
| **Capy** (capy.ai) | ⚙️ Opt-in | Agent hébergé dans le cloud : l'utilisation des jetons provient de l'API officielle usage series de Capy (`GET /api/v1/usage/series`, buckets UTC horaires, répartition des jetons par modèle et par élément de facturation). Créez une clé API d'organisation dans Capy **Settings → API** et exportez-la comme `TOKENTRACKER_CAPY_API_KEY` (ou `CAPY_API_KEY`) — fournir la clé EST l'opt-in, rien n'est envoyé à Capy tant qu'elle n'est pas configurée. Seuls les compteurs de jetons sont enregistrés ; la clé n'est jamais persistée, journalisée ni téléversée. Les corrections de buckets déjà comptabilisés retirent l'ancienne contribution au lieu de s'empiler. |

> **Faut-il installer manuellement un plugin ou un hook ?** Non. `tokentracker` (ou `tokentracker init`) s'occupe de tout au premier lancement :
> - Outils **à base de hooks** (Claude Code, Codex, AStudio, Gemini, Every Code, **CodeBuddy**, **WorkBuddy**, **Grok Build**) : nous écrivons un hook SessionEnd ou une entrée notify TOML dans la configuration de l'outil.
> - Outils **à base de plugins** (OpenCode, **OpenClaw**) : les plugins sont fournis dans le paquet npm. Le plugin de session d'OpenClaw se trouve dans `~/.tokentracker/tracker/openclaw-plugin/openclaw-session-sync/` ; nous le lions et l'activons via la CLI d'OpenClaw, puis définissons `hooks.allowConversationAccess=true` pour qu'OpenClaw autorise l'événement de fin de session qui déclenche la synchronisation. Aucun téléchargement, aucun glisser-déposer.
> - **oh-my-pi** : l'analyse passive des sessions reste toujours la source de référence pour la facturation et les tokens (`~/.omp/agent/sessions/**/*.jsonl`). Lorsque OMP est détecté, `tokentracker init` écrit aussi une extension notify gérée dans `~/.omp/agent/extensions/tokentracker-notify.ts`, afin que chaque tour puisse déclencher une synchronisation quasi temps réel. Ce fichier n'est considéré comme le nôtre que s'il porte le marqueur de gestion de TokenTracker : une extension du même nom écrite par l'utilisateur n'est jamais écrasée ni supprimée. `tokentracker uninstall` ne supprime l'extension que tant qu'elle est encore gérée.
> - **OmO** : analyse passive des sessions uniquement (`~/.omo/agent/sessions/**/*.jsonl`, y compris les transcriptions imbriquées des sous-agents). Aucun plugin ni hook n'est installé. Variables de chemin, par ordre de priorité : `TOKENTRACKER_OMO_AGENT_DIR`, puis `TOKENTRACKER_OMO_HOME` / `OMO_HOME` (complétées par `/agent`). `PI_CONFIG_DIR` et `PI_CODING_AGENT_DIR` ne sont pas pris en compte : elles appartiennent à pi/omp.
> - **Cline** : analyse passive des sessions uniquement (`~/.cline/data/sessions/<id>/*.messages.json`, Cline CLI v3 / application de bureau ; le globalStorage de l'extension VS Code correspond à une installation distincte et plus ancienne, et n'est pas lu). Aucun hook n'est installé. Les `metrics` par tour sont des deltas d'utilisation dans lesquels `inputTokens` contient déjà les lectures et écritures du cache : seul le reste non mis en cache est donc facturé. Variables de chemin, par ordre de priorité : `TOKENTRACKER_CLINE_SESSIONS_DIR`, `TOKENTRACKER_CLINE_DATA_DIR`, `TOKENTRACKER_CLINE_HOME`, puis les variables propres à Cline `CLINE_SESSION_DATA_DIR`, `CLINE_DATA_DIR` et `CLINE_DIR`.
> - **Lecteurs passifs** (Cursor, Kiro, Hermes, Kimi Code, Copilot, **Grok Build**, **OmO**, **pi**, **free-pi**, **Craft Agents**, **Reasonix**, **Muse Code**, **Kilo CLI**, **Kilo Code**, **Roo Code**, **Antigravity**, **Zed Agent**, **Goose**, **Droid**, **Mimo Code**, **DuMate**, **ZCode**, **Qoder**, **LM Studio**, **Unsloth Studio**, **OpenSquilla**, **AnythingLLM Desktop**, **Devin CLI**, **MiniMax Code**, **DeepAI Code**, **Claude Science**, **DeepSeek Harness**, **Cline**) : rien n'est installé dans ces outils. Nous lisons uniquement les fichiers qu'ils produisent déjà (bases SQLite, JSONL, exports OTEL, journaux de session). L'utilisation de Copilot App / CLI est lue requête par requête dans `~/.copilot/session-store.db` ; `data.db` fournit une référence initiale unique, issue de l'ancien format, puis reste en lecture seule une fois que ce store fait référence, tandis que l'extension Chat et l'ancienne CLI continuent de passer par OTEL. TokenTracker coordonne ces sources pour que les requêtes qui se recoupent ne soient comptées qu'une fois. L'utilisation mixte App/CLI antérieure à cette bascule est conservée sous la forme d'un agrégat `github-copilot-legacy`, plutôt que d'être attribuée à un modèle deviné.
> - **Estimation pour Grok Build** : la télémétrie locale actuelle expose un total cumulatif `totalTokens` dans `updates.jsonl`, mais pas de répartition fiable entre prompt, sortie et cache ; `signals.json` reste une solution de repli, avec des instantanés `contextTokensUsed`. TokenTracker estime donc le coût de Grok en attendant que le détail par appel soit disponible.
> - **Répartition par produit Grok** : la carte des limites Grok affiche la réserve hebdomadaire ou mensuelle partagée sous la forme d'une seule barre. Le chiffre principal suit le réglage d'affichage Utilisé / Restant, comme pour tous les autres fournisseurs. Dépliez la carte (cliquez dessus dans la barre des menus macOS) pour voir la part de chaque produit (Grok Build, Chat, Voice, Imagine et tout autre produit indiqué par l'API de facturation). Ces pourcentages sont des parts de la quantité utilisée, et non des quotas distincts : en mode Restant, leur somme ne correspond donc pas au chiffre principal. La barre empilée elle-même s'affiche en mode Utilisé.
>
> Lancez `tokentracker status` à tout moment pour vérifier l'état de chaque intégration. Si une ligne indique `skipped`, la colonne `detail` en donne la raison (par exemple, la CLI de l'outil est absente du `PATH` ou sa configuration est illisible).
>
> Pour aller plus loin : [intégration et dépannage d'OpenClaw](docs/openclaw-integration.md).

Votre outil n'est pas dans la liste ? [Ouvrez une issue](https://github.com/xiufengsun/TokenTracker/issues/new) : ajouter un fournisseur ne demande généralement qu'un fichier d'analyse.

---

## 🆚 Pourquoi TokenTracker ? <a id="ccusage-alternative"></a>

> **Vous cherchez une application de bureau avec des widgets et un tableau de bord visuel ?** TokenTracker associe l'analyse locale des journaux de nombreux outils de code IA à des applications de bureau natives, des widgets de bureau, le suivi des quotas des fournisseurs et une synchronisation cloud facultative.

| Capacité | **[TokenTracker](https://github.com/xiufengsun/TokenTracker)** | **[ccusage](https://github.com/ccusage/ccusage)** | **[Tokscale](https://github.com/junhoyeo/tokscale)** |
|---|:---:|:---:|:---:|
| **Outils IA pris en charge** | **50** | Multi-agent | Multi-agent |
| **Interface principale** | Applications de bureau et tableau de bord web | CLI dans le terminal | TUI et CLI dans le terminal |
| **Analyse locale** | ✅ | ✅ | ✅ |
| **Applications de bureau natives** | ✅ macOS, Windows, Linux | ❌ | ❌ |
| **Widgets de bureau** | ✅ 4 widgets | ❌ | ❌ |
| **Suivi des limites d'utilisation** | ✅ 19 fournisseurs | Limité (blocs Claude) | Plusieurs fournisseurs |
| **Analyses dans le terminal** | CLI simple (`status`, `--json`) | Rapports CLI complets | TUI et CLI interactives |
| **Export JSON** | ✅ | ✅ | ✅ |
| **Classement public** | Facultatif (sur inscription) | ❌ | Facultatif (`submit`) |

---

## 🏗️ Comment ça marche

```mermaid
flowchart LR
    A["Outils IA coding<br/>Claude Code · Codex · AStudio · Cursor · Gemini · Kiro<br/>OpenCode · OpenClaw · Every Code · Hermes · Copilot<br/>Kimi Code · CodeBuddy · WorkBuddy · Grok Build · Kilo CLI · Kilo Code<br/>Antigravity · oh-my-pi · OmO · pi · free-pi · Dots · Craft · Roo · Zed · Goose · Droid · Mimo · DuMate · ZCode · Qoder · AnythingLLM · Claude Science · DeepSeek Harness · TRAE · TRAE Work CN · LM Studio · Unsloth Studio · Devin CLI · Cline · MiniMax Code · Command Code · DeepAI Code"]
    A -->|hooks déclenchent| B[Token Tracker]
    B -->|parse logs<br/>créneaux 30-min UTC| C[(SQLite Local)]
    C --> D[Dashboard Web]
    C --> E[App Barre de Menu]
    C --> F[Widgets Desktop]
    C -.->|opt-in| G[(Classement Cloud)]
```

1. Les outils IA en ligne de commande produisent des journaux au fil de leur utilisation normale
2. Des hooks légers détectent les changements et déclenchent la synchronisation (Cursor passe par une API plutôt que par des hooks)
3. Les nombres de tokens sont extraits localement ; les prompts, les réponses et le code ne sont jamais enregistrés ni envoyés
4. Ils sont agrégés par créneaux de 30 minutes en UTC
5. Le tableau de bord, l'application de barre des menus et les widgets lisent tous le même instantané local

---

Les fonctionnalités locales restent gratuites et open source. [TokenTracker Cloud](https://www.tokentracker.cc/cloud), facultatif, est le service officiel hébergé d'analyse multi-appareils ; consultez le [guide Cloud](docs/cloud-guide.md) pour les offres, l'essai et les règles de transition. Les achats sont ouverts, au même prix de base en USD dans le monde entier, pour un accès récurrent ou à durée déterminée : 4,99 USD par mois ou 39,99 USD par an, hors taxes appliquées au paiement (le montant final est affiché par Waffo). La version auto-hébergée est gratuite ; son infrastructure et sa maintenance sont alors à la charge de son propriétaire. L'installation complète est pour l'instant en [aperçu technique](docs/self-hosting.md).

## 🛡️ Confidentialité

> 📄 **[Politique de confidentialité complète](docs/PRIVACY.md)** : toutes les requêtes réseau que l'application peut émettre, ce que chacune envoie et comment la désactiver.

TokenTracker traite vos données d'utilisation localement. Il ne collecte ni n'envoie jamais vos prompts, votre code ou les réponses des modèles.

| Protection | Description |
|---|---|
| **Aucune collecte de code ni de prompts** | TokenTracker analyse les fichiers journaux locaux pour en extraire les nombres de tokens et les horodatages. Les prompts, les réponses, le code et le contenu des conversations ne sont jamais enregistrés ni envoyés. |
| **Local-first par défaut** | Le suivi de l'utilisation s'exécute entièrement sur votre machine. Aucun compte, aucune connexion ni aucune clé API n'est nécessaire. La synchronisation cloud et le classement public sont strictement soumis à votre accord. |
| **Vérifiable** | Le code est open source. Consultez [`src/lib/rollout.js`](src/lib/rollout.js) : seuls des nombres, des horodatages et des noms de modèles sont extraits. |
| **Activité réseau transparente** | Entièrement documentée dans la [politique de confidentialité](docs/PRIVACY.md). Par défaut, les requêtes se limitent à la consultation directe des quotas auprès des fournisseurs (avec les identifiants déjà présents sur votre machine), au nombre d'étoiles GitHub, à la recherche de mises à jour, à l'actualisation des données tarifaires (`raw.githubusercontent.com`) et à une télémétrie anonyme (signal quotidien et pages vues PostHog, plus des rapports d'erreurs Sentry facultatifs lorsqu'un DSN est configuré ; tout cela se désactive avec `TOKENTRACKER_NO_TELEMETRY=1` ou `DO_NOT_TRACK=1`). La télémétrie n'inclut jamais de tokens, de modèles, de prompts ni de code. |

---

## 📦 Configuration

La plupart des utilisateurs n'en auront jamais besoin : les valeurs par défaut conviennent. Pour les configurations avancées :

| Variable | Description | Défaut |
|---|---|---|
| `TOKENTRACKER_DEBUG` | Active la sortie de débogage (`1` pour l'activer) | — |
| `TOKENTRACKER_NO_TELEMETRY` | Désactive toute la télémétrie anonyme, signal quotidien et statistiques du tableau de bord compris (`1` pour la désactiver ; la convention `DO_NOT_TRACK` est aussi respectée) | — |
| `TOKENTRACKER_HTTP_TIMEOUT_MS` | Délai d'expiration HTTP en millisecondes | `20000` |
| `TOKENTRACKER_DISABLE_GIT_ATTRIBUTION` | Désactive l'attribution des commits Git (`1` pour la désactiver). L'attribution exécute `git log` dans le répertoire de travail de chaque session récente. La désactiver tient TokenTracker complètement à l'écart de vos répertoires de projet ; la vue Outcomes n'affiche alors que les résultats saisis manuellement | — |
| `TOKENTRACKER_GIT_ATTRIBUTION_PROTECTED_DIRS` | Autorise l'attribution Git à entrer dans les emplacements macOS protégés par TCC (`1` pour l'autoriser). Par défaut, les sessions situées sous `~/Documents`, `~/Downloads`, `~/Desktop`, `~/Library`, les dossiers multimédias et `/Volumes` sont ignorées, car macOS affiche une demande d'accès distincte pour chacun de ces dossiers. N'activez cette option que si vous y conservez des dépôts et acceptez d'accorder ces accès | — |
| `TOKENTRACKER_WSL_MODE` | Mode de résolution des installations WSL sous Windows (pour agréger les installations natives et WSL). `wsl-first` (préférer WSL), `native-first`, `wsl-only`, `native-only`, `both` (agréger les deux) | `wsl-first` |
| `CODEX_HOME` | Remplace le répertoire de Codex CLI | `~/.codex` |
| `TOKENTRACKER_ACODE_HOME` | Remplace le répertoire d'AStudio | `~/.acode` |
| `GEMINI_HOME` | Remplace le répertoire de Gemini CLI | `~/.gemini` |
| `TOKENTRACKER_GROK_HOME` | Remplace le répertoire de Grok Build pour l'intégration Grok et le gestionnaire de compétences | `~/.grok` |
| `GROK_HOME` | Ancienne variable de remplacement du répertoire de Grok Build, utilisée lorsque `TOKENTRACKER_GROK_HOME` n'est pas définie | `~/.grok` |
| `TOKENTRACKER_ANTIGRAVITY_HOME` | Impose un répertoire unique pour les compétences Antigravity (sinon, `~/.gemini/antigravity` et `~/.gemini/antigravity-ide` sont détectés automatiquement) | auto |
| `TOKENTRACKER_T3_HOME` | Remplace le répertoire d'état de T3 Code utilisé pour découvrir automatiquement les profils Antigravity (`agy`) | `~/.t3` |
| `TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA` | Mettez `1` pour ignorer toute lecture des identifiants Antigravity et toute consultation distante du quota | non définie |
| `TOKENTRACKER_LMSTUDIO_HOME` | Remplace le répertoire de données de LM Studio utilisé par le lecteur passif des journaux serveur | `~/.lmstudio` |
| `TOKENTRACKER_UNSLOTH_DB` | Remplace le fichier de base de données d'Unsloth Studio utilisé par le lecteur passif d'utilisation | `$UNSLOTH_STUDIO_HOME/studio.db` |
| `TOKENTRACKER_OPENSQUILLA_DB` | Remplace la base des sessions d'OpenSquilla utilisée par le lecteur passif d'utilisation | `state/sessions.db` du profil Desktop ou CLI |
| `TOKENTRACKER_DEVIN_DB` | Remplace le fichier de base de données de Devin CLI utilisé par le lecteur passif d'utilisation | `$XDG_DATA_HOME/devin/cli/sessions.db` |
| `TOKENTRACKER_MINIMAX_HOME` | Remplace le répertoire de données de MiniMax Code utilisé par le lecteur passif d'utilisation | `~/.minimax` |
| `TOKENTRACKER_COMMANDCODE_HOME` | Remplace le répertoire de données de Command Code (`cmd`) utilisé par le lecteur passif de sessions | `~/.commandcode` |
| `TOKENTRACKER_FREE_PI_HOME` | Remplace le répertoire racine de free-pi | `~/.free-pi` |
| `TOKENTRACKER_FREE_PI_AGENT_DIR` | Remplace le répertoire de l’agent free-pi | `~/.free-pi/agent` |
| `TOKENTRACKER_DEEPAI_CODE_USERDATA` | Remplace la racine userdata de DeepAI Code utilisée par le lecteur passif de sessions | `~/.deepai-code/userdata` |
| `TOKENTRACKER_DEEPAI_CODE_AGENT_DIR` | Remplace un répertoire d'agent pi unique embarqué par DeepAI Code | auto |

### Transfert hors ligne de l'utilisation

Dans le tableau de bord local, ouvrez **Paramètres → Application → Données locales**. Exportez l'utilisation sur un ordinateur, puis sélectionnez ce fichier JSON sur un autre ordinateur, examinez l'aperçu et confirmez la fusion. Les ordinateurs importés apparaissent dans le sélecteur d'appareils existant du tableau de bord et dans la carte de répartition par appareil. Vous pouvez supprimer une source importée depuis la même page de paramètres.

Les totaux de l'aperçu et les contributions par appareil suivent la métrique d'affichage actuelle du tableau de bord ; les compteurs d'origine restent dans l'instantané. La répartition du contexte est disponible lorsque cet appareil est sélectionné. Les analyses par projet, par session et par résultat restent propres à cet ordinateur, avec une mention de leur portée lorsque des sources hors ligne sont présentes.

Un instantané complet plus récent remplace l'instantané précédent du même ordinateur ; importer à nouveau le même fichier n'ajoute aucune utilisation. Les exports contiennent uniquement l'historique conservé au niveau de l'appareil pour cet ordinateur : nombres de tokens, outils, modèles, créneaux horaires et libellé de l'appareil. Ils excluent les sources importées, les identifiants, les prompts, les données de projet et de session, ainsi que l'utilisation au niveau du compte pour Cursor et TRAE CN. Les instantanés importés restent locaux et n'entrent jamais dans la file d'envoi vers le cloud. Ne transférez des fichiers qu'entre ordinateurs dont les historiques sont indépendants : des sessions copiées d'une machine à l'autre ne peuvent pas être dédupliquées à partir de l'utilisation agrégée. Les anciennes files synthétiques `tokentracker-sync` nécessitent une migration distincte. La taille des fichiers est limitée à 5 Mio, et vous pouvez importer jusqu'à 32 ordinateurs.

### 🐧 Découverte automatique sous Windows Subsystem for Linux (WSL)

Si vous utilisez des agents de code IA dans WSL sous Windows, TokenTracker peut découvrir automatiquement les installations Windows natives et WSL, et en agréger les métriques.

Réglez ce comportement avec la variable d'environnement `TOKENTRACKER_WSL_MODE` :
* `both` (recommandé) : analyse et agrège les métriques de Windows natif et de WSL.
* `wsl-first` (par défaut) : vérifie d'abord WSL ; si l'outil y est trouvé, utilise les métriques WSL, sinon se rabat sur Windows.
* `native-first` : vérifie d'abord Windows natif ; si l'outil y est trouvé, utilise les métriques Windows, sinon se rabat sur WSL.
* `wsl-only` : analyse uniquement l'environnement WSL.
* `native-only` : analyse uniquement l'environnement Windows natif.

> [!NOTE]
> **Préférence (`-first`) ou isolation (`-only`) :** les modes de préférence donnent la priorité à votre choix, mais se rabattent sans erreur sur l'autre environnement si l'outil y est absent. Les modes d'isolation limitent strictement l'analyse à un seul environnement et ignorent complètement l'autre.

Fournisseurs pris en charge pour la découverte et l'agrégation WSL :
* **Agrégation des deux installations (mode `both`) :**
  * **Listes de fichiers et CLI actives :** Every Code, Kimi (ancienne version et Code), Gemini CLI, Antigravity, OpenCode (JSON), Codex CLI, AStudio, CodeBuddy, WorkBuddy, WorkBuddy AI, oh-my-pi (omp), pi, free-pi, DeepAI Code, GitHub Copilot (OTEL), Roo Code, Craft, Kilo Code, Droid, Cline.
  * **Bases SQLite :** Hermes, Zed Agent, Goose, OpenCode (`opencode.db`), Kilo CLI, Mimo Code, DuMate, ZCode, Qoder, Claude Science (`operon-cli.db`), GitHub Copilot (base de l'application).
* **Découverte WSL (préférence ou isolation uniquement, sans agrégation des deux) :**
  * Grok Build (sélectionne soit l'installation native, soit l'installation WSL selon le mode, mais n'agrège pas les deux en mode `both`).
  * Devin CLI (aucun répertoire de données Windows natif n'est connu : la découverte automatique ne trouve donc jamais qu'une installation WSL ; le mode `native-only` ne trouve rien et `both` n'agrège jamais de copie native). La variable `TOKENTRACKER_DEVIN_DB` permet toujours d'indiquer explicitement un fichier de base de données.

---

### Racines d'analyse supplémentaires (profils multiples, harnais d'agents)

TokenTracker analyse `~/.codex` et `~/.claude` (ainsi que `CODEX_HOME` / `CLAUDE_CONFIG_DIR` lorsque le processus de synchronisation les a définies). Si vos sessions se trouvent ailleurs, par exemple dans un second profil ou dans un harnais d'agents qui attribue à Codex / Claude Code un répertoire personnel privé, déclarez ces racines une fois pour toutes dans `~/.tokentracker/tracker/config.json` ; chaque synchronisation (déclenchée par un hook, par l'actualisation en arrière-plan de l'application ou par la CLI) les parcourra :

```json
{
  "scanRoots": {
    "codex": ["~/.local/share/my-agent/codex"],
    "claude": ["~/.local/share/my-agent/claude", "~/.claude-work"]
  }
}
```

Chaque racine Codex doit contenir un répertoire `sessions/` (et éventuellement `archived_sessions/`), et chaque racine Claude un répertoire `projects/`. Les racines sont dédupliquées d'après leur chemin résolu : un profil dont le répertoire `projects/` est un lien symbolique vers celui d'un autre profil n'est donc lu qu'une seule fois. `tokentracker status` et `tokentracker doctor` listent les racines supplémentaires et signalent celles qui sont introuvables.

## 🛠️ Développement

```bash
git clone https://github.com/xiufengsun/TokenTracker.git
cd TokenTracker
npm install

# Build dashboard + run CLI
cd dashboard && npm install && npm run build && cd ..
node bin/tracker.js

# Tests
npm test
```

### Compiler l'application macOS

```bash
cd TokenTrackerBar
npm run dashboard:build              # Construction du bundle dashboard
./scripts/bundle-node.sh             # Bundle Node.js + sources tokentracker
xcodegen generate                    # Génération du projet Xcode
ruby scripts/patch-pbxproj-icon.rb   # Patch de l'asset Icon Composer
xcodebuild -scheme TokenTrackerBar -configuration Release clean build
./scripts/create-dmg.sh              # Empaquetage du .app en DMG
```

Nécessite **Xcode 16+** et [XcodeGen](https://github.com/yonaskolb/XcodeGen).

---

## 🔧 Dépannage

- **L'antivirus a mis `tracker.js` en quarantaine sous Windows** : consultez [Faux positifs antivirus](docs/antivirus-false-positives.md) (faux positif présumé de Kaspersky PDM ; l'analyse de l'éditeur reste nécessaire).

**Les totaux ZCode ont baissé après la v0.96.0 ?** Cette version corrige un double comptage historique du cache et du raisonnement, y compris pour les mois déjà envoyés. Consultez la [correction de l'historique ZCode](docs/zcode-history-correction.md) pour le détail du changement de calcul et de la sauvegarde locale.

### CLI

<details>
<summary><b>Erreur « engines.node » ou version non prise en charge</b></summary>

<br/>

TokenTracker nécessite **Node 20+**. Vérifiez votre version :

```bash
node --version
```

Si elle est plus ancienne, mettez Node à jour avec [nvm](https://github.com/nvm-sh/nvm), [fnm](https://github.com/Schniz/fnm) ou votre gestionnaire de paquets (`brew upgrade node`, `apt install nodejs`).

</details>

<details>
<summary><b>Port 7680 déjà utilisé</b></summary>

<br/>

Lorsque le port `7680` est occupé, le serveur du tableau de bord choisit automatiquement le port libre suivant (`7681`, `7682`, ...). Le port effectivement utilisé est affiché dans le journal au démarrage. Pour imposer un port précis :

```bash
PORT=7700 tokentracker serve
```

Pour savoir ce qui occupe le port `7680` :

```bash
lsof -i :7680
```

**Remarque pour WSL2** : sur les hôtes Windows, le service Optimisation de distribution (`DoSvc`) écoute sur le port `7680`, et en réseau NAT ce conflit est invisible depuis WSL : le serveur démarre normalement, mais le navigateur Windows atteint `DoSvc` à la place. TokenTracker utilise donc le port `7681` par défaut sous WSL (indiqué dans le journal au démarrage).

</details>

<details>
<summary><b>Un fournisseur n'est pas détecté</b></summary>

<br/>

Vérifiez l'état de l'intégration :

```bash
tokentracker status
```

Lancez ensuite `doctor` pour un diagnostic plus approfondi :

```bash
tokentracker doctor
```

Si un fournisseur apparaît comme non configuré alors que vous l'utilisez, essayez `tokentracker activate-if-needed` pour relancer la détection des hooks. S'il reste absent, [ouvrez une issue](https://github.com/xiufengsun/TokenTracker/issues/new) en joignant la sortie de `doctor`.

</details>

<details>
<summary><b>Désinstaller les hooks et supprimer toute la configuration</b></summary>

<br/>

```bash
tokentracker uninstall
```

Cette commande supprime tous les hooks installés par TokenTracker dans l'ensemble des outils IA détectés, ainsi que la configuration et les données locales. Elle peut être relancée sans risque.

</details>

### Application macOS

<details>
<summary><b>« TokenTrackerBar ne peut pas être ouvert » : développeur non identifié</b></summary>

<br/>

TokenTrackerBar est **signé ad hoc** (il n'est pas notarié avec un Apple Developer ID, ce qui exige un compte développeur payant). Gatekeeper le bloque donc au premier lancement.

1. Ouvrez **Réglages Système → Confidentialité et sécurité**
2. Faites défiler jusqu'à la section **Sécurité** : vous y verrez *« TokenTrackerBar a été bloqué pour protéger votre Mac. »*
3. Cliquez sur **Ouvrir quand même**
4. Confirmez avec **Ouvrir** dans la boîte de dialogue suivante (une authentification vous sera demandée)

Cette opération n'est nécessaire qu'une seule fois. Sur les versions plus anciennes de macOS, vous pouvez aussi faire un clic droit sur l'application dans le Finder → **Ouvrir**, puis **Ouvrir** dans la boîte de dialogue de confirmation.

</details>

<details>
<summary><b>« TokenTrackerBar est endommagé et ne peut pas être ouvert »</b></summary>

<br/>

Il s'agit de Gatekeeper qui réagit à l'attribut `com.apple.quarantine` que macOS ajoute à chaque fichier téléchargé ; l'application n'est pas réellement endommagée. Supprimez cet attribut une fois pour toutes avec :

```bash
xattr -cr /Applications/TokenTracker.app
```

L'application s'ouvre ensuite normalement.

</details>

<details>
<summary><b>« TokenTrackerBar souhaite accéder aux données d'autres apps »</b></summary>

<br/>

Cet accès est nécessaire aux intégrations **Cursor** et **Kiro**. Ces outils stockent leurs jetons d'authentification et leurs données d'utilisation dans leurs propres dossiers `~/Library/Application Support/`, que macOS protège avec l'autorisation Gestion des apps.

- ✅ Cliquez sur **Autoriser** si vous utilisez Cursor ou Kiro
- ❌ Cliquez sur **Ne pas autoriser** dans le cas contraire : ces fournisseurs seront ignorés sans message et tout le reste continuera de fonctionner

Une fois accordée, l'autorisation est mémorisée. Notez que les versions signées ad hoc la redemandent après chaque mise à jour, car chaque build possède une nouvelle identité de signature.

</details>

---

## 🪪 Badges pour README

Affichez votre consommation de tokens sur votre profil GitHub ou dans le README de votre projet.

Pour obtenir `YOUR_USER_ID` :
1. Lancez `tokentracker`, ouvrez le tableau de bord et connectez-vous au classement.
2. Allez dans **Paramètres → Compte**.
3. Utilisez l'**identifiant utilisateur** qui y est affiché. Sur une machine sans interface graphique, `tokentracker device-login` écrit aussi ce même `user_id` dans `~/.tokentracker/tracker/config.json`.

Insérez ensuite l'un de ces badges :

```markdown
[![tokens](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=tokens)](https://github.com/xiufengsun/TokenTracker)
[![cost](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=cost)](https://github.com/xiufengsun/TokenTracker)
[![rank](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=rank)](https://github.com/xiufengsun/TokenTracker)
```

> Par défaut, le lien pointe vers le dépôt TokenTracker, afin que chaque clic aide d'autres développeurs à découvrir l'outil. Remplacez-le par votre profil dans le classement, votre site personnel ou `https://www.tokentracker.cc` si vous préférez rediriger les clics ailleurs.

Les badges générés sont compatibles avec shields.io et affichent vos totaux actuels (cache de 60 s) :

| Paramètre | Valeurs | Défaut |
|---|---|---|
| `metric` | `tokens` / `cost` / `rank` | `tokens` |
| `period` | `week` / `month` / `total` | `total` |
| `style` | `flat` / `flat-square` | `flat` |
| `label` | toute chaîne courte | nom de la métrique |
| `color` | hexadécimal, par ex. `ff6b35` | vert de la marque |

> **Confidentialité** : les badges ne s'affichent que pour les profils dont le partage dans le classement est **activé** (`Paramètres → Compte → Profil public`). Les profils privés affichent un badge « private » à la place.

---

## ⭐ Historique des étoiles

<a href="https://www.star-history.com/?repos=xiufengsun%2FTokenTracker&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&theme=dark&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
    <img alt="Graphique Star History" src="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
  </picture>
</a>

---

## 🤝 Contribution et assistance

- **Bugs et demandes de fonctionnalités** : [ouvrez une issue](https://github.com/xiufengsun/TokenTracker/issues/new)
- **Sécurité** : consultez [SECURITY.md](SECURITY.md) ; merci de ne pas ouvrir d'issue publique pour signaler un problème de sécurité
- **Pull requests** : consultez [CONTRIBUTING.md](CONTRIBUTING.md) pour l'installation, les tests et l'ajout d'une nouvelle intégration d'outil IA
- **Questions et présentations de projets** : [GitHub Discussions](https://github.com/xiufengsun/TokenTracker/discussions)

## 🙏 Remerciements

Le moteur de morphing du compagnon `bot` est [bloub](https://github.com/jeremy-prt/bloub), de Jérémy Perret (MIT).

Le personnage de Clawd appartient à Anthropic. Ce projet communautaire n'a aucun lien officiel avec Anthropic.

## 🔗 Liens amis

- [LINUX DO](https://linux.do) : une communauté de développeurs que nous apprécions

## Licence

[MIT](LICENSE)

---

<div align="center">

**Token Tracker** : mesurez votre production IA.

<a href="https://www.tokentracker.cc">tokentracker.cc</a>  ·  <a href="https://www.npmjs.com/package/tokentracker-cli">npm</a>  ·  <a href="https://github.com/xiufengsun/TokenTracker">GitHub</a>

</div>
