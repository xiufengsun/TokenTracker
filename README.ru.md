<div align="center">

# Token Tracker

[English](./README.md) · [简体中文](./README.zh-CN.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Türkçe](./README.tr.md) · [Français](./README.fr.md) · **Русский**

> Русская версия документации. Названия пунктов меню приведены так, как они отображаются в английском интерфейсе; русский язык интерфейса этим переводом не добавляется. При расхождениях см. [английский README](./README.md).

### Отслеживайте каждый токен ИИ и оживите свою статистику

Точная панель локального учёта использования токенов и расходов для **49 инструментов программирования с ИИ**, а также питомец на рабочем столе, **4 нативных виджета** и **15 серий достижений**. Для локального режима не требуются облачная учётная запись, ключи API или предварительная настройка.

[![Версия npm](https://img.shields.io/npm/v/tokentracker-cli.svg?color=blue)](https://www.npmjs.com/package/tokentracker-cli)
[![Загрузки npm](https://img.shields.io/npm/dm/tokentracker-cli.svg?color=brightgreen)](https://www.npmjs.com/package/tokentracker-cli)
[![Homebrew](https://img.shields.io/github/v/release/xiufengsun/TokenTracker?label=brew&color=F8B73E&logo=homebrew&logoColor=white)](https://github.com/xiufengsun/homebrew-tokentracker)
[![Лицензия MIT](https://img.shields.io/badge/License-MIT-green.svg)](https://opensource.org/licenses/MIT)
[![CLI](https://img.shields.io/badge/CLI-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-lightgrey.svg)](https://www.npmjs.com/package/tokentracker-cli)
[![Приложение macOS](https://img.shields.io/badge/macOS%20app-menu%20bar%20%2B%20widgets-lightgrey.svg?logo=apple&logoColor=white)](https://github.com/xiufengsun/TokenTracker/releases/latest)
[![Приложение Windows](https://img.shields.io/badge/Windows%20app-system%20tray-lightgrey.svg?logo=windows&logoColor=white)](https://github.com/xiufengsun/TokenTracker/releases/latest)
[![Звёзды GitHub](https://img.shields.io/github/stars/xiufengsun/TokenTracker?style=social)](https://github.com/xiufengsun/TokenTracker/stargazers)
[![В выпуске 阮一峰周刊 №393](https://img.shields.io/badge/Featured%20in-%E9%98%AE%E4%B8%80%E5%B3%B0%E5%91%A8%E5%88%8A%20%23393-FF6B35?logo=rss&logoColor=white)](https://github.com/ruanyf/weekly/blob/master/docs/issue-393.md)
[![Токены автора](https://srctyff5.us-east.insforge.app/functions/tokentracker-badge-svg?user_id=0652839f-d19f-4f67-af85-6b7675875443&metric=tokens&compact=1&label=author%20tokens)](https://github.com/xiufengsun/TokenTracker)

<br/>

<strong>📊 Панель статистики токенов в действии</strong>

<br/><br/>

<video src="https://github.com/user-attachments/assets/3275979d-bbed-4639-83e2-8b7d83bed6af" controls muted playsinline poster="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/dashboard-light.png" width="820"></video>

<br/><br/>

<table>
<tr>
<td width="58%"><img src="docs/screenshots/pet.png" alt="Питомец TokenTracker, реагирующий на реальную работу с ИИ" /></td>
<td width="42%"><img src="docs/screenshots/widgets-overview.png" alt="Виджеты TokenTracker: использование, активность, модели и лимиты" /></td>
</tr>
<tr>
<td><strong>🐾 Живой помощник на рабочем столе</strong><br/>Программирует, отмечает серии активных дней, следит за курсором и отдыхает вместе с вами.</td>
<td><strong>🧩 Четыре нативных виджета</strong><br/>Использование, тепловая карта активности, популярные модели и лимиты с одного взгляда.</td>
</tr>
</table>

<p>
  <img src="dashboard/public/achievements/token-titan.png" alt="Достижение «Титан токенов»" width="64" />
  <img src="dashboard/public/achievements/streak.png" alt="Достижение за серию активных дней" width="64" />
  <img src="dashboard/public/achievements/multitool.png" alt="Достижение за использование разных инструментов" width="64" />
  <img src="dashboard/public/achievements/night-owl.png" alt="Достижение «Сова»" width="64" />
  <img src="dashboard/public/achievements/project-devotion.png" alt="Достижение за работу над проектом" width="64" />
</p>

<strong>🏆 Получайте достижения за реальную работу над кодом.</strong>

<br/><br/>

<strong>🎬 Знакомство с TokenTracker</strong>

<br/><br/>

<video src="https://github.com/user-attachments/assets/efb89086-b7d7-4cb6-ae3c-3a6cb50188d2" controls muted playsinline poster="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/intro-film-poster.png" width="820">
  <img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/intro-film-poster.png" alt="Вступительный ролик TokenTracker" width="820" />
</video>

<br/><br/>

⭐ **Если TokenTracker экономит ваше время, [поставьте звезду на GitHub](https://github.com/xiufengsun/TokenTracker) — это поможет другим разработчикам найти проект.**

<br/>

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/M4M11XSNWD)

</div>

---

Проект тестируется с помощью BrowserStack.

---

## ⚡ Быстрый старт

> **Требования:** Node.js **20+** (CLI работает в macOS / Linux / Windows; нативное настольное приложение доступно для macOS (строка меню), Windows (системный трей) и Linux (AppImage, трей). Для чтения токенов Cursor используется системная утилита `sqlite3`, если она доступна, а в поддерживаемых версиях Node — запасной вариант `node:sqlite`).

```bash
npx tokentracker-cli
```

Готово. При первом запуске устанавливаются хуки, синхронизируются данные и открывается панель по адресу `http://localhost:7680`.

**Что вы получаете за 30 секунд:**
- 📊 Локальную панель на `localhost:7680` с динамикой использования, разбивкой по моделям и анализом стоимости.
- 🔌 Автоматическое обнаружение и настройку хуков установленных поддерживаемых инструментов ИИ.
- 🏠 Локальную обработку — журналы разбираются на вашем компьютере, учётная запись и ключи API не нужны.
- 🧩 *Необязательно:* вкладку Skills, где можно просматривать более 250 публичных навыков и синхронизировать их между Claude · Codex · Grok · Antigravity · Gemini · OpenCode · Hermes.

> **Предпочитаете нативное настольное приложение?**
> - **macOS** — [скачайте `TokenTrackerBar.dmg`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTrackerBar.dmg) и перетащите приложение в папку Applications. Значок состояния в строке меню, настольные виджеты и панель в WKWebView.
> - **Windows** — [скачайте `TokenTracker-Setup.exe`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTracker-Setup.exe) и запустите установщик для текущего пользователя (права администратора не нужны). Приложение в системном трее с панелью в WebView2. Переносимый ZIP также доступен на [странице релизов](https://github.com/xiufengsun/TokenTracker/releases/latest).
> - **Linux** — [скачайте `TokenTracker-linux-x86_64.AppImage`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTracker-linux-x86_64.AppImage), выполните `chmod +x` и запустите файл. Приложение в трее с панелью в окне WebKitGTK. GTK и WebKit входят в комплект, поэтому от дистрибутива нужна только современная glibc; для значка в трее GNOME требуется [расширение AppIndicator](https://extensions.gnome.org/extension/615/appindicator-support/). Пакеты `.deb` и `.rpm` также доступны на [странице релизов](https://github.com/xiufengsun/TokenTracker/releases/latest) — они используют системные библиотеки `webkit2gtk-4.1`, `gtk3` и appindicator, поэтому `.deb` не устанавливается в Debian 12 (используйте AppImage).

Установите CLI глобально, чтобы сократить команды:

```bash
npm i -g tokentracker-cli

tokentracker              # Открыть панель
tokentracker sync         # Ручная синхронизация
tokentracker status       # Проверить состояние хуков
tokentracker status --json     # Машиночитаемая сводка (для jq, ИИ-агентов)
tokentracker status --light    # Простая ASCII-таблица (CI / SSH, без анимации загрузки)
tokentracker doctor       # Диагностика
```

### 🍺 Homebrew (macOS)

Предпочитаете `brew`? Установите напрямую, без отдельного подключения tap:

```bash
# Приложение macOS для строки меню (DMG)
brew install --cask xiufengsun/tokentracker/tokentracker

# Только CLI
brew install xiufengsun/tokentracker/tokentracker
```

Для обновления выполните `brew upgrade --cask xiufengsun/tokentracker/tokentracker`. Tap автоматически обновляется в течение часа после каждого нового релиза.

### 🐧 Linux (AppImage, `.deb`, `.rpm`)

Каждый релиз включает все три формата. Автономный файл без пакетного менеджера:

```bash
chmod +x TokenTracker-linux-x86_64.AppImage
./TokenTracker-linux-x86_64.AppImage
```

Или установите через пакетный менеджер:

```bash
sudo apt install ./TokenTracker-linux-x86_64.deb    # Debian / Ubuntu
sudo dnf install ./TokenTracker-linux-x86_64.rpm    # Fedora / RHEL
```

> **Debian 12:** пакет `.deb` зависит от `libappindicator3-1`, который в Bookworm заменён на `libayatana-appindicator3-1`, поэтому `apt` откажется от установки. Используйте AppImage.

Все три формата включают собственную среду Node и панель. AppImage дополнительно содержит GTK3, WebKitGTK и appindicator, поэтому занимает около 120 МБ и не требует установки. Пакеты `.deb` и `.rpm` используют системные библиотеки `webkit2gtk-4.1`, `gtk3` и appindicator и занимают около 55 МБ. Протестировано в Arch с KDE Plasma. Для значка в трее GNOME требуется [расширение AppIndicator](https://extensions.gnome.org/extension/615/appindicator-support/); нажатие на значок открывает меню, а не окно (ограничение libayatana-appindicator).

Файл Arch `PKGBUILD` для локальной установки через pacman находится в `TokenTrackerLinux/packaging/arch/tokentracker-linux` — см. [`TokenTrackerLinux/README.md`](TokenTrackerLinux/README.md). В AUR он не опубликован.

---


## ✨ Возможности

- 🔌 **49 инструментов ИИ из коробки** — Claude Code, Codex CLI, AStudio, Cursor, Gemini CLI, Antigravity, Kiro, OpenCode, OpenSquilla, OpenClaw, Every Code, Hermes Agent, GitHub Copilot, Kimi Code, CodeBuddy, WorkBuddy, WorkBuddy AI, Grok Build, oh-my-pi, OmO, pi, free-pi, Dots, Prime Agent, Craft Agents, Reasonix, Muse Code, Kilo CLI, Kilo Code, Roo Code, Zed Agent, Goose, Droid, Mimo Code, DuMate, ZCode, Qoder, AnythingLLM Desktop, Claude Science, DeepSeek Harness, TRAE Work CN, LM Studio, Unsloth Studio, Devin CLI, Cline, MiniMax Code, Command Code, DeepAI Code, TRAE.
- 🏠 **Локальный режим в первую очередь** — работает на вашем компьютере. Журналы разбираются локально, без учётной записи или ключей API.
- 🚀 **Без предварительной настройки** — хуки устанавливаются автоматически при первом запуске. От запуска до панели — 30 секунд.
- 📊 **Наглядная панель** — динамика использования, разбивка стоимости по моделям, тепловая карта активности в стиле GitHub, привязка к проектам.
- 🖥️ **Нативное настольное приложение** — строка меню macOS (с виджетами) и системный трей Windows; у каждого свой встроенный сервер и панель в нативном WebView.
- 🐾 **Питомец на рабочем столе** — пиксельный помощник реагирует на реальную активность: работает, пока вы работаете, отмечает серии активных дней и спит, когда вы отдыхаете.
- 🎨 **4 настольных виджета** — закрепите на рабочем столе использование токенов (Usage), тепловую карту (Activity Heatmap), популярные модели (Top Models) и лимиты (Usage Limits).
- 🏆 **15 серий достижений** — превращайте ежедневное использование, серии активных дней, набор инструментов и моделей и другие вехи в коллекционные значки, которыми можно поделиться.
- 📈 **Лимиты использования в реальном времени** — окна квот Claude / Codex / Cursor / Gemini / Kimi / Kiro / Grok / Copilot / ZCode / OpenCode Go / Qoder / Qoder CN / Command Code / OpenKodo / Ark Coding Plan / Ark Agent Plan / Devin / Muse Code / Doubao; при временном закрытии локального приложения провайдера используются последние успешно полученные данные.
- **Пользовательские шлюзы с кредитами** — в локальной панели откройте **Settings → Usage & Limits → Custom credit service** для подключения шлюза с API использования по моделям. Панель и Dynamic Island в macOS отображают расход кредитов за день, неделю и месяц. Разверните карточку панели, чтобы увидеть до 31 дня расхода кредитов по данным биллинга или по оценке.
- 🟢 **Страница состояния сервисов** — актуальное состояние работы и сведения об инцидентах с 8 официальных страниц статуса провайдеров.
- 💰 **Расчёт стоимости** — цены более 2200 моделей из [LiteLLM](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json) (автоматическое ежедневное обновление), дополненные вручную заданными правилами для нишевых инструментов (Kiro, Cursor Composer, Kimi, CodeBuddy hy3). Кэш на диске на 24 часа и офлайн-снимок позволяют оценивать стоимость в USD даже без интернета. У моделей без опубликованной цены (например, Tencent hy3-preview) учитываются токены, но стоимость отображается как $0 до публикации тарифа провайдером.
- 🌐 **Необязательный рейтинг** — сравнивайте себя с разработчиками по всему миру, перетаскивайте столбцы, чтобы выделить интересующих провайдеров (участие только по вашему выбору, необходим вход в учётную запись).
- 🔄 **Статистика учётной записи на разных устройствах** — необязательная облачная синхронизация объединяет использование на ваших устройствах (ноутбук, ПК, сервер) в одной панели. По умолчанию отключена, локальный учёт работает независимо.
- 🧩 **Необязательная вкладка Skills** — просматривайте более 250 публичных навыков из `anthropics/skills`, `ComposioHQ/awesome-claude-skills`, `skills.sh` и любого добавленного репозитория GitHub; синхронизируйте их между Claude / Codex / Grok / Antigravity / Gemini / OpenCode / Hermes с именованными целями и отменой в одно нажатие.
- 🔒 **Конфиденциальность в приоритете** — только локальные метрики использования (счётчики токенов, временные метки и названия моделей). Запросы, ответы и код не покидают ваш компьютер.

---

## 🖼️ Демонстрация

<table>
<tr>
<td width="50%">

**Панель** — динамика использования, разбивка по моделям, анализ стоимости.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/dashboard-light.png" alt="Панель статистики" />

</td>
<td width="50%">

**Настольные виджеты** — закрепите статистику использования на рабочем столе.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/widgets-overview.png" alt="Настольные виджеты" />

</td>
</tr>
<tr>
<td width="50%">

**Приложение для строки меню** — анимированный Clawd и нативные панели.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/menubar.gif" alt="Приложение для строки меню" />

</td>
<td width="50%">

**Глобальный рейтинг** — сравнивайте результаты с разработчиками по всему миру.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/leaderboard.png" alt="Рейтинг" />

</td>
</tr>
<tr>
<td colspan="2">

**Менеджер навыков** — просматривайте более 250 публичных навыков из GitHub и `skills.sh`, устанавливайте один раз и синхронизируйте между Claude / Codex / AStudio / Grok / Antigravity / Gemini / OpenCode / Hermes. Переключатели для каждой цели, отмена в одно нажатие, без ручного копирования файлов.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/skills.png" alt="Менеджер навыков" />

</td>
</tr>
<tr>
<td colspan="2">

**Питомец на рабочем столе** — пиксельный помощник поверх рабочего стола, который реагирует на реальный расход токенов: программирует, пока вы программируете, отмечает серии активных дней и спит, когда вы отдыхаете. Импортируйте питомцев сообщества с [codex-pets.net](https://codex-pets.net) по ссылке или из архива `.codex-pet.zip`. Питомцы V2 даже поворачивают голову вслед за курсором в 16 направлениях. macOS, Windows и веб-версия.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/pet.png" alt="Питомец на рабочем столе" />

</td>
</tr>
<tr>
<td colspan="2">

**Достижения** — 15 серий превращают вехи использования, серии активных дней, инструменты и модели в коллекционные значки, с отображением прогресса до получения каждого.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/achievements.png" alt="Достижения TokenTracker" />

</td>
</tr>
</table>

---

## 🔌 Поддерживаемые инструменты ИИ

| Инструмент | Обнаружение | Способ |
|---|---|---|
| **Claude Code** | ✅ Авто | Хук SessionEnd в `settings.json` |
| **Codex CLI** | ✅ Авто | Хук notify в TOML-конфигурации `config.toml` |
| **AStudio** | ✅ Авто | Хук notify в TOML-конфигурации `config.toml` |
| **Cursor** | ✅ Авто | API и токен авторизации из SQLite |
| **Kiro** | ✅ Авто | Комбинация SQLite и JSONL |
| **Gemini CLI** | ✅ Авто | Хук SessionEnd |
| **OpenCode** | ✅ Авто | Система плагинов и SQLite |
| **OpenSquilla** | ✅ Авто | Пассивное чтение SQLite с завершёнными данными об использовании моделей из настольного приложения (`%APPDATA%\@opensquilla\desktop-electron\opensquilla\state\sessions.db`) или CLI (`~/.opensquilla/state/sessions.db`); читаются только временные метки, идентификаторы моделей и счётчики токенов. Путь можно переопределить через `TOKENTRACKER_OPENSQUILLA_DB` |
| **OpenClaw** | ✅ Авто | Плагин сессий |
| **Every Code** | ✅ Авто | Хук notify в TOML |
| **Hermes Agent** | ✅ Авто | Таблица сессий SQLite (`~/.hermes/state.db`) |
| **GitHub Copilot App / CLI** | ✅ Авто | Единый учёт использования по запросам в SQLite (`~/.copilot/session-store.db`); историческая база настольного приложения служит исходным уровнем |
| **GitHub Copilot Chat (расширение) / устаревший CLI** | ✅ Авто | Файловый экспортёр OpenTelemetry (`COPILOT_OTEL_FILE_EXPORTER_PATH`) |
| **Kimi Code** | ✅ Авто | Пассивное чтение `wire.jsonl` (`~/.kimi/sessions/**/wire.jsonl`) |
| **oh-my-pi (Pi Coding Agent)** | ✅ Авто | Пассивное чтение (`~/.omp/agent/sessions/**/*.jsonl`) и управляемое расширение уведомлений, которое `tokentracker init` записывает в `~/.omp/agent/extensions/tokentracker-notify.ts` для почти мгновенной синхронизации (пропускается, если уже есть неуправляемый одноимённый файл; удаляется через `tokentracker uninstall`, только пока остаётся управляемым) |
| **CodeBuddy** (Tencent) | ✅ Авто | Хук SessionEnd в `~/.codebuddy/settings.json` (форк Claude Code) |
| **WorkBuddy** (Tencent) | ✅ Авто | Хук SessionEnd в `~/.workbuddy/settings.json` (форк Claude Code) и пассивное сканирование `projects/**/*.jsonl` |
| **WorkBuddy AI** | ✅ Авто | Международная сборка: хуки и пассивный учёт использования в `~/.workbuddy-ai`; путь можно переопределить через `WORKBUDDY_AI_HOME` |
| **Grok Build** (xAI) | ✅ Авто | Хук SessionEnd и пассивное сканирование `updates.jsonl` / `signals.json` (`~/.grok/sessions/**/`) |
| **Kilo CLI** (kilo.ai) | ✅ Авто | Пассивное чтение SQLite (`~/.local/share/kilo/kilo.db`, схема форка OpenCode) |
| **Kilo Code** (расширение VS Code) | ✅ Авто | Пассивное чтение `ui_messages.json` (globalStorage Cursor/Code/CodeBuddy/Windsurf) |
| **Antigravity** | ✅ Авто | Пассивное чтение SQLite и журналов сессий (`~/.gemini/{antigravity,antigravity-ide,antigravity-insiders,antigravity-cli}/{conversations,brain}`), включая CLI-сессии, сохранённые только в БД, профили T3 Code в `~/.t3/userdata/providers/antigravity/*/antigravity-acp/` и [сессии Orca agy](docs/antigravity-limits.md#local-transcript-discovery). [Просмотр сессий и их возобновление в CLI](docs/antigravity-sessions.md); см. [доступ к квотам и настройку связки ключей Linux](docs/antigravity-limits.md). Запросы квот можно отключить через `TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA=1` |
| **OmO** | ✅ Авто | Пассивное чтение (`~/.omo/agent/sessions/**/*.jsonl`, включая журналы дочерних агентов). Формат сессий совпадает с oh-my-pi, но корневой каталог установки, пространство имён курсоров и метка источника отдельные, поэтому их можно учитывать параллельно. Токены рассуждений отражаются как подмножество выходных токенов (по соглашению Codex), без двойного списания |
| **pi** (`@mariozechner/pi-coding-agent`) | ✅ Авто | Пассивное чтение (`~/.pi/agent/sessions/**/*.jsonl`, с учётом журналов форка pi-subagents) и просмотр сессий (возобновление через `pi --session <id>`) |
| **free-pi** (`npx free-pi-cli`) | ✅ Авто | Чтение файлов формата pi `~/.free-pi/agent/sessions/<project>/*.jsonl` с отдельной меткой источника `free-pi`. Читаются счётчики токенов, идентификаторы моделей, временные метки и рабочий каталог сессии `cwd` для локальной привязки к проекту. Кэшированный ввод учитывается отдельно; `usage.reasoningTokens` входит в вывод и никогда не прибавляется дважды. Путь можно переопределить через `TOKENTRACKER_FREE_PI_HOME` или `TOKENTRACKER_FREE_PI_AGENT_DIR`. |
| **Dots (Dots Studio)** | ✅ Авто | Использует разделение провайдеров pi (источник `pi-dots`, тот же пассивный механизм чтения), отдельного хука нет. Эта интеграция учитывает Dots Studio через pi, а не персонального помощника ChatGPT Dot. |
| **Prime Agent** | ✅ Авто | Пассивное чтение только метаданных использования (`~/.prime/agent/sessions/*.jsonl`; читаются показатели использования, модель, провайдер и временные метки, но не запросы и ответы) |
| **Craft Agents** | ✅ Авто | Пассивное чтение сессий (`~/.craft-agent` и журналы сессий рабочих пространств) |
| **Reasonix** | ✅ Авто | Пассивное чтение телеметрии (`~/.reasonix/**/*.jsonl.telemetry.json`) |
| **Muse Code** | ✅ Авто | Пассивное чтение сессий (`~/.local/share/muse/sessions/**/session.jsonl`; путь можно переопределить через `TOKENTRACKER_MUSE_HOME`) |
| **Roo Code** (расширение VS Code) | ✅ Авто | Пассивное чтение `ui_messages.json` (`rooveterinaryinc.roo-cline`) |
| **Zed Agent** | ✅ Авто | Пассивное чтение SQLite (`threads.db`, все провайдеры — и облачный `zed.dev`, и собственные) |
| **Goose** (Block) | ✅ Авто | Пассивное чтение SQLite (`sessions.db`, приращения накопленных счётчиков) |
| **Droid** (Factory) | ✅ Авто | Пассивное чтение сессий (`~/.factory/sessions/**/settings.json`, приращения накопленных счётчиков) |
| **Mimo Code** (mimocode) | ✅ Авто | Пассивное чтение SQLite (`~/.local/share/mimocode/mimocode.db`, схема форка OpenCode; учитываются только собственные шаги mimo, скопированная история Claude/claude-mem исключается) |
| **DuMate** (Baidu) | Авто | Пассивное чтение SQLite OpenCode (`%APPDATA%/qianfan-desktop-app/qianfan_desk_xdg/*/data/opencode/opencode.db`); отдельный источник `dumate` с дедупликацией копий при переустановке. Путь можно переопределить через `TOKENTRACKER_DUMATE_HOME`. См. [учёт DuMate](docs/dumate.md) |
| **ZCode** (Z.ai) | ✅ Авто | Пассивное чтение SQLite (`~/.zcode/cli/db/db.sqlite`, схема форка OpenCode; учитываются только шаги Z.ai/BigModel GLM, встроенные дочерние агенты Claude/Codex/Gemini исключаются) |
| **Qoder** | ✅ Авто | Пассивное чтение SQLite (`Qoder/SharedClientCache/cache/db/local.db`; читается `token_info` ассистента, кэшированный ввод выделяется отдельно, текст запросов и ответов не читается), а также лимиты Plan Credits и Ultimate Free Calls из локальной сессии Qoder. Для квот Qoder Desktop 0.4.x запасным вариантом служит чтение конца локальных файлов `main.log` / `renderer.log` в поисках сводки использования аккаунта (см. [лимиты Qoder Desktop](docs/qoder-desktop-limits.md)). Qoder CN (国内版, `QoderCN/SharedClientCache/cache/db/local.db`) учитывается отдельным источником с квотами от `qoder.com.cn`. |
| **LM Studio** | ✅ Авто | Пассивное рекурсивное чтение `~/.lmstudio/server-logs/**/*.log`; из записей Chat Completions и Responses API читаются только идентификаторы финальных ответов, модели, временные метки и числовые счётчики `usage`. Дублирующиеся идентификаторы ответов учитываются один раз, тела запросов и ответов не сохраняются. Эти журналы сервера разработчика охватывают локальное выполнение моделей (инференс) и LM Link без дополнительной стоимости API, но не выставление счетов Bionic Secure Cloud. |
| **Unsloth Studio** | ✅ Авто | Пассивное чтение SQLite `$UNSLOTH_STUDIO_HOME/studio.db` (по умолчанию `~/.unsloth/studio/studio.db`). Читаются только числовые метаданные `contextUsage` и `api_usage_events` без содержимого; запросы, ответы, вложения, субъекты API, учётные данные и метрики обучения исключаются. Локальные вызовы бесплатны; для известных платных маршрутов стоимость токенов оценивается по модели, фактически предоставившей ответ. |
| **Ollama** | ⚙️ По выбору | Ollama не хранит историю токенов, поэтому команда `tokentracker ollama-proxy enable` устанавливает прозрачный прокси на `:11434` (Ollama переносится на `127.0.0.1:11435`, либо сохраняет `*:11434` при доступе из сети — тогда прокси привязывается к конкретным адресам loopback/LAN). Учитываются вызовы нативных, OpenAI- и Anthropic-совместимых конечных точек. В `ollama-usage.jsonl` записываются только модель и число токенов, но не запросы или ответы. Нулевая стоимость. |
| **MLX-LM** | ✅ Авто | `init` добавляет небольшой хук импорта Python (`.pth`) в каждое окружение с `mlx_lm` (инструменты uv, pipx, Homebrew, `TOKENTRACKER_MLX_SITE_PACKAGES`). Он оборачивает `load`, `stream_generate` и ответы сервера для записи только модели и количества токенов (`mlx-usage.jsonl`). Нулевая стоимость; `uninstall` удаляет хук. |
| **AnythingLLM Desktop** | ✅ Авто | Пассивное чтение SQLite (`anythingllm-desktop/storage/anythingllm.db`; читаются только метрики токенов по сообщениям, но не запросы или ответы) |
| **Devin CLI** (Cognition) | ✅ Авто | Пассивное чтение SQLite (`$XDG_DATA_HOME/devin/cli/sessions.db`, по умолчанию `~/.local/share/devin/cli/sessions.db`; читаются метрики использования по запросам с дедупликацией по `request_id`, без двойного учёта повторов/форков/копий после сжатия, с использованием записанной модели генерации, но без запросов, ответов и `cogs_json`). Для моделей Devin (`swe-2`, `swe-2-high`, `compactor`) сейчас нет цен, поэтому токены учитываются, но исключаются из оценки стоимости — сумма $0 не означает бесплатное использование. Нативный каталог данных Windows неизвестен; установка WSL читается через `\\wsl$`. |
| **Cline** (CLI v3 / настольное приложение) | ✅ Авто | Пассивное чтение (`~/.cline/data/sessions/<id>/*.messages.json`). Метрики `metrics` отражают приращения использования на шаг: `inputTokens` уже включает чтение и запись кэша, а `outputTokens` — рассуждения, поэтому кэшированный префикс вычитается и рассуждения не оплачиваются дважды. Если Cline сообщает собственную стоимость вызова `cost`, используется она. Моделям шлюза `cline-free/*` и `cline-pass/*` назначена цена $0. Формат globalStorage расширения VS Code не читается. Переопределение пути: `TOKENTRACKER_CLINE_SESSIONS_DIR`, `TOKENTRACKER_CLINE_DATA_DIR`, `TOKENTRACKER_CLINE_HOME`, `CLINE_SESSION_DATA_DIR`, `CLINE_DATA_DIR` или `CLINE_DIR` |
| **MiniMax Code** | ✅ Авто | Пассивное чтение (`~/.minimax/v2/sessions/YYYY/MM/DD/<session>/messages.jsonl`). Дедупликация по `message_id`, для каждого сообщения записывается модель вышестоящего провайдера, выбранная при маршрутизации; всегда нулевая `usage.cost` игнорируется в пользу стандартных цен моделей. Путь можно переопределить через `TOKENTRACKER_MINIMAX_HOME` |
| **Command Code** | ✅ Авто | Пассивное чтение сессий (`~/.commandcode/projects/<cwd-slug>/<session-id>.jsonl`; снимки `*.checkpoints.jsonl` и сопутствующие файлы `.prompts.` пропускаются). Локальное сканирование журналов с извлечением выбранных метаданных использования, включая счётчики токенов и отображаемую CLI оценку `costUsd`. Для расчёта стоимости Token Tracker применяет общую таблицу цен моделей. Чтение и запись кэша вычитаются из ввода, включающего кэш, чтобы избежать двойного учёта. Token Tracker не сохраняет и не отправляет на сервер тела запросов, ответов или код. Путь можно переопределить через `TOKENTRACKER_COMMANDCODE_HOME` |
| **DeepAI Code** | ✅ Авто | Пассивное чтение встроенных в DeepAI Code сессий формата pi (`~/.deepai-code/userdata/deepai/pi/*/sessions/**/*.jsonl`). Используется соглашение pi об учёте (кэшированный ввод отдельно, `usage.reasoning` составляет подмножество выхода и никогда не учитывается дважды) с изолированным пространством имён курсоров `deepai`, отдельным от состояния `pi`. DeepAI выставляет счета в рамках плана, а приложение всегда сообщает `usage.cost.total = 0`, поэтому блок стоимости игнорируется и применяются стандартные цены моделей. Читаются только счётчики токенов, идентификаторы моделей и временные метки. Путь можно переопределить через `TOKENTRACKER_DEEPAI_CODE_USERDATA` или `TOKENTRACKER_DEEPAI_CODE_AGENT_DIR` |
| **Claude Science** | ✅ Авто | Пассивное чтение SQLite (`~/.claude-science/operon-cli.db`; только счётчики токенов из таблицы `frames`, но не запросы, артефакты или исследовательские материалы). Нативной сборки Windows нет — на Windows приложение работает в WSL, откуда и читаются данные. |
| **DeepSeek Harness** | ✅ Авто | Пассивное чтение сессий (`~/.dsh/sessions/**/session[.vN].jsonl[.zstd]`; разбор заголовка сессии и событий ассистента, поддержка распаковки многофреймового zstd). Также выводит в разделе Sessions строку на сессию: дочерние агенты группируются под родительской сессией, созданный из неё форк отражается как ветвь, а повторённые сообщения относятся к журналу, в котором они созданы, чтобы токены родительской сессии не учитывались дважды. |
| **TRAE (международная версия)** | ✅ Авто | Локальные метаданные использования TRAE / TRAE SOLO в SQLCipher, по умолчанию с общим ключом приложения; возможно переопределение через `TOKENTRACKER_TRAE_SQLCIPHER_KEY`. Без обращений к API провайдера. См. [настройку и ограничения](docs/trae.md). |
| **TRAE Work CN** | ✅ Авто | **Требует явного включения: установите `TOKENTRACKER_TRAE_CN_USAGE=1`.** Чтение использования передаёт локально сохранённый токен авторизации входа внутреннему API TRAE, поэтому до включения ничего не отправляется. После включения: в подходящей нефоновой синхронизации при наличии локальной авторизации TRAE Work CN читаются данные о расходе токенов сессий из приложения macOS / Windows, в котором выполнен вход; внутренний API может измениться. |
| **Doubao** (豆包 Desktop) | ✅ Только лимиты | Использует локальную авторизацию приложения Doubao: расшифровывает хранилище cookies Chromium (`~/Library/Application Support/Doubao/**/Cookies`, разблокировка через элемент связки ключей `Doubao Safe Storage` — macOS один раз запрашивает разрешение) и обращается к собственным конечным точкам квот подписки Doubao. Отображает кредитные окна за 5 часов, 7 дней и месяц плана. Doubao не предоставляет учёт на уровне токенов, поэтому этот провайдер не добавляет расход токенов. Переопределение через `DOUBAO_COOKIE` (ручной cookie, имеет приоритет) или `DOUBAO_HOME` (каталог данных). См. [лимиты Doubao](docs/doubao-limits.md) |

> **Нужно ли устанавливать плагины или хуки вручную?** Нет. При первом запуске `tokentracker` (или `tokentracker init`) выполняет всё необходимое:
> - **Инструменты с хуками** (Claude Code, Codex, AStudio, Gemini, Every Code, **CodeBuddy**, **WorkBuddy**, **Grok Build**) — записывается хук SessionEnd или запись notify в TOML-конфигурацию самого инструмента.
> - **Инструменты с плагинами** (OpenCode, **OpenClaw**) — плагины входят в npm-пакет. Плагин сессий OpenClaw находится в `~/.tokentracker/tracker/openclaw-plugin/openclaw-session-sync/`; он подключается и включается через собственный CLI OpenClaw, затем устанавливается `hooks.allowConversationAccess=true`, чтобы OpenClaw разрешал событие завершения сессии, запускающее синхронизацию. Дополнительная загрузка и ручное копирование не требуются.
> - **oh-my-pi** — пассивное сканирование сессий всегда является источником учёта токенов и расходов (`~/.omp/agent/sessions/**/*.jsonl`). При обнаружении OMP команда `tokentracker init` также записывает управляемое расширение уведомлений в `~/.omp/agent/extensions/tokentracker-notify.ts`, чтобы шаги могли запускать синхронизацию почти в реальном времени. Файл считается управляемым только при наличии метки TokenTracker; существующее одноимённое расширение пользователя не перезаписывается и не удаляется. `tokentracker uninstall` удаляет расширение, только пока оно управляется TokenTracker.
> - **Структура сессий Free Pi** — Free Pi CLI 0.6.34 [хранит основные сессии по проектам](https://github.com/dennisonbertram/free-pi-cli/blob/d95d0cb7691b70f51163a05993214f3976d01a55/src/pi-launch.ts#L775-L779). Его [встроенные дочерние агенты выполняются в памяти](https://github.com/dennisonbertram/free-pi-cli/blob/d95d0cb7691b70f51163a05993214f3976d01a55/src/subagents.ts#L379-L391), поэтому в отличие от механизма чтения pi, free-pi не сканирует вложенные файлы дочерних агентов.
> - **Общие сессии Pi и Free Pi** — при обычной синхронизации приоритет отдаётся включённому механизму чтения pi, oh-my-pi или OmO, которому принадлежит общий каталог сессий. Автоматическая синхронизация с заданной областью (`sync --auto --from-notify --source=free-pi` или `--from-retry` вместо `--from-notify`) может передать общий каталог pi источнику free-pi. Ранее учтённые данные сохраняют исходную метку источника. Оба механизма используют проверенный прогресс чтения файлов и устраняют дубликаты скопированных шагов в пределах сохранённой истории (до 10 000 последних идентификаторов сообщений на механизм). Более старые или непроверенные скопированные идентификаторы могут быть учтены повторно. Раздельные установки остаются независимыми. Один только параметр `--source` не меняет принадлежность; включённый механизм oh-my-pi или OmO сохраняет её, даже если выходит за пределы области синхронизации.
> - **OmO** — только пассивное сканирование сессий (`~/.omo/agent/sessions/**/*.jsonl`, включая вложенные журналы дочерних агентов). Плагин или хук не устанавливается. Переопределение пути в порядке приоритета: `TOKENTRACKER_OMO_AGENT_DIR`, затем `TOKENTRACKER_OMO_HOME` / `OMO_HOME` (с добавлением `/agent`). `PI_CONFIG_DIR` и `PI_CODING_AGENT_DIR` не учитываются: они относятся к pi/omp.
> - **Cline** — только пассивное сканирование сессий (`~/.cline/data/sessions/<id>/*.messages.json`, CLI v3 / настольное приложение Cline; globalStorage расширения VS Code относится к отдельной старой установке и не читается). Хук не устанавливается. Метрики `metrics` отражают приращения использования по шагам; `inputTokens` уже содержит чтение и запись кэша, поэтому оплачивается только некэшированный остаток. Переопределение пути в порядке приоритета: `TOKENTRACKER_CLINE_SESSIONS_DIR`, `TOKENTRACKER_CLINE_DATA_DIR`, `TOKENTRACKER_CLINE_HOME`, затем собственные переменные Cline: `CLINE_SESSION_DATA_DIR`, `CLINE_DATA_DIR`, `CLINE_DIR`.
> - **Пассивное чтение** (Cursor, Kiro, Hermes, Kimi Code, Copilot, **Grok Build**, **OmO**, **pi**, **free-pi**, **Craft Agents**, **Reasonix**, **Muse Code**, **Kilo CLI**, **Kilo Code**, **Roo Code**, **Antigravity**, **Zed Agent**, **Goose**, **Droid**, **Mimo Code**, **DuMate**, **ZCode**, **Qoder**, **LM Studio**, **Unsloth Studio**, **OpenSquilla**, **AnythingLLM Desktop**, **Devin CLI**, **MiniMax Code**, **DeepAI Code**, **Claude Science**, **DeepSeek Harness**, **Cline**) — в эти инструменты ничего не устанавливается. Читаются только файлы, которые они уже создают (SQLite, JSONL, экспорт OTEL, журналы сессий). Использование Copilot App / CLI читается по запросам из `~/.copilot/session-store.db`; `data.db` служит единовременной исходной точкой исторического учёта и после перехода к основному хранилищу остаётся только для наблюдения; расширение Chat и устаревший CLI продолжают использовать OTEL. TokenTracker согласует источники, чтобы повторяющиеся запросы учитывались один раз. Смешанное использование App/CLI до перехода сохраняется как агрегат `github-copilot-legacy`, без предположений о модели запроса.
> - **Оценка Grok Build** — текущая локальная телеметрия содержит накопленное значение `totalTokens` в `updates.jsonl`, но не стабильное разделение ввода/вывода/кэша; `signals.json` остаётся запасным источником со снимками `contextTokensUsed`. До доступности данных об использовании по каждому вызову стоимость Grok рассчитывается приблизительно.
> - **Доли продуктов Grok** — карточка лимитов Grok показывает общий недельный или месячный пул в виде одной полосы. Основной показатель следует настройке Used / Remaining (использовано / осталось), как и у других провайдеров. Разверните карточку (нажмите на неё в строке меню macOS), чтобы увидеть долю каждого продукта (Grok Build, Chat, Voice, Imagine и других продуктов, о которых сообщает API биллинга). Эти проценты — доли израсходованного объёма, а не отдельные квоты, поэтому в режиме Remaining их сумма не равна основному показателю. Полоса с разбивкой на сегменты отображается в режиме Used.
>
> В любое время запустите `tokentracker status`, чтобы проверить состояние интеграций. Если указано `skipped`, столбец `detail` поясняет причину (например, CLI отсутствует в `PATH` или невозможно прочитать конфигурацию).
>
> Подробнее: [интеграция OpenClaw и устранение неполадок](docs/openclaw-integration.md).

Не нашли свой инструмент? [Откройте issue](https://github.com/xiufengsun/TokenTracker/issues/new) — часто для добавления нового провайдера достаточно одного файла обработчика.

---

## 🆚 Почему TokenTracker? <a id="ccusage-alternative"></a>

> **Ищете настольное приложение с виджетами и наглядной панелью?** TokenTracker сочетает локальный разбор журналов разных инструментов программирования с ИИ, нативные настольные приложения, виджеты, отслеживание квот провайдеров и необязательную облачную синхронизацию.

| Возможность | **[TokenTracker](https://github.com/xiufengsun/TokenTracker)** | **[ccusage](https://github.com/ccusage/ccusage)** | **[Tokscale](https://github.com/junhoyeo/tokscale)** |
|---|:---:|:---:|:---:|
| **Поддерживаемые инструменты ИИ** | **49** | Несколько агентов | Несколько агентов |
| **Основной интерфейс** | Настольные приложения и веб-панель | CLI в терминале | TUI и CLI в терминале |
| **Локальный анализ** | ✅ | ✅ | ✅ |
| **Нативные настольные приложения** | ✅ macOS, Windows, Linux | ❌ | ❌ |
| **Виджеты рабочего стола** | ✅ 4 виджета | ❌ | ❌ |
| **Отслеживание лимитов** | ✅ 19 провайдеров | Ограничено (блоки Claude) | Несколько провайдеров |
| **Аналитика в терминале** | Базовый CLI (`status`, `--json`) | Развёрнутые отчёты CLI | Интерактивные TUI и CLI |
| **Экспорт в JSON** | ✅ | ✅ | ✅ |
| **Публичный рейтинг** | Необязателен (по выбору) | ❌ | Необязателен (`submit`) |

---

## 🏗️ Как это работает

```mermaid
flowchart LR
    A["Инструменты программирования с ИИ<br/>Claude Code · Codex · AStudio · Cursor · Gemini · Kiro<br/>OpenCode · OpenClaw · Every Code · Hermes · Copilot<br/>Kimi Code · CodeBuddy · WorkBuddy · Grok Build · Kilo CLI · Kilo Code<br/>Antigravity · oh-my-pi · OmO · pi · free-pi · Dots · Craft · Roo · Zed · Goose · Droid · Mimo · DuMate · ZCode · Qoder · AnythingLLM · Claude Science · DeepSeek Harness · TRAE · TRAE Work CN · LM Studio · Unsloth Studio · Devin CLI · Cline · MiniMax Code · Command Code · DeepAI Code"]
    A -->|Срабатывание хуков| B[Token Tracker]
    B -->|Разбор журналов<br/>30-минутные интервалы UTC| C[(Локальная SQLite)]
    C --> D[Веб-панель]
    C --> E[Приложение в строке меню]
    C --> F[Настольные виджеты]
    C -.->|По выбору| G[(Облачный рейтинг)]
```

1. Инструменты ИИ с CLI создают журналы при обычной работе.
2. Лёгкие хуки замечают изменения и запускают синхронизацию (Cursor использует API вместо хуков).
3. Счётчики токенов разбираются локально — запросы, ответы и код не сохраняются и не отправляются на сервер.
4. Данные агрегируются в 30-минутные интервалы UTC.
5. Панель, приложение в строке меню и виджеты читают один и тот же локальный снимок.

---

Локальные функции остаются бесплатными и открытыми. Необязательный [TokenTracker Cloud](https://www.tokentracker.cc/cloud) — официально размещённый сервис аналитики на разных устройствах; тарифы, пробный период и правила перехода описаны в [руководстве по Cloud](docs/cloud-guide.md). Оформление платной подписки уже доступно. Для возобновляемой подписки и доступа на фиксированный срок действует одинаковая базовая цена в USD по всему миру: 4,99 USD в месяц или 39,99 USD в год до налогов при оформлении (итоговая сумма отображается в Waffo). ПО для самостоятельного размещения бесплатно, за инфраструктуру и обслуживание отвечает владелец развёртывания; полноценная установка пока доступна как [техническая предварительная версия](docs/self-hosting.md).

## 🛡️ Конфиденциальность

> 📄 **[Полная политика конфиденциальности](docs/PRIVACY.md)** — все сетевые запросы, которые может выполнять приложение, данные в каждом запросе и способы их отключения.

TokenTracker обрабатывает данные об использовании локально. Он не собирает и не отправляет на сервер запросы, код или ответы моделей.

| Защита | Описание |
|---|---|
| **Без сбора кода и запросов** | TokenTracker разбирает локальные журналы, извлекая счётчики токенов и временные метки. Запросы, ответы, код и содержимое бесед никогда не сохраняются и не отправляются на сервер. |
| **Локальный режим по умолчанию** | Учёт использования работает целиком на вашем компьютере. Учётная запись, вход и ключи API не требуются. Облачная синхронизация и публичный рейтинг включаются только по вашему выбору. |
| **Доступен для проверки** | Открытый исходный код. См. [`src/lib/rollout.js`](src/lib/rollout.js): извлекаются только числовые показатели, временные метки и названия моделей. |
| **Прозрачная сетевая активность** | Полностью раскрыта в [политике конфиденциальности](docs/PRIVACY.md). По умолчанию запросы ограничены прямой проверкой квот провайдеров (с учётными данными, уже имеющимися на компьютере), количеством звёзд GitHub, проверкой обновлений, обновлением цен (`raw.githubusercontent.com`) и анонимной телеметрией (ежедневный сигнал активности и просмотры страниц PostHog, а также необязательные отчёты об ошибках Sentry при настроенном DSN; вся телеметрия отключается через `TOKENTRACKER_NO_TELEMETRY=1` или `DO_NOT_TRACK=1`). Телеметрия не включает счётчики токенов, модели, запросы или код. |

---

## 📦 Конфигурация

Большинству пользователей менять настройки не нужно: значения по умолчанию подходят для обычного использования. Для расширенной конфигурации:

| Переменная | Описание | По умолчанию |
|---|---|---|
| `TOKENTRACKER_DEBUG` | Включить отладочный вывод (`1`) | — |
| `TOKENTRACKER_NO_TELEMETRY` | Отключить всю анонимную телеметрию: ежедневный сигнал активности и аналитику панели (`1` отключает; стандарт `DO_NOT_TRACK` также учитывается) | — |
| `TOKENTRACKER_HTTP_TIMEOUT_MS` | Тайм-аут HTTP в миллисекундах | `20000` |
| `TOKENTRACKER_DISABLE_GIT_ATTRIBUTION` | Отключить привязку коммитов Git (`1`). При привязке выполняется `git log` в рабочем каталоге каждой недавней сессии. Отключение полностью исключает обращение TokenTracker к каталогам ваших проектов; в разделе Outcomes останутся только результаты, записанные вручную | — |
| `TOKENTRACKER_GIT_ATTRIBUTION_PROTECTED_DIRS` | Разрешить привязке Git заходить в защищённые macOS TCC каталоги (`1`). По умолчанию сессии в `~/Documents`, `~/Downloads`, `~/Desktop`, `~/Library`, медиакаталогах и `/Volumes` пропускаются, так как macOS отдельно запрашивает доступ к каждому из них. Включайте, только если ваши репозитории хранятся там и вы готовы предоставлять доступ | — |
| `TOKENTRACKER_WSL_MODE` | Правила выбора установок при работе с WSL в Windows (для объединения нативных установок и установок WSL). `wsl-first` (приоритет WSL), `native-first`, `wsl-only`, `native-only`, `both` (объединить обе установки) | `wsl-first` |
| `CODEX_HOME` | Переопределить каталог Codex CLI | `~/.codex` |
| `TOKENTRACKER_ACODE_HOME` | Переопределить каталог AStudio | `~/.acode` |
| `GEMINI_HOME` | Переопределить каталог Gemini CLI | `~/.gemini` |
| `TOKENTRACKER_GROK_HOME` | Переопределить каталог Grok Build для интеграции Grok и менеджера навыков | `~/.grok` |
| `GROK_HOME` | Устаревшее переопределение каталога Grok Build, применяется при отсутствии `TOKENTRACKER_GROK_HOME` | `~/.grok` |
| `TOKENTRACKER_ANTIGRAVITY_HOME` | Использовать один заданный каталог Skills в Antigravity (иначе автоматически обнаруживаются `~/.gemini/antigravity` и `~/.gemini/antigravity-ide`) | авто |
| `TOKENTRACKER_T3_HOME` | Переопределить каталог состояния T3 Code, используемый для автоматического обнаружения профилей Antigravity (`agy`). Запасной вариант — собственная переменная T3 Code `T3CODE_HOME` | `~/.t3` или `$T3CODE_HOME` |
| `TOKENTRACKER_LMSTUDIO_HOME` | Переопределить каталог данных LM Studio для пассивного чтения журналов сервера | `~/.lmstudio` |
| `TOKENTRACKER_UNSLOTH_DB` | Переопределить файл БД Unsloth Studio для пассивного учёта использования | `$UNSLOTH_STUDIO_HOME/studio.db` |
| `TOKENTRACKER_OPENSQUILLA_DB` | Переопределить базу сессий OpenSquilla для пассивного учёта | `state/sessions.db` профиля Desktop или CLI |
| `TOKENTRACKER_DEVIN_DB` | Переопределить файл БД Devin CLI для пассивного учёта | `$XDG_DATA_HOME/devin/cli/sessions.db` |
| `TOKENTRACKER_MINIMAX_HOME` | Переопределить каталог данных MiniMax Code для пассивного учёта | `~/.minimax` |
| `TOKENTRACKER_COMMANDCODE_HOME` | Переопределить каталог данных Command Code (`cmd`) для пассивного чтения сессий | `~/.commandcode` |
| `TOKENTRACKER_DEEPAI_CODE_USERDATA` | Переопределить корневой каталог пользовательских данных DeepAI Code для пассивного чтения сессий | `~/.deepai-code/userdata` |
| `TOKENTRACKER_DEEPAI_CODE_AGENT_DIR` | Переопределить каталог одного встроенного агента pi DeepAI Code | авто |
| `TOKENTRACKER_FREE_PI_HOME` | Переопределить корневой каталог free-pi для пассивного чтения сессий | `~/.free-pi` |
| `TOKENTRACKER_FREE_PI_AGENT_DIR` | Переопределить каталог агента free-pi (`~/.free-pi/agent`) | авто |

### Офлайн-перенос статистики использования

В локальной панели откройте **Settings → App → Local data**. Экспортируйте статистику использования с одного компьютера, выберите этот JSON-файл на другом, проверьте предварительный просмотр и подтвердите объединение. Импортированные компьютеры появятся в существующем селекторе устройств и карточке распределения по устройствам. Удалить импортированный источник можно на той же странице настроек.

Предварительные итоги и доли устройств отображаются в соответствии с текущей выбранной метрикой панели; исходные счётчики сохраняются в снимке. При выборе такого устройства доступна разбивка контекста. Аналитика проектов, сессий и результатов остаётся локальной для текущего компьютера; при наличии офлайн-источников отображается уведомление об области охвата.

Более новый полный снимок заменяет прежний снимок этого компьютера; повторный импорт того же файла не прибавляет использование. Экспорт включает только сохранённую историю на уровне этого устройства: счётчики токенов, инструменты, модели, интервалы времени и метку устройства. Импортированные источники, учётные данные, запросы, данные проектов/сессий и использование Cursor/TRAE CN на уровне аккаунта исключаются. Импортированные снимки остаются локальными и не попадают в очередь облачной загрузки. Переносите файлы только между компьютерами с независимыми историями: скопированные сессии невозможно дедуплицировать в агрегированной статистике. Устаревшие синтетические очереди `tokentracker-sync` требуют отдельной миграции. Файлы ограничены 5 МиБ, поддерживается импорт до 32 компьютеров.

### 🐧 Автоматическое обнаружение Windows Subsystem for Linux (WSL)

Если вы запускаете ИИ-агентов для программирования в WSL на Windows, TokenTracker может автоматически обнаруживать и объединять метрики как нативных Windows-установок, так и установок WSL.

Настройте поведение через переменную окружения `TOKENTRACKER_WSL_MODE`:
* `both` (рекомендуется): сканирование и объединение метрик нативной Windows и WSL.
* `wsl-first` (по умолчанию): сначала WSL; если инструмент найден, используются метрики WSL, иначе — Windows.
* `native-first`: сначала нативная Windows; если инструмент найден, используются её метрики, иначе — WSL.
* `wsl-only`: сканируется только окружение WSL.
* `native-only`: сканируется только нативное окружение Windows.

> [!NOTE]
> **Приоритет (`-first`) и изоляция (`-only`):** режимы приоритета предпочитают выбранное окружение, но при отсутствии инструмента переходят к другому. Режимы изоляции строго ограничивают сканирование одним окружением, полностью игнорируя другое.

Поддерживаемые провайдеры автоматического обнаружения и объединения WSL:
* **Объединение двух установок (режим `both`):**
  * **Списки файлов и активные CLI:** Every Code, Kimi (устаревшая версия и Code), Gemini CLI, Antigravity, OpenCode (JSON), Codex CLI, AStudio, CodeBuddy, WorkBuddy, WorkBuddy AI, oh-my-pi (omp), pi, free-pi, DeepAI Code, GitHub Copilot (OTEL), Roo Code, Craft, Kilo Code, Droid, Cline.
  * **Базы на основе SQLite:** Hermes, Zed Agent, Goose, OpenCode (`opencode.db`), Kilo CLI, Mimo Code, DuMate, ZCode, Qoder, Claude Science (`operon-cli.db`), GitHub Copilot (БД приложения).
* **Автоматическое обнаружение WSL (только приоритет или изоляция, без объединения двух установок):**
  * Grok Build (выбирает нативную Windows или WSL в зависимости от режима, но в режиме `both` не объединяет обе установки).
  * Devin CLI (нативный каталог данных Windows неизвестен, поэтому автоматически обнаруживается только установка WSL; режим `native-only` ничего не обнаруживает, режим `both` не объединяет нативную копию). При этом `TOKENTRACKER_DEVIN_DB` по-прежнему позволяет указать конкретный файл БД.

---

### Дополнительные корневые каталоги сканирования (несколько профилей, оболочки агентов)

TokenTracker сканирует `~/.codex` и `~/.claude` (а также `CODEX_HOME` / `CLAUDE_CONFIG_DIR`, если они заданы в процессе синхронизации). Если ваши сессии находятся в другом месте — во втором профиле или в оболочке агента с отдельным домашним каталогом Codex / Claude Code — перечислите эти корневые каталоги один раз в `~/.tokentracker/tracker/config.json`; каждая последующая синхронизация (по хуку, при фоновом обновлении приложения или через CLI) будет их обходить:

```json
{
  "scanRoots": {
    "codex": ["~/.local/share/my-agent/codex"],
    "claude": ["~/.local/share/my-agent/claude", "~/.claude-work"]
  }
}
```

В каждом корневом каталоге Codex ожидается `sessions/` (необязательно также `archived_sessions/`), в каждом корневом каталоге Claude — `projects/`. Корневые каталоги дедуплицируются по разрешённому пути, поэтому профили, у которых `projects/` является символической ссылкой на `projects/` другого профиля, читаются один раз. Команды `tokentracker status` и `tokentracker doctor` перечисляют дополнительные корневые каталоги и отмечают отсутствующие.

#### Раздельный учёт профилей

По умолчанию все корневые каталоги одного провайдера относятся к одному источнику, поэтому два профиля Claude отображаются как единый «claude». Чтобы увидеть их отдельно, включите `splitScanRoots`:

```json
{
  "scanRoots": { "claude": ["~/.claude-work", "~/.claude-personal"] },
  "splitScanRoots": true
}
```

Тогда каждый дополнительный корневой каталог Claude учитывается как собственный источник — `claude@work`, `claude@personal` — по имени папки (`.claude-work` → `work`; два корневых каталога с одинаковым именем получают `work` и `work-2`), и на панели в разбивке по источникам появляется отдельная строка. Сам `~/.claude` остаётся обычным `claude`. Чтобы явно перечислить провайдеров, используйте `{ "claude": true }`.

Когда появляются данные для двух или более подобных источников, на панели рядом с вкладками Day / Week / Month отображается селектор **Profile**. Выберите профиль, и итог, карточки за 7 и 30 дней, ежедневная разбивка, график динамики и тепловая карта будут отражать только этот профиль. All profiles показывает все данные и используется по умолчанию при каждом открытии панели. Карточки разбивки по моделям продолжают показывать все профили, чтобы их можно было сравнить. Селектор скрыт, если раздельный учёт не включён, а также в представлении облачной учётной записи.

- По умолчанию функция выключена; пока её поддерживает только Claude. Корневые каталоги Codex продолжают учитываться в `codex`.
- Применяется к данным использования, записанным после включения. Уже учтённая история остаётся в `claude`.
- Имена берутся из названий папок, длина ограничена 64 символами. Корневые каталоги с одинаковым именем нумеруются в порядке путей (`work`, `work-2`). Имя сохраняется при первом присвоении в `~/.tokentracker/tracker/profile-sources.json` и в дальнейшем не меняется независимо от порядка или состава корневых каталогов; оно остаётся зарезервированным даже после удаления соответствующего каталога. Удаляйте этот файл только если хотите присвоить имена заново (уже записанное использование сохраняет прежний источник).
- Раздельные профили остаются на вашем компьютере: их строки **не отправляются** в TokenTracker Cloud, поэтому имя папки профиля не покидает компьютер. Следовательно, использование в отдельном профиле не учитывается в облачных итогах и рейтинге.

## 🛠️ Разработка

```bash
git clone https://github.com/xiufengsun/TokenTracker.git
cd TokenTracker
npm install

# Сборка панели и запуск CLI
cd dashboard && npm install && npm run build && cd ..
node bin/tracker.js

# Тесты
npm test
```

### Сборка приложения macOS

```bash
cd TokenTrackerBar
npm run dashboard:build              # Собрать панель
./scripts/bundle-node.sh             # Включить Node.js и исходный код tokentracker в комплект
xcodegen generate                    # Сгенерировать проект Xcode
ruby scripts/patch-pbxproj-icon.rb   # Добавить ресурс Icon Composer
xcodebuild -scheme TokenTrackerBar -configuration Release clean build
./scripts/create-dmg.sh              # Упаковать .app в DMG
```

Требуются **Xcode 16+** и [XcodeGen](https://github.com/yonaskolb/XcodeGen).

---

## 🔧 Устранение неполадок

- **Антивирус поместил `tracker.js` в карантин Windows** — см. [ложные срабатывания антивирусов](docs/antivirus-false-positives.md) (предполагаемое ложное срабатывание Kaspersky PDM; требуется проверка производителем).

**Итоги ZCode снизились после v0.96.0?** В этом релизе исправлен исторический двойной учёт кэша и рассуждений, включая ранее загруженные месяцы. См. [коррекцию истории ZCode](docs/zcode-history-correction.md), где поясняются изменение правил учёта и локальное резервное копирование.

### CLI

<details>
<summary><b>Ошибка «engines.node» или неподдерживаемая версия Node</b></summary>

<br/>

TokenTracker требует **Node 20+**. Проверьте установленную версию:

```bash
node --version
```

Если версия ниже, обновите Node через [nvm](https://github.com/nvm-sh/nvm), [fnm](https://github.com/Schniz/fnm) или ваш пакетный менеджер (`brew upgrade node`, `apt install nodejs`).

</details>

<details>
<summary><b>Порт 7680 уже занят</b></summary>

<br/>

Если `7680` занят, сервер панели автоматически выбирает следующий свободный порт (`7681`, `7682`, ...). Номер фактического порта выводится при запуске. Чтобы принудительно указать конкретный порт:

```bash
PORT=7700 tokentracker serve
```

Чтобы определить, какой процесс занимает `7680`:

```bash
lsof -i :7680
```

**Примечание для WSL2:** на хосте Windows служба оптимизации доставки (`DoSvc`) прослушивает `7680`, и при сетевом режиме NAT конфликт незаметен из WSL: сервер запускается успешно, но браузер Windows подключается к `DoSvc`. Поэтому в WSL TokenTracker по умолчанию использует порт `7681` (указан при запуске).

</details>

<details>
<summary><b>Провайдер не обнаруживается</b></summary>

<br/>

Проверьте состояние интеграции:

```bash
tokentracker status
```

Затем выполните более подробную диагностику:

```bash
tokentracker doctor
```

Если провайдер указан как ненастроенный, хотя вы им пользуетесь, попробуйте `tokentracker activate-if-needed`, чтобы повторно запустить обнаружение хуков. Если он по-прежнему отсутствует, [откройте issue](https://github.com/xiufengsun/TokenTracker/issues/new), приложив вывод `doctor`.

</details>

<details>
<summary><b>Как удалить хуки и всю конфигурацию</b></summary>

<br/>

```bash
tokentracker uninstall
```

Команда удаляет все хуки, которые TokenTracker установил в обнаруженные инструменты ИИ, а также локальную конфигурацию и данные. Повторный запуск не вызывает проблем.

</details>

<details>
<summary><b>На странице Limits ошибка «fetch failed» при использовании прокси с инспекцией TLS</b></summary>

<br/>

Во встроенной среде Node приложения macOS не используется хранилище доверенных сертификатов связки ключей, пока в меню TokenTracker не включена опция **Use System Certificates** (по умолчанию выключена). Чтобы изменение вступило в силу, закройте и снова откройте TokenTracker. Проверки сертификатов и имён узлов остаются включёнными. При этом доверенный прокси, выполняющий инспекцию TLS, сможет читать учётные данные провайдеров и ответы в перехватываемом трафике.

Этот пункт меню не влияет на автономный CLI и запасной вариант `tokentracker`, установленный в системе. Для Node 22.19–22.x либо Node 24.6 и более поздних (включая встроенную в приложение версию 22.22.2, если вы самостоятельно запускаете CLI):

```bash
NODE_USE_SYSTEM_CA=1 tokentracker serve
```

Для других поддерживаемых версий Node 20+ (включая Node 23 и Node 24.0–24.5) укажите разрешённый корневой сертификат в формате PEM:

```bash
NODE_EXTRA_CA_CERTS=/path/to/approved-root.pem tokentracker serve
```

После установки одной из этих переменных перезапустите работающий внешний сервер. Не отключайте проверку TLS (`NODE_TLS_REJECT_UNAUTHORIZED=0`).

</details>

### Приложение macOS

<details>
<summary><b>«TokenTrackerBar can't be opened» — неизвестный разработчик</b></summary>

<br/>

TokenTrackerBar использует **ad-hoc-подпись** (не прошедшее нотарификацию Apple (notarization) с использованием Apple Developer ID, для которого необходима платная учётная запись разработчика). При первом запуске Gatekeeper блокирует приложение.

1. Откройте **Системные настройки → Конфиденциальность и безопасность**.
2. Прокрутите до раздела **Безопасность** — вы увидите сообщение *«TokenTrackerBar was blocked to protect your Mac»* (TokenTrackerBar заблокирован для защиты Mac).
3. Нажмите **Open Anyway** (Всё равно открыть).
4. Подтвердите кнопкой **Open** (Открыть) в следующем диалоге (потребуется аутентификация).

Это необходимо сделать лишь один раз. На старых версиях macOS доступен другой способ: щёлкните правой кнопкой мыши по приложению в Finder → **Открыть** → **Открыть** в диалоге подтверждения.

</details>

<details>
<summary><b>«TokenTrackerBar is damaged and can't be opened» — приложение повреждено и не может быть открыто</b></summary>

<br/>

Так Gatekeeper реагирует на атрибут `com.apple.quarantine`, который macOS присваивает загруженным файлам. Если это проверенная копия TokenTracker из официального релиза и причина именно в атрибуте карантина, его можно удалить один раз:

```bash
xattr -cr /Applications/TokenTracker.app
```

После этого приложение откроется обычным способом.

</details>

<details>
<summary><b>«TokenTrackerBar wants to access data from other apps» — запрос доступа к данным других приложений</b></summary>

<br/>

Доступ необходим для интеграций **Cursor** и **Kiro**. Они хранят токены авторизации и данные использования в своих папках `~/Library/Application Support/`, защищённых в macOS разрешением App Management (Управление приложениями).

- ✅ Нажмите **Allow** (Разрешить), если используете Cursor или Kiro.
- ❌ Нажмите **Don't Allow** (Не разрешать), если не используете их: эти провайдеры будут пропущены, а остальные продолжат работать.

После выдачи разрешение запоминается. Учтите, что сборки с ad-hoc-подписью снова запрашивают его при каждом обновлении, поскольку подпись новой сборки имеет иной идентификатор.

</details>

<details>
<summary><b>На странице Limits ошибка «fetch failed» в корпоративной сети</b></summary>

<br/>

Если `curl` работает, но страница Limits приложения macOS выдаёт `fetch failed` или `SELF_SIGNED_CERT_IN_CHAIN`, вероятно, корпоративный корневой сертификат инспекции TLS является доверенным в связке ключей, а встроенная среда Node всё ещё использует собственное хранилище сертификатов.

1. Откройте меню TokenTracker и включите **Use System Certificates** (по умолчанию выключено).
2. Прочитайте подтверждение: проверки сертификатов и имён узлов останутся включёнными, но доверенный прокси с инспекцией TLS может читать перехватываемые им учётные данные провайдеров и ответы.
3. Подтвердите действие, закройте и повторно запустите TokenTracker.

Инструкции для автономного CLI находятся выше в разделе [CLI](#cli) (`NODE_USE_SYSTEM_CA=1` или `NODE_EXTRA_CA_CERTS`).

</details>

---

## 🪪 Значки для README

Отображайте свою статистику использования токенов в профиле GitHub или README проекта.

Чтобы узнать `YOUR_USER_ID`:
1. Запустите `tokentracker`, откройте панель и войдите в рейтинговую систему.
2. Перейдите в **Settings → Account**.
3. Используйте указанный там **User ID**. На машинах без графического интерфейса команда `tokentracker device-login` также записывает тот же `user_id` в `~/.tokentracker/tracker/config.json`.

Затем вставьте один из следующих фрагментов:

```markdown
[![tokens](https://srctyff5.us-east.insforge.app/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=tokens)](https://github.com/xiufengsun/TokenTracker)
[![cost](https://srctyff5.us-east.insforge.app/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=cost)](https://github.com/xiufengsun/TokenTracker)
[![rank](https://srctyff5.us-east.insforge.app/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=rank)](https://github.com/xiufengsun/TokenTracker)
```

> По умолчанию ссылка ведёт в репозиторий TokenTracker, чтобы каждый переход помогал другим разработчикам найти этот инструмент. Если хотите направлять посетителей в другое место, замените адрес на свой профиль рейтинга, личный сайт или `https://www.tokentracker.cc`.

Формируются значки, совместимые с shields.io, с текущими итогами (кэш на 60 секунд):

| Параметр | Значения | По умолчанию |
|---|---|---|
| `metric` | `tokens` / `cost` / `rank` | `tokens` |
| `period` | `week` / `month` / `total` | `total` |
| `style` | `flat` / `flat-square` | `flat` |
| `label` | любая короткая строка | имя метрики |
| `color` | шестнадцатеричный цвет, например `ff6b35` | фирменный зелёный |

> **Конфиденциальность:** значки работают только для профилей, в которых **включена** публикация профиля в рейтинге (`Settings → Account → Public profile`). Для приватных профилей отображается заглушка «private».

---

## ⭐ История звёзд

<a href="https://www.star-history.com/?repos=xiufengsun%2FTokenTracker&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&theme=dark&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
    <img alt="График истории звёзд" src="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
  </picture>
</a>

---

## 🤝 Вклад в проект и поддержка

- **Ошибки и запросы новых функций**: [откройте issue](https://github.com/xiufengsun/TokenTracker/issues/new).
- **Безопасность**: см. [SECURITY.md](SECURITY.md); не открывайте публичные issue для сообщений об уязвимостях.
- **Pull request**: см. [CONTRIBUTING.md](CONTRIBUTING.md), где описаны настройка окружения, тестирование и добавление интеграции нового инструмента ИИ.
- **Вопросы и демонстрация проектов**: [GitHub Discussions](https://github.com/xiufengsun/TokenTracker/discussions).

## 🙏 Благодарности

Движок морфинга питомца `bot` — [bloub](https://github.com/jeremy-prt/bloub) автора Jérémy Perret (MIT).

Дизайн персонажа Clawd принадлежит Anthropic. Это проект сообщества, официально не связанный с Anthropic.

## 🔗 Полезные ссылки

- [LINUX DO](https://linux.do) — сообщество разработчиков, которое нам нравится.

## Лицензия

[MIT](LICENSE)

---

<div align="center">

**Token Tracker** — измеряйте результаты работы с ИИ.

<a href="https://www.tokentracker.cc">tokentracker.cc</a>  ·  <a href="https://www.npmjs.com/package/tokentracker-cli">npm</a>  ·  <a href="https://github.com/xiufengsun/TokenTracker">GitHub</a>

</div>
