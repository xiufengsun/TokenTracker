 <div align="center">

# Token Tracker

[English](./README.md) · [简体中文](./README.zh-CN.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Türkçe](./README.tr.md) · [Français](./README.fr.md) · **Español**

### Registra cada token de IA y da vida a tus estadísticas

Un panel preciso de uso y costes, con prioridad al almacenamiento local, para **49 herramientas de programación con IA**, además de una mascota de escritorio, **4 widgets nativos** y **15 series de logros**. Sin cuenta en la nube, claves de API ni configuración.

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

<strong>📊 Mira el panel de tokens en acción</strong>

<br/><br/>

<video src="https://github.com/user-attachments/assets/3275979d-bbed-4639-83e2-8b7d83bed6af" controls muted playsinline poster="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/dashboard-light.png" width="820"></video>

<br/><br/>

<table>
<tr>
<td width="58%"><img src="docs/screenshots/pet.png" alt="Mascota de escritorio de TokenTracker basada en la actividad real de programación con IA" /></td>
<td width="42%"><img src="docs/screenshots/widgets-overview.png" alt="Widgets de escritorio de TokenTracker para uso, mapa de calor, modelos y límites" /></td>
</tr>
<tr>
<td><strong>🐾 Un compañero de escritorio con vida</strong><br/>Programa, celebra tus rachas, sigue el cursor y descansa cuando tú lo haces.</td>
<td><strong>🧩 Cuatro widgets nativos</strong><br/>Consulta de un vistazo el uso, el mapa de actividad, los principales modelos y los límites.</td>
</tr>
</table>

<p>
  <img src="dashboard/public/achievements/token-titan.png" alt="Logro Titán de tokens" width="64" />
  <img src="dashboard/public/achievements/streak.png" alt="Logro Racha" width="64" />
  <img src="dashboard/public/achievements/multitool.png" alt="Logro Múltiples herramientas" width="64" />
  <img src="dashboard/public/achievements/night-owl.png" alt="Logro Noctámbulo" width="64" />
  <img src="dashboard/public/achievements/project-devotion.png" alt="Logro Dedicación al proyecto" width="64" />
</p>

<strong>🏆 Desbloquea logros según tu forma real de programar.</strong>

<br/><br/>

<strong>🎬 Conoce TokenTracker</strong>

<br/><br/>

<video src="https://github.com/user-attachments/assets/efb89086-b7d7-4cb6-ae3c-3a6cb50188d2" controls muted playsinline poster="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/intro-film-poster.png" width="820">
  <img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/intro-film-poster.png" alt="Vídeo de presentación de TokenTracker" width="820" />
</video>

<br/><br/>

⭐ **Si TokenTracker te ahorra tiempo, dale [una estrella en GitHub](https://github.com/xiufengsun/TokenTracker); así otros desarrolladores podrán encontrarlo.**

<br/>

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/M4M11XSNWD)

</div>

---

Este proyecto se prueba con BrowserStack.

---

## ⚡ Inicio rápido

> **Requisitos**: Node.js **20+** (la CLI funciona en macOS / Linux / Windows; la aplicación de escritorio nativa está disponible para macOS (barra de menús), Windows (bandeja del sistema) y Linux (AppImage, bandeja). La lectura de tokens de Cursor usa la CLI `sqlite3` del sistema si está disponible y recurre a `node:sqlite` en las versiones compatibles de Node).

```bash
npx tokentracker-cli
```

Eso es todo. La primera ejecución instala los hooks, sincroniza tus datos y abre el panel en `http://localhost:7680`.

**Lo que obtienes en 30 segundos:**
- 📊 Un panel local en `localhost:7680` con tendencias de uso, desglose por modelo y análisis de costes
- 🔌 Detección automática de hooks de todas las herramientas de IA compatibles que tengas instaladas
- 🏠 Prioridad local: analiza los registros de tu equipo; no necesita cuenta ni claves de API
- 🧩 *Opcional:* una pestaña de habilidades para explorar más de 250 habilidades públicas y sincronizarlas entre Claude · Codex · Grok · Antigravity · Gemini · OpenCode · Hermes

