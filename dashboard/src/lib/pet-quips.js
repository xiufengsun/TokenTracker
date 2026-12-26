/**
 * Localized "quip" pools for the floating desktop pet's speak-on-tap bubble,
 * ported 1:1 from the macOS app (TokenTrackerBar/Utilities/Strings.swift). Kept as
 * a standalone data module — like Strings.swift — rather than the dashboard copy
 * registry, because the pet is a minimal standalone entry without the i18n provider.
 * (Exception, review 563: the new Ark Agent Plan rows resolve their provider name
 * and window labels through copy() so they stay in sync with the Limits page.)
 *
 * Full macOS parity: `buildQuipPool` reproduces the macOS companion's `quipPool`
 * ordering 1:1 — today data (tokens + cost + tier) → 7d/30d rolling → heatmap
 * streak/active days → top models → conversation count → personality. The native host
 * now pushes ALL of these figures (window.__ttPetStats), the same ones macOS reads from
 * its DashboardViewModel, so the Windows pet is no longer limited to today's numbers.
 * The caller rotates through the pool by index on each tap (like macOS `quipIndex`):
 * because the data-rich lines outnumber the handful of personality lines, most taps
 * surface real numbers and personality stays a natural minority — no random weighting.
 */

import { copy } from "./copy";
import { formatChineseNumber } from "./format";

const QUIPS = {
  "en": {
    empty: [
      "😴 No tokens yet today", "💬 Start chatting to wake me up!", "🌙 Quiet day so far...",
      "⌨️ Waiting for your first prompt", "💤 Zzz... nothing to count", "🌅 The calm before the storm?",
      "✨ I'm ready when you are!",
    ],
    warmup: ["☕ Just warming up!", "🌱 A gentle start"],
    flow: ["🎯 Getting into the flow!", "💪 Solid progress today"],
    busy: ["🔥 Busy day!", "⚡ You're on a roll!"],
    heavy: ["🚀 Heavy usage today!", "🖨️ Token machine goes brrr"],
    massive: ["🤯 MASSIVE day!", "🔥 Token counter on fire!"],
    personality: [
      "👆 Tap me for more!", "📋 I count so you don't have to", "✨ Every token tells a story",
      "🤝 Your AI spending buddy", "👋 Hey there~",
    ],
  },
  "zh-CN": {
    empty: [
      "😴 今天还没有 tokens", "💬 发起一次对话来唤醒我！", "🌙 今天暂时很安静...",
      "⌨️ 等待你的第一个 prompt", "💤 Zzz... 还没有可统计内容", "🌅 风暴前的平静？", "✨ 我已经准备好了！",
    ],
    warmup: ["☕ 刚刚热身！", "🌱 温和开局"],
    flow: ["🎯 开始进入状态！", "💪 今天进展不错"],
    busy: ["🔥 今天很忙！", "⚡ 状态正佳！"],
    heavy: ["🚀 今天用量很高！", "🖨️ Token 机器启动"],
    massive: ["🤯 今天用量爆表！", "🔥 Token 计数器燃起来了！"],
    personality: ["👆 点我查看更多！", "📋 我来帮你计数", "✨ 每个 token 都有故事", "🤝 你的 AI 花费伙伴", "👋 你好呀~"],
  },
  "zh-TW": {
    empty: [
      "😴 今天還沒有 tokens", "💬 發起一次對話來喚醒我！", "🌙 今天暫時很安靜...",
      "⌨️ 等待你的第一個 prompt", "💤 Zzz... 還沒有可統計內容", "🌅 風暴前的平靜？", "✨ 我已經準備好了！",
    ],
    warmup: ["☕ 剛剛熱身！", "🌱 溫和開局"],
    flow: ["🎯 開始進入狀態！", "💪 今天進展不錯"],
    busy: ["🔥 今天很忙！", "⚡ 狀態正佳！"],
    heavy: ["🚀 今天用量很高！", "🖨️ Token 機器啟動"],
    massive: ["🤯 今天用量爆表！", "🔥 Token 計數器燃起來了！"],
    personality: ["👆 點我檢視更多！", "📋 我來幫你計數", "✨ 每個 token 都有故事", "🤝 你的 AI 花費夥伴", "👋 你好呀~"],
  },
  "ja": {
    empty: [
      "😴 今日はまだトークンなし", "💬 話しかけて起こして！", "🌙 今のところ静かな一日...",
      "⌨️ 最初のプロンプトを待っています", "💤 Zzz... 数えるものがありません", "🌅 嵐の前の静けさ？", "✨ いつでも準備OK！",
    ],
    warmup: ["☕ ウォームアップ中！", "🌱 穏やかな滑り出し"],
    flow: ["🎯 調子が出てきた！", "💪 今日は順調"],
    busy: ["🔥 忙しい一日！", "⚡ 絶好調！"],
    heavy: ["🚀 今日は使用量が多い！", "🖨️ トークンマシン全開"],
    massive: ["🤯 爆発的な一日！", "🔥 トークンカウンター炎上中！"],
    personality: ["👆 タップして詳細表示！", "📋 数えるのは私にお任せ", "✨ どのトークンにも物語がある", "🤝 あなたの AI 支出の相棒", "👋 やあ~"],
  },
  "ko": {
    empty: [
      "😴 오늘은 아직 토큰이 없어요", "💬 말을 걸어 깨워주세요!", "🌙 아직은 조용한 하루...",
      "⌨️ 첫 프롬프트를 기다리는 중", "💤 Zzz... 셀 게 없네요", "🌅 폭풍 전의 고요?", "✨ 준비됐어요!",
    ],
    warmup: ["☕ 이제 막 시동 중!", "🌱 잔잔한 출발"],
    flow: ["🎯 흐름을 타는 중!", "💪 오늘 순조로워요"],
    busy: ["🔥 바쁜 하루!", "⚡ 물 올랐어요!"],
    heavy: ["🚀 오늘 사용량 많네요!", "🖨️ 토큰 머신 풀가동"],
    massive: ["🤯 폭발적인 하루!", "🔥 토큰 카운터 불났어요!"],
    personality: ["👆 더 보려면 탭하세요!", "📋 세는 건 제가 할게요", "✨ 모든 토큰엔 이야기가 있죠", "🤝 당신의 AI 지출 친구", "👋 안녕하세요~"],
  },
  "fr": {
    empty: [
      "😴 Pas encore de tokens aujourd'hui", "💬 Lance une conversation pour me réveiller !", "🌙 Journée calme pour l'instant...",
      "⌨️ J'attends ton premier prompt", "💤 Zzz... rien à compter", "🌅 Le calme avant la tempête ?", "✨ Prêt quand tu veux !",
    ],
    warmup: ["☕ Échauffement en cours !", "🌱 Un démarrage tout en douceur"],
    flow: ["🎯 Tu entres dans le flow !", "💪 Belle progression aujourd'hui"],
    busy: ["🔥 Grosse journée !", "⚡ Tu es lancé !"],
    heavy: ["🚀 Forte utilisation aujourd'hui !", "🖨️ La machine à tokens tourne à fond"],
    massive: ["🤯 Journée ÉNORME !", "🔥 Le compteur de tokens prend feu !"],
    personality: ["👆 Touche-moi pour en voir plus !", "📋 Je compte pour toi", "✨ Chaque token a son histoire", "🤝 Ton copain des dépenses IA", "👋 Coucou~"],
  },
};

