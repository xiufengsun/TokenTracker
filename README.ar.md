 <div align="center">

# Token Tracker

[English](./README.md) · [简体中文](./README.zh-CN.md) · [日本語](./README.ja.md) · [한국어](./README.ko.md) · [Deutsch](./README.de.md) · [Türkçe](./README.tr.md) · [Français](./README.fr.md) · **العربية**

### تتبّع كل رمز من رموز الذكاء الاصطناعي وأضف الحياة إلى إحصاءات استخدامك

لوحة معلومات دقيقة للاستخدام والتكاليف، تعطي الأولوية للمعالجة المحلية، وتدعم **49 أداة برمجة بالذكاء الاصطناعي**، إلى جانب رفيق على سطح المكتب و**4 أدوات واجهة أصلية** و**15 مسارًا للإنجازات**. لا حاجة إلى حساب سحابي أو مفاتيح API أو إعداد.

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

<strong>📊 شاهد لوحة معلومات الرموز أثناء العمل</strong>

<br/><br/>

<video src="https://github.com/user-attachments/assets/3275979d-bbed-4639-83e2-8b7d83bed6af" controls muted playsinline poster="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/dashboard-light.png" width="820"></video>

<br/><br/>

<table>
<tr>
<td width="58%"><img src="docs/screenshots/pet.png" alt="رفيق TokenTracker على سطح المكتب يعتمد على نشاط برمجة حقيقي بالذكاء الاصطناعي" /></td>
<td width="42%"><img src="docs/screenshots/widgets-overview.png" alt="أدوات واجهة TokenTracker للاستخدام وخريطة الحرارة والنماذج والحدود" /></td>
</tr>
<tr>
<td><strong>🐾 رفيق حي على سطح المكتب</strong><br/>يبرمج ويحتفل بسلاسل الإنجاز ويتابع مؤشرك ويرتاح حين ترتاح.</td>
<td><strong>🧩 أربع أدوات واجهة أصلية</strong><br/>الاطلاع السريع على الاستخدام وخريطة النشاط وأهم النماذج وحدود المعدّل.</td>
</tr>
</table>

<p>
  <img src="dashboard/public/achievements/token-titan.png" alt="إنجاز عملاق الرموز" width="64" />
  <img src="dashboard/public/achievements/streak.png" alt="إنجاز سلسلة الاستخدام" width="64" />
  <img src="dashboard/public/achievements/multitool.png" alt="إنجاز تعدد الأدوات" width="64" />
  <img src="dashboard/public/achievements/night-owl.png" alt="إنجاز البومة الليلية" width="64" />
  <img src="dashboard/public/achievements/project-devotion.png" alt="إنجاز التفاني في المشروع" width="64" />
</p>

<strong>🏆 افتح الإنجازات وفق طريقة برمجتك الفعلية.</strong>

<br/><br/>

<strong>🎬 تعرّف على TokenTracker</strong>

<br/><br/>

<video src="https://github.com/user-attachments/assets/efb89086-b7d7-4cb6-ae3c-3a6cb50188d2" controls muted playsinline poster="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/intro-film-poster.png" width="820">
  <img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/intro-film-poster.png" alt="فيديو تقديمي عن TokenTracker" width="820" />
</video>

<br/><br/>

⭐ **إذا وفّر TokenTracker وقتك، نرجو أن [تمنحه نجمة على GitHub](https://github.com/xiufengsun/TokenTracker) ليسهل على المطورين الآخرين العثور عليه.**

<br/>

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/M4M11XSNWD)

</div>

---

يُختبر هذا المشروع باستخدام BrowserStack.

---

## ⚡ البدء السريع

> **المتطلبات**: Node.js **20+** (تعمل واجهة سطر الأوامر على macOS / Linux / Windows؛ ويتوفر تطبيق سطح المكتب الأصلي لنظام macOS (شريط القوائم) وWindows (علبة النظام) وLinux (AppImage، علبة النظام). تستخدم قراءة رموز Cursor واجهة `sqlite3` الموجودة في النظام إن توفرت، وإلا تستخدم `node:sqlite` في إصدارات Node المدعومة).

```bash
npx tokentracker-cli
```

هذا كل شيء. يثبّت التشغيل الأول الخطافات ويزامن بياناتك ويفتح لوحة المعلومات على `http://localhost:7680`.

**ما تحصل عليه في 30 ثانية:**
- 📊 لوحة معلومات محلية على `localhost:7680` تعرض اتجاهات الاستخدام والتفصيل حسب النموذج وتحليل التكاليف
- 🔌 اكتشاف تلقائي للخطافات الخاصة بكل أدوات الذكاء الاصطناعي المدعومة والمثبّتة لديك
- 🏠 الأولوية للمعالجة المحلية: يحلّل السجلات على جهازك، دون الحاجة إلى حساب أو مفاتيح API
- 🧩 *اختياري:* تبويب المهارات لتصفح أكثر من 250 مهارة عامة ومزامنتها بين Claude · Codex · Grok · Antigravity · Gemini · OpenCode · Hermes

