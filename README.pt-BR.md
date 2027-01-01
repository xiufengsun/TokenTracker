 <div align="center">

# Token Tracker

[English](./README.md) · [简体中文](./README.zh-CN.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Türkçe](./README.tr.md) · [Français](./README.fr.md) · **Português (Brasil)**

### Acompanhe cada token de IA e dê vida ao seu uso

Um painel preciso de uso e custos, com prioridade ao processamento local, para **49 ferramentas de programação com IA**, além de um mascote de desktop, **4 widgets nativos** e **15 trilhas de conquistas**. Sem conta na nuvem, chaves de API ou configuração.

[![npm version](https://img.shields.io/npm/v/tokentracker-cli.svg?color=blue)](https://www.npmjs.com/package/tokentracker-cli)
[![npm downloads](https://img.shields.io/npm/dm/tokentracker-cli.svg?color=brightgreen)](https://www.npmjs.com/package/tokentracker-cli)
[![Homebrew](https://img.shields.io/github/v/release/xiufengsun/TokenTracker?label=brew&color=F8B73E&logo=homebrew&logoColor=white)](https://github.com/xiufengsun/homebrew-tokentracker)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://opensource.org/licenses/MIT)
[![CLI](https://img.shields.io/badge/CLI-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-lightgrey.svg)](https://www.npmjs.com/package/tokentracker-cli)
[![macOS app](https://img.shields.io/badge/macOS%20app-menu%20bar%20%2B%20widgets-lightgrey.svg?logo=apple&logoColor=white)](https://github.com/xiufengsun/TokenTracker/releases/latest)
[![Windows app](https://img.shields.io/badge/Windows%20app-system%20tray-lightgrey.svg?logo=windows&logoColor=white)](https://github.com/xiufengsun/TokenTracker/releases/latest)
[![GitHub stars](https://img.shields.io/github/stars/xiufengsun/TokenTracker?style=social)](https://github.com/xiufengsun/TokenTracker/stargazers)
[![Featured in 阮一峰周刊 #393](https://img.shields.io/badge/Featured%20in-%E9%98%AE%E4%B8%80%E5%B3%B0%E5%91%A8%E5%88%8A%20%23393-FF6B35?logo=rss&logoColor=white)](https://github.com/ruanyf/weekly/blob/master/docs/issue-393.md)
[![Author tokens](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=0652839f-d19f-4f67-af85-6b7675875443&metric=tokens&compact=1&label=author%20tokens)](https://github.com/xiufengsun/TokenTracker)

<br/>

<strong>📊 Veja o painel de tokens em ação</strong>

<br/><br/>

<video src="https://github.com/user-attachments/assets/3275979d-bbed-4639-83e2-8b7d83bed6af" controls muted playsinline poster="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/dashboard-light.png" width="820"></video>

<br/><br/>

<table>
<tr>
<td width="58%"><img src="docs/screenshots/pet.png" alt="Mascote de desktop do TokenTracker movido pela atividade real de programação com IA" /></td>
<td width="42%"><img src="docs/screenshots/widgets-overview.png" alt="Widgets de desktop do TokenTracker para uso, mapa de calor, modelos e limites" /></td>
</tr>
<tr>
<td><strong>🐾 Um companheiro vivo no desktop</strong><br/>Programa, comemora sequências, acompanha o cursor e descansa quando você descansa.</td>
<td><strong>🧩 Quatro widgets nativos</strong><br/>Uso, mapa de calor da atividade, principais modelos e limites em um só olhar.</td>
</tr>
</table>

<p>
  <img src="dashboard/public/achievements/token-titan.png" alt="Conquista Titã dos tokens" width="64" />
  <img src="dashboard/public/achievements/streak.png" alt="Conquista de sequência" width="64" />
  <img src="dashboard/public/achievements/multitool.png" alt="Conquista de várias ferramentas" width="64" />
  <img src="dashboard/public/achievements/night-owl.png" alt="Conquista Coruja noturna" width="64" />
  <img src="dashboard/public/achievements/project-devotion.png" alt="Conquista Dedicação ao projeto" width="64" />
</p>

<strong>🏆 Desbloqueie conquistas conforme sua forma real de programar.</strong>

<br/><br/>

<strong>🎬 Conheça o TokenTracker</strong>

<br/><br/>

<video src="https://github.com/user-attachments/assets/efb89086-b7d7-4cb6-ae3c-3a6cb50188d2" controls muted playsinline poster="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/intro-film-poster.png" width="820">
  <img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/intro-film-poster.png" alt="Vídeo de apresentação do TokenTracker" width="820" />
</video>

<br/><br/>

⭐ **Se o TokenTracker poupa seu tempo, [dê uma estrela no GitHub](https://github.com/xiufengsun/TokenTracker) para ajudar outros desenvolvedores a encontrá-lo.**

<br/>

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/M4M11XSNWD)

</div>

---

Este projeto é testado com BrowserStack.

---

## ⚡ Início rápido

> **Requisitos**: Node.js **20+** (a CLI roda em macOS / Linux / Windows; o aplicativo nativo de desktop está disponível para macOS (barra de menus), Windows (bandeja do sistema) e Linux (AppImage, bandeja). A leitura de tokens do Cursor usa a CLI `sqlite3` do sistema quando disponível e recorre a `node:sqlite` nas versões compatíveis do Node).

```bash
npx tokentracker-cli
```

Pronto. A primeira execução instala os hooks, sincroniza seus dados e abre o painel em `http://localhost:7680`.

**O que você obtém em 30 segundos:**
- 📊 Um painel local em `localhost:7680` com tendências de uso, detalhamento por modelo e análise de custos
- 🔌 Hooks detectados automaticamente para todas as ferramentas de IA compatíveis instaladas
- 🏠 Prioridade ao local: analisa os registros no seu computador, sem precisar de conta ou chaves de API
- 🧩 *Opcional:* uma aba de habilidades para navegar por mais de 250 habilidades públicas e sincronizá-las entre Claude · Codex · Grok · Antigravity · Gemini · OpenCode · Hermes

> **Quer um aplicativo nativo de desktop?**
> - **macOS** — [Baixe `TokenTrackerBar.dmg`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTrackerBar.dmg) → arraste para Aplicativos. Ícone de status na barra de menus, widgets de desktop e painel em WKWebView.
> - **Windows** — [Baixe `TokenTracker-Setup.exe`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTracker-Setup.exe) → execute o instalador por usuário (sem administrador). Aplicativo na bandeja do sistema com painel em WebView2. ZIP portátil também na [página de versões](https://github.com/xiufengsun/TokenTracker/releases/latest).
> - **Linux** — [Baixe `TokenTracker-linux-x86_64.AppImage`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTracker-linux-x86_64.AppImage) → execute `chmod +x` e abra. Aplicativo na bandeja com painel em janela WebKitGTK. Inclui seu próprio GTK/WebKit, exigindo uma glibc recente da distribuição e FUSE para executar o AppImage diretamente (consulte as instruções de instalação e extração em [TokenTrackerLinux/README.md](./TokenTrackerLinux/README.md)); no GNOME o ícone da bandeja ainda requer a [extensão AppIndicator](https://extensions.gnome.org/extension/615/appindicator-support/). Pacotes `.deb` e `.rpm` também estão na [página de versões](https://github.com/xiufengsun/TokenTracker/releases/latest), mas vinculam `webkit2gtk-4.1`, `gtk3` e appindicator da distribuição; por isso o `.deb` não instala no Debian 12 (use o AppImage).

Instale globalmente para usar comandos mais curtos:

```bash
npm i -g tokentracker-cli

tokentracker              # Open the dashboard
tokentracker sync         # Manual sync
tokentracker status       # Check hook status
tokentracker status --json     # Machine-readable summary (pipe to jq, ingest from AI agents)
tokentracker status --light    # Plain ASCII table (CI / SSH, no spinner)
tokentracker doctor       # Health check
```

### 🍺 Homebrew (macOS)

Prefere `brew`? Instale diretamente, sem etapa extra para adicionar o tap:

```bash
# macOS menu bar app (DMG)
brew install --cask xiufengsun/tokentracker/tokentracker

# CLI only
brew install xiufengsun/tokentracker/tokentracker
```

Atualize com `brew upgrade --cask xiufengsun/tokentracker/tokentracker`. O tap é atualizado automaticamente dentro de uma hora após cada nova versão.

### 🐧 Linux (AppImage, `.deb`, `.rpm`)

Cada versão disponibiliza os três formatos. Um arquivo independente, sem gerenciador de pacotes:

```bash
chmod +x TokenTracker-linux-x86_64.AppImage
./TokenTracker-linux-x86_64.AppImage
```

Ou instale pelo seu gerenciador de pacotes:

```bash
sudo apt install ./TokenTracker-linux-x86_64.deb    # Debian / Ubuntu
sudo dnf install ./TokenTracker-linux-x86_64.rpm    # Fedora / RHEL
```

> **Debian 12:** o `.deb` depende de `libappindicator3-1`, que o bookworm removeu em favor de `libayatana-appindicator3-1`; por isso, `apt` o rejeita. Use o AppImage.

Os três incluem seu próprio ambiente Node e o painel. O AppImage também inclui GTK3, WebKitGTK e appindicator, por isso ocupa cerca de 120MB e não instala arquivos; o `.deb` e o `.rpm` vinculam `webkit2gtk-4.1`, `gtk3` e appindicator da distribuição e ocupam cerca de 55MB. Testado em Arch + KDE Plasma; no GNOME o ícone da bandeja exige a [extensão AppIndicator](https://extensions.gnome.org/extension/615/appindicator-support/) e, ao clicar nele, abre-se o menu em vez da janela (limitação de libayatana-appindicator).

Há um `PKGBUILD` do Arch para instalação local pelo pacman em `TokenTrackerLinux/packaging/arch/tokentracker-linux`; veja [`TokenTrackerLinux/README.md`](TokenTrackerLinux/README.md). Não foi publicado no AUR.

---


## ✨ Recursos

- 🔌 **49 ferramentas de IA prontas para uso** — Claude Code, Codex CLI, AStudio, Cursor, Gemini CLI, Antigravity, Kiro, OpenCode, OpenSquilla, OpenClaw, Every Code, Hermes Agent, GitHub Copilot, Kimi Code, CodeBuddy, WorkBuddy, WorkBuddy AI, Grok Build, oh-my-pi, OmO, pi, free-pi, Dots, Prime Agent, Craft Agents, Reasonix, Muse Code, Kilo CLI, Kilo Code, Roo Code, Zed Agent, Goose, Droid, Mimo Code, DuMate, ZCode, Qoder, AnythingLLM Desktop, Claude Science, DeepSeek Harness, TRAE Work CN, LM Studio, Unsloth Studio, Devin CLI, Cline, MiniMax Code, Command Code, DeepAI Code, TRAE
- 🏠 **Prioridade ao local** — executa no seu computador e analisa registros localmente, sem precisar de conta ou chaves de API.
- 🚀 **Sem configuração** — os hooks são instalados automaticamente na primeira execução. Do zero ao painel em 30 segundos.
- 📊 **Painel visual** — tendências de uso, detalhamento de custos por modelo, mapa de calor de atividade no estilo GitHub e atribuição a projetos
- 🖥️ **Aplicativo de desktop nativo** — barra de menus do macOS (+ widgets) e bandeja do sistema do Windows, cada um com servidor integrado e painel em webview nativa
- 🐾 **Mascote de desktop** — um companheiro pixelado movido pela atividade real de programação: trabalha quando você trabalha, comemora sequências e dorme quando você descansa
- 🎨 **4 widgets de desktop** — fixe Uso / Mapa de atividade / Principais modelos / Limites de uso no seu desktop
- 🏆 **15 trilhas de conquistas** — transforme uso diário, sequências, ferramentas, modelos e marcos em emblemas colecionáveis para compartilhar
- 📈 **Limites de uso em tempo real** — janelas de cotas de Claude / Codex / Cursor / Gemini / Kimi / Kiro / Grok / Copilot / ZCode / OpenCode Go / Qoder / Qoder CN / Command Code / OpenKodo / Ark Coding Plan / Ark Agent Plan / Devin / Muse Code / Doubao, com cache do último valor válido quando o aplicativo local do provedor estiver temporariamente fechado
- **Gateways de créditos personalizados** — no painel local, abra **Configurações → Uso e limites → Serviço de créditos personalizado** (**Settings → Usage & Limits → Custom credit service**) para conectar um gateway compatível com a API de uso por modelo. O painel e a Dynamic Island do macOS apresentam uso de créditos diário, semanal e mensal. Expanda o cartão para ver até 31 dias de créditos faturados ou estimados.
- 🟢 **Página de status dos serviços** — estado operacional e incidentes em tempo real de 8 páginas oficiais de provedores
- 💰 **Motor de custos** — mais de 2.200 modelos com preços via [LiteLLM](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json) (atualizados automaticamente todos os dias) e ajustes selecionados para ferramentas de nicho (Kiro, Cursor Composer, Kimi, CodeBuddy hy3); cache em disco de 24h e uma captura offline integrada oferecem estimativas precisas em USD sem internet. Modelos sem preços publicados pelo fornecedor (por exemplo, Tencent hy3-preview) têm tokens acompanhados, mas exibem custo $0 até a publicação de uma tarifa.
- 🌐 **Ranking opcional** — compare-se com desenvolvedores do mundo todo; arraste para reordenar as colunas dos provedores que lhe interessam (opt-in, faça login para participar)
- 🔄 **Visualização de conta entre dispositivos** — a sincronização opcional na nuvem reúne o uso dos seus computadores (notebook, desktop, servidor) em uma única visão. Desativada por padrão; o rastreamento local permanece independente.
- 🧩 **Aba de habilidades opcional** — navegue por mais de 250 habilidades públicas de `anthropics/skills`, `ComposioHQ/awesome-claude-skills`, `skills.sh` e qualquer repositório GitHub que adicionar; sincronize entre Claude / Codex / Grok / Antigravity / Gemini / OpenCode / Hermes com destinos nomeados e desfazer em um clique
- 🔒 **Privacidade em primeiro lugar** — apenas métricas locais de uso (contagens de tokens, carimbos de data/hora e nomes de modelos). Prompts, respostas e código nunca saem do seu computador.

---

## 🖼️ Demonstração

<table>
<tr>
<td width="50%">

**Painel** — tendências de uso, detalhamento por modelo e análise de custos

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/dashboard-light.png" alt="Painel" />

</td>
<td width="50%">

**Widgets de desktop** — fixe as estatísticas de uso no desktop

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/widgets-overview.png" alt="Widgets de desktop" />

</td>
</tr>
<tr>
<td width="50%">

**Aplicativo na barra de menus** — mascote Clawd animado e painéis nativos

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/menubar.gif" alt="Aplicativo da barra de menus" />

</td>
<td width="50%">

**Ranking global** — compare-se com desenvolvedores do mundo todo

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/leaderboard.png" alt="Ranking" />

</td>
</tr>
<tr>
<td colspan="2">

**Gerenciador de habilidades** — navegue por mais de 250 habilidades públicas do GitHub e `skills.sh`, instale uma vez e sincronize com Claude / Codex / AStudio / Grok / Antigravity / Gemini / OpenCode / Hermes. Controle por destino, desfazer em um clique e nenhuma cópia manual de arquivos.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/skills.png" alt="Gerenciador de habilidades" />

</td>
</tr>
<tr>
<td colspan="2">

**Mascote de desktop** — um companheiro pixelado que flutua no seu desktop e reage ao consumo real de tokens: programa quando você programa, comemora sequências e dorme quando você descansa. Importe mascotes da comunidade de [codex-pets.net](https://codex-pets.net) por um link ou arquivo `.codex-pet.zip`; os mascotes V2 até viram a cabeça para seguir o cursor em 16 direções. macOS, Windows e web.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/pet.png" alt="Mascote de desktop" />

</td>
</tr>
<tr>
<td colspan="2">

**Conquistas** — 15 trilhas transformam marcos de uso, sequências, ferramentas e modelos em emblemas colecionáveis com progresso visível antes de cada desbloqueio.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/achievements.png" alt="Conquistas TokenTracker" />

</td>
</tr>
</table>

---

## 🔌 Ferramentas de IA compatíveis

| Ferramenta | Detecção | Método |
|---|---|---|
| **Claude Code** | ✅ Automática | Hook SessionEnd em `settings.json` |
| **Codex CLI** | ✅ Automática | Hook de notificação TOML em `config.toml` |
| **AStudio** | ✅ Automática | Hook de notificação TOML em `config.toml` |
| **Cursor** | ✅ Automática | API + token de autenticação SQLite |
| **Kiro** | ✅ Automática | Híbrido SQLite + JSONL |
| **Gemini CLI** | ✅ Automática | Hook SessionEnd |
| **OpenCode** | ✅ Automática | Sistema de plugins + SQLite |
| **OpenSquilla** | ✅ Automática | Leitor SQLite passivo do uso finalizado de modelos no Desktop (`%APPDATA%\@opensquilla\desktop-electron\opensquilla\state\sessions.db`) ou CLI (`~/.opensquilla/state/sessions.db`); lê somente data/hora, IDs de modelos e contadores de tokens. Redefina com `TOKENTRACKER_OPENSQUILLA_DB` |
| **OpenClaw** | ✅ Automática | Plugin de sessão |
| **Every Code** | ✅ Automática | Hook de notificação TOML |
| **Hermes Agent** | ✅ Automática | Tabela de sessões SQLite (`~/.hermes/state.db`) |
| **GitHub Copilot App / CLI** | ✅ Automática | Uso SQLite unificado por solicitação (`~/.copilot/session-store.db`); base histórica do banco do aplicativo |
| **GitHub Copilot Chat extension / legacy CLI** | ✅ Automática | Exportador de arquivos OpenTelemetry (`COPILOT_OTEL_FILE_EXPORTER_PATH`) |
| **Kimi Code** | ✅ Automática | Leitor passivo de `wire.jsonl` (`~/.kimi/sessions/**/wire.jsonl`) |
| **oh-my-pi (Pi Coding Agent)** | ✅ Automática | Leitor passivo (`~/.omp/agent/sessions/**/*.jsonl`) + extensão de notificação gerenciada escrita por `tokentracker init` em `~/.omp/agent/extensions/tokentracker-notify.ts` para sincronização quase em tempo real (ignorada se já existir arquivo não gerenciado de mesmo nome; removida por `tokentracker uninstall` enquanto permanecer gerenciada) |
| **CodeBuddy** (Tencent) | ✅ Automática | Hook SessionEnd em `~/.codebuddy/settings.json` (fork de Claude Code) |
| **WorkBuddy** (Tencent) | ✅ Automática | Hook SessionEnd em `~/.workbuddy/settings.json` (fork de Claude Code) + varredura passiva de `projects/**/*.jsonl` |
| **WorkBuddy AI** | ✅ Automática | Versão internacional: hooks e uso passivo em `~/.workbuddy-ai`; redefina com `WORKBUDDY_AI_HOME` |
| **Grok Build** (xAI) | ✅ Automática | Hook SessionEnd + varredura passiva de `updates.jsonl` / `signals.json` (`~/.grok/sessions/**/`) |
| **Kilo CLI** (kilo.ai) | ✅ Automática | Leitor SQLite passivo (`~/.local/share/kilo/kilo.db`, esquema de fork do OpenCode) |
| **Kilo Code** (VS Code extension) | ✅ Automática | Leitor passivo de `ui_messages.json` (globalStorage do Cursor/Code/CodeBuddy/Windsurf) |
| **Antigravity** | ✅ Automática | Leitor passivo SQLite e de transcrições (`~/.gemini/{antigravity,antigravity-ide,antigravity-insiders,antigravity-cli}/{conversations,brain}`), incluindo sessões CLI apenas em banco e perfis T3 Code em `~/.t3/userdata/providers/antigravity/*/antigravity-acp/` e [sessões agy do Orca](docs/antigravity-limits.md#local-transcript-discovery). [Navegador de sessões e retomada CLI](docs/antigravity-sessions.md); veja [credenciais de cotas e configuração de chaveiro no Linux](docs/antigravity-limits.md). Desative a consulta de cotas com `TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA=1` |
| **OmO** | ✅ Automática | Leitor passivo (`~/.omo/agent/sessions/**/*.jsonl`, incluindo transcrições de subagentes). Mesmo formato de sessão do oh-my-pi, mas com raiz de instalação, namespace de cursores e rótulo de origem próprios para acompanhar ambos lado a lado. Tokens de raciocínio são informados como subconjunto da saída (convenção Codex) e nunca são cobrados duas vezes |
| **pi** (`@mariozechner/pi-coding-agent`) | ✅ Automática | Leitor passivo (`~/.pi/agent/sessions/**/*.jsonl`, inclui transcrições de forks de pi-subagents) + navegador de sessões (retomada via `pi --session <id>`) |
| **free-pi** (`npx free-pi-cli`) | ✅ Automática | Lê sessões em formato pi de `~/.free-pi/agent/sessions/<project>/*.jsonl` na origem separada `free-pi`. Lê contagens de tokens, IDs de modelos, datas e `cwd` da sessão para atribuição local a projetos. Entrada em cache é separada; `usage.reasoningTokens` faz parte da saída e nunca é somado duas vezes. Redefina com `TOKENTRACKER_FREE_PI_HOME` ou `TOKENTRACKER_FREE_PI_AGENT_DIR`. |
| **Dots** | ✅ Automática | Encaminhado pela divisão de provedores do pi (origem `pi-dots`, mesmo leitor passivo), sem hook separado; apenas Dots Studio por pi, não o uso do Dot pessoal do ChatGPT |
| **Prime Agent** | ✅ Automática | Leitor passivo apenas de metadados de uso (`~/.prime/agent/sessions/*.jsonl`; lê uso/modelo/provedor/data, nunca prompts ou respostas) |
| **Craft Agents** | ✅ Automática | Leitor passivo de sessões (`~/.craft-agent` + registros de sessões do espaço de trabalho) |
| **Reasonix** | ✅ Automática | Leitor passivo de telemetria (`~/.reasonix/**/*.jsonl.telemetry.json`) |
| **Muse Code** | ✅ Automática | Leitor passivo de sessões (`~/.local/share/muse/sessions/**/session.jsonl`; redefina com `TOKENTRACKER_MUSE_HOME`) |
| **Roo Code** (VS Code extension) | ✅ Automática | Leitor passivo de `ui_messages.json` (`rooveterinaryinc.roo-cline`) |
| **Zed Agent** | ✅ Automática | Leitor SQLite passivo (`threads.db`, todos os provedores — `zed.dev` hospedado e provedores próprios) |
| **Goose** (Block) | ✅ Automática | Leitor SQLite passivo (`sessions.db`, deltas acumulados) |
| **Droid** (Factory) | ✅ Automática | Leitor passivo de sessões (`~/.factory/sessions/**/settings.json`, deltas acumulados) |
| **Mimo Code** (mimocode) | ✅ Automática | Leitor SQLite passivo (`~/.local/share/mimocode/mimocode.db`, esquema de fork do OpenCode; contabiliza somente turnos nativos do mimo e exclui histórico espelhado de Claude/claude-mem) |
| **DuMate** (Baidu) | Automática | Leitor SQLite passivo do OpenCode (`%APPDATA%/qianfan-desktop-app/qianfan_desk_xdg/*/data/opencode/opencode.db`); origem independente `dumate` com deduplicação de cópias de reinstalação. Redefina com `TOKENTRACKER_DUMATE_HOME`. Veja [coleta do DuMate](docs/dumate.md) |
| **ZCode** (Z.ai) | ✅ Automática | Leitor SQLite passivo (`~/.zcode/cli/db/db.sqlite`, esquema de fork do OpenCode; conta somente turnos GLM de Z.ai/BigModel, exclui subagentes Claude/Codex/Gemini incluídos) |
| **Qoder** | ✅ Automática | Leitor SQLite passivo (`Qoder/SharedClientCache/cache/db/local.db`; lê `token_info` do assistente, separa entrada em cache e nunca lê textos de prompts ou respostas), além dos limites Plan Credits e Ultimate Free Calls da sessão local do Qoder. Os limites do Qoder Desktop 0.4.x recorrem ao final dos arquivos locais `main.log`/`renderer.log` para obter o resumo de uso da conta (veja [limites do Qoder Desktop](docs/qoder-desktop-limits.md)). Qoder CN (versão chinesa, `QoderCN/SharedClientCache/cache/db/local.db`) tem origem própria e cota de `qoder.com.cn`. |
| **LM Studio** | ✅ Automática | Leitor passivo recursivo de `~/.lmstudio/server-logs/**/*.log`; lê apenas IDs de respostas finais, modelos, datas e contadores escalares `usage` dos registros das APIs Chat Completions e Responses. IDs de respostas espelhadas são deduplicados; conteúdos de prompts e respostas nunca são retidos. Esses registros do servidor de desenvolvimento cobrem inferência local e LM Link sem custo marginal de API, não cobrança Bionic Secure Cloud. |
| **Unsloth Studio** | ✅ Automática | Leitor SQLite passivo de `$UNSLOTH_STUDIO_HOME/studio.db` (padrão `~/.unsloth/studio/studio.db`). Lê somente metadados escalares `contextUsage` e `api_usage_events` sem conteúdo; exclui prompts, respostas, anexos, assuntos da API, credenciais e métricas de treinamento. Rotas locais permanecem sem custo; rotas conhecidas de provedores pagos usam o modelo que respondeu de fato para estimar o custo de tokens. |
| **Ollama** | ⚙️ Opcional | Ollama não mantém histórico de tokens, então `tokentracker ollama-proxy enable` coloca um proxy transparente em `:11434` (Ollama passa a `127.0.0.1:11435` ou mantém `*:11434` quando exposto à rede; o proxy vincula os endereços loopback/LAN específicos). Endpoints nativos e compatíveis com OpenAI e Anthropic são contabilizados; apenas modelo e contagens de tokens são gravados em `ollama-usage.jsonl`, nunca prompts ou respostas. Custo zero. |
| **MLX-LM** | ✅ Automática | `init` adiciona um pequeno hook de importação Python (`.pth`) a cada ambiente com `mlx_lm` (ferramentas uv, pipx, Homebrew, `TOKENTRACKER_MLX_SITE_PACKAGES`). Envolve `load`, `stream_generate` e respostas do servidor para registrar apenas modelos e contagens de tokens (`mlx-usage.jsonl`). Custo zero; `uninstall` o remove. |
| **AnythingLLM Desktop** | ✅ Automática | Leitor SQLite passivo (`anythingllm-desktop/storage/anythingllm.db`; lê apenas métricas de tokens por mensagem, nunca prompts ou respostas) |
| **Devin CLI** (Cognition) | ✅ Automática | Leitor SQLite passivo (`$XDG_DATA_HOME/devin/cli/sessions.db`, padrão `~/.local/share/devin/cli/sessions.db`; lê métricas por solicitação deduplicadas por `request_id`, sem contar duas vezes cópias de replay, fork ou compactação; usa o modelo de geração registrado, nunca prompts, respostas ou `cogs_json`). Os modelos Devin (`swe-2`, `swe-2-high`, `compactor`) atualmente não têm preços; suas contagens são informadas, mas ficam fora das estimativas em dólar — um valor $0 não significa uso gratuito. Não se conhece diretório de dados nativo de Windows; a instalação WSL é lida via `\\wsl$`. |
| **Cline** (CLI v3 / desktop app) | ✅ Automática | Leitor passivo (`~/.cline/data/sessions/<id>/*.messages.json`). As `metrics` por turno são deltas de uso em que `inputTokens` já inclui leituras e escritas de cache e `outputTokens` inclui raciocínio; subtrai-se o prefixo em cache e o raciocínio nunca é cobrado duas vezes. Confia-se no `cost` por chamada do Cline quando informado. Modelos de gateway `cline-free/*` e `cline-pass/*` custam $0. A estrutura globalStorage da extensão VS Code não é lida. Sobrescritas de caminho: `TOKENTRACKER_CLINE_SESSIONS_DIR`, `TOKENTRACKER_CLINE_DATA_DIR`, `TOKENTRACKER_CLINE_HOME`, `CLINE_SESSION_DATA_DIR`, `CLINE_DATA_DIR` ou `CLINE_DIR` |
| **MiniMax Code** | ✅ Automática | Leitor passivo (`~/.minimax/v2/sessions/YYYY/MM/DD/<session>/messages.jsonl`). Deduplica por `message_id`, registra o modelo upstream de cada mensagem e ignora `usage.cost`, sempre zero, aplicando preços normais. Redefina o diretório com `TOKENTRACKER_MINIMAX_HOME` |
| **Command Code** | ✅ Automática | Leitor passivo de sessões (`~/.commandcode/projects/<cwd-slug>/<session-id>.jsonl`; ignora instantâneos `*.checkpoints.jsonl` e arquivos auxiliares `.prompts.`). Varre transcrições localmente e extrai metadados de uso selecionados, incluindo contagem de tokens e a estimativa `costUsd` exibida pela CLI. Token Tracker estima custos com sua tabela compartilhada de preços de modelos. Subtrai leituras e escritas de cache da entrada inclusiva para evitar dupla contagem. Token Tracker não persiste nem envia conteúdo de prompts, respostas ou código. Redefina o diretório com `TOKENTRACKER_COMMANDCODE_HOME` |
| **DeepAI Code** | ✅ Automática | Leitor passivo das sessões em formato pi incorporadas pelo DeepAI Code (`~/.deepai-code/userdata/deepai/pi/*/sessions/**/*.jsonl`). Usa o contrato de uso do pi (entrada em cache separada, `usage.reasoning` parte da saída e nunca somado duas vezes) com namespace isolado de cursores `deepai` (separado do estado de cursores `pi`). DeepAI cobra pelo plano e o aplicativo sempre informa `usage.cost.total = 0`, por isso ignora-se o bloco de custo e aplicam-se preços normais de modelos. Lê somente contadores de tokens, IDs de modelos e datas. Redefina a raiz com `TOKENTRACKER_DEEPAI_CODE_USERDATA` ou `TOKENTRACKER_DEEPAI_CODE_AGENT_DIR` |
| **Claude Science** | ✅ Automática | Leitor SQLite passivo (`~/.claude-science/operon-cli.db`; lê somente contadores de tokens da tabela `frames`, nunca prompts, artefatos ou conteúdo de pesquisas). Sem versão nativa do Windows; no Windows roda dentro do WSL e é lido de lá. |
| **DeepSeek Harness** | ✅ Automática | Leitor passivo de sessões (`~/.dsh/sessions/**/session[.vN].jsonl[.zstd]`; analisa cabeçalho da sessão e eventos do assistente, suporta descompressão zstd de vários quadros). Alimenta também o navegador de sessões com uma linha por sessão: sessões de subagentes são aninhadas sob a mãe, fork com semente é informado como ramificação e mensagens reproduzidas são atribuídas ao registro que as criou para que um fork nunca cobre os tokens da sessão mãe duas vezes no navegador |
| **TRAE (international)** | ✅ Automática | Metadados locais de uso SQLCipher de TRAE / TRAE SOLO com a chave compartilhada do aplicativo por padrão; sobrescrita opcional `TOKENTRACKER_TRAE_SQLCIPHER_KEY`. Sem chamadas à API do fornecedor. Veja [configuração e limitações](docs/trae.md). |
| **TRAE Work CN** | ✅ Automática | **Exige consentimento explícito: defina `TOKENTRACKER_TRAE_CN_USAGE=1`.** Ler o uso transmite a autorização de login armazenada localmente à API interna do TRAE, então nada é enviado até você ativar. Após ativar: durante sincronização elegível que não esteja em segundo plano, quando existir autenticação TRAE Work CN local, lê o uso de tokens de sessão do app macOS / Windows com login local; a API interna pode mudar |
| **Doubao** (豆包 desktop) | ✅ Apenas limites | Reutiliza o login local do aplicativo desktop Doubao: descriptografa o armazenamento de cookies do Chromium (`~/Library/Application Support/Doubao/**/Cookies`, desbloqueado pelo item `Doubao Safe Storage` no chaveiro — macOS solicita autorização uma vez) e chama os endpoints de cotas de assinatura do Doubao. Informa janelas de créditos de 5 horas / 7 dias / mês do plano. Doubao não oferece contabilidade por token, portanto não contribui com uso de tokens. Redefina com `DOUBAO_COOKIE` (cookie manual, tem precedência) ou `DOUBAO_HOME` (diretório de dados). Veja [limites do Doubao](docs/doubao-limits.md) |

> **Preciso instalar manualmente algum plugin ou hook?** Não. `tokentracker` (ou `tokentracker init`) cuida de tudo na primeira execução:
> - Ferramentas **baseadas em hooks** (Claude Code, Codex, AStudio, Gemini, Every Code, **CodeBuddy**, **WorkBuddy**, **Grok Build**) — escrevemos um hook SessionEnd ou entrada de notificação TOML na configuração da própria ferramenta.
> - Ferramentas **baseadas em plugins** (OpenCode, **OpenClaw**) — plugins vêm no pacote npm. O plugin de sessões do OpenClaw fica em `~/.tokentracker/tracker/openclaw-plugin/openclaw-session-sync/`; vinculamos e habilitamos pela CLI do OpenClaw, depois definimos `hooks.allowConversationAccess=true` para permitir o evento de término da sessão que dispara sincronização. Sem download ou arrastar e soltar.
> - **oh-my-pi** — varredura passiva de sessões é sempre a fonte de verdade para cobrança/tokens (`~/.omp/agent/sessions/**/*.jsonl`). Quando OMP é detectado, `tokentracker init` também grava uma extensão de notificação gerenciada em `~/.omp/agent/extensions/tokentracker-notify.ts` para que os turnos disparem sincronização quase em tempo real. O arquivo só é gerenciado se contiver o marcador TokenTracker: uma extensão do usuário com mesmo nome nunca é sobrescrita ou excluída. `tokentracker uninstall` remove a extensão enquanto ela continuar gerenciada.
> - **Estrutura de sessões do Free Pi** — Free Pi CLI 0.6.34 [armazena sessões principais por projeto](https://github.com/dennisonbertram/free-pi-cli/blob/d95d0cb7691b70f51163a05993214f3976d01a55/src/pi-launch.ts#L775-L779). Seus [subagentes embutidos rodam em memória](https://github.com/dennisonbertram/free-pi-cli/blob/d95d0cb7691b70f51163a05993214f3976d01a55/src/subagents.ts#L379-L391); ao contrário do leitor pi, free-pi não varre arquivos aninhados de subagentes.
> - **Sessões compartilhadas de Pi e Free Pi** — sincronização normal cede a um leitor pi, oh-my-pi ou OmO habilitado que possua o mesmo diretório de sessões. Sincronização de escopo automático (`sync --auto --from-notify --source=free-pi`, ou `--from-retry` em vez de `--from-notify`) pode transferir um diretório pi compartilhado ao free-pi. Uso existente mantém seu rótulo original de origem. Ambos os leitores compartilham o progresso verificado dos arquivos e deduplicam turnos copiados no histórico retido (até 10.000 IDs de mensagens recentes por leitor). IDs mais antigos ou copiados sem verificação podem voltar a ser contados. Instalações distintas permanecem independentes. `--source` sozinho não altera a propriedade, e um leitor oh-my-pi ou OmO habilitado mantém a propriedade mesmo fora do escopo.
> - **OmO** — somente varredura passiva de sessões (`~/.omo/agent/sessions/**/*.jsonl`, incluindo transcrições de subagentes aninhados). Nenhum plugin ou hook é instalado. Redefinições de caminho por prioridade: `TOKENTRACKER_OMO_AGENT_DIR`, depois `TOKENTRACKER_OMO_HOME` / `OMO_HOME` (acrescido de `/agent`). `PI_CONFIG_DIR` e `PI_CODING_AGENT_DIR` não são considerados: pertencem ao pi/omp.
> - **Cline** — somente varredura passiva de sessões (`~/.cline/data/sessions/<id>/*.messages.json`, Cline CLI v3 / aplicativo desktop; globalStorage da extensão VS Code é uma instalação distinta e antiga, que não é lida). Nenhum hook é instalado. `metrics` por turno são deltas de uso em que `inputTokens` já contém leitura e gravação de cache, então somente o restante não armazenado é cobrado. Redefinições por prioridade: `TOKENTRACKER_CLINE_SESSIONS_DIR`, `TOKENTRACKER_CLINE_DATA_DIR`, `TOKENTRACKER_CLINE_HOME`, depois `CLINE_SESSION_DATA_DIR`, `CLINE_DATA_DIR`, `CLINE_DIR` do próprio Cline.
> - **Leitores passivos** (Cursor, Kiro, Hermes, Kimi Code, Copilot, **Grok Build**, **OmO**, **pi**, **free-pi**, **Craft Agents**, **Reasonix**, **Muse Code**, **Kilo CLI**, **Kilo Code**, **Roo Code**, **Antigravity**, **Zed Agent**, **Goose**, **Droid**, **Mimo Code**, **DuMate**, **ZCode**, **Qoder**, **LM Studio**, **Unsloth Studio**, **OpenSquilla**, **AnythingLLM Desktop**, **Devin CLI**, **MiniMax Code**, **DeepAI Code**, **Claude Science**, **DeepSeek Harness**, **Cline**) — nada é instalado nessas ferramentas. Lemos apenas arquivos que elas já produzem (banco SQLite, JSONL, exportação OTEL, registros de sessões). O uso do Copilot App / CLI é lido por solicitação em `~/.copilot/session-store.db`; `data.db` fornece uma base histórica única na adoção e permanece somente para observação depois que o armazenamento se torna canônico, enquanto a extensão Chat e a CLI antiga seguem usando OTEL. TokenTracker coordena as origens para que solicitações sobrepostas sejam contadas uma vez. Uso misto App/CLI anterior à adoção é mantido como agregado `github-copilot-legacy`, sem atribuir um modelo presumido à solicitação.
> - **Estimativa do Grok Build** — a telemetria local atual expõe `totalTokens` acumulados em `updates.jsonl`, mas não uma divisão estável de prompt/saída/cache; `signals.json` continua disponível como alternativa com instantâneos `contextTokensUsed`. TokenTracker estima o custo do Grok até que detalhes de uso por chamada estejam disponíveis.
> - **Participações dos produtos Grok** — o cartão de limites Grok mostra o conjunto compartilhado semanal ou mensal como uma barra. O título segue a configuração de exibição Usado / Restante, como em todos os provedores. Expanda o cartão (clique na barra de menus do macOS) para ver a participação de cada produto (Grok Build, Chat, Voice, Imagine e qualquer outro que a API de cobrança informar). As porcentagens são parcelas da quantia usada, não cotas separadas; no modo Restante não somam o número do título. A própria barra empilhada aparece no modo Usado.
>
> Execute `tokentracker status` a qualquer momento para verificar o estado de cada integração. Se algo aparecer como `skipped`, a coluna `detail` explica o motivo (por exemplo, a CLI da ferramenta não está em `PATH`, ou a configuração não pode ser lida).
>
> Mais informações: [Integração e solução de problemas do OpenClaw](docs/openclaw-integration.md).

Sua ferramenta está faltando? [Abra uma issue](https://github.com/xiufengsun/TokenTracker/issues/new) — geralmente basta um arquivo de parser para adicionar provedores.

---

## 🆚 Por que TokenTracker? <a id="ccusage-alternative"></a>

> **Procura um aplicativo desktop com widgets e painel visual?** TokenTracker combina análise de registros locais de ferramentas de programação com IA, aplicativos nativos, widgets de desktop, acompanhamento de cotas de provedores e sincronização opcional na nuvem.

| Recurso | **[TokenTracker](https://github.com/xiufengsun/TokenTracker)** | **[ccusage](https://github.com/ccusage/ccusage)** | **[Tokscale](https://github.com/junhoyeo/tokscale)** |
|---|:---:|:---:|:---:|
| **Ferramentas de IA compatíveis** | **49** | Multiagente | Multiagente |
| **Interface principal** | Aplicativos desktop e painel web | CLI do terminal | TUI e CLI do terminal |
| **Análise local** | ✅ | ✅ | ✅ |
| **Aplicativos nativos de desktop** | ✅ macOS, Windows, Linux | ❌ | ❌ |
| **Widgets de desktop** | ✅ 4 widgets | ❌ | ❌ |
| **Acompanhamento de limites de taxa** | ✅ 19 provedores | Limitado (blocos Claude) | Vários provedores |
| **Análises no terminal** | CLI básica (`status`, `--json`) | Relatórios CLI avançados | TUI interativa e CLI |
| **Exportação JSON** | ✅ | ✅ | ✅ |
| **Ranking público** | Opcional (opt-in) | ❌ | Opcional (`submit`) |

---

## 🏗️ Como funciona

```mermaid
flowchart LR
    A["AI coding tools<br/>Claude Code · Codex · AStudio · Cursor · Gemini · Kiro<br/>OpenCode · OpenClaw · Every Code · Hermes · Copilot<br/>Kimi Code · CodeBuddy · WorkBuddy · Grok Build · Kilo CLI · Kilo Code<br/>Antigravity · oh-my-pi · OmO · pi · free-pi · Dots · Craft · Roo · Zed · Goose · Droid · Mimo · DuMate · ZCode · Qoder · AnythingLLM · Claude Science · DeepSeek Harness · TRAE · TRAE Work CN · LM Studio · Unsloth Studio · Devin CLI · Cline · MiniMax Code · Command Code · DeepAI Code"]
    A -->|hooks trigger| B[Token Tracker]
    B -->|parse logs<br/>30-min UTC buckets| C[(Local SQLite)]
    C --> D[Web Dashboard]
    C --> E[Menu Bar App]
    C --> F[Desktop Widgets]
    C -.->|opt-in| G[(Cloud Leaderboard)]
```

1. Ferramentas de IA em linha de comando geram registros durante o uso normal
2. Hooks leves detectam mudanças e disparam sincronização (Cursor usa API em vez de hooks)
3. Contagens de tokens são analisadas localmente — prompts, respostas e código nunca são salvos nem enviados
4. Agregação em intervalos UTC de 30 minutos
5. Painel, aplicativo na barra de menus e widgets leem o mesmo instantâneo local

---

Recursos locais permanecem gratuitos e de código aberto. [TokenTracker Cloud](https://www.tokentracker.cc/cloud) é o serviço opcional oficialmente hospedado de análise entre dispositivos; veja o [guia do Cloud](docs/cloud-guide.md) para planos, teste e regras de transição. Compras estão disponíveis pelo mesmo preço base mundial em USD para acesso recorrente e por prazo fixo: USD 4.99/mês ou USD 39.99/ano antes dos impostos no pagamento (valor final exibido pela Waffo). O software de auto-hospedagem é gratuito, com infraestrutura e manutenção a cargo do proprietário; a instalação completa está atualmente em [prévia técnica](docs/self-hosting.md).

## 🛡️ Privacidade

> 📄 **[Política de Privacidade completa](docs/PRIVACY.md)** — todas as requisições de rede que o aplicativo pode fazer, o que cada uma envia e como desativá-las.

TokenTracker processa seus dados de uso localmente. Nunca coleta ou envia prompts, código ou respostas dos modelos.

| Proteção | Descrição |
|---|---|
| **Sem coleta de código ou prompts** | TokenTracker analisa arquivos locais de registro em busca de contagens de tokens e carimbos de data/hora. Prompts, respostas, código e conteúdo de conversas nunca são salvos nem enviados. |
| **Prioridade ao local por padrão** | O acompanhamento de uso ocorre inteiramente no seu computador. Sem conta, login ou chaves de API. Sincronização na nuvem e ranking público são estritamente opt-in. |
| **Auditável** | Código aberto. Consulte [`src/lib/rollout.js`](src/lib/rollout.js) — somente números, datas e nomes de modelos são extraídos. |
| **Atividade de rede transparente** | Totalmente documentada na [Política de Privacidade](docs/PRIVACY.md). Requisições padrão limitam-se a consultas diretas de cotas dos provedores (usando credenciais já disponíveis no computador), contagem de estrelas GitHub, verificações de atualização, atualização de preços (`raw.githubusercontent.com`) e telemetria anônima (sinal diário + visualizações de página PostHog, além de relatórios opcionais de erros Sentry quando um DSN é configurado — tudo desativável com `TOKENTRACKER_NO_TELEMETRY=1` ou `DO_NOT_TRACK=1`). Telemetria nunca inclui tokens, modelos, prompts ou código. |

---

## 📦 Configuração

A maioria dos usuários nunca precisa disso — os padrões são sensatos. Para configurações avançadas:

| Variável | Descrição | Padrão |
|---|---|---|
| `TOKENTRACKER_DEBUG` | Ativa a saída de depuração (`1` para ativar) | — |
| `TOKENTRACKER_NO_TELEMETRY` | Desativa toda a telemetria anônima — sinal diário e análises do painel (`1` para desativar; o padrão `DO_NOT_TRACK` também é respeitado) | — |
| `TOKENTRACKER_HTTP_TIMEOUT_MS` | Tempo limite HTTP em milissegundos | `20000` |
| `TOKENTRACKER_DISABLE_GIT_ATTRIBUTION` | Ignora atribuição a commits Git (`1` para desativar). A atribuição executa `git log` no diretório de trabalho de cada sessão recente. Desativar mantém TokenTracker totalmente fora dos diretórios de projetos; a visão de resultados exibe apenas resultados registrados manualmente | — |
| `TOKENTRACKER_GIT_ATTRIBUTION_PROTECTED_DIRS` | Permite à atribuição Git acessar locais protegidos por TCC do macOS (`1` para permitir). Sessões em `~/Documents`, `~/Downloads`, `~/Desktop`, `~/Library`, nas pastas de mídia e em `/Volumes` são ignoradas por padrão, pois o macOS solicita acesso separado a cada uma. Ative somente se mantiver repositórios nesses locais e não se importar em conceder acesso | — |
| `TOKENTRACKER_WSL_MODE` | Comportamento de descoberta de instalações WSL no Windows (para agregar instalações nativas e WSL). `wsl-first` (prefere WSL), `native-first`, `wsl-only`, `native-only`, `both` (agrega ambas) | `wsl-first` |
| `CODEX_HOME` | Redefine diretório do Codex CLI | `~/.codex` |
| `TOKENTRACKER_ACODE_HOME` | Redefine diretório do AStudio | `~/.acode` |
| `GEMINI_HOME` | Redefine diretório do Gemini CLI | `~/.gemini` |
| `TOKENTRACKER_GROK_HOME` | Redefine diretório do Grok Build para integração Grok e gerenciador de habilidades | `~/.grok` |
| `GROK_HOME` | Redefinição antiga do diretório Grok Build, usada se `TOKENTRACKER_GROK_HOME` não estiver definido | `~/.grok` |
| `TOKENTRACKER_ANTIGRAVITY_HOME` | Força um único diretório de habilidades Antigravity (caso contrário detecta `~/.gemini/antigravity` + `~/.gemini/antigravity-ide` automaticamente) | automático |
| `TOKENTRACKER_T3_HOME` | Redefine o diretório de estado T3 Code usado para detectar perfis Antigravity (`agy`). Recorre ao `T3CODE_HOME` do próprio T3 Code | `~/.t3` ou `$T3CODE_HOME` |
| `TOKENTRACKER_LMSTUDIO_HOME` | Redefine o diretório de dados LM Studio usado pelo leitor passivo de registros do servidor | `~/.lmstudio` |
| `TOKENTRACKER_UNSLOTH_DB` | Redefine o arquivo de banco Unsloth Studio usado pelo leitor passivo de uso | `$UNSLOTH_STUDIO_HOME/studio.db` |
| `TOKENTRACKER_OPENSQUILLA_DB` | Redefine banco de sessões OpenSquilla usado pelo leitor passivo | Perfil Desktop ou CLI `state/sessions.db` |
| `TOKENTRACKER_DEVIN_DB` | Redefine o arquivo de banco Devin CLI usado pelo leitor passivo | `$XDG_DATA_HOME/devin/cli/sessions.db` |
| `TOKENTRACKER_MINIMAX_HOME` | Redefine diretório de dados MiniMax Code usado pelo leitor passivo | `~/.minimax` |
| `TOKENTRACKER_COMMANDCODE_HOME` | Redefine diretório de dados Command Code (`cmd`) usado pelo leitor passivo de sessões | `~/.commandcode` |
| `TOKENTRACKER_DEEPAI_CODE_USERDATA` | Redefine raiz de dados do usuário DeepAI Code usada pelo leitor passivo de sessões | `~/.deepai-code/userdata` |
| `TOKENTRACKER_DEEPAI_CODE_AGENT_DIR` | Redefine um diretório de agente pi embutido do DeepAI Code | automático |
| `TOKENTRACKER_FREE_PI_HOME` | Redefine raiz free-pi usada pelo leitor passivo de sessões | `~/.free-pi` |
| `TOKENTRACKER_FREE_PI_AGENT_DIR` | Redefine diretório de agente free-pi usado pelo leitor passivo de sessões (por padrão, o subdiretório `agent` de `TOKENTRACKER_FREE_PI_HOME`, se definido, ou da instalação detectada; por exemplo, `~/.free-pi/agent`. No Windows, a detecção pode selecionar uma instalação do WSL) | automático |

### Transferência de uso offline

No painel local, abra **Configurações → Aplicativo → Dados locais** (**Settings → App → Local data**). Exporte o uso em um computador, selecione o arquivo JSON em outro, revise a prévia e confirme a mesclagem. Computadores importados aparecem no seletor de dispositivos e no cartão de distribuição por dispositivo existentes no painel. Você pode remover uma origem importada pela mesma página de configurações.

Totais da prévia e contribuições por dispositivo seguem a métrica de exibição atual do painel; os contadores originais permanecem no instantâneo. Detalhamento de contexto está disponível com o dispositivo selecionado. Análises de projeto, sessão e resultados permanecem locais a este computador, com aviso de escopo quando fontes offline estiverem presentes.

Um instantâneo completo mais recente substitui o anterior daquele computador; importar o mesmo arquivo novamente não soma uso. Exportações contêm somente o histórico retido deste computador em nível de dispositivo, incluindo contagens de tokens, ferramentas, modelos, intervalos temporais e rótulo do dispositivo. Excluem origens importadas, credenciais, prompts, dados de projetos/sessões e uso de conta do Cursor/TRAE CN. Instantâneos importados permanecem locais e nunca entram na fila de envio à nuvem. Transfira arquivos apenas entre computadores com históricos independentes: sessões copiadas não podem ser deduplicadas do uso agregado. Filas sintéticas antigas `tokentracker-sync` requerem migração separada. Arquivos limitados a 5 MiB, com até 32 computadores importados.

### 🐧 Detecção automática do Subsistema Windows para Linux (WSL)

Se executar agentes de programação com IA dentro do WSL no Windows, TokenTracker pode detectar e agregar automaticamente métricas de instalações Windows nativas e WSL.

Configure esse comportamento pela variável de ambiente `TOKENTRACKER_WSL_MODE`:
* `both` (Recomendado): varre e agrega métricas de Windows nativo e WSL.
* `wsl-first` (Padrão): verifica primeiro WSL; se encontrar, usa suas métricas, caso contrário recorre ao Windows.
* `native-first`: verifica primeiro Windows nativo; se encontrar, usa suas métricas, caso contrário recorre ao WSL.
* `wsl-only`: varre somente o ambiente WSL.
* `native-only`: varre somente Windows nativo.

> [!NOTE]
> **Preferência (`-first`) x isolamento (`-only`):** modos de preferência priorizam sua escolha, mas recorrem ao outro ambiente se a ferramenta faltar. Modos de isolamento limitam rigorosamente a varredura ao único ambiente escolhido e ignoram totalmente o outro.

Provedores compatíveis com detecção e agregação automáticas de WSL:
* **Agregação de duas instalações (modo `both`):**
  * **Listas de arquivos e CLIs ativas:** Every Code, Kimi (legacy & Code), Gemini CLI, Antigravity, OpenCode (JSON), Codex CLI, AStudio, CodeBuddy, WorkBuddy, WorkBuddy AI, oh-my-pi (omp), pi, free-pi, DeepAI Code, GitHub Copilot (OTEL), Roo Code, Craft, Kilo Code, Droid, Cline.
  * **Bancos baseados em SQLite:** Hermes, Zed Agent, Goose, OpenCode (`opencode.db`), Kilo CLI, Mimo Code, DuMate, ZCode, Qoder, Claude Science (`operon-cli.db`), GitHub Copilot (App DB).
* **Detecção automática de WSL (somente preferência/isolamento, sem agregação dupla):**
  * Grok Build (seleciona dinamicamente nativo ou WSL conforme o modo, mas não agrega ambas no modo `both`).
  * Devin CLI (não se conhece diretório de dados nativo do Windows, então a descoberta automática só encontra instalação WSL; modo `native-only` não encontra nada e `both` nunca agrega cópia nativa). A redefinição `TOKENTRACKER_DEVIN_DB` continua apontando para um arquivo de banco explícito.

---

### Raízes extras de varredura (vários perfis, ambientes de agentes)

TokenTracker varre `~/.codex` e `~/.claude` (além de `CODEX_HOME` / `CLAUDE_CONFIG_DIR` quando definidos no processo de sincronização). Se suas sessões estão em outro local — segundo perfil ou ambiente de agente com diretório privado para Codex / Claude Code — liste essas raízes uma vez em `~/.tokentracker/tracker/config.json` e cada sincronização (por hook, atualização em segundo plano ou CLI) as percorrerá:

```json
{
  "scanRoots": {
    "codex": ["~/.local/share/my-agent/codex"],
    "claude": ["~/.local/share/my-agent/claude", "~/.claude-work"]
  }
}
```

Espera-se que cada raiz Codex contenha `sessions/` (e opcionalmente `archived_sessions/`), e cada raiz Claude um diretório `projects/`. Raízes são deduplicadas pelo caminho resolvido; um perfil cujo `projects/` seja link simbólico para outro perfil é lido uma vez. `tokentracker status` e `tokentracker doctor` listam raízes extras e apontam ausências.

#### Mantendo perfis separados

Por padrão cada raiz de um provedor soma a uma origem; assim dois perfis Claude aparecem como um único "claude". Para vê-los separadamente, ative `splitScanRoots`:

```json
{
  "scanRoots": { "claude": ["~/.claude-work", "~/.claude-personal"] },
  "splitScanRoots": true
}
```

Cada raiz adicional Claude é então registrada em sua própria origem — `claude@work`, `claude@personal` — nomeada pela pasta (`.claude-work` → `work`; duas raízes de mesmo nome tornam-se `work` e `work-2`), e o detalhamento por origem no painel apresenta uma linha para cada. `~/.claude` permanece apenas `claude`. Use `{ "claude": true }` para indicar explicitamente os provedores.

Quando houver uso em duas ou mais dessas origens, o painel mostra um seletor de **Perfil** junto às abas Dia / Semana / Mês. Ao escolher um perfil, total, cartões de 7 e 30 dias, detalhamento diário, tendência e mapa de calor mostram somente esse perfil. "Todos os perfis" mostra tudo, sendo a visualização aberta em cada visita. Os cartões de detalhamento de modelos continuam listando todos os perfis para comparação. O seletor fica oculto se a divisão não estiver ativa e na visão de conta (nuvem).

- Fica desativado até você configurá-lo; somente Claude oferece suporte até agora e raízes Codex continuam alimentando `codex`.
- Aplica-se ao uso registrado daqui em diante. Histórico já contado continua em `claude`.
- Nomes vêm da pasta, limitados a 64 caracteres. Raízes com mesmo nome de pasta são numeradas por ordem de caminho (`work`, `work-2`). Na primeira atribuição de nome a uma raiz, ele é guardado em `~/.tokentracker/tracker/profile-sources.json` e nunca muda, independentemente da ordem ou conjunto das raízes nas sincronizações seguintes; o nome permanece reservado mesmo se a raiz for removida. Exclua esse arquivo só se desejar atribuir nomes do zero (uso já registrado mantém a origem anterior).
- Perfis separados ficam no computador: suas linhas **não são enviadas** ao TokenTracker Cloud, então o nome da pasta do perfil nunca sai dele. O uso de um perfil separado não conta nos totais Cloud nem no ranking.

## 🛠️ Desenvolvimento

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

### Compilando o aplicativo macOS

```bash
cd TokenTrackerBar
npm run dashboard:build              # Build the dashboard bundle
./scripts/bundle-node.sh             # Bundle Node.js + tokentracker source
xcodegen generate                    # Generate the Xcode project
ruby scripts/patch-pbxproj-icon.rb   # Patch in the Icon Composer asset
xcodebuild -scheme TokenTrackerBar -configuration Release clean build
./scripts/create-dmg.sh              # Package the .app into a DMG
```

Requer **Xcode 16+** e [XcodeGen](https://github.com/yonaskolb/XcodeGen).

---

## 🔧 Solução de problemas

- **Antivírus colocou `tracker.js` em quarentena no Windows** — veja [Falsos positivos de antivírus](docs/antivirus-false-positives.md) (suspeita de falso positivo PDM do Kaspersky; ainda requer análise do fornecedor).

**Os totais ZCode diminuíram após v0.96.0?** Esta versão corrige dupla contagem histórica de cache/raciocínio, inclusive em meses já enviados. Veja a [correção do histórico ZCode](docs/zcode-history-correction.md) para a mudança contábil e detalhes de backup local.

### CLI

<details>
<summary><b>Erro "engines.node" ou versão incompatível</b></summary>

<br/>

TokenTracker exige **Node 20+**. Verifique a versão:

```bash
node --version
```

Se for inferior, atualize via [nvm](https://github.com/nvm-sh/nvm), [fnm](https://github.com/Schniz/fnm) ou seu gerenciador de pacotes (`brew upgrade node`, `apt install nodejs`).

</details>

<details>
<summary><b>Porta 7680 já está em uso</b></summary>

<br/>

O servidor do painel escolhe automaticamente a próxima porta livre (`7681`, `7682`, ...) quando `7680` está ocupada. A porta real é registrada na inicialização. Para forçar uma porta específica:

```bash
PORT=7700 tokentracker serve
```

Para descobrir o que ocupa `7680`:

```bash
lsof -i :7680
```

**Nota sobre WSL2**: em hosts Windows o serviço Delivery Optimization (`DoSvc`) escuta em `7680`, e sob rede NAT o conflito é invisível dentro do WSL — o servidor inicia normalmente, mas o navegador Windows acessa `DoSvc`. Por isso TokenTracker usa `7681` por padrão ao executar no WSL (registrado ao iniciar).

</details>

<details>
<summary><b>Um provedor não está sendo detectado</b></summary>

<br/>

Verifique o estado da integração:

```bash
tokentracker status
```

Em seguida, execute o diagnóstico para uma verificação mais profunda:

```bash
tokentracker doctor
```

Se um provedor aparece como não configurado embora seja usado, tente `tokentracker activate-if-needed` para repetir a detecção de hooks. Se ainda estiver ausente, [abra uma issue](https://github.com/xiufengsun/TokenTracker/issues/new) anexando a saída do `doctor`.

</details>

<details>
<summary><b>Como desinstalar hooks e remover toda a configuração</b></summary>

<br/>

```bash
tokentracker uninstall
```

Remove todos os hooks instalados pelo TokenTracker em todas as ferramentas de IA detectadas, além de configuração e dados locais. É seguro executar novamente.

</details>

<details>
<summary><b>A página de limites exibe "fetch failed" atrás de proxy de inspeção TLS</b></summary>

<br/>

No aplicativo macOS, o ambiente Node integrado não usa o armazenamento de confiança do Chaveiro a menos que você ative **Use System Certificates** no menu TokenTracker (desativado por padrão). Encerre e abra novamente TokenTracker para efetivar. Verificações de certificado e nome de host continuam habilitadas. Um proxy de inspeção confiável pode então ler credenciais e respostas do provedor do tráfego que interceptar.

A CLI independente e o `tokentracker` alternativo instalado no sistema não são alterados por essa opção. Em Node 22.19–22.x ou Node 24.6 e posterior (incluindo 22.22.2 integrado no aplicativo ao iniciar a CLI por conta própria):

```bash
NODE_USE_SYSTEM_CA=1 tokentracker serve
```

Em outros ambientes Node 20+ compatíveis (incluindo Node 23 e Node 24.0–24.5), aponte para uma raiz PEM aprovada:

```bash
NODE_EXTRA_CA_CERTS=/path/to/approved-root.pem tokentracker serve
```

Reinicie um servidor externo já em execução depois de definir uma dessas variáveis. Não desative a verificação TLS (`NODE_TLS_REJECT_UNAUTHORIZED=0`).

</details>

### Aplicativo macOS

<details>
<summary><b>"TokenTrackerBar can't be opened" — desenvolvedor não identificado</b></summary>

<br/>

TokenTrackerBar é **assinado de forma ad hoc** (não notarizado com Apple Developer ID, que requer uma conta paga de desenvolvedor). Gatekeeper bloqueia o primeiro lançamento.

1. Abra **Ajustes do Sistema → Privacidade e Segurança**
2. Role até **Segurança** — verá *"TokenTrackerBar was blocked to protect your Mac."*
3. Clique em **Abrir Mesmo Assim**
4. Confirme com **Abrir** na caixa de diálogo seguinte (será necessário autenticar-se)

Você só precisa fazer isso uma vez. Alternativa em macOS antigos: clique com o botão direito no aplicativo no Finder → **Abrir** → **Abrir** na confirmação.

</details>

<details>
<summary><b>"TokenTrackerBar is damaged and can't be opened"</b></summary>

<br/>

É a reação do Gatekeeper ao atributo `com.apple.quarantine` aplicado pelo macOS a cada arquivo baixado, não um problema real. Remova-o uma vez com:

```bash
xattr -cr /Applications/TokenTracker.app
```

Depois o aplicativo abre normalmente.

</details>

<details>
<summary><b>"TokenTrackerBar wants to access data from other apps"</b></summary>

<br/>

Isso é necessário para as integrações **Cursor** e **Kiro**. Elas armazenam tokens de autenticação / dados de uso em seus próprios diretórios `~/Library/Application Support/`, que o macOS protege com a permissão de gerenciamento de aplicativos.

- ✅ Clique em **Permitir** se usa Cursor ou Kiro
- ❌ Clique em **Não Permitir** se não usa — esses provedores serão ignorados silenciosamente, todo o restante funciona

Depois de concedida, a permissão é lembrada. Versões com assinatura ad hoc voltam a pedir após cada atualização, pois cada compilação tem nova identidade de assinatura.

</details>

<details>
<summary><b>A página de limites exibe "fetch failed" em rede corporativa</b></summary>

<br/>

Se `curl` funciona, mas a página de limites do aplicativo macOS falha com `fetch failed` ou `SELF_SIGNED_CERT_IN_CHAIN`, provavelmente a raiz de inspeção TLS corporativa é confiável no Chaveiro, mas o Node integrado usa seu próprio armazenamento de certificados.

1. Abra o menu TokenTracker e ative **Use System Certificates** (desativado por padrão).
2. Leia a confirmação: verificações de certificado e nome de host continuam ativas, mas um proxy de inspeção confiável pode ler credenciais e respostas do provedor no tráfego que intercepta.
3. Confirme, encerre e abra novamente TokenTracker.

Instruções da CLI independente estão em [CLI](#cli) desta seção (`NODE_USE_SYSTEM_CA=1` ou `NODE_EXTRA_CA_CERTS`).

</details>

---

## 🪪 Emblemas para README

Exiba seu uso de tokens no perfil GitHub ou README do projeto.

Para obter `YOUR_USER_ID`:
1. Execute `tokentracker`, abra o painel e entre no ranking.
2. Vá a **Configurações → Conta** (**Settings → Account**).
3. Use o **ID do usuário** (**User ID**) exibido. Em computadores sem interface gráfica, `tokentracker device-login` também grava o mesmo `user_id` em `~/.tokentracker/tracker/config.json`.

Depois, adicione um destes:

```markdown
[![tokens](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=tokens)](https://github.com/xiufengsun/TokenTracker)
[![cost](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=cost)](https://github.com/xiufengsun/TokenTracker)
[![rank](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=rank)](https://github.com/xiufengsun/TokenTracker)
```

> O destino do link é, por padrão, o repositório TokenTracker para que cada clique ajude outros desenvolvedores a descobrir a ferramenta. Troque pelo seu perfil no ranking, site pessoal ou `https://www.tokentracker.cc` se preferir direcionar cliques para outro lugar.

Renderiza emblemas compatíveis com shields.io usando seus totais atuais (cache de 60s):

| Parâmetro | Valores | Padrão |
|---|---|---|
| `metric` | `tokens` / `cost` / `rank` | `tokens` |
| `period` | `week` / `month` / `total` | `total` |
| `style` | `flat` / `flat-square` | `flat` |
| `label` | qualquer texto curto | nome da métrica |
| `color` | hexadecimal, por exemplo `ff6b35` | verde da marca |

> **Privacidade**: emblemas só são resolvidos para perfis com compartilhamento no ranking **ativado** (`Settings → Account → Public profile`). Perfis privados exibem um marcador "private".

---

## ⭐ Histórico de estrelas

<a href="https://www.star-history.com/?repos=xiufengsun%2FTokenTracker&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&theme=dark&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
    <img alt="Gráfico de histórico de estrelas" src="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
  </picture>
</a>

---

## 🤝 Contribuições e suporte

- **Erros / solicitações de recursos**: [abra uma issue](https://github.com/xiufengsun/TokenTracker/issues/new)
- **Segurança**: veja [SECURITY.md](SECURITY.md) — não abra issues públicas para relatórios de segurança
- **Pull requests**: veja [CONTRIBUTING.md](CONTRIBUTING.md) para configuração, testes e inclusão de uma nova integração de ferramenta de IA
- **Perguntas / demonstrações**: [GitHub Discussions](https://github.com/xiufengsun/TokenTracker/discussions)

## 🙏 Créditos

O motor de transformação do companheiro `bot` é [bloub](https://github.com/jeremy-prt/bloub), de Jérémy Perret (MIT).

O design do personagem Clawd pertence à Anthropic. Este é um projeto comunitário sem afiliação oficial com a Anthropic.

## 🔗 Links amigos

- [LINUX DO](https://linux.do) — uma comunidade de desenvolvedores de que gostamos

## Licença

[MIT](LICENSE)

---

<div align="center">

**Token Tracker** — Quantifique sua produção com IA.

<a href="https://www.tokentracker.cc">tokentracker.cc</a>  ·  <a href="https://www.npmjs.com/package/tokentracker-cli">npm</a>  ·  <a href="https://github.com/xiufengsun/TokenTracker">GitHub</a>

</div>