// Usage-aware "today data" quips — ported 1:1 from the macOS companion's quipPool
// (tokensToday / tokensSpentToday / aiInvestedToday / billToday / aiTabToday). The
// `{tokens}` / `{cost}` placeholders are filled with the SAME formatted figures the
// hover bubble shows. `tokens` is always eligible; the `cost` lines only when today's
// cost rounds above zero (matching macOS, which skips them at $0.00).
const TODAY_QUIPS = {
  "en": {
    tokens: ["📊 Today: {tokens} tokens"],
    cost: [
      "📈 {tokens} tokens — {cost} spent today",
      "💰 {cost} invested in AI so far",
      "🧾 Today's bill: {cost} for {tokens} tokens",
      "💳 AI tab today: {cost}",
    ],
  },
  "zh-CN": {
    tokens: ["📊 今日：{tokens} tokens"],
    cost: [
      "📈 今日 {tokens} tokens，花费 {cost}",
      "💰 今日 AI 投入：{cost}",
      "🧾 今日账单：{cost}，{tokens} tokens",
      "💳 今日 AI 账单：{cost}",
    ],
  },
  "zh-TW": {
    tokens: ["📊 今日：{tokens} tokens"],
    cost: [
      "📈 今日 {tokens} tokens，花費 {cost}",
      "💰 今日 AI 投入：{cost}",
      "🧾 今日賬單：{cost}，{tokens} tokens",
      "💳 今日 AI 賬單：{cost}",
    ],
  },
  "ja": {
    tokens: ["📊 今日：{tokens} tokens"],
    cost: [
      "📈 今日 {tokens} tokens、{cost} 使用",
      "💰 これまでの AI 投資：{cost}",
      "🧾 今日の請求：{cost}（{tokens} tokens）",
      "💳 今日の AI 利用料：{cost}",
    ],
  },
  "ko": {
    tokens: ["📊 오늘: {tokens} tokens"],
    cost: [
      "📈 오늘 {tokens} tokens, {cost} 지출",
      "💰 지금까지 AI 투자: {cost}",
      "🧾 오늘 청구: {cost}, {tokens} tokens",
      "💳 오늘 AI 비용: {cost}",
    ],
  },
  "fr": {
    tokens: ["📊 Aujourd'hui : {tokens} tokens"],
    cost: [
      "📈 {tokens} tokens — {cost} dépensés aujourd'hui",
      "💰 {cost} investis dans l'IA jusqu'ici",
      "🧾 Facture du jour : {cost} pour {tokens} tokens",
      "💳 Note IA du jour : {cost}",
    ],
  },
};