> **هل تريد تطبيق سطح مكتب أصليًا؟**
> - **macOS** — [نزّل `TokenTrackerBar.dmg`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTrackerBar.dmg) ثم اسحبه إلى التطبيقات. أيقونة حالة في شريط القوائم وأدوات واجهة لسطح المكتب ولوحة معلومات ضمن WKWebView.
> - **Windows** — [نزّل `TokenTracker-Setup.exe`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTracker-Setup.exe) ثم شغّل المثبّت على مستوى المستخدم (لا يلزم مسؤول النظام). تطبيق في علبة النظام ولوحة معلومات ضمن WebView2. تتوفر نسخة ZIP محمولة أيضًا في [صفحة الإصدارات](https://github.com/xiufengsun/TokenTracker/releases/latest).
> - **Linux** — [نزّل `TokenTracker-linux-x86_64.AppImage`](https://github.com/xiufengsun/TokenTracker/releases/latest/download/TokenTracker-linux-x86_64.AppImage) ثم نفّذ `chmod +x` وشغّله. تطبيق في علبة النظام ولوحة معلومات في نافذة WebKitGTK. يتضمن GTK/WebKit الخاصين به، فيحتاج إلى إصدار حديث من glibc وإلى FUSE لتشغيل AppImage مباشرة (راجع تعليمات التثبيت والاستخراج في [TokenTrackerLinux/README.md](./TokenTrackerLinux/README.md))؛ وتظل أيقونة العلبة في GNOME بحاجة إلى [امتداد AppIndicator](https://extensions.gnome.org/extension/615/appindicator-support/). تتوفر حزم `.deb` و`.rpm` أيضًا في [صفحة الإصدارات](https://github.com/xiufengsun/TokenTracker/releases/latest)، لكنها ترتبط بمكتبات `webkit2gtk-4.1` و`gtk3` وappindicator في التوزيعة، لذا لن تُثبّت حزمة `.deb` على Debian 12 (استخدم AppImage هناك).

ثبّته على مستوى النظام لاستخدام أوامر أقصر:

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

هل تفضّل `brew`؟ ثبّت مباشرةً دون خطوة إضافية لإضافة المستودع:

```bash
# macOS menu bar app (DMG)
brew install --cask xiufengsun/tokentracker/tokentracker

# CLI only
brew install xiufengsun/tokentracker/tokentracker
```

حدّث باستخدام `brew upgrade --cask xiufengsun/tokentracker/tokentracker`. يُحدَّث مستودع Homebrew تلقائيًا خلال ساعة من كل إصدار جديد.

### 🐧 Linux (AppImage, `.deb`, `.rpm`)

يتضمن كل إصدار الصيغ الثلاث. ملف مستقل واحد دون مدير حزم:

```bash
chmod +x TokenTracker-linux-x86_64.AppImage
./TokenTracker-linux-x86_64.AppImage
```

أو ثبّته عبر مدير الحزم:

```bash
sudo apt install ./TokenTracker-linux-x86_64.deb    # Debian / Ubuntu
sudo dnf install ./TokenTracker-linux-x86_64.rpm    # Fedora / RHEL
```

> **Debian 12:** تعتمد حزمة `.deb` على `libappindicator3-1` التي استبعدتها bookworm لصالح `libayatana-appindicator3-1`، لذا يرفضها `apt`. استخدم AppImage.

تتضمن الصيغ الثلاث بيئة Node ولوحة المعلومات الخاصة بها. ويتضمن AppImage أيضًا GTK3 وWebKitGTK وappindicator، لذلك يبلغ حجمه نحو 120MB ولا يحتاج إلى تثبيت؛ أما `.deb` و`.rpm` فيرتبطان بمكتبات `webkit2gtk-4.1` و`gtk3` وappindicator في التوزيعة، ويبلغ حجمهما نحو 55MB. جُرّب على Arch مع KDE Plasma؛ وفي GNOME تتطلب أيقونة العلبة [امتداد AppIndicator](https://extensions.gnome.org/extension/615/appindicator-support/)، ويؤدي الضغط عليها إلى فتح القائمة بدل النافذة (قيد في libayatana-appindicator).

يتوفر `PKGBUILD` لـ Arch للتثبيت المحلي عبر pacman في `TokenTrackerLinux/packaging/arch/tokentracker-linux`، راجع [`TokenTrackerLinux/README.md`](TokenTrackerLinux/README.md). لم يُنشر في AUR.

---


## ✨ المزايا

- 🔌 **49 أداة ذكاء اصطناعي جاهزة للاستخدام** — Claude Code, Codex CLI, AStudio, Cursor, Gemini CLI, Antigravity, Kiro, OpenCode, OpenSquilla, OpenClaw, Every Code, Hermes Agent, GitHub Copilot, Kimi Code, CodeBuddy, WorkBuddy, WorkBuddy AI, Grok Build, oh-my-pi, OmO, pi, free-pi, Dots, Prime Agent, Craft Agents, Reasonix, Muse Code, Kilo CLI, Kilo Code, Roo Code, Zed Agent, Goose, Droid, Mimo Code, DuMate, ZCode, Qoder, AnythingLLM Desktop, Claude Science, DeepSeek Harness, TRAE Work CN, LM Studio, Unsloth Studio, Devin CLI, Cline, MiniMax Code, Command Code, DeepAI Code, TRAE
- 🏠 **الأولوية للمعالجة المحلية** — يعمل على جهازك ويحلّل السجلات محليًا دون حساب أو مفاتيح API.
- 🚀 **بلا إعداد** — تُثبّت الخطافات تلقائيًا عند التشغيل الأول. من البداية إلى لوحة المعلومات في 30 ثانية.
- 📊 **لوحة معلومات جميلة** — اتجاهات الاستخدام وتفصيل التكلفة حسب النموذج وخريطة نشاط تشبه GitHub ونسب الاستخدام إلى المشاريع
- 🖥️ **تطبيق سطح مكتب أصلي** — شريط قوائم macOS (مع أدوات واجهة) وعلبة نظام Windows، مع خادم مضمّن ولوحة معلومات ضمن عرض ويب أصلي لكل منهما
- 🐾 **رفيق سطح المكتب** — رفيق برسومات بكسلية يعتمد على نشاط البرمجة الحقيقي: يعمل حين تعمل ويحتفل بسلاسل الإنجاز وينام حين ترتاح
- 🎨 **4 أدوات واجهة لسطح المكتب** — ثبّت الاستخدام / خريطة النشاط / أهم النماذج / حدود الاستخدام على سطح مكتبك
- 🏆 **15 مسارًا للإنجازات** — حوّل استخدامك اليومي وسلاسل الإنجاز والأدوات والنماذج والمحطات إلى شارات قابلة للجمع والمشاركة
- 📈 **حدود الاستخدام في الوقت الفعلي** — نوافذ حصص Claude / Codex / Cursor / Gemini / Kimi / Kiro / Grok / Copilot / ZCode / OpenCode Go / Qoder / Qoder CN / Command Code / OpenKodo / Ark Coding Plan / Ark Agent Plan / Devin / Muse Code / Doubao، مع تخزين آخر قيمة سليمة مؤقتًا عند إغلاق تطبيق المزود المحلي لفترة
- **بوابات الائتمان المخصصة** — في لوحة المعلومات المحلية افتح **الإعدادات ← الاستخدام والحدود ← خدمة الائتمان المخصصة** (**Settings → Usage & Limits → Custom credit service**) لتوصيل بوابة تدعم API الاستخدام حسب النموذج. تعرض اللوحة وDynamic Island على macOS استخدام الائتمان يوميًا وأسبوعيًا وشهريًا. وسّع البطاقة لعرض ما يصل إلى 31 يومًا من الائتمان المفوتر أو المقدّر.
- 🟢 **صفحة حالة الخدمات** — حالة التشغيل والحوادث مباشرةً من 8 صفحات رسمية لمزودي الخدمة
- 💰 **محرك التكلفة** — أسعار أكثر من 2,200 نموذج عبر [LiteLLM](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json) (تُحدَّث تلقائيًا يوميًا) وتعديلات منتقاة للأدوات المتخصصة (Kiro وCursor Composer وKimi وCodeBuddy hy3)؛ يتيح التخزين المؤقت على القرص لمدة 24 ساعة ولقطة مضمنة دون اتصال حساب التكاليف بدقة بالدولار حتى دون إنترنت. تُتتبّع رموز النماذج التي لم ينشر مزودها سعرًا (مثل Tencent hy3-preview)، وتظهر تكلفة $0 حتى نشر السعر.
- 🌐 **لوحة صدارة اختيارية** — قارن استخدامك بمطورين من مختلف أنحاء العالم؛ اسحب الأعمدة لإعادة ترتيبها وفق المزودين الذين يهمونك (اشتراك اختياري، وسجّل الدخول للمشاركة)
- 🔄 **عرض الحساب عبر الأجهزة** — تدمج المزامنة السحابية الاختيارية استخدامك عبر أجهزتك (المحمول والمكتبي والخادم) في عرض واحد. تكون معطّلة افتراضيًا؛ ويظل التتبع المحلي مستقلًا.
- 🧩 **تبويب المهارات الاختياري** — تصفّح أكثر من 250 مهارة عامة من `anthropics/skills` و`ComposioHQ/awesome-claude-skills` و`skills.sh` وأي مستودع GitHub تضيفه؛ زامنها بين Claude / Codex / Grok / Antigravity / Gemini / OpenCode / Hermes مع أهداف مسمّاة والتراجع بنقرة واحدة
- 🔒 **الخصوصية أولًا** — مقاييس استخدام محلية فقط (عدادات الرموز والطوابع الزمنية وأسماء النماذج). لا تغادر المطالبات أو الردود أو الشيفرة جهازك.

---

## 🖼️ معرض المزايا

<table>
<tr>
<td width="50%">

**لوحة المعلومات** — اتجاهات الاستخدام وتفصيل النماذج وتحليل التكاليف

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/dashboard-light.png" alt="لوحة المعلومات" />

</td>
<td width="50%">

**أدوات واجهة سطح المكتب** — ثبّت الاستخدام على سطح مكتبك

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/widgets-overview.png" alt="أدوات واجهة سطح المكتب" />

</td>
</tr>
<tr>
<td width="50%">

**تطبيق شريط القوائم** — رفيق Clawd متحرك ولوحات أصلية

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/menubar.gif" alt="تطبيق شريط القوائم" />

</td>
<td width="50%">

**لوحة الصدارة العالمية** — قارن استخدامك بمطورين من أنحاء العالم

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/leaderboard.png" alt="لوحة الصدارة" />

</td>
</tr>
<tr>
<td colspan="2">

**مدير المهارات** — تصفّح أكثر من 250 مهارة عامة من GitHub و`skills.sh`، وثبّتها مرة واحدة وزامنها مع Claude / Codex / AStudio / Grok / Antigravity / Gemini / OpenCode / Hermes. مفاتيح لكل هدف، وتراجع بنقرة واحدة، دون نسخ الملفات يدويًا.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/skills.png" alt="مدير المهارات" />

</td>
</tr>
<tr>
<td colspan="2">

**رفيق سطح المكتب** — رفيق بكسلي يحوم فوق سطح المكتب ويتفاعل مع استهلاكك الحقيقي للرموز: يبرمج حين تبرمج، ويحتفل بالسلاسل، وينام حين ترتاح. استورد رفقاء المجتمع من [codex-pets.net](https://codex-pets.net) عبر رابط أو ملف `.codex-pet.zip`؛ بل يدير رفقاء V2 رؤوسهم في 16 اتجاهًا لتتبّع مؤشرك. macOS وWindows والويب.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/pet.png" alt="رفيق سطح المكتب" />

</td>
</tr>
<tr>
<td colspan="2">

**الإنجازات** — تحوّل 15 سلسلة محطات الاستخدام وسلاسل الإنجاز والأدوات والنماذج إلى شارات قابلة للجمع، مع إظهار التقدم قبل كل فتح.

<img src="https://raw.githubusercontent.com/xiufengsun/tokentracker/main/docs/screenshots/achievements.png" alt="إنجازات TokenTracker" />

</td>
</tr>
</table>

---

## 🔌 أدوات الذكاء الاصطناعي المدعومة

| الأداة | الاكتشاف | الطريقة |
|---|---|---|
| **Claude Code** | ✅ تلقائي | خطاف SessionEnd في `settings.json` |
| **Codex CLI** | ✅ تلقائي | خطاف إشعار TOML في `config.toml` |
| **AStudio** | ✅ تلقائي | خطاف إشعار TOML في `config.toml` |
| **Cursor** | ✅ تلقائي | API + رمز مصادقة SQLite |
| **Kiro** | ✅ تلقائي | هجين SQLite وJSONL |
| **Gemini CLI** | ✅ تلقائي | خطاف SessionEnd |
| **OpenCode** | ✅ تلقائي | نظام إضافات + SQLite |
| **OpenSquilla** | ✅ تلقائي | قارئ SQLite سلبي لاستخدام النماذج المكتمل من Desktop (`%APPDATA%\@opensquilla\desktop-electron\opensquilla\state\sessions.db`) أو CLI (`~/.opensquilla/state/sessions.db`)؛ يقرأ فقط الطوابع الزمنية ومعرّفات النماذج وعدادات الرموز. غيّر المسار باستخدام `TOKENTRACKER_OPENSQUILLA_DB` |
| **OpenClaw** | ✅ تلقائي | إضافة الجلسة |
| **Every Code** | ✅ تلقائي | خطاف إشعار TOML |
| **Hermes Agent** | ✅ تلقائي | جدول جلسات SQLite (`~/.hermes/state.db`) |
| **GitHub Copilot App / CLI** | ✅ تلقائي | استخدام SQLite موحّد لكل طلب (`~/.copilot/session-store.db`)؛ خط أساس قديم من قاعدة بيانات التطبيق |
| **GitHub Copilot Chat extension / legacy CLI** | ✅ تلقائي | مصدّر ملفات OpenTelemetry (`COPILOT_OTEL_FILE_EXPORTER_PATH`) |
| **Kimi Code** | ✅ تلقائي | قارئ سلبي لـ `wire.jsonl` (`~/.kimi/sessions/**/wire.jsonl`) |
| **oh-my-pi (Pi Coding Agent)** | ✅ تلقائي | قارئ سلبي (`~/.omp/agent/sessions/**/*.jsonl`) + امتداد إشعار مُدار يكتبه `tokentracker init` في `~/.omp/agent/extensions/tokentracker-notify.ts` للمزامنة شبه الفورية (يُتخطّى إذا كان ملف غير مُدار بالاسم نفسه موجودًا؛ ويزيله `tokentracker uninstall` طالما كان مُدارًا) |
| **CodeBuddy** (Tencent) | ✅ تلقائي | خطاف SessionEnd في `~/.codebuddy/settings.json` (نسخة متفرعة من Claude Code) |
| **WorkBuddy** (Tencent) | ✅ تلقائي | خطاف SessionEnd في `~/.workbuddy/settings.json` (نسخة متفرعة من Claude Code) + فحص سلبي لـ `projects/**/*.jsonl` |
| **WorkBuddy AI** | ✅ تلقائي | الإصدار الدولي: خطافات واستخدام سلبي ضمن `~/.workbuddy-ai`؛ غيّر المسار باستخدام `WORKBUDDY_AI_HOME` |
| **Grok Build** (xAI) | ✅ تلقائي | خطاف SessionEnd + فحص سلبي لـ `updates.jsonl` / `signals.json` (`~/.grok/sessions/**/`) |
| **Kilo CLI** (kilo.ai) | ✅ تلقائي | قارئ SQLite سلبي (`~/.local/share/kilo/kilo.db`، مخطط نسخة متفرعة من OpenCode) |
| **Kilo Code** (VS Code extension) | ✅ تلقائي | قارئ سلبي لـ `ui_messages.json` (globalStorage في Cursor/Code/CodeBuddy/Windsurf) |
| **Antigravity** | ✅ تلقائي | قارئ سلبي لـ SQLite والنصوص (`~/.gemini/{antigravity,antigravity-ide,antigravity-insiders,antigravity-cli}/{conversations,brain}`)، بما في ذلك جلسات CLI الموجودة في قاعدة البيانات فقط وملفات T3 Code في `~/.t3/userdata/providers/antigravity/*/antigravity-acp/` و[جلسات agy في Orca](docs/antigravity-limits.md#local-transcript-discovery). [متصفح الجلسات واستئناف CLI](docs/antigravity-sessions.md)؛ راجع [بيانات اعتماد الحصة وإعداد حلقة مفاتيح Linux](docs/antigravity-limits.md). عطّل البحث عن الحصة باستخدام `TOKENTRACKER_DISABLE_ANTIGRAVITY_QUOTA=1` |
| **OmO** | ✅ تلقائي | قارئ سلبي (`~/.omo/agent/sessions/**/*.jsonl`، يشمل نصوص الوكلاء الفرعيين). تنسيق الجلسة نفسه في oh-my-pi مع جذر تثبيت ونطاق مؤشرات وتسمية مصدر مستقلة، لتتبع الاثنين معًا. تُبلّغ رموز الاستدلال بوصفها جزءًا من المخرجات (وفق اصطلاح Codex) ولا تُحتسب مرتين |
| **pi** (`@mariozechner/pi-coding-agent`) | ✅ تلقائي | قارئ سلبي (`~/.pi/agent/sessions/**/*.jsonl`، يتضمن نصوص تفرعات pi-subagents) + متصفح الجلسات (استئناف بواسطة `pi --session <id>`) |
| **free-pi** (`npx free-pi-cli`) | ✅ تلقائي | يقرأ جلسات pi بالتنسيق `~/.free-pi/agent/sessions/<project>/*.jsonl` تحت المصدر المستقل `free-pi`. يقرأ عدادات الرموز ومعرّفات النماذج والطوابع الزمنية و`cwd` الخاص بالجلسة لنسب الاستخدام محليًا للمشاريع. المدخلات المخزنة مؤقتًا منفصلة؛ `usage.reasoningTokens` جزء من المخرجات ولا يُضاف مرتين. غيّر المسار باستخدام `TOKENTRACKER_FREE_PI_HOME` أو `TOKENTRACKER_FREE_PI_AGENT_DIR`. |
| **Dots** | ✅ تلقائي | يمر عبر تقسيم المزود في pi (مصدر `pi-dots`، القارئ السلبي نفسه)، دون خطاف مستقل؛ Dots Studio عبر pi فقط، وليس استخدام Dot الشخصي في ChatGPT |
| **Prime Agent** | ✅ تلقائي | قارئ استخدام سلبي يقتصر على البيانات الوصفية (`~/.prime/agent/sessions/*.jsonl`؛ يقرأ الاستخدام/النموذج/المزود/الطابع الزمني، ولا يقرأ المطالبات أو الردود) |
| **Craft Agents** | ✅ تلقائي | قارئ جلسات سلبي (`~/.craft-agent` + سجلات جلسات مساحة العمل) |
| **Reasonix** | ✅ تلقائي | قارئ قياسات سلبي (`~/.reasonix/**/*.jsonl.telemetry.json`) |
| **Muse Code** | ✅ تلقائي | قارئ جلسات سلبي (`~/.local/share/muse/sessions/**/session.jsonl`؛ غيّر المسار باستخدام `TOKENTRACKER_MUSE_HOME`) |
| **Roo Code** (VS Code extension) | ✅ تلقائي | قارئ سلبي لـ `ui_messages.json` (`rooveterinaryinc.roo-cline`) |
| **Zed Agent** | ✅ تلقائي | قارئ SQLite سلبي (`threads.db`، جميع المزودين — `zed.dev` المستضاف والمزودون الذين تضيفهم بنفسك) |
| **Goose** (Block) | ✅ تلقائي | قارئ SQLite سلبي (`sessions.db`، فروق تراكمية) |
| **Droid** (Factory) | ✅ تلقائي | قارئ جلسات سلبي (`~/.factory/sessions/**/settings.json`، فروق تراكمية) |
| **Mimo Code** (mimocode) | ✅ تلقائي | قارئ SQLite سلبي (`~/.local/share/mimocode/mimocode.db`، مخطط نسخة OpenCode المتفرعة؛ يَحتسب أدوار mimo الأصلية فقط ويستبعد تاريخ Claude/claude-mem المكرر) |
| **DuMate** (Baidu) | تلقائي | قارئ SQLite سلبي لـ OpenCode (`%APPDATA%/qianfan-desktop-app/qianfan_desk_xdg/*/data/opencode/opencode.db`)؛ مصدر `dumate` مستقل مع إزالة تكرار نسخ إعادة التثبيت. غيّر المسار باستخدام `TOKENTRACKER_DUMATE_HOME`. راجع [جمع استخدام DuMate](docs/dumate.md) |
| **ZCode** (Z.ai) | ✅ تلقائي | قارئ SQLite سلبي (`~/.zcode/cli/db/db.sqlite`، مخطط نسخة OpenCode المتفرعة؛ يحتسب أدوار Z.ai/BigModel GLM فقط ويستبعد وكلاء Claude/Codex/Gemini الفرعيين المضمّنين) |
| **Qoder** | ✅ تلقائي | قارئ SQLite سلبي (`Qoder/SharedClientCache/cache/db/local.db`؛ يقرأ `token_info` الخاص بالمساعد، ويفصل المدخلات المخزنة مؤقتًا ولا يقرأ نص المطالبة أو الرد)، إلى جانب حدود Plan Credits وUltimate Free Calls من جلسة Qoder المحلية. تعتمد حدود Qoder Desktop 0.4.x احتياطيًا على فحص نهايات ملفات `main.log`/`renderer.log` المحلية لملخص استخدام الحساب (راجع [حدود Qoder لسطح المكتب](docs/qoder-desktop-limits.md)). يُتتبّع Qoder CN (الإصدار المحلي الصيني، `QoderCN/SharedClientCache/cache/db/local.db`) كمصدر مستقل مع الحصة من `qoder.com.cn`. |
| **LM Studio** | ✅ تلقائي | قارئ سلبي تكراري لـ `~/.lmstudio/server-logs/**/*.log`؛ يقرأ فقط معرّفات الردود النهائية والنماذج والطوابع الزمنية وعدادات `usage` العددية من سجلات Chat Completions وResponses API. تزال ازدواجية معرّفات الردود المنسوخة، ولا يُحتفظ أبدًا بمحتوى المطالبات أو الردود. تغطي سجلات خادم التطوير الاستدلال المحلي وLM Link دون تكلفة API هامشية، لا فوترة Bionic Secure Cloud. |
| **Unsloth Studio** | ✅ تلقائي | قارئ SQLite سلبي لـ `$UNSLOTH_STUDIO_HOME/studio.db` (الافتراضي `~/.unsloth/studio/studio.db`). يقرأ فقط البيانات الوصفية العددية لـ `contextUsage` و`api_usage_events` الخالية من المحتوى؛ يستبعد المطالبات والردود والمرفقات وموضوعات API وبيانات الاعتماد ومقاييس التدريب. تظل المسارات المحلية دون تكلفة، وتستخدم مسارات المزودين المدفوعين المعروفة النموذج الذي أجاب فعليًا لتقدير تكلفة الرموز. |
| **Ollama** | ⚙️ اختياري | لا يحتفظ Ollama بتاريخ للرموز، لذلك يضع `tokentracker ollama-proxy enable` وكيلًا شفافًا على `:11434` (ينتقل Ollama إلى `127.0.0.1:11435` أو يبقى على `*:11434` عند إتاحته للشبكة، ويرتبط الوكيل حينئذٍ بعناوين loopback/LAN المحددة). تُحتسب نقاط النهاية الأصلية والمتوافقة مع OpenAI وAnthropic؛ لا يُكتب في `ollama-usage.jsonl` سوى النموذج وعدادات الرموز، وليس المطالبات أو الردود. تكلفة صفرية. |
| **MLX-LM** | ✅ تلقائي | يضيف `init` خطاف استيراد Python صغيرًا (`.pth`) لكل بيئة تتضمن `mlx_lm` (أدوات uv وpipx وHomebrew و`TOKENTRACKER_MLX_SITE_PACKAGES`). يغلّف `load` و`stream_generate` وردود الخادم لتسجيل النموذج وعدادات الرموز فقط (`mlx-usage.jsonl`). تكلفة صفرية؛ يزيله `uninstall`. |
| **AnythingLLM Desktop** | ✅ تلقائي | قارئ SQLite سلبي (`anythingllm-desktop/storage/anythingllm.db`؛ يقرأ مقاييس الرموز لكل رسالة فقط، دون مطالبات أو ردود) |
| **Devin CLI** (Cognition) | ✅ تلقائي | قارئ SQLite سلبي (`$XDG_DATA_HOME/devin/cli/sessions.db`، الافتراضي `~/.local/share/devin/cli/sessions.db`؛ يقرأ مقاييس الاستخدام لكل طلب مع إزالة التكرار حسب `request_id`، فلا تُحتسب نسخ الإعادة أو التفرع أو الضغط مرتين، ويستخدم نموذج التوليد المُسجّل دون المطالبات أو الردود أو `cogs_json`). لا تتوفر حاليًا أسعار نماذج Devin (`swe-2` و`swe-2-high` و`compactor`)، لذلك تُعرض عدادات رموزها ولكن تُستبعد من تقديرات الدولار؛ الرقم $0 لا يعني استخدامًا مجانيًا. لا يُعرف دليل بيانات أصلي لـ Windows؛ يُقرأ تثبيت WSL بواسطة `\\wsl$`. |
| **Cline** (CLI v3 / desktop app) | ✅ تلقائي | قارئ سلبي (`~/.cline/data/sessions/<id>/*.messages.json`). مقاييس `metrics` لكل دور هي فروق الاستخدام؛ يشمل `inputTokens` مسبقًا قراءة وكتابة ذاكرة التخزين المؤقت، ويشمل `outputTokens` الاستدلال، لذا تُطرح بادئة التخزين المؤقت ولا يُحتسب الاستدلال مرتين. يُعتمد `cost` الذي يبلّغ عنه Cline لكل استدعاء. تُسعّر نماذج البوابة `cline-free/*` و`cline-pass/*` بسعر $0. لا تُقرأ بنية globalStorage لامتداد VS Code. تجاوز المسارات: `TOKENTRACKER_CLINE_SESSIONS_DIR` أو `TOKENTRACKER_CLINE_DATA_DIR` أو `TOKENTRACKER_CLINE_HOME` أو `CLINE_SESSION_DATA_DIR` أو `CLINE_DATA_DIR` أو `CLINE_DIR` |
| **MiniMax Code** | ✅ تلقائي | قارئ سلبي (`~/.minimax/v2/sessions/YYYY/MM/DD/<session>/messages.jsonl`). يزيل التكرار حسب `message_id`، ويسجّل نموذج المزود الذي وُجّهت إليه كل رسالة، ويتجاهل `usage.cost` الذي يساوي صفرًا دائمًا لصالح التسعير العادي. غيّر الدليل باستخدام `TOKENTRACKER_MINIMAX_HOME` |
| **Command Code** | ✅ تلقائي | قارئ جلسات سلبي (`~/.commandcode/projects/<cwd-slug>/<session-id>.jsonl`؛ يُتخطّى `*.checkpoints.jsonl` وملفات `.prompts.` الجانبية). يفحص النصوص محليًا ويستخرج بيانات استخدام وصفية محددة، تشمل عدادات الرموز وتقدير العرض `costUsd` في CLI. يقدّر Token Tracker التكلفة باستخدام جدول أسعار النماذج المشترك بدلًا منه. يطرح قراءة وكتابة التخزين المؤقت من المدخلات الشاملة له منعًا للازدواجية. لا يحفظ Token Tracker محتويات المطالبات أو الردود أو الشيفرة ولا يرفعها. غيّر الدليل باستخدام `TOKENTRACKER_COMMANDCODE_HOME` |
| **DeepAI Code** | ✅ تلقائي | قارئ سلبي لجلسات تنسيق pi المضمّنة في DeepAI Code (`~/.deepai-code/userdata/deepai/pi/*/sessions/**/*.jsonl`). يستخدم عقد استخدام pi (يُبلغ عن المدخلات المخزنة مؤقتًا منفصلةً، و`usage.reasoning` جزء من المخرجات ولا يُزاد مرتين) مع نطاق مؤشرات `deepai` المعزول عن حالة مؤشرات `pi`. يفوتر DeepAI وفق خطته ويُبلغ التطبيق دائمًا عن `usage.cost.total = 0`، لذا تُتجاهل كتلة التكلفة ويُطبق تسعير النموذج العادي. يقرأ فقط عدادات الرموز ومعرّفات النماذج والطوابع الزمنية. غيّر الجذر باستخدام `TOKENTRACKER_DEEPAI_CODE_USERDATA` أو `TOKENTRACKER_DEEPAI_CODE_AGENT_DIR` |
| **Claude Science** | ✅ تلقائي | قارئ SQLite سلبي (`~/.claude-science/operon-cli.db`؛ يقرأ عدادات الرموز في جدول `frames` فقط ولا يقرأ المطالبات أو المخرجات البحثية أو محتوى الأبحاث). لا إصدار أصلي لـ Windows؛ يعمل التطبيق على Windows داخل WSL وتتم قراءته من هناك. |
| **DeepSeek Harness** | ✅ تلقائي | قارئ جلسات سلبي (`~/.dsh/sessions/**/session[.vN].jsonl[.zstd]`؛ يحلّل رأس الجلسة وأحداث المساعد، ويدعم فك ضغط zstd متعدد الإطارات). يوفّر أيضًا لمتصفح الجلسات صفًا لكل جلسة: الوكلاء الفرعيون متداخلون تحت الوكيل الأب، ويُعرض التفرّع الذي يستند إلى بيانات سابقة كفرع، وتنسب الرسائل المعادة إلى السجل الذي أنشأها كي لا يفوتر الفرع رموز الأب مرتين في متصفح الجلسات |
| **TRAE (international)** | ✅ تلقائي | بيانات استخدام وصفية محلية من TRAE / TRAE SOLO عبر SQLCipher بمفتاح التطبيق المشترك افتراضيًا؛ تجاوز اختياري `TOKENTRACKER_TRAE_SQLCIPHER_KEY`. لا توجد استدعاءات API للمزود. راجع [الإعداد والقيود](docs/trae.md). |
| **TRAE Work CN** | ✅ تلقائي | **يتطلب موافقة صريحة: اضبط `TOKENTRACKER_TRAE_CN_USAGE=1`.** قراءة الاستخدام ترسل تصريح تسجيل الدخول المخزن محليًا إلى API الداخلي لـ TRAE، فلا يُرسل شيء حتى تفعيلها. بعد التفعيل، أثناء المزامنة المؤهلة التي ليست في الخلفية وعند وجود مصادقة TRAE Work CN المحلية، يقرأ استخدام رموز الجلسة من تطبيق macOS / Windows المسجّل دخوله؛ قد يتغير API الداخلي |
| **Doubao** (豆包 desktop) | ✅ الحدود فقط | يعيد استخدام تسجيل الدخول المحلي في تطبيق Doubao لسطح المكتب: يفك تشفير مخزن ملفات ارتباط Chromium (`~/Library/Application Support/Doubao/**/Cookies`، يُفتح من خلال عنصر سلسلة المفاتيح `Doubao Safe Storage`؛ يطلب macOS الإذن مرة واحدة) ويتصل بنقاط نهاية حصة الاشتراك في Doubao. يبلّغ عن نوافذ الائتمان لمدة 5 ساعات / 7 أيام / شهر الخطة. لا يوفّر Doubao محاسبة على مستوى الرموز، لذا لا يضيف هذا المزود استخدام رموز. تجاوز باستخدام `DOUBAO_COOKIE` (ملف ارتباط يدوي وله الأولوية) أو `DOUBAO_HOME` (دليل البيانات). راجع [حدود Doubao](docs/doubao-limits.md) |

> **هل يلزم تثبيت أي إضافة أو خطاف يدويًا؟** لا. يتولى `tokentracker` (أو `tokentracker init`) كل شيء عند التشغيل الأول:
> - الأدوات **المعتمدة على الخطافات** (Claude Code وCodex وAStudio وGemini وEvery Code و**CodeBuddy** و**WorkBuddy** و**Grok Build**) — نكتب خطاف SessionEnd أو إدخال إشعار TOML في إعدادات الأداة نفسها.
> - الأدوات **المعتمدة على الإضافات** (OpenCode و**OpenClaw**) — تأتي الإضافات ضمن حزمة npm. توجد إضافة جلسات OpenClaw في `~/.tokentracker/tracker/openclaw-plugin/openclaw-session-sync/`؛ نربطها ونفعّلها عبر CLI الخاص بـ OpenClaw ثم نضبط `hooks.allowConversationAccess=true` حتى يسمح OpenClaw بحدث انتهاء الجلسة الذي يطلق المزامنة. دون تنزيل أو سحب وإفلات.
> - **oh-my-pi** — فحص الجلسات السلبي دائمًا هو مصدر الحقيقة للفوترة/الرموز (`~/.omp/agent/sessions/**/*.jsonl`). عند اكتشاف OMP، يكتب `tokentracker init` أيضًا امتداد إشعار مُدارًا إلى `~/.omp/agent/extensions/tokentracker-notify.ts` لتتمكن الأدوار من تشغيل المزامنة شبه الفورية. لا يصبح الملف مملوكًا إلا إذا كان يحمل علامة الإدارة الخاصة بـ TokenTracker؛ لا يُستبدل أو يُحذف امتداد أنشأه المستخدم بالاسم نفسه. يزيل `tokentracker uninstall` الامتداد إذا ظل مُدارًا فقط.
> - **بنية جلسات Free Pi** — يخزّن Free Pi CLI 0.6.34 [الجلسات الرئيسية بحسب المشروع](https://github.com/dennisonbertram/free-pi-cli/blob/d95d0cb7691b70f51163a05993214f3976d01a55/src/pi-launch.ts#L775-L779). يعمل [وكلاؤه الفرعيون المدمجون في الذاكرة](https://github.com/dennisonbertram/free-pi-cli/blob/d95d0cb7691b70f51163a05993214f3976d01a55/src/subagents.ts#L379-L391)، لذلك لا يفحص free-pi ملفات الوكلاء الفرعيين المتداخلة خلافًا لقارئ pi.
> - **جلسات Pi وFree Pi المشتركة** — تترك المزامنة العادية الدليل المشترك لقارئ pi أو oh-my-pi أو OmO المفعّل الذي يملكه. يمكن للمزامنة محددة النطاق تلقائيًا (`sync --auto --from-notify --source=free-pi`، أو `--from-retry` بدل `--from-notify`) نقل دليل pi مشترك إلى free-pi. يحتفظ الاستخدام السابق بتسمية مصدره الأصلية. يتشارك القارئان تقدم الملفات المُتحقق منه، ويزيلان ازدواجية الأدوار المنسوخة ضمن التاريخ المحتفظ به (حتى 10,000 معرّف رسالة حديثة لكل قارئ). قد تُحتسب معرّفات أقدم أو منسوخة دون تحقق مرة أخرى. تظل التثبيتات المنفصلة مستقلة. لا يغيّر `--source` بمفرده الملكية، ويظل قارئ oh-my-pi أو OmO المفعّل مالكًا حتى خارج النطاق.
> - **OmO** — فحص جلسات سلبي فقط (`~/.omo/agent/sessions/**/*.jsonl`، يشمل نصوص الوكلاء الفرعيين المتداخلين). لا تُثبّت إضافة أو خطاف. تجاوزات المسار بترتيب الأولوية: `TOKENTRACKER_OMO_AGENT_DIR` ثم `TOKENTRACKER_OMO_HOME` / `OMO_HOME` (تُضاف إليها `/agent`). لا يُعتد بـ `PI_CONFIG_DIR` و`PI_CODING_AGENT_DIR` فهما خاصان بـ pi/omp.
> - **Cline** — فحص جلسات سلبي فقط (`~/.cline/data/sessions/<id>/*.messages.json`، Cline CLI v3 / تطبيق سطح المكتب؛ globalStorage الخاص بامتداد VS Code تثبيت مستقل أقدم ولا يُقرأ). لا يُثبّت خطاف. مقاييس `metrics` لكل دور هي فروق استخدام تشمل فيها `inputTokens` قراءة وكتابة ذاكرة التخزين المؤقت مسبقًا، فلا تُفوتر سوى البقية غير المخزنة. تجاوزات المسار بالأولوية: `TOKENTRACKER_CLINE_SESSIONS_DIR` ثم `TOKENTRACKER_CLINE_DATA_DIR` ثم `TOKENTRACKER_CLINE_HOME`، ثم `CLINE_SESSION_DATA_DIR` و`CLINE_DATA_DIR` و`CLINE_DIR` الخاصة بـ Cline.
> - **القارئات السلبية** (Cursor, Kiro, Hermes, Kimi Code, Copilot, **Grok Build**, **OmO**, **pi**, **free-pi**, **Craft Agents**, **Reasonix**, **Muse Code**, **Kilo CLI**, **Kilo Code**, **Roo Code**, **Antigravity**, **Zed Agent**, **Goose**, **Droid**, **Mimo Code**, **DuMate**, **ZCode**, **Qoder**, **LM Studio**, **Unsloth Studio**, **OpenSquilla**, **AnythingLLM Desktop**, **Devin CLI**, **MiniMax Code**, **DeepAI Code**, **Claude Science**, **DeepSeek Harness**, **Cline**) — لا يُثبّت شيء داخل هذه الأدوات. نقرأ فقط الملفات التي تنتجها بالفعل (قواعد SQLite وJSONL وتصدير OTEL وسجلات الجلسات). يُقرأ استخدام Copilot App / CLI لكل طلب من `~/.copilot/session-store.db`؛ يقدّم `data.db` خط الأساس القديم عند الانتقال مرة واحدة، ويبقى للمراقبة فقط بعد اعتماد المخزن كمصدر أساسي، فيما يواصل امتداد Chat وCLI القديم استخدام OTEL. ينسّق TokenTracker المصادر كي تُحتسب الطلبات المتداخلة مرة واحدة. يُحفظ الاستخدام المختلط للتطبيق/CLI السابق للانتقال كتجميع `github-copilot-legacy` بدل نسبه إلى نموذج مُفترض للطلب.
> - **تقدير Grok Build** — تكشف القياسات المحلية الحالية `totalTokens` التراكمية في `updates.jsonl`، ولكن ليس تقسيمًا ثابتًا للمطالبات/المخرجات/التخزين المؤقت؛ يظل `signals.json` بديلًا احتياطيًا بلقطات `contextTokensUsed`. يقدّر TokenTracker تكلفة Grok حتى تتوفر تفاصيل الاستخدام لكل استدعاء.
> - **حصص منتجات Grok** — تعرض بطاقة حدود Grok الحوض الأسبوعي أو الشهري المشترك كشريط واحد. يتبع الرقم الرئيسي إعداد عرض المستخدم / المتبقي، مثل سائر المزودين. وسّع البطاقة (بالنقر في شريط قوائم macOS) لرؤية حصة كل منتج (Grok Build وChat وVoice وImagine وأي منتج آخر تبلّغ عنه API الفوترة). تمثل النسب جزءًا من المقدار المستخدم لا حصصًا منفصلة؛ لذا لا تجمع إلى الرقم الرئيسي في وضع المتبقي. يظهر الشريط المتراكم نفسه في وضع المستخدم.
>
> شغّل `tokentracker status` في أي وقت للتحقق من حالة كل تكامل. إذا ظهر `skipped`، يوضح العمود `detail` السبب (مثل عدم وجود CLI للأداة في `PATH`، أو تعذر قراءة الإعداد).
>
> لمزيد من التفاصيل: [تكامل OpenClaw واستكشاف الأخطاء](docs/openclaw-integration.md).

هل أداتك غير موجودة؟ [افتح بلاغًا](https://github.com/xiufengsun/TokenTracker/issues/new) — عادةً لا يتطلب إضافة مزود جديد سوى ملف محلّل واحد.

---

## 🆚 لماذا TokenTracker؟ <a id="ccusage-alternative"></a>

> **هل تبحث عن تطبيق سطح مكتب بأدوات واجهة ولوحة معلومات مرئية؟** يجمع TokenTracker بين تحليل السجلات محليًا عبر أدوات البرمجة بالذكاء الاصطناعي وتطبيقات سطح المكتب الأصلية وأدوات الواجهة وتتبع حصص المزودين والمزامنة السحابية الاختيارية.

| الميزة | **[TokenTracker](https://github.com/xiufengsun/TokenTracker)** | **[ccusage](https://github.com/ccusage/ccusage)** | **[Tokscale](https://github.com/junhoyeo/tokscale)** |
|---|:---:|:---:|:---:|
| **أدوات الذكاء الاصطناعي المدعومة** | **49** | متعدد الوكلاء | متعدد الوكلاء |
| **الواجهة الرئيسية** | تطبيقات سطح المكتب ولوحة معلومات الويب | CLI الطرفية | TUI وCLI الطرفية |
| **التحليل المحلي** | ✅ | ✅ | ✅ |
| **تطبيقات سطح مكتب أصلية** | ✅ macOS وWindows وLinux | ❌ | ❌ |
| **أدوات واجهة سطح المكتب** | ✅ 4 أدوات | ❌ | ❌ |
| **تتبع حدود المعدل** | ✅ 19 مزودًا | محدود (كتل Claude) | مزودون متعددون |
| **تحليلات الطرفية** | CLI أساسية (`status`، `--json`) | تقارير CLI متقدمة | TUI وCLI تفاعليتان |
| **تصدير JSON** | ✅ | ✅ | ✅ |
| **لوحة صدارة عامة** | اختياري (موافقة صريحة) | ❌ | اختياري (`submit`) |

---

## 🏗️ آلية العمل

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

1. تولّد أدوات CLI للذكاء الاصطناعي سجلات خلال الاستخدام المعتاد
2. تكتشف الخطافات الخفيفة التغييرات وتطلق المزامنة (يستخدم Cursor API بدل الخطافات)
3. تُحلّل عدادات الرموز محليًا — لا تُحفظ أو تُرفع المطالبات أو الردود أو الشيفرة
4. تُجمّع البيانات في فترات UTC طولها 30 دقيقة
5. تقرأ لوحة المعلومات وتطبيق شريط القوائم وأدوات الواجهة من اللقطة المحلية نفسها

---

تظل المزايا المحلية مجانية ومفتوحة المصدر. [TokenTracker Cloud](https://www.tokentracker.cc/cloud) الاختياري هو خدمة التحليلات عبر الأجهزة المستضافة رسميًا؛ راجع [دليل Cloud](docs/cloud-guide.md) للخطط والتجربة وقواعد الانتقال. عمليات الشراء متاحة بالسعر الأساسي العالمي نفسه بالدولار للوصول المتكرر ومحدد المدة: USD 4.99 شهريًا أو USD 39.99 سنويًا قبل ضريبة الدفع (يظهر المبلغ النهائي عبر Waffo). البرنامج ذاتي الاستضافة مجاني ويتولى مالكه البنية التحتية والصيانة؛ التثبيت الكامل حاليًا في [معاينة تقنية](docs/self-hosting.md).

## 🛡️ الخصوصية

> 📄 **[سياسة الخصوصية الكاملة](docs/PRIVACY.md)** — كل طلب شبكي يمكن للتطبيق إجراءه وما يرسله كل طلب وكيفية تعطيله.

يعالج TokenTracker بيانات استخدامك محليًا. لا يجمع أو يرفع المطالبات أو الشيفرة أو ردود النماذج.

| الحماية | الوصف |
|---|---|
| **عدم جمع الشيفرة أو المطالبات** | يحلّل TokenTracker ملفات السجلات المحلية للحصول على عدادات الرموز والطوابع الزمنية. لا تُحفظ ولا تُرفع المطالبات أو الردود أو الشيفرة أو محتوى المحادثات. |
| **الأولوية للمعالجة المحلية افتراضيًا** | يعمل تتبع الاستخدام كاملًا على جهازك. لا حساب أو تسجيل دخول أو مفاتيح API مطلوبة. المزامنة السحابية ولوحة الصدارة العامة اختيارية فقط. |
| **قابل للتدقيق** | مفتوح المصدر. راجع [`src/lib/rollout.js`](src/lib/rollout.js) — تُستخرج الأرقام والطوابع الزمنية وأسماء النماذج فقط. |
| **نشاط شبكي شفاف** | موثّق بالكامل في [سياسة الخصوصية](docs/PRIVACY.md). تقتصر الطلبات الافتراضية على فحوصات الحصة مباشرة لدى المزودين (باستخدام بيانات الاعتماد الموجودة على جهازك)، وعدد نجوم GitHub، وفحوصات التحديث، وتحديث الأسعار (`raw.githubusercontent.com`)، والقياسات مجهولة الهوية (إشارة يومية + مشاهدات صفحات PostHog، وتقارير أخطاء Sentry اختيارية عند ضبط DSN — تُعطّل جميعها باستخدام `TOKENTRACKER_NO_TELEMETRY=1` أو `DO_NOT_TRACK=1`). لا تتضمن القياسات رموزًا أو نماذج أو مطالبات أو شيفرة. |

---

## 📦 الإعداد

معظم المستخدمين لا يحتاجون إلى هذا — القيم الافتراضية مناسبة. للإعدادات المتقدمة:

| المتغير | الوصف | الافتراضي |
|---|---|---|
| `TOKENTRACKER_DEBUG` | فعّل مخرجات التصحيح (`1` للتفعيل) | — |
| `TOKENTRACKER_NO_TELEMETRY` | عطّل جميع القياسات المجهولة — الإشارة اليومية وتحليلات اللوحة (`1` للتعطيل؛ ويحترم المعيار `DO_NOT_TRACK` أيضًا) | — |
| `TOKENTRACKER_HTTP_TIMEOUT_MS` | مهلة HTTP بالميلي ثانية | `20000` |
| `TOKENTRACKER_DISABLE_GIT_ATTRIBUTION` | تخطَّ نسب الاستخدام إلى Git commits (`1` للتعطيل). ينفّذ النسب `git log` داخل دليل العمل لكل جلسة حديثة. يبقي تعطيله TokenTracker خارج أدلة مشاريعك تمامًا، وحينها تعرض صفحة النتائج النتائج المسجلة يدويًا فقط | — |
| `TOKENTRACKER_GIT_ATTRIBUTION_PROTECTED_DIRS` | اسمح لنسب Git بدخول مواقع macOS المحمية بواسطة TCC (`1` للسماح). افتراضيًا تُتخطى الجلسات ضمن `~/Documents` و`~/Downloads` و`~/Desktop` و`~/Library` ومجلدات الوسائط و`/Volumes`، لأن macOS يعرض طلب إذن منفصلًا لكل مجلد. فعّل هذا فقط إذا احتفظت بمستودعات هناك ولا تمانع منح الوصول | — |
| `TOKENTRACKER_WSL_MODE` | سلوك تحديد تثبيت WSL على Windows (لتجميع التثبيتات الأصلية وWSL). `wsl-first` (تفضيل WSL) و`native-first` و`wsl-only` و`native-only` و`both` (تجميع الاثنين) | `wsl-first` |
| `CODEX_HOME` | تجاوز دليل Codex CLI | `~/.codex` |
| `TOKENTRACKER_ACODE_HOME` | تجاوز دليل AStudio | `~/.acode` |
| `GEMINI_HOME` | تجاوز دليل Gemini CLI | `~/.gemini` |
| `TOKENTRACKER_GROK_HOME` | تجاوز دليل Grok Build لتكامل Grok ومدير المهارات | `~/.grok` |
| `GROK_HOME` | التجاوز القديم لدليل Grok Build، يُستخدم عند عدم ضبط `TOKENTRACKER_GROK_HOME` | `~/.grok` |
| `TOKENTRACKER_ANTIGRAVITY_HOME` | فرض دليل مهارات Antigravity واحد (وإلا يكتشف `~/.gemini/antigravity` + `~/.gemini/antigravity-ide` تلقائيًا) | تلقائي |
| `TOKENTRACKER_T3_HOME` | تجاوز دليل حالة T3 Code المستخدم لاكتشاف ملفات Antigravity (`agy`) تلقائيًا. يلجأ إلى `T3CODE_HOME` الخاص بـ T3 Code | `~/.t3`، أو `$T3CODE_HOME` |
| `TOKENTRACKER_LMSTUDIO_HOME` | تجاوز دليل بيانات LM Studio المستخدم بالقارئ السلبي لسجل الخادم | `~/.lmstudio` |
| `TOKENTRACKER_UNSLOTH_DB` | تجاوز ملف قاعدة بيانات Unsloth Studio المستخدم بالقارئ السلبي | `$UNSLOTH_STUDIO_HOME/studio.db` |
| `TOKENTRACKER_OPENSQUILLA_DB` | تجاوز قاعدة بيانات جلسات OpenSquilla المستخدمة بالقارئ السلبي | ملف Desktop أو CLI `state/sessions.db` |
| `TOKENTRACKER_DEVIN_DB` | تجاوز ملف قاعدة بيانات Devin CLI المستخدم بالقارئ السلبي | `$XDG_DATA_HOME/devin/cli/sessions.db` |
| `TOKENTRACKER_MINIMAX_HOME` | تجاوز دليل بيانات MiniMax Code المستخدم بالقارئ السلبي | `~/.minimax` |
| `TOKENTRACKER_COMMANDCODE_HOME` | تجاوز دليل بيانات Command Code (`cmd`) المستخدم بالقارئ السلبي للجلسات | `~/.commandcode` |
| `TOKENTRACKER_DEEPAI_CODE_USERDATA` | تجاوز جذر بيانات مستخدم DeepAI Code المستخدم بالقارئ السلبي للجلسات | `~/.deepai-code/userdata` |
| `TOKENTRACKER_DEEPAI_CODE_AGENT_DIR` | تجاوز دليل وكيل pi مضمّن واحد في DeepAI Code | تلقائي |
| `TOKENTRACKER_FREE_PI_HOME` | تجاوز جذر free-pi المستخدم بالقارئ السلبي للجلسات | `~/.free-pi` |
| `TOKENTRACKER_FREE_PI_AGENT_DIR` | تجاوز دليل وكيل free-pi المستخدم بالقارئ السلبي للجلسات (افتراضيًا، الدليل الفرعي `agent` ضمن `TOKENTRACKER_FREE_PI_HOME` عند تعيينه، أو ضمن مسار التثبيت المكتشف؛ مثل `~/.free-pi/agent`. قد يختار الاكتشاف تثبيتًا في WSL على Windows) | تلقائي |

### نقل الاستخدام دون اتصال

في لوحة المعلومات المحلية افتح **الإعدادات ← التطبيق ← البيانات المحلية** (**Settings → App → Local data**). صدّر الاستخدام من جهاز ثم اختر ملف JSON على جهاز آخر وراجع المعاينة وأكّد الدمج. تظهر الأجهزة المستوردة في محدد الأجهزة وبطاقة توزيع الأجهزة الحاليين في اللوحة. يمكنك إزالة مصدر مستورد من صفحة الإعدادات نفسها.

تتبع إجماليات المعاينة ومساهمات الأجهزة مقياس العرض الحالي في اللوحة، وتبقى العدادات الأصلية في اللقطة. يتاح تفصيل السياق عند اختيار هذا الجهاز. تبقى تحليلات المشاريع والجلسات والنتائج محلية على هذا الجهاز، مع تنبيه عن النطاق عند وجود مصادر دون اتصال.

تستبدل اللقطة الكاملة الأحدث اللقطة السابقة لذلك الجهاز؛ ولا يضيف استيراد الملف نفسه مرة أخرى أي استخدام. تتضمن عمليات التصدير تاريخ الاستخدام المحتفظ به لهذا الجهاز فقط، بما فيه عدادات الرموز والأدوات والنماذج والفترات الزمنية وتسمية الجهاز. وتستبعد المصادر المستوردة وبيانات الاعتماد والمطالبات وبيانات المشاريع/الجلسات واستخدام حساب Cursor/TRAE CN. تبقى اللقطات المستوردة محلية ولا تدخل طابور الرفع السحابي. انقل الملفات فقط بين أجهزة ذات سجلات مستقلة؛ فلا يمكن إزالة ازدواجية الجلسات المنسوخة من الاستخدام المجمّع. تتطلب الطوابير الاصطناعية القديمة `tokentracker-sync` ترحيلًا منفصلًا. حجم الملف محدود بـ 5 MiB، مع ما يصل إلى 32 جهازًا مستوردًا.

### 🐧 الاكتشاف التلقائي لنظام Windows الفرعي لنظام Linux (WSL)

إذا شغّلت وكلاء برمجة بالذكاء الاصطناعي داخل WSL على Windows، يمكن لـ TokenTracker اكتشاف وتجميع المقاييس تلقائيًا من تثبيتات Windows الأصلية وWSL.

اضبط السلوك عبر متغير البيئة `TOKENTRACKER_WSL_MODE`:
* `both` (موصى به): يفحص ويجمّع المقاييس من Windows الأصلي وWSL.
* `wsl-first` (افتراضي): يفحص WSL أولًا؛ إن وجد يستخدم مقاييسه، وإلا يلجأ إلى Windows.
* `native-first`: يفحص Windows الأصلي أولًا؛ إن وجد يستخدم مقاييسه، وإلا يلجأ إلى WSL.
* `wsl-only`: يفحص بيئة WSL فقط.
* `native-only`: يفحص بيئة Windows الأصلية فقط.

> [!NOTE]
> **التفضيل (`-first`) مقابل العزل (`-only`):** تعطي أوضاع التفضيل الأولوية لاختيارك، مع اللجوء إلى البيئة الأخرى عند فقدان الأداة. تحصر أوضاع العزل الفحص تمامًا في البيئة المحددة وتتجاهل الأخرى كليًا.

المزودون المدعومون للاكتشاف التلقائي والتجميع في WSL:
* **تجميع التثبيتين (وضع `both`):**
  * **قوائم الملفات وواجهات CLI النشطة:** Every Code, Kimi (legacy & Code), Gemini CLI, Antigravity, OpenCode (JSON), Codex CLI, AStudio, CodeBuddy, WorkBuddy, WorkBuddy AI, oh-my-pi (omp), pi, free-pi, DeepAI Code, GitHub Copilot (OTEL), Roo Code, Craft, Kilo Code, Droid, Cline.
  * **قواعد بيانات مبنية على SQLite:** Hermes, Zed Agent, Goose, OpenCode (`opencode.db`), Kilo CLI, Mimo Code, DuMate, ZCode, Qoder, Claude Science (`operon-cli.db`), GitHub Copilot (App DB).
* **الاكتشاف التلقائي في WSL (التفضيل/العزل فقط، دون تجميع التثبيتين):**
  * Grok Build (يختار ديناميكيًا بين الأصلي وWSL وفق الوضع، ولا يجمّع الاثنين في وضع `both`).
  * Devin CLI (لا يوجد دليل بيانات أصلي معروف لـ Windows، لذلك لا يجد الاكتشاف التلقائي إلا تثبيت WSL؛ لا يجد وضع `native-only` شيئًا ولا يجمّع `both` نسخة أصلية). ما زال تجاوز `TOKENTRACKER_DEVIN_DB` يشير إلى ملف قاعدة بيانات صريح.

---

### جذور فحص إضافية (ملفات تعريف متعددة وبيئات الوكلاء)

يفحص TokenTracker المسارين `~/.codex` و`~/.claude` (إضافة إلى `CODEX_HOME` / `CLAUDE_CONFIG_DIR` عندما تضبطهما عملية المزامنة). إذا كانت جلساتك في موقع آخر، مثل ملف تعريف ثانٍ أو بيئة تمنح Codex / Claude Code مجلدًا خاصًا، فأدرج الجذور مرة واحدة في `~/.tokentracker/tracker/config.json` كي تجتازها كل عملية مزامنة (عبر خطاف أو تحديث الخلفية أو CLI):

```json
{
  "scanRoots": {
    "codex": ["~/.local/share/my-agent/codex"],
    "claude": ["~/.local/share/my-agent/claude", "~/.claude-work"]
  }
}
```

يُتوقع أن يحتوي كل جذر Codex على `sessions/` (واختياريًا `archived_sessions/`) وكل جذر Claude على دليل `projects/`. تُزال ازدواجية الجذور وفق المسار المحلول؛ لذلك يُقرأ ملف تعريف ذو `projects/` مرتبط رمزيًا بملف تعريف آخر مرة واحدة. يسرد `tokentracker status` و`tokentracker doctor` الجذور الإضافية ويبلغان عن المفقود منها.

#### إبقاء ملفات التعريف منفصلة

افتراضيًا يضاف كل جذر لمزود إلى مصدر واحد، فيظهر ملفا تعريف Claude كمصدر «claude» واحد. لرؤيتهما منفصلين فعّل `splitScanRoots`:

```json
{
  "scanRoots": { "claude": ["~/.claude-work", "~/.claude-personal"] },
  "splitScanRoots": true
}
```

يُصنّف كل جذر Claude إضافي تحت مصدره الخاص — `claude@work` و`claude@personal` — ويسمى وفق مجلده (`.claude-work` ← `work`؛ يصبح الجذران بالاسم نفسه `work` و`work-2`)، ويعرض تفصيل اللوحة بحسب المصدر صفًا لكل واحد. يظل `~/.claude` هو `claude` دون تعديل. استخدم `{ "claude": true }` لتسمية المزودين صراحةً.

حين يتوفر استخدام في مصدرين أو أكثر، تعرض لوحة المعلومات محدد **ملف التعريف** بجانب تبويبات اليوم / الأسبوع / الشهر. اختيار ملف يعرض إجمالي وبطاقتي 7 و30 يومًا والتفصيل اليومي والاتجاه وخريطة الحرارة لهذا الملف فقط. «جميع ملفات التعريف» تعرض الكل وهي العرض الذي تفتح عليه اللوحة في كل زيارة. وتواصل بطاقات تفصيل النماذج سرد كل الملفات للمقارنة. يُخفى المحدد إذا لم تفعّل التقسيم، وكذلك في عرض الحساب (السحابة).

- يكون معطّلًا إلا إذا ضبطته، ولا يدعمه حاليًا سوى Claude؛ تستمر جذور Codex بتغذية `codex`.
- ينطبق على الاستخدام المسجل من الآن فصاعدًا؛ يبقى التاريخ المحتسب مسبقًا تحت `claude`.
- تُشتق الأسماء من المجلد، بحدّ 64 حرفًا. الجذور المتشاركة باسم مجلد تُرقّم بحسب ترتيب المسار (`work` و`work-2`). في أول تسمية لجذر يُحفظ الاسم في `~/.tokentracker/tracker/profile-sources.json` ولا يتغير مهما اختلف ترتيب أو مجموعة الجذور في مزامنة لاحقة، ويبقى محجوزًا حتى إن أزيل الجذر. احذف الملف فقط إن أردت إعادة تعيين الأسماء من البداية (يحتفظ الاستخدام المسجل بمصدره القديم).
- تبقى ملفات التعريف المقسّمة على جهازك: لا تُرفع صفوفها إلى **TokenTracker Cloud**، لذا لا يغادر اسم مجلد الملف جهازك. ولا يُحتسب استخدام الملفات المنفصلة ضمن إجماليات Cloud أو لوحة الصدارة.

## 🛠️ التطوير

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

### بناء تطبيق macOS

```bash
cd TokenTrackerBar
npm run dashboard:build              # Build the dashboard bundle
./scripts/bundle-node.sh             # Bundle Node.js + tokentracker source
xcodegen generate                    # Generate the Xcode project
ruby scripts/patch-pbxproj-icon.rb   # Patch in the Icon Composer asset
xcodebuild -scheme TokenTrackerBar -configuration Release clean build
./scripts/create-dmg.sh              # Package the .app into a DMG
```

يتطلب **Xcode 16+** و[XcodeGen](https://github.com/yonaskolb/XcodeGen).

---

## 🔧 استكشاف الأخطاء وإصلاحها

- **حجز برنامج مكافحة الفيروسات `tracker.js` على Windows** — راجع [النتائج الإيجابية الكاذبة لمكافحة الفيروسات](docs/antivirus-false-positives.md) (اشتباه بنتيجة إيجابية كاذبة لـ Kaspersky PDM؛ ما زالت مراجعة المزود مطلوبة).

**هل انخفضت إجماليات ZCode بعد v0.96.0؟** يصحّح هذا الإصدار ازدواجية قديمة في حساب التخزين المؤقت والاستدلال، تشمل الأشهر المرفوعة سابقًا. راجع [تصحيح تاريخ ZCode](docs/zcode-history-correction.md) للتغيير المحاسبي وتفاصيل النسخ الاحتياطي المحلي.

### CLI

<details>
<summary><b>خطأ «engines.node» أو إصدار غير مدعوم</b></summary>

<br/>

يتطلب TokenTracker **Node 20+**. تحقّق من إصدارك:

```bash
node --version
```

إن كان أقدم، حدّث عبر [nvm](https://github.com/nvm-sh/nvm) أو [fnm](https://github.com/Schniz/fnm) أو مدير الحزم (`brew upgrade node`، `apt install nodejs`).

</details>

<details>
<summary><b>المنفذ 7680 قيد الاستخدام</b></summary>

<br/>

يختار خادم لوحة المعلومات المنفذ الحر التالي تلقائيًا (`7681` و`7682`، ...) عندما يكون `7680` مشغولًا. يُسجّل المنفذ الفعلي عند البدء. لفرض منفذ معين:

```bash
PORT=7700 tokentracker serve
```

لمعرفة ما يشغل `7680`:

```bash
lsof -i :7680
```

**ملاحظة WSL2**: في مضيفات Windows تستمع خدمة Delivery Optimization (`DoSvc`) على `7680`، ومع شبكات NAT لا يظهر التعارض من داخل WSL — يبدأ الخادم بنجاح لكن متصفح Windows يصل إلى `DoSvc` بدلًا منه. لذلك يفترض TokenTracker المنفذ `7681` عند التشغيل داخل WSL (يُسجّل عند البدء).

</details>

<details>
<summary><b>لا يُكتَشف أحد المزودين</b></summary>

<br/>

تحقّق من حالة التكامل:

```bash
tokentracker status
```

ثم شغّل doctor لفحص الحالة بمزيد من العمق:

```bash
tokentracker doctor
```

إذا ظهر مزود غير مضبوط رغم استخدامه، جرّب `tokentracker activate-if-needed` لإعادة اكتشاف الخطافات. إن ظل مفقودًا، [افتح بلاغًا](https://github.com/xiufengsun/TokenTracker/issues/new) وأرفق مخرجات `doctor`.

</details>

<details>
<summary><b>كيفية إلغاء تثبيت الخطافات وإزالة كل الإعدادات</b></summary>

<br/>

```bash
tokentracker uninstall
```

يزيل هذا كل الخطافات التي ثبّتها TokenTracker عبر أدوات الذكاء الاصطناعي المكتشفة، إلى جانب الإعدادات والبيانات المحلية. إعادة تشغيله آمنة.

</details>

<details>
<summary><b>تعرض صفحة الحدود «fetch failed» خلف وكيل فحص TLS</b></summary>

<br/>

في تطبيق macOS، لا تستخدم بيئة Node المضمّنة مخزن الثقة Keychain إلا إذا فعّلت **Use System Certificates** من قائمة TokenTracker (معطّلة افتراضيًا). أغلق TokenTracker وأعد فتحه لتطبيق التغيير. تبقى فحوصات الشهادة واسم المضيف مفعّلة. ويمكن حينها لوكيل الفحص الموثوق قراءة بيانات اعتماد المزود وردوده في المرور الذي يعترضه.

لا تتغير CLI المستقلة أو بديل `tokentracker` المثبّت على النظام عبر عنصر القائمة هذا. على Node 22.19–22.x أو Node 24.6 والأحدث (بما في ذلك 22.22.2 المضمنة في التطبيق حين تشغّل CLI بنفسك):

```bash
NODE_USE_SYSTEM_CA=1 tokentracker serve
```

في بيئات Node 20+ المدعومة الأخرى (بما فيها Node 23 وNode 24.0–24.5)، حدّد بدلًا من ذلك جذر PEM معتمدًا:

```bash
NODE_EXTRA_CA_CERTS=/path/to/approved-root.pem tokentracker serve
```

أعد تشغيل خادم خارجي يعمل بالفعل بعد ضبط أحد المتغيرين. لا تعطّل تحقق TLS (`NODE_TLS_REJECT_UNAUTHORIZED=0`).

</details>

### تطبيق macOS

<details>
<summary><b>«TokenTrackerBar can't be opened» — مطوّر غير معروف</b></summary>

<br/>

تطبيق TokenTrackerBar **موقّع توقيعًا مخصصًا ad-hoc** (وليس موثّقًا بـ Apple Developer ID الذي يتطلب حساب مطور مدفوعًا). يحظره Gatekeeper عند التشغيل الأول.

1. افتح **إعدادات النظام ← الخصوصية والأمان**
2. مرّر إلى قسم **الأمان** — سترى *«TokenTrackerBar was blocked to protect your Mac.»*
3. اضغط **فتح على أي حال**
4. أكّد بـ **فتح** في مربع الحوار التالي (ستحتاج إلى المصادقة)

تحتاج إلى ذلك مرة واحدة فقط. بديل macOS الأقدم: انقر بزر الفأرة الأيمن على التطبيق في Finder ← **فتح** ← **فتح** في مربع التأكيد.

</details>

<details>
<summary><b>«TokenTrackerBar is damaged and can't be opened»</b></summary>

<br/>

هذا ردّ فعل Gatekeeper على سمة `com.apple.quarantine` التي يلحقها macOS بكل ملف منزّل، وليس مشكلة فعلية. امسحها مرة واحدة باستخدام:

```bash
xattr -cr /Applications/TokenTracker.app
```

بعدها يفتح التطبيق بصورة طبيعية.

</details>

<details>
<summary><b>«TokenTrackerBar wants to access data from other apps»</b></summary>

<br/>

هذا مطلوب لتكاملي **Cursor** و**Kiro**. يخزّنان رموز المصادقة/بيانات الاستخدام داخل مجلداتهما الخاصة `~/Library/Application Support/`، التي يحميها macOS بإذن إدارة التطبيقات.

- ✅ اضغط **السماح** إن كنت تستخدم Cursor أو Kiro
- ❌ اضغط **عدم السماح** إن لم تستخدمهما — يُتخطّى هذان المزودان بصمت ويظل كل شيء آخر يعمل

بمجرد منح الإذن يُتذكّر. لاحظ أن الإصدارات الموقّعة بتوقيع ad-hoc تطلب الإذن مجددًا بعد كل تحديث لأن كل بناء له هوية توقيع جديدة.

</details>

<details>
<summary><b>تعرض صفحة الحدود «fetch failed» على شبكة شركة</b></summary>

<br/>

إذا كان `curl` يعمل لكن صفحة الحدود في تطبيق macOS تفشل مع `fetch failed` أو `SELF_SIGNED_CERT_IN_CHAIN`، فغالبًا جذر فحص TLS الخاص بالشركة موثوق في سلسلة المفاتيح بينما تظل Node المضمّنة تستخدم مخزن شهاداتها الخاص.

1. افتح قائمة TokenTracker وفعّل **Use System Certificates** (معطّل افتراضيًا).
2. اقرأ التأكيد: تبقى فحوصات الشهادة واسم المضيف مفعّلة، لكن يمكن لوكيل الفحص الموثوق قراءة بيانات اعتماد المزود وردوده للمرور الذي يعترضه.
3. أكّد ثم أغلق TokenTracker وأعد فتحه.

تعليمات CLI المستقلة موجودة تحت [CLI](#cli) في هذا القسم (`NODE_USE_SYSTEM_CA=1` أو `NODE_EXTRA_CA_CERTS`).

</details>

---

## 🪪 شارات README

اعرض استخدامك للرموز على ملفك في GitHub أو README مشروعك.

للحصول على `YOUR_USER_ID`:
1. شغّل `tokentracker` وافتح لوحة المعلومات وسجّل الدخول إلى لوحة الصدارة.
2. انتقل إلى **الإعدادات ← الحساب** (**Settings → Account**).
3. استخدم **معرّف المستخدم** (**User ID**) الظاهر هناك. على الأجهزة بدون واجهة رسومية، يكتب `tokentracker device-login` أيضًا `user_id` نفسه في `~/.tokentracker/tracker/config.json`.

ثم أضف إحدى هذه:

```markdown
[![tokens](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=tokens)](https://github.com/xiufengsun/TokenTracker)
[![cost](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=cost)](https://github.com/xiufengsun/TokenTracker)
[![rank](https://api.tokentracker.cc/functions/tokentracker-badge-svg?user_id=YOUR_USER_ID&metric=rank)](https://github.com/xiufengsun/TokenTracker)
```

> يُوجّه الرابط افتراضيًا إلى مستودع TokenTracker كي تساعد كل نقرة المطورين الآخرين على اكتشاف الأداة. استبدله بملفك في لوحة الصدارة أو موقعك الشخصي أو `https://www.tokentracker.cc` إن فضّلت توجيه النقرات إلى مكان آخر.

يعرض شارات متوافقة مع shields.io تحتوي إجمالياتك الحالية (تخزين مؤقت 60 ثانية):

| المَعْلَمة | القيم | الافتراضي |
|---|---|---|
| `metric` | `tokens` / `cost` / `rank` | `tokens` |
| `period` | `week` / `month` / `total` | `total` |
| `style` | `flat` / `flat-square` | `flat` |
| `label` | أي نص قصير | اسم المقياس |
| `color` | سداسي عشري، مثل `ff6b35` | أخضر العلامة التجارية |

> **الخصوصية**: لا تُعرض الشارات إلا للملفات التي تكون فيها مشاركة لوحة الصدارة **مفعّلة** (`Settings → Account → Public profile`). تظهر للملفات الخاصة علامة بديلة «private».

---

## ⭐ تاريخ النجوم

<a href="https://www.star-history.com/?repos=xiufengsun%2FTokenTracker&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&theme=dark&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
    <img alt="مخطط تاريخ النجوم" src="https://api.star-history.com/chart?repos=xiufengsun/TokenTracker&type=date&legend=top-left&sealed_token=Vr7qbPNqOTtzQEdtkxS2yArAReX2QkBZKNJgs3n32Q5oJa1iXddLlrT201teNSnt7QnsXtDcHy_T387xvXJ_HXHrPtvH2QQ1xqQZ67N_HV45ulWrt3j6hziDW5eshRCmu8CAT_W31PY0-WVZpFv7NQD-acv1stVK8ndribTokIp9ukSYAedx3icuUrOu" />
  </picture>
</a>

---

## 🤝 المساهمة والدعم

- **الأخطاء / طلبات المزايا**: [افتح بلاغًا](https://github.com/xiufengsun/TokenTracker/issues/new)
- **الأمان**: راجع [SECURITY.md](SECURITY.md) — لا تفتح بلاغات عامة للتقارير الأمنية
- **طلبات السحب**: راجع [CONTRIBUTING.md](CONTRIBUTING.md) للإعداد والاختبارات وكيفية إضافة تكامل جديد لأداة ذكاء اصطناعي
- **الأسئلة / العرض**: [GitHub Discussions](https://github.com/xiufengsun/TokenTracker/discussions)

## 🙏 الشكر والتقدير

محرك التحوّل للرفيق `bot` هو [bloub](https://github.com/jeremy-prt/bloub) من Jérémy Perret (MIT).

تصميم شخصية Clawd مملوك لـ Anthropic. هذا مشروع مجتمعي لا تربطه صلة رسمية بـ Anthropic.

## 🔗 روابط صديقة

- [LINUX DO](https://linux.do) — مجتمع تطوير نحبه

## الترخيص

[MIT](LICENSE)

---

<div align="center">

**Token Tracker** — حدّد مخرجات الذكاء الاصطناعي بالأرقام.

<a href="https://www.tokentracker.cc">tokentracker.cc</a>  ·  <a href="https://www.npmjs.com/package/tokentracker-cli">npm</a>  ·  <a href="https://github.com/xiufengsun/TokenTracker">GitHub</a>

</div>