> **¿Prefieres una aplicación de escritorio nativa?**
> - **macOS** — [Descarga `TokenTrackerBar.dmg`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTrackerBar.dmg) → arrástralo a Aplicaciones. Icono de estado en la barra de menús, widgets de escritorio y panel en WKWebView.
> - **Windows** — [Descarga `TokenTracker-Setup.exe`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTracker-Setup.exe) → ejecuta el instalador por usuario (no requiere administrador). Aplicación en la bandeja del sistema con panel en WebView2. También hay un ZIP portátil en la [página de versiones](https://github.com/xiufengsun/TokenTracker/releases/latest).
> - **Linux** — [Descarga `TokenTracker-linux-x86_64.AppImage`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTracker-linux-x86_64.AppImage) → ejecuta `chmod +x` y ábrelo. Aplicación de bandeja con panel en una ventana WebKitGTK. Incluye su propio GTK/WebKit, por lo que requiere una glibc reciente de tu distribución y FUSE para ejecutar el AppImage directamente (consulta las instrucciones de instalación y extracción en [TokenTrackerLinux/README.md](./TokenTrackerLinux/README.md)); en GNOME el icono de bandeja necesita la [extensión AppIndicator](https://extensions.gnome.org/extension/615/appindicator-support/). Los paquetes `.deb` y `.rpm` también están en la [página de versiones](https://github.com/xiufengsun/TokenTracker/releases/latest): en lugar de incluir las bibliotecas, enlazan con `webkit2gtk-4.1`, `gtk3` y appindicator de la distribución, de modo que el `.deb` no se instala en Debian 12 (usa el AppImage allí).

Instala globalmente para usar comandos más cortos:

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

¿Prefieres `brew`? Instala directamente, sin pasos adicionales para añadir el tap:

```bash
# macOS menu bar app (DMG)
brew install --cask xiufengsun/tokentracker/tokentracker

# CLI only
brew install xiufengsun/tokentracker/tokentracker
```

Actualiza con `brew upgrade --cask xiufengsun/tokentracker/tokentracker`. El tap se actualiza automáticamente en el plazo de una hora tras cada nueva versión.

### 🐧 Linux (AppImage, `.deb`, `.rpm`)

Cada versión incluye los tres formatos. Un único archivo autónomo, sin gestor de paquetes:

```bash
chmod +x TokenTracker-linux-x86_64.AppImage
./TokenTracker-linux-x86_64.AppImage
```

O bien instala con tu gestor de paquetes:

```bash
sudo apt install ./TokenTracker-linux-x86_64.deb    # Debian / Ubuntu
sudo dnf install ./TokenTracker-linux-x86_64.rpm    # Fedora / RHEL
```

> **Debian 12:** el `.deb` depende de `libappindicator3-1`, que bookworm eliminó a favor de `libayatana-appindicator3-1`, por lo que `apt` lo rechaza. Usa el AppImage.

Los tres incluyen su propio entorno Node y el panel. El AppImage incluye además GTK3, WebKitGTK y appindicator, por lo que ocupa ~120 MB y no instala archivos; el `.deb` y el `.rpm` enlazan con `webkit2gtk-4.1`, `gtk3` y appindicator de la distribución y ocupan ~55 MB. Probado en Arch + KDE Plasma; en GNOME el icono de bandeja necesita la [extensión AppIndicator](https://extensions.gnome.org/extension/615/appindicator-support/) y al pulsarlo se abre el menú en vez de la ventana (una limitación de libayatana-appindicator).

En `TokenTrackerLinux/packaging/arch/tokentracker-linux` hay un `PKGBUILD` de Arch para instalar localmente mediante pacman; consulta [`TokenTrackerLinux/README.md`](TokenTrackerLinux/README.md). No está publicado en AUR.

---


## ✨ Características

- 🔌 **49 herramientas de IA listas para usar** — Claude Code, Codex CLI, AStudio, Cursor, Gemini CLI, Antigravity, Kiro, OpenCode, OpenSquilla, OpenClaw, Every Code, Hermes Agent, GitHub Copilot, Kimi Code, CodeBuddy, WorkBuddy, WorkBuddy AI, Grok Build, oh-my-pi, OmO, pi, free-pi, Dots, Prime Agent, Craft Agents, Reasonix, Muse Code, Kilo CLI, Kilo Code, Roo Code, Zed Agent, Goose, Droid, Mimo Code, DuMate, ZCode, Qoder, AnythingLLM Desktop, Claude Science, DeepSeek Harness, TRAE Work CN, LM Studio, Unsloth Studio, Devin CLI, Cline, MiniMax Code, Command Code, DeepAI Code, TRAE
- 🏠 **Prioridad local**: se ejecuta en tu equipo y analiza los registros localmente sin necesitar una cuenta ni claves de API.
- 🚀 **Sin configuración**: los hooks se instalan automáticamente en la primera ejecución. De cero al panel en 30 segundos.
- 📊 **Panel visual**: tendencias de uso, desglose de costes por modelo, mapa de actividad al estilo de GitHub y atribución a proyectos
- 🖥️ **Aplicación de escritorio nativa**: barra de menús de macOS (+ widgets) y bandeja del sistema de Windows, ambas con servidor integrado y panel en una vista web nativa
- 🐾 **Mascota de escritorio**: un compañero pixelado impulsado por la actividad real de programación: trabaja cuando tú trabajas, celebra las rachas y duerme cuando descansas
- 🎨 **4 widgets de escritorio**: fija Uso / Mapa de actividad / Principales modelos / Límites de uso en tu escritorio
- 🏆 **15 series de logros**: convierte el uso diario, las rachas, herramientas, modelos e hitos en insignias coleccionables para compartir
- 📈 **Límites de uso en tiempo real**: ventanas de cuota de Claude / Codex / Cursor / Gemini / Kimi / Kiro / Grok / Copilot / ZCode / OpenCode Go / Qoder / Qoder CN / Command Code / OpenKodo / Ark Coding Plan / Ark Agent Plan / Devin / Muse Code / Doubao, con caché del último valor válido si la aplicación local del proveedor está cerrada temporalmente
- **Pasarelas de crédito personalizadas**: en el panel local, abre **Configuración → Uso y límites → Servicio de crédito personalizado** (**Settings → Usage & Limits → Custom credit service**) para conectar una pasarela compatible con la API de uso por modelo. El panel y Dynamic Island de macOS muestran el uso de créditos diario, semanal y mensual. Despliega la tarjeta del panel para ver hasta 31 días de créditos facturados o estimados.
- 🟢 **Página de estado de servicios**: estado operativo e incidencias en directo de 8 páginas oficiales de proveedores
- 💰 **Motor de costes**: más de 2,200 modelos con precios de [LiteLLM](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json) (actualización diaria automática) y ajustes específicos para herramientas de nicho (Kiro, Cursor Composer, Kimi, CodeBuddy hy3); caché en disco de 24 h y una instantánea sin conexión incluida permiten obtener valores precisos en USD sin internet. Los modelos sin precios publicados por el proveedor (p. ej., Tencent hy3-preview) registran tokens, pero muestran un coste de $0 hasta que el proveedor publique una tarifa.
- 🌐 **Clasificación opcional**: compárate con desarrolladores de todo el mundo; arrastra las columnas para ordenarlas según los proveedores que te interesan (participación voluntaria, requiere iniciar sesión)
- 🔄 **Vista de cuenta multidispositivo**: la sincronización en la nube opcional reúne el uso de todos tus equipos (portátil, escritorio, servidor) en una vista. Desactivada de forma predeterminada; el seguimiento local sigue siendo independiente.
- 🧩 **Pestaña de habilidades opcional**: explora más de 250 habilidades públicas de `anthropics/skills`, `ComposioHQ/awesome-claude-skills`, `skills.sh` y cualquier repositorio de GitHub que añadas; sincronízalas entre Claude / Codex / Grok / Antigravity / Gemini / OpenCode / Hermes con destinos identificados y deshacer en un clic
- 🔒 **Privacidad ante todo**: solo métricas de uso locales (recuentos de tokens, marcas de tiempo y nombres de modelos). Las instrucciones, las respuestas y el código nunca salen de tu equipo.

---

## 🖼️ Galería

<table>
<tr>
<td width="50%">

**Panel**: tendencias de uso, desglose por modelo y análisis de costes

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/dashboard-light.png" alt="Panel" />

</td>
<td width="50%">

**Widgets de escritorio**: fija las estadísticas de uso en tu escritorio

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/widgets-overview.png" alt="Widgets de escritorio" />

</td>
</tr>
<tr>
<td width="50%">

**Aplicación de barra de menús**: compañero Clawd animado y paneles nativos

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/menubar.gif" alt="Aplicación de barra de menús" />

</td>
<td width="50%">

**Clasificación global**: compárate con desarrolladores de todo el mundo

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/leaderboard.png" alt="Clasificación" />

</td>
</tr>
<tr>
<td colspan="2">

**Gestor de habilidades**: explora más de 250 habilidades públicas de GitHub y `skills.sh`, instálalas una vez y sincronízalas con Claude / Codex / AStudio / Grok / Antigravity / Gemini / OpenCode / Hermes. Interruptores por destino, deshacer en un clic y sin copiar archivos manualmente.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/skills.png" alt="Gestor de habilidades" />

</td>
</tr>
<tr>
<td colspan="2">

**Mascota de escritorio**: un compañero pixelado que flota en tu escritorio y reacciona al consumo real de tokens; programa cuando tú programas, celebra rachas y duerme cuando descansas. Importa mascotas de la comunidad de [codex-pets.net](https://codex-pets.net) con un enlace o un archivo `.codex-pet.zip`; las mascotas V2 incluso giran la cabeza para seguir el cursor en 16 direcciones. macOS, Windows y web.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/pet.png" alt="Mascota de escritorio" />

</td>
</tr>
<tr>
<td colspan="2">

**Logros**: 15 series convierten hitos de uso, rachas, herramientas y modelos en insignias coleccionables con el progreso visible antes de cada desbloqueo.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/achievements.png" alt="Logros de TokenTracker" />

</td>
</tr>
</table>

---

## 🔌 Herramientas de IA compatibles

| Herramienta | Detección | Método |
|---|---|---|
| **Claude Code** | ✅ Automática | Hook SessionEnd en `settings.json` |
| **Codex CLI** | ✅ Automática | Hook de notificación TOML en `config.toml` |
| **AStudio** | ✅ Automática | Hook de notificación TOML en `config.toml` |
| **Cursor** | ✅ Automática | API + token de autenticación SQLite |
| **Kiro** | ✅ Automática | Híbrido SQLite + JSONL |
| **Gemini CLI** | ✅ Automática | Hook SessionEnd |
| **OpenCode** | ✅ Automática | Sistema de plugins + SQLite |
| **OpenSquilla** | ✅ Automática | Lectura pasiva de SQLite del uso finalizado desde Desktop (`%APPDATA%\@opensquilla\desktop-electron\opensquilla\state\sessions.db`) o CLI (`~/.opensquilla/state/sessions.db`); solo lee marcas de tiempo, IDs de modelos y contadores de tokens. Cambia la ruta con `TOKENTRACKER_OPENSQUILLA_DB` |
| **OpenClaw** | ✅ Automática | Plugin de sesión |
| **Every Code** | ✅ Automática | Hook de notificación TOML |
| **Hermes Agent** | ✅ Automática | Tabla SQLite de sesiones (`~/.hermes/state.db`) |
| **GitHub Copilot App / CLI** | ✅ Automática | Uso SQLite unificado por solicitud (`~/.copilot/session-store.db`); base histórica de la BD de la aplicación |
| **GitHub Copilot Chat extension / legacy CLI** | ✅ Automática | Exportador de archivos OpenTelemetry (`COPILOT_OTEL_FILE_EXPORTER_PATH`) |
| **Kimi Code** | ✅ Automática | Lectura pasiva de `wire.jsonl` (`~/.kimi/sessions/**/wire.jsonl`) |
| **oh-my-pi (Pi Coding Agent)** | ✅ Automática | Lectura pasiva (`~/.omp/agent/sessions/**/*.jsonl`) + extensión de notificación gestionada, escrita por `tokentracker init` en `~/.omp/agent/extensions/tokentracker-notify.ts` para sincronizar casi en tiempo real (no se instala si existe un archivo no gestionado del mismo nombre; `tokentracker uninstall` lo elimina mientras siga siendo gestionado) |
| **CodeBuddy** (Tencent) | ✅ Automática | Hook SessionEnd en `~/.codebuddy/settings.json` (fork de Claude Code) |
| **WorkBuddy** (Tencent) | ✅ Automática | Hook SessionEnd en `~/.workbuddy/settings.json` (fork de Claude Code) + exploración pasiva de `projects/**/*.jsonl` |
| **WorkBuddy AI** | ✅ Automática | Versión internacional: hooks y uso pasivo en `~/.workbuddy-ai`; cambia la ruta con `WORKBUDDY_AI_HOME` |
| **Grok Build** (xAI) | ✅ Automática | Hook SessionEnd + exploración pasiva de `updates.jsonl` / `signals.json` (`~/.grok/sessions/**/`) |
| **Kilo CLI** (kilo.ai) | ✅ Automática | Lectura pasiva de SQLite (`~/.local/share/kilo/kilo.db`, esquema del fork de OpenCode) |
| **Kilo Code** (VS Code extension) | ✅ Automática | Lectura pasiva de `ui_messages.json` (globalStorage de Cursor/Code/CodeBuddy/Windsurf) |
| **Antigravity** | ✅ Automática | Lectura pasiva de SQLite y transcripciones (`~/.gemini/{antigravity,antigravity-ide,antigravity-insiders,antigravity-cli}/{conversations,brain}`), también sesiones CLI solo en BD y perfiles T3 Code en `~/.t3/userdata/providers/antigravity/*/antigravity-acp/` y [sesiones agy de Orca](docs/antigravity-limits.md#local-transcript-discovery). [Explorador de sesiones y reanudación CLI](docs/antigravity-sessions.md); consulta [credenciales de cuota y configuración del llavero en Linux](docs/antigravity-limits.md). Desactiva la consulta de cuotas con `TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA=1` |
| **OmO** | ✅ Automática | Lectura pasiva (`~/.omo/agent/sessions/**/*.jsonl`, incluidas transcripciones de subagentes). Mismo formato de sesión que oh-my-pi pero con raíz de instalación, espacio de cursores y etiqueta de origen independientes, para poder seguir ambos a la vez. Los tokens de razonamiento son un subconjunto de la salida (convención de Codex) y nunca se cobran dos veces |
| **pi** (`@mariozechner/pi-coding-agent`) | ✅ Automática | Lectura pasiva (`~/.pi/agent/sessions/**/*.jsonl`, incluye transcripciones de forks de pi-subagents) + explorador de sesiones (reanudar con `pi --session <id>`) |
| **free-pi** (`npx free-pi-cli`) | ✅ Automática | Lee `~/.free-pi/agent/sessions/<project>/*.jsonl` en formato pi bajo el origen independiente `free-pi`. Lee contadores de tokens, IDs de modelos, marcas de tiempo y `cwd` de sesión para atribuir localmente los proyectos. La entrada en caché se separa; `usage.reasoningTokens` es parte de la salida y nunca se suma dos veces. Cambia la ruta con `TOKENTRACKER_FREE_PI_HOME` o `TOKENTRACKER_FREE_PI_AGENT_DIR`. |
| **Dots** | ✅ Automática | Se encamina por la división de proveedores de pi (origen `pi-dots`, misma lectura pasiva), sin hook propio; solo Dots Studio vía pi, no el uso de Dots personales de ChatGPT |
| **Prime Agent** | ✅ Automática | Lectura pasiva solo de metadatos (`~/.prime/agent/sessions/*.jsonl`; lee uso/modelo/proveedor/marca temporal, nunca instrucciones ni respuestas) |
| **Craft Agents** | ✅ Automática | Lectura pasiva de sesiones (`~/.craft-agent` + registros de sesión del espacio de trabajo) |
| **Reasonix** | ✅ Automática | Lectura pasiva de telemetría (`~/.reasonix/**/*.jsonl.telemetry.json`) |
| **Muse Code** | ✅ Automática | Lectura pasiva de sesiones (`~/.local/share/muse/sessions/**/session.jsonl`; cambia la ruta con `TOKENTRACKER_MUSE_HOME`) |
| **Roo Code** (VS Code extension) | ✅ Automática | Lectura pasiva de `ui_messages.json` (`rooveterinaryinc.roo-cline`) |
| **Zed Agent** | ✅ Automática | Lectura pasiva de SQLite (`threads.db`, todos los proveedores: `zed.dev` alojado + proveedores propios) |
| **Goose** (Block) | ✅ Automática | Lectura pasiva de SQLite (`sessions.db`, diferencias acumuladas) |
| **Droid** (Factory) | ✅ Automática | Lectura pasiva de sesiones (`~/.factory/sessions/**/settings.json`, diferencias acumuladas) |
| **Mimo Code** (mimocode) | ✅ Automática | Lectura pasiva de SQLite (`~/.local/share/mimocode/mimocode.db`, esquema del fork de OpenCode; solo cuenta turnos nativos de mimo, excluye historial duplicado de Claude/claude-mem) |
| **DuMate** (Baidu) | Automática | Lectura pasiva de SQLite de OpenCode (`%APPDATA%/qianfan-desktop-app/qianfan_desk_xdg/*/data/opencode/opencode.db`); origen `dumate` independiente con deduplicación de copias por reinstalación. Cambia la ruta con `TOKENTRACKER_DUMATE_HOME`. Consulta [recopilación de DuMate](docs/dumate.md) |
| **ZCode** (Z.ai) | ✅ Automática | Lectura pasiva de SQLite (`~/.zcode/cli/db/db.sqlite`, esquema del fork de OpenCode; solo cuenta turnos GLM de Z.ai/BigModel, excluye subagentes Claude/Codex/Gemini incluidos) |
| **Qoder** | ✅ Automática | Lectura pasiva de SQLite (`Qoder/SharedClientCache/cache/db/local.db`; lee `token_info` del asistente, separa la entrada en caché y nunca lee el texto de instrucciones ni respuestas), además de los límites Plan Credits y Ultimate Free Calls de la sesión local de Qoder. Los límites de Qoder Desktop 0.4.x recurren al final de sus registros locales `main.log`/`renderer.log` para obtener el resumen de uso de la cuenta (consulta [límites de Qoder Desktop](docs/qoder-desktop-limits.md)). Qoder CN (versión nacional, `QoderCN/SharedClientCache/cache/db/local.db`) tiene origen propio y usa las cuotas de `qoder.com.cn`. |
| **LM Studio** | ✅ Automática | Lectura pasiva recursiva de `~/.lmstudio/server-logs/**/*.log`; solo lee IDs de respuestas finales, modelos, marcas temporales y contadores escalares `usage` de los registros de las API Chat Completions y Responses. Deduplica IDs de respuestas duplicadas; nunca conserva los cuerpos de instrucciones ni respuestas. Estos registros del servidor de desarrollo cubren inferencia local y LM Link sin coste marginal de API, no la facturación de Bionic Secure Cloud. |
| **Unsloth Studio** | ✅ Automática | Lectura pasiva de SQLite en `$UNSLOTH_STUDIO_HOME/studio.db` (por defecto `~/.unsloth/studio/studio.db`). Lee solo metadatos escalares `contextUsage` y `api_usage_events` sin contenido; excluye instrucciones, respuestas, adjuntos, asuntos de API, credenciales y métricas de entrenamiento. Las rutas locales siguen sin coste; las rutas conocidas de proveedores de pago usan el modelo que realmente respondió para estimar el coste de tokens. |
| **Ollama** | ⚙️ Opcional | Ollama no conserva historial de tokens, así que `tokentracker ollama-proxy enable` coloca un proxy transparente en `:11434` (Ollama pasa a `127.0.0.1:11435` o conserva `*:11434` si se expone a la red; el proxy enlaza entonces con las direcciones loopback/LAN específicas). Cuenta endpoints nativos y compatibles con OpenAI y Anthropic; solo escribe modelo y recuentos de tokens en `ollama-usage.jsonl`, nunca instrucciones ni respuestas. Coste cero. |
| **MLX-LM** | ✅ Automática | `init` añade un pequeño hook de importación de Python (`.pth`) a cada entorno con `mlx_lm` (herramientas uv, pipx, Homebrew, `TOKENTRACKER_MLX_SITE_PACKAGES`). Envuelve `load`, `stream_generate` y las respuestas del servidor para guardar solo modelo y recuentos de tokens (`mlx-usage.jsonl`). Coste cero; `uninstall` lo elimina. |
| **AnythingLLM Desktop** | ✅ Automática | Lectura pasiva de SQLite (`anythingllm-desktop/storage/anythingllm.db`; solo lee métricas de tokens por mensaje, nunca instrucciones ni respuestas) |
| **Devin CLI** (Cognition) | ✅ Automática | Lectura pasiva de SQLite (`$XDG_DATA_HOME/devin/cli/sessions.db`, por defecto `~/.local/share/devin/cli/sessions.db`; lee métricas de uso por solicitud deduplicadas por `request_id`, sin contar doble copias de reejecución, fork o compactación; usa el modelo de generación registrado, nunca instrucciones, respuestas ni `cogs_json`). Los modelos Devin (`swe-2`, `swe-2-high`, `compactor`) actualmente no tienen precios: se informan sus recuentos de tokens pero se excluyen de estimaciones en dólares; una cifra de $0 no implica uso gratuito. No se conoce un directorio de datos nativo de Windows; las instalaciones WSL se leen mediante `\\wsl$`. |
| **Cline** (CLI v3 / desktop app) | ✅ Automática | Lectura pasiva (`~/.cline/data/sessions/<id>/*.messages.json`). Las `metrics` de cada turno son diferencias de uso en las que `inputTokens` ya incluye lecturas y escrituras de caché y `outputTokens` ya incluye razonamiento; se resta el prefijo en caché y nunca se cobra doble el razonamiento. Se confía en el `cost` por llamada de Cline si se informa. Los modelos de pasarela `cline-free/*` y `cline-pass/*` tienen precio $0. No se lee la estructura globalStorage de la extensión de VS Code. Cambios de ruta: `TOKENTRACKER_CLINE_SESSIONS_DIR`, `TOKENTRACKER_CLINE_DATA_DIR`, `TOKENTRACKER_CLINE_HOME`, `CLINE_SESSION_DATA_DIR`, `CLINE_DATA_DIR` o `CLINE_DIR` |
| **MiniMax Code** | ✅ Automática | Lectura pasiva (`~/.minimax/v2/sessions/YYYY/MM/DD/<session>/messages.jsonl`). Deduplica por `message_id`, registra el modelo superior al que se envió cada mensaje e ignora `usage.cost`, siempre cero, a favor del precio normal. Cambia el directorio con `TOKENTRACKER_MINIMAX_HOME` |
| **Command Code** | ✅ Automática | Lectura pasiva de sesiones (`~/.commandcode/projects/<cwd-slug>/<session-id>.jsonl`; omite snapshots `*.checkpoints.jsonl` y archivos auxiliares `.prompts.`). Examina transcripciones localmente y extrae metadatos de uso seleccionados, incluidos recuentos de tokens y la estimación `costUsd` de la CLI. Token Tracker estima el coste con su tabla compartida de precios de modelos. Resta lecturas y escrituras de caché de la entrada inclusiva para evitar contarlos dos veces. Token Tracker no guarda ni sube cuerpos de instrucciones, respuestas o código. Cambia el directorio con `TOKENTRACKER_COMMANDCODE_HOME` |
| **DeepAI Code** | ✅ Automática | Lectura pasiva de las sesiones en formato pi integradas en DeepAI Code (`~/.deepai-code/userdata/deepai/pi/*/sessions/**/*.jsonl`). Usa el contrato de uso de pi (entrada en caché separada, `usage.reasoning` como subconjunto de salida sin sumas dobles) con su espacio aislado de cursores `deepai` (separado del estado de `pi`). DeepAI cobra según su plan y siempre informa `usage.cost.total = 0`, así que se ignora ese bloque y se aplican los precios normales de modelos. Solo lee contadores de tokens, IDs de modelos y marcas temporales. Cambia la raíz con `TOKENTRACKER_DEEPAI_CODE_USERDATA` o `TOKENTRACKER_DEEPAI_CODE_AGENT_DIR` |
| **Claude Science** | ✅ Automática | Lectura pasiva de SQLite (`~/.claude-science/operon-cli.db`; solo lee los contadores de tokens de la tabla `frames`, nunca instrucciones, artefactos ni contenido de investigación). Sin versión nativa de Windows: allí se ejecuta en WSL y se lee desde allí. |
| **DeepSeek Harness** | ✅ Automática | Lectura pasiva de sesiones (`~/.dsh/sessions/**/session[.vN].jsonl[.zstd]`; analiza encabezado de sesión y eventos del asistente, descomprime zstd de múltiples tramas). También alimenta el explorador de sesiones con una fila por sesión: subagentes anidados bajo su padre, fork con semilla como rama y mensajes reproducidos atribuidos al registro que los generó para que un fork nunca cobre dos veces los tokens de su padre. |
| **TRAE (international)** | ✅ Automática | Metadatos locales de uso SQLCipher de TRAE / TRAE SOLO con la clave compartida de la aplicación por defecto; cambio opcional `TOKENTRACKER_TRAE_SQLCIPHER_KEY`. No llama a la API del proveedor. Consulta [configuración y limitaciones](docs/trae.md). |
| **TRAE Work CN** | ✅ Automática | **Requiere activar expresamente `TOKENTRACKER_TRAE_CN_USAGE=1`.** Leer el uso transmite la autorización de inicio de sesión almacenada localmente a la API interna de TRAE: no se envía nada hasta activarlo. Una vez activado, durante sincronizaciones aptas que no sean en segundo plano y cuando haya autenticación local de TRAE Work CN, lee el uso de tokens de sesiones de la aplicación macOS / Windows con sesión iniciada; su API interna puede cambiar |
| **Doubao** (豆包 desktop) | ✅ Solo límites | Reutiliza el inicio de sesión local de Doubao: descifra el almacén de cookies Chromium (`~/Library/Application Support/Doubao/**/Cookies`, desbloqueado mediante la entrada de llavero `Doubao Safe Storage`; macOS pide autorización una vez) y llama a los endpoints de cuotas de suscripción de Doubao. Informa ventanas de créditos de 5 horas / 7 días / mes del plan. Doubao no ofrece contabilidad de tokens, por lo que no aporta uso de tokens. Cambia la configuración con `DOUBAO_COOKIE` (cookie manual, prevalece) o `DOUBAO_HOME` (directorio de datos). Consulta [límites de Doubao](docs/doubao-limits.md) |

> **¿Debo instalar manualmente algún plugin o hook?** No. `tokentracker` (o `tokentracker init`) se encarga de todo en la primera ejecución:
> - Herramientas **basadas en hooks** (Claude Code, Codex, AStudio, Gemini, Every Code, **CodeBuddy**, **WorkBuddy**, **Grok Build**): escribimos un hook SessionEnd o una entrada TOML de notificación en la configuración de la propia herramienta.
> - Herramientas **basadas en plugins** (OpenCode, **OpenClaw**): los plugins vienen en el paquete npm. El plugin de sesiones de OpenClaw está en `~/.tokentracker/tracker/openclaw-plugin/openclaw-session-sync/`; lo vinculamos y activamos con la CLI de OpenClaw y después establecemos `hooks.allowConversationAccess=true` para permitir el evento de sesión terminada que activa la sincronización. No hay que descargar ni arrastrar archivos.
> - **oh-my-pi**: la exploración pasiva de sesiones es siempre la fuente de verdad para facturación/tokens (`~/.omp/agent/sessions/**/*.jsonl`). Al detectar OMP, `tokentracker init` escribe también una extensión de notificación gestionada en `~/.omp/agent/extensions/tokentracker-notify.ts` para que los turnos activen la sincronización casi en tiempo real. Solo se gestiona el archivo si lleva el marcador de TokenTracker: nunca se sobrescribe o elimina una extensión del usuario con el mismo nombre. `tokentracker uninstall` solo elimina la extensión si sigue estando gestionada.
> - **Estructura de sesiones de Free Pi**: Free Pi CLI 0.6.34 [guarda las sesiones principales por proyecto](https://github.com/dennisonbertram/free-pi-cli/blob/d95d0cb7691b70f51163a05993214f3976d01a55/src/pi-launch.ts#L775-L779). Sus [subagentes integrados se ejecutan en memoria](https://github.com/dennisonbertram/free-pi-cli/blob/d95d0cb7691b70f51163a05993214f3976d01a55/src/subagents.ts#L379-L391), por lo que, a diferencia del lector pi, free-pi no explora archivos de subagentes anidados.
> - **Sesiones compartidas de Pi y Free Pi**: una sincronización normal cede el control al lector pi, oh-my-pi u OmO activo que posee el mismo directorio de sesiones. Una sincronización de alcance automático (`sync --auto --from-notify --source=free-pi`, o `--from-retry` en lugar de `--from-notify`) puede entregar un directorio pi compartido a free-pi. El uso anterior conserva su etiqueta de origen. Ambos lectores comparten progreso de archivos verificado y deduplican turnos copiados dentro del historial conservado (hasta 10,000 IDs de mensajes recientes por lector). Los IDs más antiguos o copiados sin verificación pueden volver a contarse. Las instalaciones separadas siguen siendo independientes. Un `--source` solo no cambia el propietario; un lector oh-my-pi u OmO activo conserva la propiedad incluso fuera de alcance.
> - **OmO**: solo exploración pasiva de sesiones (`~/.omo/agent/sessions/**/*.jsonl`, incluidas transcripciones de subagentes anidados). No se instala plugin ni hook. Cambios de ruta por orden de prioridad: `TOKENTRACKER_OMO_AGENT_DIR`, luego `TOKENTRACKER_OMO_HOME` / `OMO_HOME` (con `/agent` añadido). No se acepta `PI_CONFIG_DIR` ni `PI_CODING_AGENT_DIR`, que pertenecen a pi/omp.
> - **Cline**: solo exploración pasiva de sesiones (`~/.cline/data/sessions/<id>/*.messages.json`, Cline CLI v3 / aplicación de escritorio; globalStorage de la extensión VS Code es una instalación distinta y más antigua, y no se lee). No se instala hook. Las `metrics` por turno son diferencias de uso donde `inputTokens` ya contiene lecturas y escrituras de caché, por lo que solo se factura la parte no almacenada en caché. Cambios de ruta por orden de prioridad: `TOKENTRACKER_CLINE_SESSIONS_DIR`, `TOKENTRACKER_CLINE_DATA_DIR`, `TOKENTRACKER_CLINE_HOME`, después los propios `CLINE_SESSION_DATA_DIR`, `CLINE_DATA_DIR`, `CLINE_DIR` de Cline.
> - **Lectores pasivos** (Cursor, Kiro, Hermes, Kimi Code, Copilot, **Grok Build**, **OmO**, **pi**, **free-pi**, **Craft Agents**, **Reasonix**, **Muse Code**, **Kilo CLI**, **Kilo Code**, **Roo Code**, **Antigravity**, **Zed Agent**, **Goose**, **Droid**, **Mimo Code**, **DuMate**, **ZCode**, **Qoder**, **LM Studio**, **Unsloth Studio**, **OpenSquilla**, **AnythingLLM Desktop**, **Devin CLI**, **MiniMax Code**, **DeepAI Code**, **Claude Science**, **DeepSeek Harness**, **Cline**) — no se instala nada en esas herramientas. Solo leemos archivos que ya generan (BD SQLite, JSONL, exportación OTEL, registros de sesiones). El uso de Copilot App / CLI se lee por solicitud desde `~/.copilot/session-store.db`; `data.db` aporta una base inicial de datos históricos y queda solo para observación una vez que el almacén pasa a ser canónico, mientras que la extensión Chat y la CLI antigua siguen usando OTEL. TokenTracker coordina los orígenes para contar una sola vez las solicitudes superpuestas. El uso mixto App/CLI anterior a la adopción se conserva agregado como `github-copilot-legacy` en vez de asignarlo a un modelo supuesto.
> - **Estimación de Grok Build**: la telemetría local actual expone `totalTokens` acumulados de `updates.jsonl`, pero no un desglose estable de instrucciones/salida/caché; `signals.json` sigue siendo respaldo con instantáneas `contextTokensUsed`. TokenTracker estima el coste de Grok hasta que haya detalles de uso por llamada.
> - **Cuotas compartidas de productos Grok**: la tarjeta de límites de Grok muestra la bolsa compartida semanal o mensual como una sola barra. El encabezado sigue el ajuste de visualización Utilizado / Restante, como en los demás proveedores. Despliega la tarjeta (haz clic en la barra de menús de macOS) para ver la porción de cada producto (Grok Build, Chat, Voice, Imagine y cualquier otro que informe la API de facturación). Estos porcentajes son partes del importe utilizado, no cuotas independientes, por lo que en el modo Restante no suman el valor del encabezado. La barra apilada se muestra en modo Utilizado.
>
> Ejecuta `tokentracker status` en cualquier momento para verificar el estado de cada integración. Si aparece `skipped`, la columna `detail` explica por qué (p. ej. la CLI de la herramienta no está en `PATH` o no se puede leer la configuración).
>
> Más información: [Integración y solución de problemas de OpenClaw](docs/openclaw-integration.md).

¿Falta tu herramienta? [Abre una incidencia](https://github.com/xiufengsun/TokenTracker/issues/new): añadir nuevos proveedores normalmente solo exige un archivo de analizador.

---

## 🆚 ¿Por qué TokenTracker? <a id="ccusage-alternative"></a>

> **¿Buscas una aplicación de escritorio con widgets y un panel visual?** TokenTracker combina análisis local de registros de las herramientas de programación con IA con aplicaciones nativas de escritorio, widgets, seguimiento de cuotas de proveedores y sincronización opcional en la nube.

| Capacidad | **[TokenTracker](https://github.com/xiufengsun/TokenTracker)** | **[ccusage](https://github.com/ccusage/ccusage)** | **[Tokscale](https://github.com/junhoyeo/tokscale)** |
|---|:---:|:---:|:---:|
| **Herramientas de IA compatibles** | **49** | Varios agentes | Varios agentes |
| **Interfaz principal** | Aplicaciones de escritorio y panel web | CLI de terminal | TUI y CLI de terminal |
| **Análisis local** | ✅ | ✅ | ✅ |
| **Aplicaciones nativas de escritorio** | ✅ macOS, Windows, Linux | ❌ | ❌ |
| **Widgets de escritorio** | ✅ 4 widgets | ❌ | ❌ |
| **Seguimiento de límites de uso** | ✅ 19 proveedores | Limitado (bloques de Claude) | Varios proveedores |
| **Análisis en terminal** | CLI básica (`status`, `--json`) | Informes CLI avanzados | TUI interactiva y CLI |
| **Exportación JSON** | ✅ | ✅ | ✅ |
| **Clasificación pública** | Opcional (activación voluntaria) | ❌ | Opcional (`submit`) |

---

## 🏗️ Cómo funciona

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

1. Las herramientas de IA de línea de comandos generan registros durante el uso normal
2. Los hooks ligeros detectan cambios e inician la sincronización (Cursor usa una API en lugar de hooks)
3. Los recuentos de tokens se analizan localmente: instrucciones, respuestas y código nunca se guardan ni se suben
4. Agregación en intervalos UTC de 30 minutos
5. El panel, la aplicación de barra de menús y los widgets leen la misma instantánea local

---

Las funciones locales siguen siendo gratuitas y de código abierto. [TokenTracker Cloud](https://www.tokentracker.cc/cloud) es un servicio opcional de análisis multidispositivo alojado oficialmente; consulta la [guía de Cloud](docs/cloud-guide.md) para conocer planes, prueba y reglas de transición. Las compras están disponibles al mismo precio base mundial en USD para acceso recurrente o de duración fija: USD 4.99/mes o USD 39.99/año antes de impuestos de pago (importe final mostrado por Waffo). El software autoalojado es gratuito, con infraestructura y mantenimiento a cargo de su propietario; la instalación completa está actualmente en [vista previa técnica](docs/self-hosting.md).

## 🛡️ Privacidad

> 📄 **[Política de privacidad completa](docs/PRIVACY.md)**: todas las solicitudes de red que puede hacer la aplicación, qué envía cada una y cómo desactivarlas.

TokenTracker procesa tus datos de uso localmente. Nunca recopila ni sube instrucciones, código o respuestas de modelos.

| Protección | Descripción |
|---|---|
| **No recopila código ni instrucciones** | TokenTracker analiza los registros locales para obtener recuentos de tokens y marcas temporales. Las instrucciones, las respuestas, el código y el contenido de conversaciones nunca se guardan ni se suben. |
| **Prioridad local por defecto** | El seguimiento del uso se ejecuta íntegramente en tu equipo. No requiere cuenta, inicio de sesión ni claves de API. La sincronización en la nube y la clasificación pública son estrictamente voluntarias. |
| **Auditable** | Código abierto. Consulta [`src/lib/rollout.js`](src/lib/rollout.js): solo se extraen números, marcas de tiempo y nombres de modelos. |
| **Actividad de red transparente** | Documentada íntegramente en la [Política de privacidad](docs/PRIVACY.md). Las solicitudes predeterminadas se limitan a consultas directas de cuotas a proveedores (usando credenciales ya presentes en tu equipo), recuentos de estrellas de GitHub, comprobaciones de actualizaciones, actualización de precios (`raw.githubusercontent.com`) y telemetría anónima (pulso diario + visitas de PostHog y, opcionalmente, informes de errores de Sentry si se configura un DSN; todo se desactiva con `TOKENTRACKER_NO_TELEMETRY=1` o `DO_NOT_TRACK=1`). La telemetría nunca incluye tokens, modelos, instrucciones ni código. |

---

## 📦 Configuración

La mayoría de los usuarios nunca necesitarán esto, pues los valores predeterminados son razonables. Para configuraciones avanzadas:

| Variable | Descripción | Valor predeterminado |
|---|---|---|
| `TOKENTRACKER_DEBUG` | Activa la salida de depuración (`1` para activar) | — |
| `TOKENTRACKER_NO_TELEMETRY` | Desactiva toda la telemetría anónima: pulso diario y análisis del panel (`1` para desactivar; también respeta el estándar `DO_NOT_TRACK`) | — |
| `TOKENTRACKER_HTTP_TIMEOUT_MS` | Tiempo de espera HTTP en milisegundos | `20000` |
| `TOKENTRACKER_DISABLE_GIT_ATTRIBUTION` | Omite atribución a commits Git (`1` para desactivar). La atribución ejecuta `git log` dentro del directorio de trabajo de cada sesión reciente. Desactivarla evita que TokenTracker entre en tus directorios de proyecto: la vista de resultados solo muestra resultados registrados manualmente | — |
| `TOKENTRACKER_GIT_ATTRIBUTION_PROTECTED_DIRS` | Permite que la atribución Git entre en ubicaciones protegidas por TCC de macOS (`1` para permitir). Por defecto se omiten sesiones en `~/Documents`, `~/Downloads`, `~/Desktop`, `~/Library`, las carpetas multimedia y `/Volumes`, pues macOS muestra un aviso de acceso por separado para cada una. Actívalo solo si guardas repositorios ahí y no te importa conceder acceso | — |
| `TOKENTRACKER_WSL_MODE` | Resolución de instalaciones WSL en Windows (para agregar instalaciones nativas y WSL). `wsl-first` (priorizar WSL), `native-first`, `wsl-only`, `native-only`, `both` (agregar ambas) | `wsl-first` |
| `CODEX_HOME` | Cambia el directorio de Codex CLI | `~/.codex` |
| `TOKENTRACKER_ACODE_HOME` | Cambia el directorio de AStudio | `~/.acode` |
| `GEMINI_HOME` | Cambia el directorio de Gemini CLI | `~/.gemini` |
| `TOKENTRACKER_GROK_HOME` | Cambia el directorio de Grok Build para la integración Grok y el gestor de habilidades | `~/.grok` |
| `GROK_HOME` | Cambio antiguo de directorio de Grok Build, usado si `TOKENTRACKER_GROK_HOME` no está definido | `~/.grok` |
| `TOKENTRACKER_ANTIGRAVITY_HOME` | Fuerza un directorio de habilidades de Antigravity (en caso contrario detecta automáticamente `~/.gemini/antigravity` + `~/.gemini/antigravity-ide`) | automático |
| `TOKENTRACKER_T3_HOME` | Cambia el directorio de estado de T3 Code usado para detectar perfiles Antigravity (`agy`). Recurre al propio `T3CODE_HOME` de T3 Code | `~/.t3` o `$T3CODE_HOME` |
| `TOKENTRACKER_LMSTUDIO_HOME` | Cambia el directorio de datos de LM Studio usado por el lector pasivo de registros del servidor | `~/.lmstudio` |
| `TOKENTRACKER_UNSLOTH_DB` | Cambia el archivo de base de datos de Unsloth Studio usado por el lector pasivo de uso | `$UNSLOTH_STUDIO_HOME/studio.db` |
| `TOKENTRACKER_OPENSQUILLA_DB` | Cambia la base de datos de sesiones de OpenSquilla usada por el lector pasivo de uso | Perfil Desktop o CLI `state/sessions.db` |
| `TOKENTRACKER_DEVIN_DB` | Cambia el archivo de base de datos de Devin CLI usado por el lector pasivo de uso | `$XDG_DATA_HOME/devin/cli/sessions.db` |
| `TOKENTRACKER_MINIMAX_HOME` | Cambia el directorio de datos de MiniMax Code usado por el lector pasivo de uso | `~/.minimax` |
| `TOKENTRACKER_COMMANDCODE_HOME` | Cambia el directorio de datos de Command Code (`cmd`) usado por el lector pasivo de sesiones | `~/.commandcode` |
| `TOKENTRACKER_DEEPAI_CODE_USERDATA` | Cambia la raíz de datos de usuario de DeepAI Code usada por el lector pasivo de sesiones | `~/.deepai-code/userdata` |
| `TOKENTRACKER_DEEPAI_CODE_AGENT_DIR` | Cambia un directorio de agente pi integrado de DeepAI Code | automático |
| `TOKENTRACKER_FREE_PI_HOME` | Cambia la raíz de free-pi usada por el lector pasivo de sesiones | `~/.free-pi` |
| `TOKENTRACKER_FREE_PI_AGENT_DIR` | Cambia el directorio de agente free-pi usado por el lector pasivo de sesiones (por defecto, el subdirectorio `agent` de `TOKENTRACKER_FREE_PI_HOME` si se define, o de la instalación detectada; por ejemplo, `~/.free-pi/agent`. En Windows, la detección puede seleccionar una instalación de WSL) | automático |

### Transferencia de uso sin conexión

En el panel local, abre **Configuración → Aplicación → Datos locales** (**Settings → App → Local data**). Exporta el uso en un equipo y selecciona el archivo JSON en otro. Revisa la vista previa y confirma la combinación. Los equipos importados aparecen en el selector de dispositivos y en la tarjeta de distribución por dispositivo del panel. Puedes eliminar un origen importado desde la misma página.

Los totales de la vista previa y las contribuciones por dispositivo siguen la métrica de visualización actual del panel; los contadores originales permanecen en la instantánea. El desglose de contexto está disponible al seleccionar este dispositivo. Los análisis de proyectos, sesiones y resultados siguen siendo locales a este equipo, con un aviso de alcance si hay orígenes sin conexión.

Una instantánea completa más reciente reemplaza la anterior de ese equipo; volver a importar el mismo archivo no suma uso. Las exportaciones contienen solo el historial conservado de ese equipo a nivel de dispositivo, con recuentos de tokens, herramientas, modelos, intervalos temporales y etiqueta de dispositivo. Excluyen orígenes importados, credenciales, instrucciones, datos de proyectos/sesiones y uso de cuenta de Cursor/TRAE CN. Las instantáneas importadas permanecen locales y nunca entran en la cola de subida a la nube. Transfiere archivos solo entre equipos con historiales independientes: no se pueden deduplicar sesiones copiadas a partir del uso agregado. Las antiguas colas sintéticas `tokentracker-sync` requieren una migración separada. Límite de archivos: 5 MiB, con hasta 32 equipos importados.

### 🐧 Detección automática del Subsistema de Windows para Linux (WSL)

Si ejecutas agentes de programación con IA dentro de WSL en Windows, TokenTracker puede detectar y agregar automáticamente métricas de instalaciones nativas de Windows y WSL.

Configura este comportamiento con la variable de entorno `TOKENTRACKER_WSL_MODE`:
* `both` (Recomendado): explora y agrega métricas de Windows nativo y WSL.
* `wsl-first` (Predeterminado): comprueba primero WSL; si se encuentra, usa sus métricas, de lo contrario usa Windows.
* `native-first`: comprueba primero Windows nativo; si se encuentra, usa sus métricas, de lo contrario usa WSL.
* `wsl-only`: explora solo el entorno WSL.
* `native-only`: explora solo Windows nativo.

> [!NOTE]
> **Preferencia (`-first`) frente a aislamiento (`-only`):** los modos de preferencia priorizan tu elección pero recurren al otro entorno si falta la herramienta. Los modos de aislamiento restringen estrictamente la exploración a ese entorno e ignoran por completo el otro.

Proveedores compatibles con detección y agregación automática de WSL:
* **Agregación de instalaciones dobles (modo `both`):**
  * **Listas de archivos y CLI activas:** Every Code, Kimi (legacy & Code), Gemini CLI, Antigravity, OpenCode (JSON), Codex CLI, AStudio, CodeBuddy, WorkBuddy, WorkBuddy AI, oh-my-pi (omp), pi, free-pi, DeepAI Code, GitHub Copilot (OTEL), Roo Code, Craft, Kilo Code, Droid, Cline.
  * **Bases de datos SQLite:** Hermes, Zed Agent, Goose, OpenCode (`opencode.db`), Kilo CLI, Mimo Code, DuMate, ZCode, Qoder, Claude Science (`operon-cli.db`), GitHub Copilot (App DB).
* **Detección automática WSL (solo preferencia/aislamiento, sin agregación doble):**
  * Grok Build (elige dinámicamente entre nativo y WSL según el modo, pero no agrega ambos en modo `both`).
  * Devin CLI (no se conoce directorio de datos nativo de Windows, así que la detección automática solo encuentra una instalación WSL; en modo `native-only` no encuentra nada y `both` nunca agrega una copia nativa). El cambio `TOKENTRACKER_DEVIN_DB` sigue apuntando a un archivo de base de datos explícito.

---

### Raíces de exploración adicionales (varios perfiles, entornos de agentes)

TokenTracker explora `~/.codex` y `~/.claude` (además de `CODEX_HOME` / `CLAUDE_CONFIG_DIR` cuando el proceso de sincronización tiene esas variables definidas). Si tus sesiones están en otra ubicación, como un segundo perfil o un entorno de agentes que da a Codex / Claude Code un directorio privado, enumera las raíces una vez en `~/.tokentracker/tracker/config.json` y cada sincronización (por hook, actualización en segundo plano o CLI) las recorrerá:

```json
{
  "scanRoots": {
    "codex": ["~/.local/share/my-agent/codex"],
    "claude": ["~/.local/share/my-agent/claude", "~/.claude-work"]
  }
}
```

Se espera que cada raíz de Codex contenga `sessions/` (y opcionalmente `archived_sessions/`) y cada raíz de Claude un directorio `projects/`. Las raíces se deduplican según su ruta resuelta, de modo que un perfil cuyo `projects/` sea un enlace simbólico a otro perfil se lee una sola vez. `tokentracker status` y `tokentracker doctor` enumeran las raíces adicionales e indican si falta alguna.

#### Mantener separados los perfiles

Por defecto cada raíz de un proveedor se añade al mismo origen, así dos perfiles de Claude aparecen como un único «claude». Para verlos por separado, activa `splitScanRoots`:

```json
{
  "scanRoots": { "claude": ["~/.claude-work", "~/.claude-personal"] },
  "splitScanRoots": true
}
```

Cada raíz adicional de Claude se clasifica entonces en su propio origen, `claude@work`, `claude@personal`, denominado según su carpeta (`.claude-work` → `work`; dos raíces de igual nombre se convierten en `work` y `work-2`); el desglose de orígenes del panel muestra una fila para cada una. `~/.claude` permanece como `claude`. Usa `{ "claude": true }` para indicar explícitamente los proveedores.

Cuando haya uso en dos o más de estos orígenes, el panel muestra un selector de **Perfil** junto a las pestañas Día / Semana / Mes. Al elegir un perfil, el total, las tarjetas de 7 y 30 días, el desglose diario, la tendencia y el mapa de calor muestran solo dicho perfil. «Todos los perfiles» muestra todo y es la vista que se abre siempre. Las tarjetas de desglose por modelo siguen mostrando todos los perfiles para compararlos. El selector se oculta si no activaste la división y en la vista de cuenta (nube).

- Está desactivado a menos que lo configures, y solo lo admite Claude por ahora; las raíces de Codex siguen alimentando `codex`.
- Se aplica al uso registrado a partir de ahora. El historial ya contabilizado permanece en `claude`.
- Los nombres se derivan de carpetas, con un máximo de 64 caracteres. Las raíces con nombres iguales se numeran por orden de ruta (`work`, `work-2`). La primera vez que se asigna un nombre a una raíz se recuerda en `~/.tokentracker/tracker/profile-sources.json` y nunca cambia, cualquiera que sea el orden o conjunto de raíces de futuras sincronizaciones; el nombre sigue reservado aunque se elimine la raíz. Elimina ese archivo solo si quieres reasignar nombres desde cero (el uso ya registrado conserva su origen anterior).
- Los perfiles divididos permanecen en tu equipo: sus filas **no se suben** a TokenTracker Cloud, por lo que el nombre de su carpeta nunca sale del equipo. El uso de un perfil separado no cuenta en tus totales de Cloud ni en la clasificación.

## 🛠️ Desarrollo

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

### Compilar la aplicación macOS

```bash
cd TokenTrackerBar
npm run dashboard:build              # Build the dashboard bundle
./scripts/bundle-node.sh             # Bundle Node.js + tokentracker source
xcodegen generate                    # Generate the Xcode project
ruby scripts/patch-pbxproj-icon.rb   # Patch in the Icon Composer asset
xcodebuild -scheme TokenTrackerBar -configuration Release clean build
./scripts/create-dmg.sh              # Package the .app into a DMG
```

Requiere **Xcode 16+** y [XcodeGen](https://github.com/yonaskolb/XcodeGen).

---

## 🔧 Solución de problemas

- **El antivirus puso `tracker.js` en cuarentena en Windows**: consulta [Falsos positivos de antivirus](docs/antivirus-false-positives.md) (posible falso positivo de Kaspersky PDM; aún requiere revisión del proveedor).

**¿Disminuyeron los totales de ZCode tras v0.96.0?** Esta versión corrige el doble recuento histórico de caché/razonamiento, incluidos meses ya subidos. Consulta la [corrección del historial de ZCode](docs/zcode-history-correction.md) para conocer el cambio contable y las copias de seguridad locales.

### CLI

<details>
<summary><b>Error «engines.node» o de versión no compatible</b></summary>

<br/>

TokenTracker requiere **Node 20+**. Comprueba tu versión:

```bash
node --version
```

Si es inferior, actualiza mediante [nvm](https://github.com/nvm-sh/nvm), [fnm](https://github.com/Schniz/fnm) o tu gestor de paquetes (`brew upgrade node`, `apt install nodejs`).

</details>

<details>
<summary><b>El puerto 7680 ya está en uso</b></summary>

<br/>

El servidor del panel selecciona automáticamente el siguiente puerto libre (`7681`, `7682`, ...) cuando `7680` está ocupado. El puerto real se registra al iniciar. Si quieres forzar uno específico:

```bash
PORT=7700 tokentracker serve
```

Para averiguar qué ocupa `7680`:

```bash
lsof -i :7680
```

**Nota WSL2**: en equipos Windows el servicio de optimización de entrega (`DoSvc`) escucha en `7680`, y con red NAT el conflicto es invisible desde WSL: el servidor se inicia correctamente pero el navegador Windows accede a `DoSvc` en su lugar. Por ello, TokenTracker usa `7681` por defecto en WSL (se registra al iniciar).

</details>

<details>
<summary><b>No se detecta un proveedor</b></summary>

<br/>

Comprueba el estado de la integración:

```bash
tokentracker status
```

Después ejecuta el diagnóstico para una comprobación más exhaustiva:

```bash
tokentracker doctor
```

Si un proveedor aparece sin configurar aunque lo uses, prueba `tokentracker activate-if-needed` para repetir la detección de hooks. Si sigue sin aparecer, [abre una incidencia](https://github.com/xiufengsun/TokenTracker/issues/new) con la salida de `doctor` adjunta.

</details>

<details>
<summary><b>Desinstalar los hooks y eliminar toda la configuración</b></summary>

<br/>

```bash
tokentracker uninstall
```

Esto elimina los hooks instalados por TokenTracker en todas las herramientas de IA detectadas, así como los datos y la configuración locales. Es seguro volver a ejecutarlo.

</details>

<details>
<summary><b>La página de límites muestra «fetch failed» tras un proxy de inspección TLS</b></summary>

<br/>

En la aplicación macOS, el entorno Node incluido no usa el almacén de confianza del Llavero a menos que actives **Use System Certificates** en el menú TokenTracker (desactivado por defecto). Cierra y vuelve a abrir TokenTracker para aplicar el cambio. Las comprobaciones de certificado y nombre de host siguen activas. Un proxy de inspección de confianza podrá entonces leer credenciales y respuestas del proveedor del tráfico que intercepte.

La CLI independiente y la alternativa `tokentracker` instalada en el sistema no cambian con esa opción del menú. En Node 22.19–22.x, o Node 24.6 y posteriores (incluida la versión 22.22.2 integrada en la aplicación si inicias la CLI por tu cuenta):

```bash
NODE_USE_SYSTEM_CA=1 tokentracker serve
```

En otros entornos Node 20+ admitidos (incluido Node 23 y Node 24.0–24.5), indica una raíz PEM aprobada:

```bash
NODE_EXTRA_CA_CERTS=/path/to/approved-root.pem tokentracker serve
```

Reinicia un servidor externo en ejecución tras establecer una de esas variables. No desactives la verificación TLS (`NODE_TLS_REJECT_UNAUTHORIZED=0`).

</details>

### Aplicación macOS

<details>
<summary><b>«TokenTrackerBar can't be opened»: desarrollador no identificado</b></summary>

<br/>

TokenTrackerBar lleva **firma ad hoc** (no está notarizado con Apple Developer ID, que exige una cuenta de desarrollador de pago). Gatekeeper bloquea el primer inicio.

1. Abre **Ajustes del Sistema → Privacidad y seguridad**
2. Desplázate hasta **Seguridad**: verás *«TokenTrackerBar was blocked to protect your Mac.»*
3. Pulsa **Abrir igualmente**
4. Confirma con **Abrir** en el diálogo posterior (deberás autenticarte)

Solo necesitas hacerlo una vez. Alternativa en macOS antiguos: clic derecho en la aplicación desde Finder → **Abrir** → **Abrir** en la confirmación.

</details>

<details>
<summary><b>«TokenTrackerBar is damaged and can't be opened»</b></summary>

<br/>

Es la reacción de Gatekeeper al atributo `com.apple.quarantine` que macOS aplica a todos los archivos descargados, no un problema real. Elimínalo una vez con:

```bash
xattr -cr /Applications/TokenTracker.app
```

Después, la aplicación se abre normalmente.

</details>

<details>
<summary><b>«TokenTrackerBar wants to access data from other apps»</b></summary>

<br/>

Es necesario para las integraciones **Cursor** y **Kiro**. Guardan tokens de autenticación / datos de uso en sus carpetas `~/Library/Application Support/`, que macOS protege mediante el permiso de gestión de aplicaciones.

- ✅ Pulsa **Permitir** si usas Cursor o Kiro
- ❌ Pulsa **No permitir** si no los usas: se omiten esos proveedores sin aviso y todo lo demás funciona

Una vez concedido, el permiso se recuerda. Ten en cuenta que las compilaciones con firma ad hoc vuelven a solicitarlo después de cada actualización porque cambia la identidad de firma.

</details>

<details>
<summary><b>La página de límites muestra «fetch failed» en una red corporativa</b></summary>

<br/>

Si `curl` funciona pero la página de límites de la aplicación macOS falla con `fetch failed` o `SELF_SIGNED_CERT_IN_CHAIN`, probablemente el Llavero confía en la raíz TLS de inspección corporativa, mientras que Node incluido aún usa su propio almacén de certificados.

1. Abre el menú TokenTracker y activa **Use System Certificates** (desactivado por defecto).
2. Lee la confirmación: siguen activas las comprobaciones de certificado y nombre de host, pero un proxy de inspección de confianza puede leer credenciales y respuestas del proveedor del tráfico que intercepte.
3. Confirma, cierra y vuelve a abrir TokenTracker.

Las instrucciones para la CLI independiente están en [CLI](#cli) de esta sección (`NODE_USE_SYSTEM_CA=1` o `NODE_EXTRA_CA_CERTS`).

</details>

---

## 🪪 Insignias README

Muestra tu uso de tokens en tu perfil GitHub o README de proyecto.

Para obtener `YOUR_USER_ID`:
1. Ejecuta `tokentracker`, abre el panel e inicia sesión en la clasificación.
2. Ve a **Configuración → Cuenta** (**Settings → Account**).
3. Usa el **ID de usuario** (**User ID**) que aparece allí. En equipos sin interfaz gráfica, `tokentracker device-login` también guarda ese `user_id` en `~/.tokentracker/tracker/config.json`.

Luego añade uno de estos:

```markdown
[![tokens](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=tokens)](https://github.com/xiufengsun/TokenTracker)
[![cost](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=cost)](https://github.com/xiufengsun/TokenTracker)
[![rank](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=rank)](https://github.com/xiufengsun/TokenTracker)
```

> El destino del enlace es por defecto el repositorio de TokenTracker, de modo que cada clic ayuda a otros desarrolladores a descubrir la herramienta. Cámbialo por tu perfil de clasificación, página personal o `https://www.tokentracker.cc` si prefieres dirigir los clics a otra parte.

Genera insignias compatibles con shields.io con tus totales actuales (caché de 60 s):

| Parámetro | Valores | Predeterminado |
|---|---|---|
| `metric` | `tokens` / `cost` / `rank` | `tokens` |
| `period` | `week` / `month` / `total` | `total` |
| `style` | `flat` / `flat-square` | `flat` |
| `label` | cualquier cadena corta | nombre de métrica |
| `color` | hexadecimal, p. ej. `ff6b35` | verde de marca |

> **Privacidad**: las insignias solo se resuelven para perfiles con la participación en la clasificación **activada** (`Settings → Account → Public profile`). Los perfiles privados muestran un marcador «private».

---

## ⭐ Historial de estrellas

<a href="https://www.star-history.com/?repos=xiufengsun%2FTokenTracker&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&theme=dark&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
    <img alt="Gráfico de historial de estrellas" src="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
  </picture>
</a>

---

## 🤝 Contribuciones y soporte

- **Errores / solicitudes de funciones**: [abre una incidencia](https://github.com/xiufengsun/TokenTracker/issues/new)
- **Seguridad**: consulta [SECURITY.md](SECURITY.md); no abras incidencias públicas para informar de problemas de seguridad
- **Pull requests**: consulta [CONTRIBUTING.md](CONTRIBUTING.md) para configurar, probar y añadir nuevas integraciones de herramientas de IA
- **Preguntas / galería**: [GitHub Discussions](https://github.com/xiufengsun/TokenTracker/discussions)

## 🙏 Créditos

El motor de transformación del compañero `bot` es [bloub](https://github.com/jeremy-prt/bloub), de Jérémy Perret (MIT).

El diseño del personaje Clawd pertenece a Anthropic. Es un proyecto comunitario sin afiliación oficial con Anthropic.

## 🔗 Enlaces amigos

- [LINUX DO](https://linux.do) — una comunidad de desarrolladores que nos gusta

## Licencia

[MIT](LICENSE)

---

<div align="center">

**Token Tracker** — Cuantifica tu producción con IA.

<a href="https://www.tokentracker.cc">tokentracker.cc</a>  ·  <a href="https://www.npmjs.com/package/tokentracker-cli">npm</a>  ·  <a href="https://github.com/xiufengsun/TokenTracker">GitHub</a>

</div>