// Rolling / heatmap / top-model / conversation quips — ported 1:1 from the macOS
// companion's quipPool (Strings.sevenDayTotal / activeDaysThisWeek / perfectStreak /
// thirtyDayTotal / averagingPerDay / streakDays / activeDaysAllTime / topModel /
// runnerUp / modelCount / multiToolSetup / conversationsToday / busyTalker). The native
// host pushes these figures (window.__ttPetStats) — the same ones macOS reads from its
// DashboardViewModel. Placeholders: {tokens} compact token count, {n} a count, {name}
// model name, {percent} share (one decimal, no % — matching macOS), {names} provider
// list, {s} English plural suffix.
const STATS_QUIPS = {
  "en": {
    sevenDayTotal: "📅 7-day total: {tokens} tokens",
    activeDaysThisWeek: "{n} active days this week",
    perfectStreak: "🏆 7/7 active days — perfect streak!",
    thirtyDayTotal: "📆 30-day total: {tokens} tokens",
    averagingPerDay: "📊 Averaging ~{tokens}/day this month",
    streakDays: "🔥 {n}-day streak! Keep it going",
    activeDaysAllTime: "📈 {n} active days all-time!",
    topModel: "🥇 Top model: {name} ({percent})",
    runnerUp: "🥈 Runner-up: {name} at {percent}",
    modelCount: "🧰 Using {n} different models",
    multiToolSetup: "🔀 Multi-tool setup: {names}",
    conversationsToday: "💬 {n} conversation{s} today",
    busyTalker: "🗣️ {n} chats! Busy talker today",
  },
  "zh-CN": {
    sevenDayTotal: "📅 7 天总计：{tokens} tokens",
    activeDaysThisWeek: "本周 {n} 个活跃日",
    perfectStreak: "🏆 7/7 活跃日，完美连续！",
    thirtyDayTotal: "📆 30 天总计：{tokens} tokens",
    averagingPerDay: "📊 本月平均约 {tokens}/天",
    streakDays: "🔥 连续 {n} 天！继续保持",
    activeDaysAllTime: "📈 累计 {n} 个活跃日！",
    topModel: "🥇 最常用模型：{name}（{percent}）",
    runnerUp: "🥈 第二名：{name}，{percent}",
    modelCount: "🧰 使用了 {n} 个不同模型",
    multiToolSetup: "🔀 多工具组合：{names}",
    conversationsToday: "💬 今日 {n} 次对话",
    busyTalker: "🗣️ {n} 次聊天，今天很忙",
  },
  "zh-TW": {
    sevenDayTotal: "📅 7 天總計：{tokens} tokens",
    activeDaysThisWeek: "本週 {n} 個活躍日",
    perfectStreak: "🏆 7/7 活躍日，完美連續！",
    thirtyDayTotal: "📆 30 天總計：{tokens} tokens",
    averagingPerDay: "📊 本月平均約 {tokens}/天",
    streakDays: "🔥 連續 {n} 天！繼續保持",
    activeDaysAllTime: "📈 累計 {n} 個活躍日！",
    topModel: "🥇 最常用模型：{name}（{percent}）",
    runnerUp: "🥈 第二名：{name}，{percent}",
    modelCount: "🧰 使用了 {n} 個不同模型",
    multiToolSetup: "🔀 多工具組合：{names}",
    conversationsToday: "💬 今日 {n} 次對話",
    busyTalker: "🗣️ {n} 次聊天，今天很忙",
  },
  "ja": {
    sevenDayTotal: "📅 7日間合計：{tokens} tokens",
    activeDaysThisWeek: "今週 {n} アクティブ日",
    perfectStreak: "🏆 7/7 アクティブ日 — 完璧な連続記録！",
    thirtyDayTotal: "📆 30日間合計：{tokens} tokens",
    averagingPerDay: "📊 今月は平均約 {tokens}/日",
    streakDays: "🔥 {n}日連続！この調子で",
    activeDaysAllTime: "📈 累計 {n} アクティブ日！",
    topModel: "🥇 最も使用したモデル：{name}（{percent}）",
    runnerUp: "🥈 2位：{name}（{percent}）",
    modelCount: "🧰 {n} 種類のモデルを使用中",
    multiToolSetup: "🔀 マルチツール構成：{names}",
    conversationsToday: "💬 今日 {n} 件の会話",
    busyTalker: "🗣️ {n} 回のチャット！今日はおしゃべり",
  },
  "ko": {
    sevenDayTotal: "📅 7일 합계: {tokens} tokens",
    activeDaysThisWeek: "이번 주 활동일 {n}일",
    perfectStreak: "🏆 7/7 활동일 — 완벽한 연속 기록!",
    thirtyDayTotal: "📆 30일 합계: {tokens} tokens",
    averagingPerDay: "📊 이번 달 하루 평균 ~{tokens}",
    streakDays: "🔥 {n}일 연속! 계속 가요",
    activeDaysAllTime: "📈 누적 활동일 {n}일!",
    topModel: "🥇 최다 사용 모델: {name} ({percent})",
    runnerUp: "🥈 2위: {name}, {percent}",
    modelCount: "🧰 서로 다른 모델 {n}개 사용 중",
    multiToolSetup: "🔀 멀티 툴 구성: {names}",
    conversationsToday: "💬 오늘 대화 {n}건",
    busyTalker: "🗣️ 채팅 {n}회! 오늘 수다스럽네요",
  },
  "fr": {
    sevenDayTotal: "📅 Total sur 7 jours : {tokens} tokens",
    activeDaysThisWeek: "{n} jours actifs cette semaine",
    perfectStreak: "🏆 7/7 jours actifs — série parfaite !",
    thirtyDayTotal: "📆 Total sur 30 jours : {tokens} tokens",
    averagingPerDay: "📊 Environ {tokens}/jour en moyenne ce mois-ci",
    streakDays: "🔥 Série de {n} jours ! Continue",
    activeDaysAllTime: "📈 {n} jours actifs au total !",
    topModel: "🥇 Modèle préféré : {name} ({percent})",
    runnerUp: "🥈 Deuxième : {name} à {percent}",
    modelCount: "🧰 {n} modèles différents utilisés",
    multiToolSetup: "🔀 Plusieurs outils : {names}",
    conversationsToday: "💬 {n} conversation{s} aujourd'hui",
    busyTalker: "🗣️ {n} discussions ! Grosse journée de bavardage",
  },
};

// Shown (and used for tap quips) while a sync is in progress — ported from the
// macOS app's syncingQuips.
const SYNCING_QUIPS = {
  "en": ["⏳ Crunching numbers...", "📡 Fetching latest data!", "🔄 One moment, syncing...", "🧮 Counting your tokens~"],
  "zh-CN": ["⏳ 正在计算数据...", "📡 正在获取最新数据！", "🔄 稍等，正在同步...", "🧮 正在统计 tokens~"],
  "zh-TW": ["⏳ 正在計算資料...", "📡 正在獲取最新資料！", "🔄 稍等，正在同步...", "🧮 正在統計 tokens~"],
  "ja": ["⏳ 計算中...", "📡 最新データを取得中！", "🔄 少々お待ちを、同期中...", "🧮 トークンを数えています~"],
  "ko": ["⏳ 계산 중...", "📡 최신 데이터 가져오는 중!", "🔄 잠시만요, 동기화 중...", "🧮 토큰을 세는 중~"],
  "fr": ["⏳ Calcul en cours...", "📡 Récupération des dernières données !", "🔄 Un instant, synchronisation...", "🧮 Je compte tes tokens~"],
};

// Hover-bubble labels (the dynamic usage line is composed in pet.jsx).
const PET_LABELS = {
  "en": { today: "Today", newUsage: "New usage", noUsage: "No usage yet today", offline: "Offline · can't reach the server", syncing: "Syncing…" },
  "zh-CN": { today: "今日", newUsage: "新增用量", noUsage: "今天还没有用量", offline: "离线 · 连不上服务", syncing: "正在同步…" },
  "zh-TW": { today: "今日", newUsage: "新增用量", noUsage: "今天還沒有用量", offline: "離線 · 連不上服務", syncing: "正在同步…" },
  "ja": { today: "今日", newUsage: "新しい使用量", noUsage: "今日はまだ使用なし", offline: "オフライン · サーバーに接続できません", syncing: "同期中…" },
  "ko": { today: "오늘", newUsage: "새 사용량", noUsage: "오늘 사용 없음", offline: "오프라인 · 서버에 연결할 수 없음", syncing: "동기화 중…" },
  "fr": { today: "Aujourd'hui", newUsage: "Nouvelle utilisation", noUsage: "Aucune utilisation aujourd'hui", offline: "Hors ligne · serveur injoignable", syncing: "Synchronisation…" },
};

/** Localized hover-bubble labels for the given locale. */
export function petLabels(locale) {
  return PET_LABELS[normalizePetLocale(locale)] || PET_LABELS.en;
}

// Bubble while an AI agent works (local hooks → agent-activity.json): the
// kind of tool in use, never its input. Mirrors macOS Strings.agentActivity.
const AGENT_LABELS = {
  "en": { completed: "{agent} finished a turn ✓", waiting: "{agent} is waiting for you 👋", thinking: "{agent} is thinking…", command: "Running a command 💻", code: "Writing code ✍️", read: "Reading files 📖", web: "Searching the web 🌐", agent: "Delegating to a sub-agent 🤝", tool: "Using a tool 🔧" },
  "zh-CN": { completed: "{agent} 已完成一轮回复 ✓", waiting: "{agent} 在等你回复 👋", thinking: "{agent} 正在思考…", command: "正在运行命令 💻", code: "正在写代码 ✍️", read: "正在阅读文件 📖", web: "正在搜索网络 🌐", agent: "正在委派子代理 🤝", tool: "正在使用工具 🔧" },
  "zh-TW": { completed: "{agent} 已完成一輪回覆 ✓", waiting: "{agent} 在等你回覆 👋", thinking: "{agent} 正在思考…", command: "正在執行指令 💻", code: "正在寫程式 ✍️", read: "正在閱讀檔案 📖", web: "正在搜尋網路 🌐", agent: "正在委派子代理 🤝", tool: "正在使用工具 🔧" },
  "ja": { completed: "{agent} の応答が完了 ✓", waiting: "{agent} があなたを待っています 👋", thinking: "{agent} が考え中…", command: "コマンド実行中 💻", code: "コードを書いています ✍️", read: "ファイルを読んでいます 📖", web: "ウェブ検索中 🌐", agent: "サブエージェントに委任中 🤝", tool: "ツールを使用中 🔧" },
  "ko": { completed: "{agent} 응답 완료 ✓", waiting: "{agent}가 답을 기다려요 👋", thinking: "{agent}가 생각 중…", command: "명령 실행 중 💻", code: "코드 작성 중 ✍️", read: "파일 읽는 중 📖", web: "웹 검색 중 🌐", agent: "하위 에이전트에 위임 중 🤝", tool: "도구 사용 중 🔧" },
  "de": { completed: "{agent} hat einen Durchlauf beendet ✓", waiting: "{agent} wartet auf dich 👋", thinking: "{agent} denkt nach…", command: "Befehl wird ausgeführt 💻", code: "Code wird geschrieben ✍️", read: "Dateien werden gelesen 📖", web: "Im Web wird gesucht 🌐", agent: "An einen Unteragenten delegiert 🤝", tool: "Werkzeug wird genutzt 🔧" },
  "fr": { completed: "{agent} a terminé son tour ✓", waiting: "{agent} t'attend 👋", thinking: "{agent} réfléchit…", command: "Exécution d'une commande 💻", code: "Écriture de code ✍️", read: "Lecture de fichiers 📖", web: "Recherche sur le web 🌐", agent: "Délégation à un sous-agent 🤝", tool: "Utilisation d'un outil 🔧" },
};
const AGENT_TOOL_KINDS = {
  Bash: "command",
  Edit: "code", Write: "code", MultiEdit: "code", NotebookEdit: "code",
  Read: "read", Grep: "read", Glob: "read", LS: "read",
  WebFetch: "web", WebSearch: "web",
  Task: "agent", Agent: "agent",
};

const AGENT_NAMES = Object.freeze({
  claude: "Claude", codex: "Codex", gemini: "Gemini",
  codebuddy: "CodeBuddy", workbuddy: "WorkBuddy", "workbuddy-ai": "WorkBuddy AI",
  opencode: "OpenCode", acode: "AStudio", "every-code": "Every Code",
});

function agentName(source) {
  return Object.prototype.hasOwnProperty.call(AGENT_NAMES, source) ? AGENT_NAMES[source] : "AI";
}

/** Content-free metadata only; never interpolate incoming tool strings or message bodies. */
export function agentActivityLabel(locale, activity) {
  const sessions = Number(activity?.activeSessions) || 0;
  const labels = AGENT_LABELS[normalizePetLocale(locale)] || AGENT_LABELS.en;
  if (sessions <= 0) {
    return activity?.completedSource ? labels.completed.replace("{agent}", agentName(activity.completedSource)) : null;
  }
  if ((Number(activity?.waitingSessions) || 0) > 0) {
    return labels.waiting.replace("{agent}", agentName(activity.waitingSource || activity.latestSource || "claude"));
  }
  const name = agentName(activity.latestSource || "claude");
  const tool = activity?.latestTool;
  const kind = Object.prototype.hasOwnProperty.call(AGENT_TOOL_KINDS, tool) ? AGENT_TOOL_KINDS[tool] : "tool";
  const label = tool ? `${name} · ${labels[kind]}` : labels.thinking.replace("{agent}", name);
  return sessions > 1 ? `×${sessions} · ${label}` : label;
}

function tierFor(tokens) {
  if (tokens <= 0) return "empty";
  if (tokens < 50_000) return "warmup";
  if (tokens < 200_000) return "flow";
  if (tokens < 500_000) return "busy";
  if (tokens < 2_000_000) return "heavy";
  return "massive";
}

/** Map any locale tag / preference to one of the supported quip locales. */
export function normalizePetLocale(raw) {
  const tag = String(raw || "").toLowerCase();
  if (!tag || tag === "system") return systemPetLocale();
  if (tag.startsWith("zh")) {
    return /(tw|hk|mo|hant)/.test(tag) ? "zh-TW" : "zh-CN";
  }
  if (tag.startsWith("ja")) return "ja";
  if (tag.startsWith("ko")) return "ko";
  if (tag.startsWith("fr")) return "fr";
  if (tag.startsWith("de")) return "de";
  return "en";
}

function systemPetLocale() {
  try {
    return normalizePetLocale(navigator.language || "en");
  } catch {
    return "en";
  }
}

/** Fill {key} placeholders from a vars map; unmatched braces are left as-is. */
function fillVars(tpl, vars) {
  return tpl.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

/** Capitalize the first letter (matches macOS `String.capitalized` for single words). */
function cap(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/**
 * Compact token formatter (1 decimal K/M/B) — matches the tray's UsagePoller.FormatTokens
 * and the macOS TokenFormatter.formatCompact so every surface reads the same number.
 */
export function formatCompactTokens(n, { unitSystem } = {}) {
  if (unitSystem === "chinese") return formatChineseNumber(n, { decimals: 1 });
  if (n >= 1_000_000_000) return (n / 1_000_000_000).toFixed(1) + "B";
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
  return String(n);
}

const PET_LIMIT_PROVIDER_NAMES = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  gemini: "Gemini",
  kimi: "Kimi",
  kiro: "Kiro",
  grok: "Grok",
  copilot: "GitHub Copilot",
  antigravity: "Antigravity",
  zcode: "ZCode",
  opencodeGo: "OpenCode Go",
  qoder: "Qoder",
  codingPlan: "Ark Coding Plan",
};

// Ark Agent Plan and Command Code resolve through the copy registry (reviews
// 563 / 594) so the pet row always matches the Limits page naming.
const PET_LIMIT_PROVIDER_COPY_NAME_KEYS = {
  agentPlan: "limits.provider.ark_agent_plan",
  commandCode: "limits.provider.command_code",
  openkodo: "limits.provider.openkodo",
  devin: "limits.provider.devin",
  workbuddy: "limits.provider.workbuddy",
  workbuddyAi: "limits.provider.workbuddy_ai",
  muse: "limits.provider.muse",
  doubao: "limits.provider.doubao",
};

// Unix timestamps are normally seconds; values above this order of magnitude
// are treated as milliseconds. Keep the cutoff semantic and local to the pet
// formatter so it cannot be mistaken for an achievement threshold literal.
const PET_LIMIT_MS_CUTOFF = 10 ** 10;

function petLimitResetDate(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    // The Codex endpoint reports Unix seconds; tolerate milliseconds too so a
    // future provider cannot turn the reset label into a date in 1970.
    return new Date(value > PET_LIMIT_MS_CUTOFF ? value : value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function petLimitResetDistance(value) {
  const date = petLimitResetDate(value);
  if (!date) return null;
  const seconds = Math.floor((date.getTime() - Date.now()) / 1000);
  if (seconds <= 0) return "now";
  const days = Math.floor(seconds / 86400);
  if (days > 0) return `${days}d`;
  const hours = Math.floor(seconds / 3600);
  if (hours > 0) return `${hours}h`;
  return `${Math.max(1, Math.floor(seconds / 60))}m`;
}

/** Read every configured provider window from the limits payload. */
/**
 * ZCode windows as [label, window] pairs, mirroring the limits panel: coding plans use
 * 5h / Weekly / Tools, start plans use the server-labelled buckets (daily allowances
 * and promotional grants), and payloads without bucket labels keep the fixed GLM labels.
 */
function zcodeQuipWindows(zcode) {
  if (zcode?.plan_kind === "coding-plan") {
    return [["5h", zcode.primary_window], ["Weekly", zcode.secondary_window], ["Tools", zcode.tertiary_window]];
  }
  const labeled = Array.isArray(zcode?.buckets) ? zcode.buckets.filter((b) => b?.label && b.window) : [];
  if (labeled.length) return labeled.map((b) => [b.label, b.window]);
  return [["GLM-5.2", zcode?.primary_window], ["GLM-5 Turbo", zcode?.secondary_window], ["Other", zcode?.tertiary_window]];
}

const GROK_PRODUCT_LABEL_KEYS = {
  GrokBuild: "limits.label.grok_build",
  GrokBot: "limits.label.grok_bot",
  GrokChat: "limits.label.grok_chat",
  GrokImagine: "limits.label.grok_imagine",
  GrokVoice: "limits.label.grok_voice",
  Cursor: "limits.label.grok_cursor",
};

/** Limits-page label for a Grok product share. Known ids use copy(); a new id uses the server label. */
function grokProductPetLabel(entry) {
  const product = typeof entry?.product === "string" ? entry.product : "";
  const key = GROK_PRODUCT_LABEL_KEYS[product];
  if (key) return copy(key);
  return typeof entry?.label === "string" ? entry.label.trim() : "";
}

/** Collect normalized, healthy provider quota windows sorted by highest utilization and earliest reset. */
function collectPetLimitRows(limits) {
  if (!limits || typeof limits !== "object") return [];

  const rows = [];
  const addWindow = (providerId, windowLabel, provider, window, getUsed, getReset = (w) => w?.reset_at, extra = null) => {
    if (provider?.configured !== true || provider?.error != null || !window) return;
    const raw = Number(getUsed(window));
    if (!Number.isFinite(raw)) return;
    rows.push({
      provider: PET_LIMIT_PROVIDER_COPY_NAME_KEYS[providerId]
        ? copy(PET_LIMIT_PROVIDER_COPY_NAME_KEYS[providerId])
        : PET_LIMIT_PROVIDER_NAMES[providerId] || providerId,
      window: windowLabel,
      usedPercent: Math.min(100, Math.max(0, raw)),
      resetAt: getReset(window),
      ...(extra && typeof extra === "object" ? extra : {}),
    });
  };
  const addGeneric = (providerId, provider, windows) => {
    for (const [label, window] of windows) {
      addWindow(providerId, label, provider, window, (w) => w?.used_percent);
    }
  };

  const claude = limits.claude;
  addWindow("claude", "5h", claude, claude?.five_hour, (w) => w?.utilization, (w) => w?.resets_at);
  addWindow("claude", "7d", claude, claude?.seven_day, (w) => w?.utilization, (w) => w?.resets_at);
  addWindow("claude", "Opus", claude, claude?.seven_day_opus, (w) => w?.utilization, (w) => w?.resets_at);
  if (claude?.configured === true && claude?.error == null && Array.isArray(claude.weekly_scoped)) {
    for (const window of claude.weekly_scoped) {
      addWindow("claude", window?.label || "weekly", claude, window, (w) => w?.utilization, (w) => w?.resets_at);
    }
  }

  const codex = limits.codex;
  addWindow("codex", "5h", codex, codex?.primary_window, (w) => w?.used_percent);
  addWindow("codex", "7d", codex, codex?.secondary_window, (w) => w?.used_percent);
  addWindow("codex", "Credits", codex, codex?.credit_window, (w) => w?.used_percent);
  addWindow("codex", "Spark 5h", codex, codex?.spark_primary_window, (w) => w?.used_percent);
  addWindow("codex", "Spark 7d", codex, codex?.spark_secondary_window, (w) => w?.used_percent);

  addGeneric("cursor", limits.cursor, [["Plan", limits.cursor?.primary_window], ["Auto", limits.cursor?.secondary_window], ["API", limits.cursor?.tertiary_window]]);
  addGeneric("gemini", limits.gemini, [["Pro", limits.gemini?.primary_window], ["Flash", limits.gemini?.secondary_window], ["Lite", limits.gemini?.tertiary_window]]);
  addGeneric("kimi", limits.kimi, [["Weekly", limits.kimi?.primary_window], ["5h", limits.kimi?.secondary_window], ["Total", limits.kimi?.tertiary_window]]);
  addGeneric("kiro", limits.kiro, [["Month", limits.kiro?.primary_window], ["Bonus", limits.kiro?.secondary_window]]);
  addGeneric("grok", limits.grok, [["Month", limits.grok?.primary_window], ["On-demand", limits.grok?.secondary_window]]);
  if (limits.grok?.configured === true && limits.grok?.error == null && Array.isArray(limits.grok.products)) {
    for (const entry of limits.grok.products) {
      const label = grokProductPetLabel(entry);
      if (!label) continue;
      addWindow("grok", label, limits.grok, entry?.window, (w) => w?.used_percent, (w) => w?.reset_at, { share: true });
    }
  }
  addGeneric("copilot", limits.copilot, [["Premium", limits.copilot?.primary_window], ["Chat", limits.copilot?.secondary_window]]);
  addGeneric("antigravity", limits.antigravity, [
    ["Claude weekly", limits.antigravity?.primary_window],
    ["Claude 5h", limits.antigravity?.secondary_window],
    ["Gemini weekly", limits.antigravity?.tertiary_window],
    ["Gemini 5h", limits.antigravity?.quaternary_window],
  ]);
  addGeneric("zcode", limits.zcode, zcodeQuipWindows(limits.zcode));
  addGeneric("opencodeGo", limits.opencodeGo, [["5h", limits.opencodeGo?.primary_window], ["Weekly", limits.opencodeGo?.secondary_window], ["Month", limits.opencodeGo?.tertiary_window]]);
  addGeneric("qoder", limits.qoder, [["Credits", limits.qoder?.primary_window], ["Ultimate Free Calls", limits.qoder?.secondary_window]]);
  addGeneric("commandCode", limits.commandCode, [
    [copy("limits.label.command_code_5h"), limits.commandCode?.primary_window],
    [copy("limits.label.command_code_weekly"), limits.commandCode?.secondary_window],
  ]);
  // OpenKodo's rolling 5h/weekly caps only know when their oldest unit ages
  // out, so they use expiry wording ("expires in …") to match the Limits page;
  // the monthly plan pool is a real billing period and keeps reset wording.
  addWindow("openkodo", copy("limits.label.openkodo_5h"), limits.openkodo, limits.openkodo?.primary_window, (w) => w?.used_percent, (w) => w?.reset_at, { timeKind: "expiry" });
  addWindow("openkodo", copy("limits.label.openkodo_weekly"), limits.openkodo, limits.openkodo?.secondary_window, (w) => w?.used_percent, (w) => w?.reset_at, { timeKind: "expiry" });
  addGeneric("openkodo", limits.openkodo, [
    [copy("limits.label.openkodo_monthly"), limits.openkodo?.tertiary_window],
  ]);
  addGeneric("codingPlan", limits.codingPlan, [["5h", limits.codingPlan?.primary_window], ["Week", limits.codingPlan?.secondary_window], ["Month", limits.codingPlan?.tertiary_window]]);
  addGeneric("agentPlan", limits.agentPlan, [
    ["5h", limits.agentPlan?.primary_window],
    [copy("limits.label.ark_agent_plan_weekly"), limits.agentPlan?.secondary_window],
    [copy("limits.label.ark_agent_plan_monthly"), limits.agentPlan?.tertiary_window],
  ]);
  addGeneric("devin", limits.devin, [
    [copy("limits.label.devin_daily"), limits.devin?.primary_window],
    [copy("limits.label.devin_weekly"), limits.devin?.secondary_window],
  ]);
  addGeneric("workbuddy", limits.workbuddy, [
    [copy("limits.label.workbuddy_plan"), limits.workbuddy?.primary_window],
    [copy("limits.label.workbuddy_addon"), limits.workbuddy?.secondary_window],
  ]);
  addGeneric("workbuddyAi", limits.workbuddyAi, [
    [copy("limits.label.workbuddy_plan"), limits.workbuddyAi?.primary_window],
    [copy("limits.label.workbuddy_addon"), limits.workbuddyAi?.secondary_window],
  ]);
  addGeneric("muse", limits.muse, [
    [copy("limits.label.muse_5h"), limits.muse?.primary_window],
    [copy("limits.label.muse_weekly"), limits.muse?.secondary_window],
  ]),
  addGeneric("doubao", limits.doubao, [
    [copy("limits.label.doubao_5h"), limits.doubao?.primary_window],
    [copy("limits.label.doubao_7d"), limits.doubao?.secondary_window],
    [copy("limits.label.doubao_monthly"), limits.doubao?.tertiary_window],
    [copy("limits.label.doubao_credits"), limits.doubao?.credit_window],
  ]);

  rows.sort((a, b) => {
    if (b.usedPercent !== a.usedPercent) return b.usedPercent - a.usedPercent;
    const aReset = petLimitResetDate(a.resetAt)?.getTime() ?? Number.POSITIVE_INFINITY;
    const bReset = petLimitResetDate(b.resetAt)?.getTime() ?? Number.POSITIVE_INFINITY;
    return aReset - bReset;
  });
  return rows;
}

/**
 * Return all active, not-yet-full provider windows for the desktop pet. Empty
 * windows and saturated 100% windows stay on the full Limits page instead of
 * taking over the small conversation bubble.
 */
export function buildPetLimitSummaries(limits) {
  return collectPetLimitRows(limits).filter((row) => row.usedPercent > 0 && row.usedPercent < 100);
}

/** Keep the compact tap-quip API for callers that only need the first row. */
export function buildPetLimitSummary(limits) {
  return buildPetLimitSummaries(limits)[0] || null;
}

/**
 * Turn a raw percentage into a human status. Percentages are useful in the full
 * Limits page, but they read like noisy telemetry in a tiny desktop dialogue.
 * The pet therefore says what needs attention and leaves the exact value to the
 * Limits page.
 */
export function getPetLimitDisplay(locale, reading, displayMode = "used") {
  if (!reading) return null;
  const loc = normalizePetLocale(locale);
  const raw = Math.min(100, Math.max(0, Number(reading.usedPercent) || 0));
  // A product share stays the used percent. 13 points of the pool is not 87 left.
  const remaining = displayMode === "remaining" && reading.share !== true;
  const value = Math.round(remaining ? 100 - raw : raw);
  const copy = {
    en: {
      atLimit: "at limit", nearLimit: "near limit", watch: "watch", available: "available",
      depleted: "depleted", low: "low", someLeft: "some left",
    },
    "zh-CN": {
      atLimit: "已达上限", nearLimit: "接近上限", watch: "注意", available: "充足",
      depleted: "已用尽", low: "余量偏低", someLeft: "还有余量",
    },
    "zh-TW": {
      atLimit: "已達上限", nearLimit: "接近上限", watch: "注意", available: "充足",
      depleted: "已用盡", low: "餘量偏低", someLeft: "還有餘量",
    },
    ja: {
      atLimit: "上限到達", nearLimit: "上限間近", watch: "注意", available: "余裕あり",
      depleted: "使い切り", low: "残りわずか", someLeft: "残りあり",
    },
    ko: {
      atLimit: "한도 도달", nearLimit: "한도 임박", watch: "주의", available: "여유 있음",
      depleted: "소진됨", low: "얼마 안 남음", someLeft: "남아 있음",
    },
    fr: {
      atLimit: "limite atteinte", nearLimit: "proche de la limite", watch: "à surveiller", available: "disponible",
      depleted: "épuisé", low: "presque épuisé", someLeft: "il en reste",
    },
  }[loc] || null;
  const labels = copy || {
    atLimit: "at limit", nearLimit: "near limit", watch: "watch", available: "available",
    depleted: "depleted", low: "low", someLeft: "some left",
  };

  let statusKey;
  let tone;
  if (remaining) {
    if (value <= 0) {
      statusKey = "depleted";
      tone = "danger";
    } else if (value <= 20) {
      statusKey = "low";
      tone = "warning";
    } else if (value <= 50) {
      statusKey = "someLeft";
      tone = "warning";
    } else {
      statusKey = "available";
      tone = "good";
    }
  } else if (value >= 100) {
    statusKey = "atLimit";
    tone = "danger";
  } else if (value >= 80) {
    statusKey = "nearLimit";
    tone = "warning";
  } else if (value >= 50) {
    statusKey = "watch";
    tone = "warning";
  } else {
    statusKey = "available";
    tone = "good";
  }

  return {
    usedPercent: raw,
    value,
    statusKey,
    tone,
    label: labels[statusKey],
    resetText: petLimitResetDistance(reading.resetAt),
  };
}

/** Format the selected limit as a short localized dialogue line. */
export function formatPetLimitSummary(locale, reading, displayMode = "used") {
  if (!reading) return "";
  const loc = normalizePetLocale(locale);
  const display = getPetLimitDisplay(loc, reading, displayMode);
  if (!display) return "";
  const reset = display.resetText;
  const expiry = reading.timeKind === "expiry";
  const resetSuffix = expiry
    ? ({
      en: (value) => ` · expires in ${value}`,
      "zh-CN": (value) => ` · ${value}后到期`,
      "zh-TW": (value) => ` · ${value}後到期`,
      ja: (value) => ` · ${value} に期限切れ`,
      ko: (value) => ` · ${value} 만료`,
      fr: (value) => ` · expire dans ${value}`,
    }[loc] || ((value) => ` · expires in ${value}`))
    : ({
      en: (value) => ` · in ${value}`,
      "zh-CN": (value) => ` · ${value}后重置`,
      "zh-TW": (value) => ` · ${value}後重置`,
      ja: (value) => ` · ${value}でリセット`,
      ko: (value) => ` · ${value} 후 초기화`,
      fr: (value) => ` · dans ${value}`,
    }[loc] || ((value) => ` · in ${value}`));
  let text = `${reading.provider} ${reading.window} · ${display.label}`;
  if (reset) text += resetSuffix(reset);
  return text;
}

/**
 * Build the full tap-quip pool for the given locale — a faithful port of the macOS
 * companion's `quipPool` (ClawdCompanionView.swift): today data → 7d/30d rolling →
 * heatmap streak/active → top models → conversations → personality. The caller rotates
 * through the returned list by index on each tap (matching macOS `quipIndex`), so the
 * data-rich lines (the majority of the pool) dominate and the generic personality lines
 * stay a natural minority — no random down-weighting needed.
 *
 * `ctx` (all optional): tokens, tokensText, costText, costValue, limitText, isSyncing (today);
 * conversations; last7dTokens, last7dActiveDays; last30dTokens, last30dAvgPerDay;
 * streakDays, activeDaysAllTime; topModels [{ name, percent, source }].
 */
export function buildQuipPool(locale, ctx = {}) {
  const {
    tokens = 0, tokensText = "", costText = "", costValue = 0, limitText = "", isSyncing = false,
    conversations = 0,
    last7dTokens = 0, last7dActiveDays = 0,
    last30dTokens = 0, last30dAvgPerDay = 0,
    streakDays = 0, activeDaysAllTime = 0,
    topModels = [],
    unitSystem,
  } = ctx;
  const loc = normalizePetLocale(locale);
  if (isSyncing) return SYNCING_QUIPS[loc] || SYNCING_QUIPS.en;

  const pool = QUIPS[loc] || QUIPS.en;
  const today = TODAY_QUIPS[loc] || TODAY_QUIPS.en;
  const stats = STATS_QUIPS[loc] || STATS_QUIPS.en;
  const todayVars = { tokens: tokensText, cost: costText };
  const out = [];

  // === Today data ===
  if (tokens <= 0) {
    out.push(...pool.empty);
  } else {
    out.push(...today.tokens.map((t) => fillVars(t, todayVars)));
    if (costValue >= 0.005) out.push(...today.cost.map((t) => fillVars(t, todayVars)));
    out.push(...(pool[tierFor(tokens)] || []));
  }

  // Limits are deliberately a first-class line in the conversation. It is the
  // most constrained usable provider window, so the bubble stays readable while
  // still surfacing the quota that needs attention first.
  if (limitText) out.push(limitText);

  // === 7-day / 30-day rolling ===
  if (last7dTokens > 0) {
    out.push(fillVars(stats.sevenDayTotal, { tokens: formatCompactTokens(last7dTokens, { unitSystem }) }));
    if (last7dActiveDays > 0) {
      // macOS prepends the 🗓️ at the call site, not in the string.
      out.push("🗓️ " + fillVars(stats.activeDaysThisWeek, { n: last7dActiveDays }));
      if (last7dActiveDays >= 7) out.push(stats.perfectStreak);
    }
  }
  if (last30dTokens > 0) {
    out.push(fillVars(stats.thirtyDayTotal, { tokens: formatCompactTokens(last30dTokens, { unitSystem }) }));
    if (last30dAvgPerDay > 0) {
      out.push(fillVars(stats.averagingPerDay, { tokens: formatCompactTokens(last30dAvgPerDay, { unitSystem }) }));
    }
  }

  // === Heatmap (streak / all-time active days) ===
  if (streakDays > 1) out.push(fillVars(stats.streakDays, { n: streakDays }));
  if (activeDaysAllTime > 30) out.push(fillVars(stats.activeDaysAllTime, { n: activeDaysAllTime }));

  // === Top models ===
  if (topModels.length > 0) {
    const top = topModels[0];
    out.push(fillVars(stats.topModel, { name: top.name, percent: top.percent }));
    if (topModels.length >= 2) {
      out.push(fillVars(stats.runnerUp, { name: topModels[1].name, percent: topModels[1].percent }));
    }
    if (topModels.length >= 3) out.push(fillVars(stats.modelCount, { n: topModels.length }));
    const sources = [...new Set(topModels.map((m) => m.source).filter(Boolean))];
    if (sources.length >= 2) {
      out.push(fillVars(stats.multiToolSetup, { names: sources.map(cap).sort().join(" + ") }));
    }
  }

  // === Conversation count ===
  if (conversations > 0) {
    out.push(fillVars(stats.conversationsToday, { n: conversations, s: conversations === 1 ? "" : "s" }));
    if (conversations >= 10) out.push(fillVars(stats.busyTalker, { n: conversations }));
  }

  // === Personality (always) ===
  out.push(...pool.personality);

  return out.length ? out : pool.personality;
}
