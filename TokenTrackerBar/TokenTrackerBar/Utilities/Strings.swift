import Foundation

enum Strings {
    private static var loc: String { NativeLocalization.currentResolvedLocale }

    /// Pick the string for the active resolved locale. English is the base; the
    /// other four are always supplied (zh-TW is OpenCC s2twp of zh-CN, ja/ko are
    /// authored translations).
    private static func t(_ en: String, _ zhCN: String, _ zhTW: String, _ ja: String, _ ko: String, _ fr: String) -> String {
        switch loc {
        case NativeLocalization.chineseLocale: return zhCN
        case NativeLocalization.traditionalChineseLocale: return zhTW
        case NativeLocalization.japaneseLocale: return ja
        case NativeLocalization.koreanLocale: return ko
        case NativeLocalization.frenchLocale: return fr
        default: return en
        }
    }

    private static func tArr(_ en: [String], _ zhCN: [String], _ zhTW: [String], _ ja: [String], _ ko: [String], _ fr: [String]) -> [String] {
        switch loc {
        case NativeLocalization.chineseLocale: return zhCN
        case NativeLocalization.traditionalChineseLocale: return zhTW
        case NativeLocalization.japaneseLocale: return ja
        case NativeLocalization.koreanLocale: return ko
        case NativeLocalization.frenchLocale: return fr
        default: return en
        }
    }

    static var appTitle: String { "TokenTracker" }
    static var serverUnavailable: String { t("Server Unavailable", "服务器不可用", "伺服器不可用", "サーバーを利用できません", "서버를 사용할 수 없음", "Serveur indisponible") }
    static var serverStarting: String { t("Starting TokenTracker", "正在启动 TokenTracker", "正在啟動 TokenTracker", "TokenTracker を起動中", "TokenTracker 시작 중", "Démarrage de TokenTracker") }
    static var serverPreparing: String { t("This usually takes a few seconds.", "通常只需要几秒钟。", "通常只需要幾秒鐘。", "通常は数秒で完了します。", "보통 몇 초 정도 걸립니다.", "Cela prend généralement quelques secondes.") }
    static var loadingData: String { t("Loading data…", "正在加载数据…", "正在載入資料…", "データを読み込み中…", "데이터 불러오는 중…", "Chargement des données…") }
    static var localUsage: String { t("Local usage", "本机用量", "本機用量", "このMacの使用量", "이 Mac 사용량", "Utilisation locale") }
    static var localUsageUnavailable: String { t("Local usage unavailable", "暂时无法读取本机用量", "暫時無法讀取本機用量", "このMacの使用量を取得できません", "이 Mac 사용량을 불러올 수 없음", "Utilisation locale indisponible") }
    static var noData: String { t("No data", "暂无数据", "暫無資料", "データなし", "데이터 없음", "Aucune donnée") }
    static var retryButton: String { t("Retry", "重试", "重試", "再試行", "다시 시도", "Réessayer") }
    static var openDashboard: String { t("Open Dashboard", "打开仪表盘", "開啟儀表盤", "ダッシュボードを開く", "대시보드 열기", "Ouvrir le tableau de bord") }
    static var menuDynamicIsland: String { t("Dynamic Island", "灵动岛", "靈動島", "ダイナミックアイランド", "다이나믹 아일랜드", "Dynamic Island") }
    static var menuIconStyle: String { t("Icon Style", "图标样式", "圖標樣式", "アイコンスタイル", "아이콘 스타일", "Style d'icône") }
    static var quitButton: String { t("Quit", "退出", "退出", "終了", "종료", "Quitter") }
    static var justNow: String { t("just now", "刚刚", "剛剛", "たった今", "방금", "à l'instant") }
    static var activityTitle: String { t("Activity", "活跃度", "活躍度", "アクティビティ", "활동", "Activité") }
    static var trendTitle: String { t("Trend", "趋势", "趨勢", "トレンド", "추세", "Tendance") }
    static var topModelsTitle: String { t("Models", "模型", "模型", "モデル", "모델", "Modèles") }
    static var modelBreakdownTitle: String { t("Model Breakdown", "模型明细", "模型明細", "モデル別内訳", "모델별 분석", "Répartition par modèle") }
    static var todayTitle: String { t("Today", "今日", "今日", "今日", "오늘", "Aujourd'hui") }
    static var sevenDayTitle: String { t("7-Day", "7 天", "7 天", "7日間", "7일", "7 jours") }
    static var thirtyDayTitle: String { t("30-Day", "30 天", "30 天", "30日間", "30일", "30 jours") }
    static var perDay: String { t("/day", "/天", "/天", "/日", "/일", "/jour") }
    static var hintTrend: String { t("Usage trend appears after your first AI session", "首次 AI 会话后会显示使用趋势", "首次 AI 會話後會顯示使用趨勢", "最初の AI セッション後に使用トレンドが表示されます", "첫 AI 세션 이후 사용 추세가 표시됩니다", "La tendance s'affiche après votre première session IA") }
    static var hintBreakdown: String { t("Model data appears after your first AI session", "首次 AI 会话后会显示模型数据", "首次 AI 會話後會顯示模型資料", "最初の AI セッション後にモデルデータが表示されます", "첫 AI 세션 이후 모델 데이터가 표시됩니다", "Les données des modèles s'affichent après votre première session IA") }
    static var periodTotal: String { t("Period", "周期", "週期", "期間", "기간", "Période") }
    static var conversations: String { t("conversations", "次对话", "次對話", "会話", "대화", "conversations") }
    static var totalTitle: String { t("Total", "总计", "總計", "合計", "합계", "Total") }
    static var hintModels: String { t("Model data appears after your first AI session", "首次 AI 会话后会显示模型数据", "首次 AI 會話後會顯示模型資料", "最初の AI セッション後にモデルデータが表示されます", "첫 AI 세션 이후 모델 데이터가 표시됩니다", "Les données des modèles s'affichent après votre première session IA") }
    static var serverStartingSubtitle: String { t("Starting local server…", "正在启动本地服务…", "正在啟動本地服務…", "ローカルサーバーを起動中…", "로컬 서버 시작 중…", "Démarrage du serveur local…") }
    static var serverStartingHint: String { t("This usually takes a few seconds.", "通常只需要几秒钟。", "通常只需要幾秒鐘。", "通常は数秒で完了します。", "보통 몇 초 정도 걸립니다.", "Cela prend généralement quelques secondes.") }
    static var serverOfflineHint: String {
        t("Check that tokentracker-cli is installed and try again.", "请检查 tokentracker-cli 是否已安装，然后重试。", "請檢查 tokentracker-cli 是否已安裝，然後重試。", "tokentracker-cli がインストールされているか確認して、もう一度お試しください。", "tokentracker-cli가 설치되어 있는지 확인한 후 다시 시도하세요.", "Vérifiez que tokentracker-cli est installé et réessayez.")
    }

    static var usageLimitsTitle: String { t("Limits", "限额", "限額", "上限", "한도", "Limites") }
    static var providerServiceIssue: String { t("Service issue reported", "服务异常", "服務異常", "サービス障害が報告されています", "서비스 장애가 보고됨", "Incident de service signalé") }
    static var providerStatusOpenPage: String { t("Open status page", "打开状态页", "打開狀態頁", "ステータスページを開く", "상태 페이지 열기", "Ouvrir la page d'état") }
    static var sessionExpired: String { t("Session expired", "会话已过期", "會話已過期", "セッションが期限切れです", "세션이 만료되었습니다", "Session expirée") }
    static var allProvidersHidden: String { t("All providers hidden", "所有提供方均已隐藏", "所有提供方均已隱藏", "すべてのプロバイダーが非表示です", "모든 제공자가 숨겨졌습니다", "Tous les fournisseurs masqués") }
    static var cursorPlanLabel: String { t("Plan", "套餐", "套餐", "プラン", "플랜", "Forfait") }
    static var cursorAutoLabel: String { t("Auto", "自动", "自動", "自動", "자동", "Auto") }
    static var cursorGrokBotLabel: String { t("Grok Bot", "Grok Bot", "Grok Bot", "Grok Bot", "Grok Bot", "Grok Bot") }
    static var codexCreditsLabel: String { t("Credits", "额度", "額度", "クレジット", "크레딧", "Crédits") }

    static var customCreditsTitle: String { t("Custom credits", "自定义服务额度", "自訂服務額度", "カスタムサービスのクレジット", "사용자 지정 서비스 크레딧", "Crédits personnalisés") }
    static var customCreditUsageUnavailable: String { t("Credit usage is unavailable.", "暂时无法读取额度用量。", "暫時無法讀取額度用量。", "クレジット使用量を取得できません。", "크레딧 사용량을 불러올 수 없습니다.", "L'utilisation des crédits n'est pas disponible.") }
    static var customCreditPeriodsUnavailable: String { t("Some periods have no complete credit total.", "部分周期的额度用量尚不完整。", "部分週期的額度用量尚不完整。", "一部の期間のクレジット使用量を取得できません。", "일부 기간의 전체 크레딧 사용량을 확인할 수 없습니다.", "Certaines périodes n'ont pas encore de total de crédits complet.") }
    static func derivedCreditPeriod(_ period: String) -> String {
        t("\(period) est.", "\(period)·折算", "\(period)·折算", "\(period)・換算", "\(period) 환산", "\(period) (est.)")
    }

    static var dailyCreditBudgetExplanation: String {
        t("Budget = daily limit × calendar days.", "预算按日限额乘以该周期天数折算。", "預算按日限額乘以該週期天數折算。", "日額上限に期間の日数を掛けた予算です。", "일일 한도에 해당 기간의 일수를 곱한 예산입니다.", "Budget = limite quotidienne × jours calendaires.")
    }

    static func limitCreditsDetail(used: Double, total: Double, remaining: Double) -> String {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: loc)
        formatter.numberStyle = .decimal
        formatter.minimumFractionDigits = 0
        formatter.maximumFractionDigits = 2
        func amount(_ value: Double) -> String { formatter.string(from: NSNumber(value: value)) ?? String(value) }
        let used = amount(used), total = amount(total), remaining = amount(remaining)
        return t("\(used) / \(total) credits used · \(remaining) left",
                 "已用 \(used) / \(total) 点额度 · 剩余 \(remaining)",
                 "已用 \(used) / \(total) 點額度 · 剩餘 \(remaining)",
                 "\(used) / \(total) クレジット使用 · 残り \(remaining)",
                 "\(used) / \(total) 크레딧 사용 · \(remaining) 남음", "\(used) / \(total) crédits utilisés · \(remaining) restants")
    }

    /// Dollar-denominated allowance (OpenKodo reports real spend against a dollar
    /// cap): cents and a currency marker, mirroring the dashboard's
    /// `limits.credits_usd.detail`. Two decimals minimum so $1.25 never reads "$1".
    static func limitUsdDetail(used: Double, total: Double, remaining: Double) -> String {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: loc)
        formatter.numberStyle = .decimal
        formatter.minimumFractionDigits = 2
        formatter.maximumFractionDigits = 2
        func amount(_ value: Double) -> String { formatter.string(from: NSNumber(value: value)) ?? String(value) }
        let used = amount(used), total = amount(total), remaining = amount(remaining)
        return t("$\(used) / $\(total) used · $\(remaining) left",
                 "已用 $\(used) / $\(total) · 剩余 $\(remaining)",
                 "已用 $\(used) / $\(total) · 剩餘 $\(remaining)",
                 "$\(used) / $\(total) 使用済み · 残り $\(remaining)",
                 "$\(used) / $\(total) 사용 · 잔액 $\(remaining)",
                 "$\(used) / $\(total) utilisé · $\(remaining) restant")
    }
    static var kimiWeeklyLabel: String { t("Weekly", "周", "周", "週間", "주간", "Hebdomadaire") }
    static var kimiFiveHourLabel: String { t("5h", "5h", "5h", "5h", "5h", "5h") }
    static var kimiTotalLabel: String { t("Monthly", "月", "月", "月間", "월간", "Mensuel") }
    static var kiroMonthLabel: String { t("Month", "本月", "本月", "今月", "이번 달", "Mois") }
    static var kiroBonusLabel: String { t("Bonus", "奖励", "獎勵", "ボーナス", "보너스", "Bonus") }
    // Qoder / Qoder CN plan and bonus windows — shared by the menu-bar panel
    // (UsageLimitsView) and the reset notification detector so both surfaces
    // render the same label.
    static var qoderPlanLabel: String { t("Plan", "套餐", "套餐", "プラン", "플랜", "Forfait") }
    static var workbuddyPlanLabel: String { t("Plan", "套餐", "套餐", "プラン", "플랜", "Forfait") }
    // WorkBuddy resource packages: every non-plan credit group (gift, top-up
    // and platform rewards) pooled into one window, as the desktop app shows.
    static var workbuddyAddonLabel: String { t("Add-on", "资源包", "資源包", "リソースパック", "리소스 팩", "Supplément") }
    // Doubao free-account incentive grants pooled into a single credit window.
    static var doubaoCreditsLabel: String { t("Credits", "额度", "額度", "クレジット", "크레딧", "Crédits") }
    static var qoderBonusLabel: String { t("Bonus", "奖励", "獎勵", "ボーナス", "보너스", "Bonus") }
    static var qoderAddonLabel: String { t("Add-on", "资源包", "資源包", "リソースパック", "리소스 팩", "Supplément") }
    static var grokMonthLabel: String { t("Month", "月度", "月度", "月間", "월간", "Mois") }
    static var grokWeekLabel: String { t("Weekly", "周", "週", "週間", "주간", "Hebdomadaire") }
    static var grokDayLabel: String { t("Daily", "日", "日", "日", "일", "Quotidien") }
    static var grokOndemandLabel: String { t("On-demand", "按需", "按需", "オンデマンド", "온디맨드", "À la demande") }

    /// Primary Grok Build window label, driven by `period_type` from the billing API.
    static func grokPrimaryLabel(periodType: String?) -> String {
        switch periodType {
        case "weekly": return grokWeekLabel
        case "daily": return grokDayLabel
        default: return grokMonthLabel
        }
    }

    /// Product-share row. Known billing ids use the same names as the dashboard;
    /// anything else falls back to the server label.
    static func grokProductLabel(product: String, fallback: String?) -> String {
        switch product {
        case "GrokBuild": return t("Grok Build", "Grok Build", "Grok Build", "Grok Build", "Grok Build", "Grok Build")
        case "GrokBot": return cursorGrokBotLabel
        case "GrokChat": return t("Chat", "聊天", "聊天", "チャット", "채팅", "Chat")
        case "GrokImagine": return t("Imagine", "Imagine", "Imagine", "Imagine", "Imagine", "Imagine")
        case "GrokVoice": return t("Voice", "语音", "語音", "ボイス", "음성", "Voix")
        case "Cursor": return t("Cursor", "Cursor", "Cursor", "Cursor", "Cursor", "Cursor")
        default:
            let trimmed = fallback?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return trimmed.isEmpty ? product : trimmed
        }
    }

    /// Shown under the product legend in Remaining mode. The shares are points
    /// of the amount used, so they do not add up to the remaining headline.
    static var grokSharesAreUsed: String {
        t(
            "Product shares are portions of the amount used.",
            "各产品百分比是已用部分的份额。",
            "各產品百分比是已用部分的份額。",
            "各製品の割合は、使用した分の内訳です。",
            "제품별 비율은 사용한 양의 몫입니다."
        , "Les parts par produit correspondent aux portions du montant utilisé.")
    }
    static var limitResetNow: String { t("now", "现在", "現在", "今", "지금", "maintenant") }
    static func kimiParallelLabel(_ count: Int) -> String {
        t("Parallel: \(count)", "并发：\(count)", "併發：\(count)", "並列：\(count)", "병렬: \(count)", "En parallèle : \(count)")
    }
    // MARK: DeepSeek balance card (pay-as-you-go, no quota windows — #960)
    static func deepseekBalanceLabel(_ currency: String) -> String {
        t("Balance (\(currency))", "余额（\(currency)）", "餘額（\(currency)）", "残高（\(currency)）", "잔액 (\(currency))", "Solde (\(currency))")
    }
    static func deepseekGrantedDetail(_ amount: String) -> String {
        t("incl. grant \(amount)", "含赠款 \(amount)", "含贈款 \(amount)", "付与クレジット込 \(amount)", "증정 크레딧 포함 \(amount)", "dont crédit offert \(amount)")
    }
    static var deepseekUnavailable: String {
        t(
            "DeepSeek reports this account as unavailable — the balance may be exhausted or the account under review.",
            "DeepSeek 报告该账号暂不可用——余额可能已耗尽或账号受限。",
            "DeepSeek 回報該帳號暫不可用——餘額可能已耗盡或帳號受限。",
            "DeepSeek がこのアカウントを利用不可と報告しています。残高を使い切ったか、アカウントが審査中の可能性があります。",
            "DeepSeek에서 이 계정을 사용할 수 없다고 보고했습니다. 잔액이 소진되었거나 계정이 심사 중일 수 있습니다."
        , "DeepSeek signale ce compte comme indisponible — le solde est peut-être épuisé ou le compte en cours de vérification.")
    }
    static var codexResetBankSectionTitle: String {
        t("Resets", "重置权益", "重置權益", "リセット", "리셋", "Réinitialisations")
    }
    static var zcodeResetBankSectionTitle: String {
        t("Quota resets", "额度重置", "額度重設", "使用枠のリセット", "한도 초기화", "Réinitialisations de quota")
    }
    static func zcodeResetBankCount(_ count: Int) -> String {
        t("\(count) available", "\(count) 次可用", "\(count) 次可用", "\(count) 回利用可能", "\(count)회 사용 가능", "\(count) disponible(s)")
    }
    static func zcodeResetBankEarliest(_ time: String) -> String {
        t("Earliest expiry: \(time)", "最早 \(time) 到期", "最早 \(time) 到期", "最も早い有効期限: \(time)", "가장 빠른 만료: \(time)", "Expiration la plus proche : \(time)")
    }
    static var zcodeStartGrantsTitle: String {
        t("Start Plan", "Start 套餐", "Start 方案", "Start プラン", "Start 플랜", "Forfait Start")
    }
    static func zcodeGrantAmount(remaining: String, total: String) -> String {
        t(
            "\(remaining) / \(total) tokens remaining",
            "剩余 \(remaining) / \(total) Token",
            "剩餘 \(remaining) / \(total) Token",
            "残り \(remaining) / \(total) トークン",
            "남은 토큰 \(remaining) / \(total)"
        , "\(remaining) / \(total) tokens restants")
    }
    static func codexResetBankLabel(_ index: Int) -> String {
        t("Reset \(index)", "重置 \(index)", "重置 \(index)", "リセット \(index)", "리셋 \(index)", "Réinitialisation \(index)")
    }
    static func codexResetBankPassiveStatus(_ resetCredits: CodexLimits.ResetCredits?) -> String? {
        guard let resetCredits else { return nil }
        let availableCredits = resetCredits.credits.filter { $0.status == "available" }
        let displayCount = resetCredits.availableCount ?? (availableCredits.isEmpty ? nil : availableCredits.count)
        guard let displayCount, displayCount > 0 else { return nil }
        return codexResetBankCountOnly(displayCount)
    }
    static func codexResetBankCountOnly(_ count: Int) -> String {
        t(
            "Reset Bank: \(count) · expiry unavailable",
            "重置权益：\(count) 次 · 过期时间不可用",
            "重置權益：\(count) 次 · 過期時間不可用",
            "リセット：\(count) 件 · 期限不明",
            "리셋: \(count)회 · 만료일 없음"
        , "Réserve de réinitialisations : \(count) · expiration indisponible")
    }
    static func codexResetBankExpiryDateTime(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: loc)
        formatter.setLocalizedDateFormatFromTemplate("MdHm")
        return formatter.string(from: date)
    }
    /// Exact local reset instant appended to an explain-popover window line,
    /// e.g. "Resets 7/6 18:00". Reuses the MdHm locale-aware formatter.
    static func limitResetsAt(_ date: Date) -> String {
        let time = codexResetBankExpiryDateTime(date)
        return t("Resets \(time)", "重置于 \(time)", "重置於 \(time)", "\(time) にリセット", "\(time)에 초기화", "Réinitialisation \(time)")
    }
    /// Exact local expiry instant appended to an explain-popover window line for
    /// rolling credit windows, e.g. "Expires 7/7 11:11". Those windows carry no
    /// period start, so their reset column and popover use expiry wording (the
    /// dashboard's `timeKind: "expiry"` rows).
    static func limitExpiresAt(_ date: Date) -> String {
        let time = codexResetBankExpiryDateTime(date)
        return t("Expires \(time)", "\(time) 到期", "\(time) 到期", "\(time) に期限切れ", "\(time) 만료", "Expire \(time)")
    }
    /// How long ago a limits snapshot was last fetched, e.g. "Updated 2h ago" or
    /// "Updated just now". Shown in the provider info popover; rendered amber when
    /// the data is a stale fallback (a 429 cool-down suppressed the live refresh).
    static func limitsUpdatedRelative(secondsAgo seconds: TimeInterval) -> String {
        if seconds < 60 {
            return t("Updated just now", "刚刚更新", "剛剛更新", "たった今更新", "방금 업데이트됨", "Mis à jour à l'instant")
        }
        let hours = Int(seconds) / 3600
        let rel: String
        if hours >= 24 {
            rel = "\(hours / 24)d"
        } else if hours > 0 {
            rel = "\(hours)h"
        } else {
            rel = "\(Int(seconds) / 60)m"
        }
        return t("Updated \(rel) ago", "\(rel)前更新", "\(rel)前更新", "\(rel)前に更新", "\(rel) 전 업데이트됨", "Mis à jour il y a \(rel)")
    }
    /// VoiceOver label for the amber stale-data badge on a provider row (the glyph
    /// alone would be read as its raw SF Symbol name).
    static var limitsStaleAccessibility: String {
        t("Data is stale", "数据已过期", "資料已過期", "データが古くなっています", "데이터가 오래되었습니다", "Données obsolètes")
    }
    /// When a rate-limited panel will next attempt a refresh, e.g. "Retrying 7/7 11:11".
    /// Shown beneath the updated line while a 429 cool-down is pending.
    static func limitsRetryingAt(_ date: Date) -> String {
        let time = codexResetBankExpiryDateTime(date)
        return t("Retrying \(time)", "将于 \(time) 重试", "將於 \(time) 重試", "\(time) に再試行", "\(time)에 재시도", "Nouvelle tentative \(time)")
    }
    /// Hover tooltip for one reset-bank row: expiry instant + whole days left.
    static func resetCreditExpiryDetail(expiry: String, daysLeft: Int) -> String {
        if daysLeft <= 0 {
            return t("Expires \(expiry) · today", "过期时间 \(expiry) · 今天", "過期時間 \(expiry) · 今天", "期限 \(expiry) · 今日", "만료 \(expiry) · 오늘", "Expire \(expiry) · aujourd'hui")
        }
        return t("Expires \(expiry) · \(daysLeft)d left", "过期时间 \(expiry) · 剩 \(daysLeft) 天", "過期時間 \(expiry) · 剩 \(daysLeft) 天", "期限 \(expiry) · 残り \(daysLeft) 日", "만료 \(expiry) · \(daysLeft)일 남음", "Expire \(expiry) · \(daysLeft)j restants")
    }
    static func resetCreditAccessibility(label: String, expiry: String) -> String {
        t(
            "Reset credit \(label), expires \(expiry)",
            "重置权益 \(label)，过期时间 \(expiry)",
            "重置權益 \(label)，過期時間 \(expiry)",
            "リセットクレジット \(label)、期限 \(expiry)",
            "리셋 크레딧 \(label), 만료 \(expiry)"
        , "Crédit de réinitialisation \(label), expire \(expiry)")
    }

    static var periodDayLabel: String { t("Day", "日", "日", "日", "일", "Jour") }
    static var periodWeekLabel: String { t("Week", "周", "周", "週", "주", "Semaine") }
    static var periodMonthLabel: String { t("Month", "月", "月", "月", "월", "Mois") }
    static var periodTotalLabel: String { t("Total", "总计", "總計", "合計", "합계", "Total") }

    static func topModelAccessibility(name: String, source: String, tokens: String, percent: String) -> String {
        t(
            "\(name), \(source), \(tokens) tokens, \(percent) percent",
            "\(name)，\(source)，\(tokens) tokens，\(percent)",
            "\(name)，\(source)，\(tokens) tokens，\(percent)",
            "\(name)、\(source)、\(tokens) tokens、\(percent)",
            "\(name), \(source), \(tokens) tokens, \(percent)"
        , "\(name), \(source), \(tokens) tokens, \(percent) pour cent")
    }
    static var qoderUnreadable: String {
        t("Some Qoder files couldn’t be read. Previous totals were kept. Check file permissions and sync again.",
          "部分 Qoder 文件无法读取，已保留原有用量。请检查文件权限后重新同步。",
          "部分 Qoder 檔案無法讀取，已保留原有用量。請檢查檔案權限後重新同步。",
          "一部の Qoder ファイルを読み取れません。以前の使用量は保持されました。アクセス権を確認して再同期してください。",
          "일부 Qoder 파일을 읽지 못했습니다. 이전 사용량은 보존되었습니다. 파일 권한을 확인한 후 다시 동기화하세요.",
          "Certains fichiers Qoder sont illisibles. Les totaux précédents sont conservés. Vérifiez les autorisations et resynchronisez.")
    }
    static var cursorExportFailed: String {
        t("Cursor usage export failed. Plan limits and Grok Bot usage are updated separately.",
          "Cursor 用量导出失败。套餐额度和 Grok Bot 用量是分别更新的。",
          "Cursor 用量匯出失敗。方案額度與 Grok Bot 用量會分別更新。",
          "Cursor の使用量をエクスポートできません。プラン上限と Grok Bot の使用量は別々に更新されます。",
          "Cursor 사용량 내보내기에 실패했습니다. 요금제 한도와 Grok Bot 사용량은 별도로 업데이트됩니다.",
          "Échec de l’export Cursor. Les limites du forfait et l’usage de Grok Bot sont actualisés séparément.")
    }
    static func cloudUploadPaused(_ time: String) -> String {
        t("Cloud upload paused. Retry after \(time).", "云端上传已暂停，\(time) 后可重试。",
          "雲端上傳已暫停，\(time) 後可重試。", "クラウドへのアップロードは一時停止中です。\(time) 以降に再試行してください。",
          "클라우드 업로드가 일시 중지되었습니다. \(time) 이후 다시 시도하세요.",
          "Envoi dans le cloud suspendu. Réessayez après \(time).")
    }
    static var syncingUsageData: String { t("Syncing usage data…", "正在同步使用数据…", "正在同步使用資料…", "使用データを同期中…", "사용 데이터 동기화 중…", "Synchronisation des données…") }
    static var syncingFirstLaunchHint: String { t("First launch may take a moment", "首次启动可能需要一点时间", "首次啟動可能需要一點時間", "初回起動は少し時間がかかる場合があります", "첫 실행은 잠시 시간이 걸릴 수 있습니다", "Le premier lancement peut prendre un moment") }
    /// Shown in the Activity header while the cross-device read is failing and
    /// the popover has nothing but this machine's data to fall back on.
    static var activityThisMacOnly: String { t("This Mac only · reconnecting", "仅本机 · 重连中", "僅本機 · 重新連線中", "このMacのみ · 再接続中", "이 Mac만 · 재연결 중", "Ce Mac uniquement · reconnexion") }
    static var limitsDisplayTitle: String { t("Limit Display", "限额显示", "限額顯示", "上限の表示", "한도 표시", "Affichage des limites") }
    static var toastOnResetLabel: String { t("Toast on limits reset", "额度重置时显示提示", "額度重置時顯示提示", "リセット時に通知を表示", "한도 초기화 시 알림 표시", "Notification lors de la réinitialisation") }
    static var confettiOnResetLabel: String { t("Confetti on limits reset", "额度重置时撒花", "額度重置時撒花", "リセット時に紙吹雪", "한도 초기화 시 색종이", "Confettis lors de la réinitialisation") }
    static var showSubscriptionsLabel: String { t("Show subscriptions", "显示订阅", "顯示訂閱", "サブスクを表示", "구독 표시", "Afficher les abonnements") }
    static var showSubscriptionsHint: String { t("Show renewal progress alongside limits", "在限额旁显示订阅续费进度", "在限額旁顯示訂閱續費進度", "上限と並べて更新の進捗を表示", "한도 옆에 구독 갱신 진행률 표시", "Afficher la progression du renouvellement avec les limites") }
    static var subscriptionLabel: String { t("Subscription", "订阅", "訂閱", "サブスク", "구독", "Abonnement") }
    static var subscriptionExpired: String { t("Expired", "已过期", "已過期", "期限切れ", "만료됨", "Expiré") }
    static var subscriptionAutoRenewBadge: String { t("Auto-renew", "自动续费", "自動續費", "自動更新", "자동 갱신", "Renouvellement auto") }
    static var subscriptionStopsBadge: String { t("Stops at expiry", "到期停止", "到期停止", "期限で停止", "만료 시 중지", "S'arrête à l'expiration") }
    /// Toast shown with the celebration firework. `provider` is a display name (e.g. "Claude");
    /// `window` names the specific window that rolled over (e.g. "5h", "Gemini 5h"); nil = generic.
    static func limitResetCelebration(provider: String?, window: String? = nil) -> String {
        guard let provider else {
            return t("Limit reset 🎉", "额度已重置 🎉", "額度已重置 🎉", "上限がリセット 🎉", "한도 초기화 🎉", "Limite réinitialisée 🎉")
        }
        let subject = window.map { "\(provider) \($0)" } ?? provider
        return t("\(subject) limit reset 🎉", "\(subject) 额度已重置 🎉", "\(subject) 額度已重置 🎉", "\(subject) の上限がリセット 🎉", "\(subject) 한도 초기화 🎉", "Limite \(subject) réinitialisée 🎉")
    }
    static var limitDisplayModeLabel: String { t("Usage", "用量", "用量", "使用量", "사용량", "Utilisation") }
    static var limitDisplayModeUsed: String { t("Used", "已用", "已用", "使用済み", "사용됨", "Utilisé") }
    static var limitDisplayModeRemaining: String { t("Remaining", "剩余", "剩餘", "残り", "남음", "Restant") }
    static var limitSuffixUsed: String { t("used", "已用", "已用", "使用済み", "사용됨", "utilisé") }
    static var limitSuffixRemaining: String { t("remaining", "剩余", "剩餘", "残り", "남음", "restant") }
    // Compact desktop-pet statuses. The full Limits surface keeps the exact
    // percentage; the floating bubble uses a human state so it reads like a
    // conversation rather than a raw monitor.
    static var petLimitAtLimit: String { t("at limit", "已达上限", "已達上限", "上限到達", "한도 도달", "à la limite") }
    static var petLimitNearLimit: String { t("near limit", "接近上限", "接近上限", "上限間近", "한도 임박", "proche de la limite") }
    static var petLimitWatch: String { t("watch", "注意", "注意", "注意", "주의", "à surveiller") }
    static var petLimitAvailable: String { t("available", "充足", "充足", "余裕あり", "여유 있음", "disponible") }
    static var petLimitDepleted: String { t("depleted", "已用尽", "已用盡", "使い切り", "소진됨", "épuisé") }
    static var petLimitLow: String { t("low", "余量偏低", "餘量偏低", "残りわずか", "얼마 안 남음", "faible") }
    static var petLimitSomeLeft: String { t("some left", "还有余量", "還有餘量", "残りあり", "남아 있음", "marge restante") }
    static func petLimitReset(_ value: String) -> String {
        t("in \(value)", "\(value)后重置", "\(value)後重置", "\(value)でリセット", "\(value) 후 초기화", "dans \(value)")
    }
    /// Rolling credit windows (OpenKodo) only know when the oldest unit ages
    /// out, not when a period restarts; their pet summary says "expires".
    static func petLimitExpires(_ value: String) -> String {
        t("expires in \(value)", "\(value)后到期", "\(value)後到期", "\(value) に期限切れ", "\(value) 만료", "expire dans \(value)")
    }
    static func petCostToday(_ cost: String) -> String {
        t("\(cost) today", "今日 \(cost)", "今日 \(cost)", "今日 \(cost)", "오늘 \(cost)", "\(cost) aujourd'hui")
    }


    static var menuSyncNow: String { t("Sync Now", "立即同步", "立即同步", "今すぐ同期", "지금 동기화", "Synchroniser maintenant") }
    static var menuCheckForUpdates: String { t("Check for Updates…", "检查更新…", "檢查更新…", "アップデートを確認…", "업데이트 확인…", "Rechercher des mises à jour…") }

    static var menuAbout: String { t("About TokenTracker", "关于 TokenTracker", "關於 TokenTracker", "TokenTracker について", "TokenTracker 정보", "À propos de TokenTracker") }

    static var menuHelp: String { t("TokenTracker Help", "TokenTracker 帮助", "TokenTracker 說明", "TokenTracker ヘルプ", "TokenTracker 도움말", "Aide de TokenTracker") }
    static var menuSilentStart: String { t("Silent Start", "静默启动", "Silent Start", "Silent Start", "Silent Start", "Démarrage silencieux") }
    static var menuUseSystemCertificates: String { t("Use System Certificates", "使用系统证书", "使用系統憑證", "システム証明書を使用", "시스템 인증서 사용", "Utiliser les certificats système") }
    static var alertUseSystemCATitle: String { t("Trust macOS system certificates?", "信任 macOS 系统证书？", "信任 macOS 系統憑證？", "macOS のシステム証明書を信頼しますか？", "macOS 시스템 인증서를 신뢰할까요?", "Faire confiance aux certificats système de macOS ?") }
    static var alertUseSystemCAMessage: String { t(
        "This adds eligible certificates from the macOS Keychain for HTTPS requests made by the bundled server. Certificate and hostname checks stay enabled. A trusted inspection proxy can read provider credentials and responses for traffic it intercepts. Quit and reopen TokenTracker for this to take effect.",
        "开启后，内置服务器的 HTTPS 请求会同时信任符合条件的 macOS 钥匙串证书。证书和主机名校验仍然开启。已信任的检查代理可以读取它拦截到的流量中的服务商凭据和响应。请退出并重新打开 TokenTracker 后生效。",
        "開啟後，內建伺服器的 HTTPS 請求會同時信任符合條件的 macOS 鑰匙圈憑證。憑證和主機名稱校驗仍然開啟。已信任的檢查代理可以讀取它攔截到的流量中的服務商憑據和回應。請退出並重新打開 TokenTracker 後生效。",
        "有効にすると、バンドルされたサーバーの HTTPS リクエストは、条件を満たす macOS キーチェーンの証明書も信頼します。証明書とホスト名の検証は有効なままです。信頼済みの検査プロキシは、傍受した通信のプロバイダー資格情報と応答を読めます。反映するには TokenTracker を終了して再起動してください。",
        "켜면 번들 서버의 HTTPS 요청이 조건을 충족하는 macOS 키체인 인증서도 신뢰합니다. 인증서와 호스트 이름 검사는 계속 켜져 있습니다. 신뢰된 검사 프록시는 가로챈 트래픽의 제공자 자격 증명과 응답을 읽을 수 있습니다. 적용하려면 TokenTracker를 종료한 뒤 다시 여세요.",
        "Ajoute les certificats admissibles du trousseau macOS pour les requêtes HTTPS du serveur intégré. Les vérifications de certificat et de nom d'hôte restent actives. Un proxy d'inspection de confiance peut lire les identifiants et réponses des fournisseurs dans le trafic qu'il intercepte. Quitte et rouvre TokenTracker pour appliquer ce réglage."
    ) }
    static var alertUseSystemCAConfirm: String { t("Enable", "开启", "開啟", "有効にする", "사용", "Activer") }
    static var alertUseSystemCACancel: String { t("Cancel", "取消", "取消", "キャンセル", "취소", "Annuler") }
    static var alertUseSystemCAOffTitle: String { t("Quit and reopen TokenTracker", "请退出并重新打开 TokenTracker", "請退出並重新打開 TokenTracker", "TokenTracker を終了して再起動してください", "TokenTracker를 종료한 뒤 다시 여세요", "Quitte et rouvre TokenTracker") }
    static var alertUseSystemCAOffMessage: String { t(
        "The running server still uses the previous certificate trust until you quit and reopen TokenTracker.",
        "当前正在运行的服务器仍使用之前的证书信任设置，需退出并重新打开 TokenTracker 后才会生效。",
        "目前正在執行的伺服器仍使用先前的憑證信任設定，需退出並重新打開 TokenTracker 後才會生效。",
        "実行中のサーバーは、TokenTracker を終了して再起動するまで以前の証明書信頼設定を使い続けます。",
        "실행 중인 서버는 TokenTracker를 종료한 뒤 다시 열 때까지 이전 인증서 신뢰 설정을 계속 사용합니다.",
        "Le serveur en cours d'exécution garde l'ancien réglage de confiance des certificats jusqu'à ce que tu quittes et rouvres TokenTracker."
    ) }
    static var alertUseSystemCAOffConfirm: String { t("OK", "好", "好", "OK", "확인", "OK") }
    static var menuLaunchAtLogin: String { t("Launch at Login", "登录时启动", "登入時啟動", "ログイン時に起動", "로그인 시 실행", "Lancer à l'ouverture de session") }
    static var menuStarOnGitHub: String { t("★ Star on GitHub", "★ 在 GitHub 上标星", "★ 在 GitHub 上標星", "★ GitHub でスターを付ける", "★ GitHub에서 스타하기", "★ Étoile sur GitHub") }
    static var menuShowStats: String { t("Show Numeric Values", "显示数值", "顯示數值", "数値の表示", "수치 표시", "Afficher les valeurs numériques") }
    static var menuDisplayMetrics: String { t("Display Metrics", "显示指标", "顯示指標", "表示メトリクス", "표시 메트릭", "Métriques affichées") }
    static var menuDynamicIslandCompactMode: String { t("Compact Mode (Ring)", "紧凑模式（圆环）", "緊湊模式（圓環）", "コンパクトモード（リング）", "컴팩트 모드(링)", "Mode compact (anneau)") }
    static var menuRingShowsRemaining: String { t("Show Remaining", "显示剩余量", "顯示剩餘量", "残りを表示", "남은 양 표시", "Afficher le restant") }
    static var menuPrimarySlot: String { t("Primary", "主指标", "主指標", "プライマリ", "기본", "Principal") }
    static var menuSecondarySlot: String { t("Secondary", "副指标", "副指標", "セカンダリ", "보조", "Secondaire") }
    static var menuSlotNone: String { t("None", "不显示", "不顯示", "表示しない", "표시 안 함", "Aucun") }
    static var alertHideIconTitle: String { t("Hide the menu bar icon?", "隐藏菜单栏图标？", "隱藏選單列圖示？", "メニューバーアイコンを隠しますか？", "메뉴바 아이콘을 숨길까요?", "Masquer l'icône de la barre des menus ?") }
    static var alertHideIconMessage: String { t("The Dynamic Island is now showing your stats. You can hide the menu bar icon to save space — the island's gear button and right-click menu keep everything reachable.", "灵动岛已经在展示你的统计数据。可以隐藏菜单栏图标以节省空间——通过灵动岛的齿轮按钮或右键菜单仍可访问全部功能。", "靈動島已經在展示你的統計資料。可以隱藏選單列圖示以節省空間——透過靈動島的齒輪按鈕或右鍵選單仍可存取全部功能。", "ダイナミックアイランドが統計を表示しています。メニューバーアイコンを非表示にしてスペースを節約できます。アイランドのギアボタンや右クリックメニューからすべての機能にアクセスできます。", "다이나믹 아일랜드가 통계를 표시하고 있습니다. 메뉴바 아이콘을 숨겨 공간을 절약할 수 있으며, 아일랜드의 기어 버튼과 우클릭 메뉴로 모든 기능에 접근할 수 있습니다.", "La Dynamic Island affiche désormais vos statistiques. Vous pouvez masquer l'icône de la barre des menus pour gagner de la place — le bouton d'engrenage et le menu contextuel de l'îlot gardent tout accessible.") }
    static var alertHideIconConfirm: String { t("Hide Icon", "隐藏图标", "隱藏圖示", "アイコンを隠す", "아이콘 숨기기", "Masquer l'icône") }
    static var alertHideIconKeep: String { t("Keep Both", "两者都保留", "兩者都保留", "両方表示する", "둘 다 유지", "Garder les deux") }
    static var starButton: String { t("Star", "标星", "標星", "スター", "스타", "Étoile") }
    static var openTokenTrackerWebsite: String { t("Open TokenTracker website", "打开 TokenTracker 官网", "開啟 TokenTracker 官網", "TokenTracker のサイトを開く", "TokenTracker 웹사이트 열기", "Ouvrir le site web de TokenTracker") }
    static var menuMenuBarIcon: String { t("Menu Bar Icon", "菜单栏图标", "選單欄圖示", "メニューバーアイコン", "메뉴 막대 아이콘", "Icône de barre des menus") }
    static var iconStyleCat: String { t("Cat", "小猫", "小貓", "ネコ", "고양이", "Chat") }
    static var iconStyleMyPet: String { t("My Pet", "我的宠物", "我的寵物", "マイペット", "내 펫", "Mon compagnon") }
    static var iconStyleNone: String { t("No icon", "无图标", "無圖示", "アイコンなし", "아이콘 없음", "Sans icône") }
    static var iconStyleStatic: String { t("Static", "静态", "靜態", "静的", "정적", "Statique") }
    static var menuDesktopPet: String { t("Desktop Pet", "桌面宠物", "桌面寵物", "デスクトップペット", "데스크톱 펫", "Compagnon de bureau") }
    static var menuHidePet: String { t("Hide Pet", "隐藏桌宠", "隱藏桌寵", "ペットを隠す", "펫 숨기기", "Masquer le compagnon") }
    static var menuPetSize: String { t("Pet Size", "桌宠大小", "桌寵大小", "ペットのサイズ", "펫 크기", "Taille du compagnon") }
    static var menuPetCharacter: String { t("Pet Character", "宠物形象", "寵物形象", "ペットのキャラクター", "펫 캐릭터", "Personnage du compagnon") }
    static var petCharacterClawd: String { "Clawd" }
    static var petCharacterBot: String { "Bot" }
    static var petCharacterSprout: String { "Sprout" }
    static var petCharacterByte: String { "Byte" }
    static var petCharacterEmber: String { "Ember" }
    static var petSizeSmall: String { t("Small", "小", "小", "小", "작게", "Petit") }
    static var petSizeMedium: String { t("Medium", "中", "中", "中", "보통", "Moyen") }
    static var petSizeLarge: String { t("Large", "大", "大", "大", "크게", "Grand") }
    static var menuSettings: String { t("Settings", "设置", "設定", "設定", "설정", "Réglages") }
    // Status-bar inline label (Tokens / Cost) always stays English — it sits
    // next to the menu bar number and should not swap with system language.
    static var menuTokenLabel: String { "Tokens" }
    static var menuCostLabel: String { "Cost" }
    static var tokensUnit: String { t("tokens", "tokens", "tokens", "tokens", "tokens", "tokens") }
    static var heatmapLegendLess: String { t("Less", "少", "少", "少ない", "적음", "Moins") }
    static var heatmapLegendMore: String { t("More", "多", "多", "多い", "많음", "Plus") }
    static var trendAccessibilityLabel: String { t("Token usage trend chart", "Token 使用趋势图", "Token 使用趨勢圖", "トークン使用量トレンドグラフ", "토큰 사용량 추세 차트", "Graphique de tendance des tokens") }
    static var syncUsageData: String { t("Sync usage data", "同步使用数据", "同步使用資料", "使用データを同期", "사용 데이터 동기화", "Synchroniser les données") }
    static var addWidgetsTitle: String { t("Add TokenTracker widgets", "添加 TokenTracker 小组件", "新增 TokenTracker 小元件", "TokenTracker ウィジェットを追加", "TokenTracker 위젯 추가", "Ajouter les widgets TokenTracker") }
    static var addWidgetsMessage: String {
        t(
            "Right-click an empty area of your desktop, choose \"Edit Widgets\", then search for \"TokenTracker\" in the gallery.",
            "右键点击桌面空白处，选择“编辑小组件”，然后在小组件库中搜索“TokenTracker”。",
            "右鍵點選桌面空白處，選擇“編輯小元件”，然後在小元件庫中搜索“TokenTracker”。",
            "デスクトップの空いている場所を右クリックし、「ウィジェットを編集」を選択して、ギャラリーで「TokenTracker」を検索してください。",
            "바탕화면의 빈 공간을 마우스 오른쪽 버튼으로 클릭하고 \"위젯 편집\"을 선택한 다음 갤러리에서 \"TokenTracker\"를 검색하세요."
        , "Faites un clic droit sur une zone vide du bureau, choisissez \"Modifier les widgets\", puis recherchez \"TokenTracker\" dans la galerie.")
    }
    static var gotItButton: String { t("Got it", "知道了", "知道了", "了解", "확인", "Compris") }

    static var serverNotAvailableMessage: String {
        t(
            "TokenTracker server not available.\nPlease reinstall the app or install: npm install -g tokentracker-cli",
            "TokenTracker 服务不可用。\n请重新安装应用，或运行：npm install -g tokentracker-cli",
            "TokenTracker 服務不可用。\n請重新安裝應用，或執行：npm install -g tokentracker-cli",
            "TokenTracker サーバーを利用できません。\nアプリを再インストールするか、次を実行してください：npm install -g tokentracker-cli",
            "TokenTracker 서버를 사용할 수 없습니다.\n앱을 재설치하거나 다음을 설치하세요: npm install -g tokentracker-cli"
        , "Serveur TokenTracker indisponible.\nVeuillez réinstaller l'application ou exécuter : npm install -g tokentracker-cli")
    }
    static func serverNotResponding(port: Int) -> String {
        t("Server started but not responding on port \(port).", "服务已启动，但端口 \(port) 无响应。", "服務已啟動，但埠 \(port) 無響應。", "サーバーは起動しましたが、ポート \(port) で応答がありません。", "서버가 시작되었지만 포트 \(port)에서 응답이 없습니다.", "Le serveur a démarré mais ne répond pas sur le port \(port).")
    }
    static var serverExitedUnexpectedly: String { t("Server process exited unexpectedly.", "服务进程意外退出。", "服務程序意外退出。", "サーバープロセスが予期せず終了しました。", "서버 프로세스가 예기치 않게 종료되었습니다.", "Le processus serveur s'est arrêté de manière inattendue.") }
    static func embeddedServerLaunchFailed(_ error: String) -> String {
        t("Failed to launch embedded server: \(error)", "启动内置服务失败：\(error)", "啟動內建服務失敗：\(error)", "内蔵サーバーの起動に失敗しました：\(error)", "내장 서버 실행에 실패했습니다: \(error)", "Échec du lancement du serveur intégré : \(error)")
    }
    static func serverLaunchFailed(_ error: String) -> String {
        t("Failed to launch server: \(error)", "启动服务失败：\(error)", "啟動服務失敗：\(error)", "サーバーの起動に失敗しました：\(error)", "서버 실행에 실패했습니다: \(error)", "Échec du lancement du serveur : \(error)")
    }
    static var serverBecameUnreachable: String { t("Server became unreachable.", "服务已不可访问。", "服務已不可訪問。", "サーバーに接続できなくなりました。", "서버에 연결할 수 없게 되었습니다.", "Le serveur est devenu inaccessible.") }

    static var dashboardLoadFailedTitle: String {
        t("Couldn't Load Dashboard", "无法加载仪表盘", "無法載入儀表盤", "ダッシュボードを読み込めませんでした", "대시보드를 불러오지 못했습니다", "Impossible de charger le tableau de bord")
    }
    static func dashboardLoadFailedReason(_ reason: String) -> String {
        t("Reason: \(reason)", "原因：\(reason)", "原因：\(reason)", "原因：\(reason)", "원인: \(reason)", "Raison : \(reason)")
    }
    static var dashboardLoadFailedProxyHint: String {
        t(
            "If a system proxy or VPN is running, add localhost and 127.0.0.1 to its bypass list, then retry.",
            "如果开启了系统代理或 VPN，请把 localhost 和 127.0.0.1 加入绕过列表后重试。",
            "如果開啟了系統代理或 VPN，請把 localhost 和 127.0.0.1 加入繞過清單後重試。",
            "システムプロキシや VPN を使用している場合は、localhost と 127.0.0.1 をバイパスリストに追加してから再試行してください。",
            "시스템 프록시나 VPN을 사용 중이라면 localhost와 127.0.0.1을 우회 목록에 추가한 뒤 다시 시도하세요."
        , "Si un proxy système ou un VPN est actif, ajoutez localhost et 127.0.0.1 à sa liste d'exclusion, puis réessayez.")
    }

    static var updateChecking: String { t("Checking for updates...", "正在检查更新...", "正在檢查更新...", "アップデートを確認中...", "업데이트 확인 중...", "Recherche de mises à jour...") }
    static func updateSkipped(target: String, current: String) -> String {
        t(
            "Auto-update skipped: \(target) reports as \(current). Reinstall manually.",
            "已跳过自动更新：\(target) 显示为 \(current)。请手动重新安装。",
            "已跳過自動更新：\(target) 顯示為 \(current)。請手動重新安裝。",
            "自動アップデートをスキップしました：\(target) は \(current) と表示されています。手動で再インストールしてください。",
            "자동 업데이트를 건너뜀: \(target)이(가) \(current)(으)로 표시됩니다. 수동으로 재설치하세요."
        , "Mise à jour auto ignorée : \(target) se déclare comme \(current). Réinstallez manuellement.")
    }
    static var upToDateTitle: String { t("You're Up to Date", "已是最新版本", "已是最新版本", "最新の状態です", "최신 버전입니다", "Vous êtes à jour") }
    static func upToDateMessage(_ version: String) -> String {
        t("Version \(version) is the latest version.", "\(version) 已是最新版本。", "\(version) 已是最新版本。", "バージョン \(version) は最新です。", "버전 \(version)이(가) 최신입니다.", "La version \(version) est la plus récente.")
    }
    static var updateCheckFailedTitle: String { t("Update Check Failed", "检查更新失败", "檢查更新失敗", "アップデートの確認に失敗", "업데이트 확인 실패", "Échec de la vérification") }
    static var manualCheckHint: String { t("You can also check manually:", "你也可以手动检查：", "你也可以手動檢查：", "手動で確認することもできます：", "수동으로 확인할 수도 있습니다:", "Vous pouvez aussi vérifier manuellement :") }
    static func newVersionTitle(_ version: String) -> String {
        t("New Version Available — \(version)", "发现新版本 — \(version)", "發現新版本 — \(version)", "新しいバージョンがあります — \(version)", "새 버전 사용 가능 — \(version)", "Nouvelle version disponible — \(version)")
    }
    static var downloadInstallButton: String { t("Download & Install", "下载并安装", "下載並安裝", "ダウンロードしてインストール", "다운로드 및 설치", "Télécharger et installer") }
    static var viewOnGitHubButton: String { t("View on GitHub", "在 GitHub 查看", "在 GitHub 檢視", "GitHub で見る", "GitHub에서 보기", "Voir sur GitHub") }
    static var laterButton: String { t("Later", "稍后", "稍後", "後で", "나중에", "Plus tard") }
    static func updateCurrentLine(current: String, target: String) -> String {
        t(
            "Version \(target) is available. You have \(current).",
            "新版本 \(target) 可供更新，当前版本为 \(current)。",
            "新版本 \(target) 可供更新，目前版本為 \(current)。",
            "バージョン \(target) が利用可能です。現在のバージョンは \(current) です。",
            "버전 \(target)을(를) 사용할 수 있습니다. 현재 버전은 \(current)입니다."
        , "La version \(target) est disponible. Vous utilisez \(current).")
    }
    static func updateSize(_ size: String) -> String { t("Size: \(size) MB", "大小：\(size) MB", "大小：\(size) MB", "サイズ：\(size) MB", "크기: \(size) MB", "Taille : \(size) Mo") }
    static var downloadFailedTitle: String { t("Download Failed", "下载失败", "下載失敗", "ダウンロードに失敗", "다운로드 실패", "Échec du téléchargement") }
    static var invalidDownloadURL: String {
        t("Invalid download URL.\n\nYou can download manually from the Releases page.", "下载 URL 无效。\n\n你可以从 Releases 页面手动下载。", "下載 URL 無效。\n\n你可以從 Releases 頁面手動下載。", "ダウンロード URL が無効です。\n\nReleases ページから手動でダウンロードできます。", "다운로드 URL이 잘못되었습니다.\n\nReleases 페이지에서 수동으로 다운로드할 수 있습니다.", "URL de téléchargement invalide.\n\nVous pouvez télécharger manuellement depuis la page des versions.")
    }
    static var manualDownloadHint: String {
        t("You can download manually from the Releases page.", "你可以从 Releases 页面手动下载。", "你可以從 Releases 頁面手動下載。", "Releases ページから手動でダウンロードできます。", "Releases 페이지에서 수동으로 다운로드할 수 있습니다.", "Vous pouvez télécharger manuellement depuis la page des versions.")
    }
    static var downloadingUnknown: String { t("Downloading…", "正在下载…", "正在下載…", "ダウンロード中…", "다운로드 중…", "Téléchargement…") }
    static func downloadingPercent(_ pct: Int) -> String { t("Downloading \(pct)%...", "正在下载 \(pct)%...", "正在下載 \(pct)%...", "ダウンロード中 \(pct)%...", "다운로드 중 \(pct)%...", "Téléchargement \(pct)%...") }
    static func downloadingProgress(pct: Int, receivedMB: String, totalMB: String) -> String {
        t("Downloading \(pct)% (\(receivedMB)/\(totalMB) MB)", "正在下载 \(pct)%（\(receivedMB)/\(totalMB) MB）", "正在下載 \(pct)%（\(receivedMB)/\(totalMB) MB）", "ダウンロード中 \(pct)%（\(receivedMB)/\(totalMB) MB）", "다운로드 중 \(pct)% (\(receivedMB)/\(totalMB) MB)", "Téléchargement \(pct)% (\(receivedMB)/\(totalMB) Mo)")
    }
    static func updateProgressTitle(_ version: String) -> String {
        t("Updating to \(version)…", "正在更新到 \(version)…", "正在更新到 \(version)…", "\(version) にアップデート中…", "\(version)(으)로 업데이트 중…", "Mise à jour vers \(version)…")
    }
    static var installing: String { t("Installing...", "正在安装...", "正在安裝...", "インストール中...", "설치 중...", "Installation...") }
    static var restarting: String { t("Restarting...", "正在重启...", "正在重啟...", "再起動中...", "재시작 중...", "Redémarrage...") }
    static var installationFailedTitle: String { t("Installation Failed", "安装失败", "安裝失敗", "インストールに失敗", "설치 실패", "Échec de l'installation") }
    static var manualInstallHint: String {
        t("Please drag TokenTracker into Applications manually.", "请手动将 TokenTracker 拖入“应用程序”。", "請手動將 TokenTracker 拖入“應用程式”。", "TokenTracker を手動で「アプリケーション」にドラッグしてください。", "TokenTracker를 수동으로 응용 프로그램 폴더로 드래그하세요.", "Veuillez glisser TokenTracker dans Applications manuellement.")
    }
    static var updateCompleteTitle: String { t("Update Complete", "更新完成", "更新完成", "アップデート完了", "업데이트 완료", "Mise à jour terminée") }
    static var updateCompleteMessage: String {
        t("New version installed to /Applications. Please restart manually.", "新版本已安装到 /Applications。请手动重启。", "新版本已安裝到 /Applications。請手動重啟。", "新しいバージョンを /Applications にインストールしました。手動で再起動してください。", "새 버전을 /Applications에 설치했습니다. 수동으로 재시작하세요.", "Nouvelle version installée dans /Applications. Veuillez redémarrer manuellement.")
    }
    static var openReleasesPageButton: String { t("Open Releases Page", "打开 Releases 页面", "開啟 Releases 頁面", "Releases ページを開く", "Releases 페이지 열기", "Ouvrir la page des versions") }
    static var okButton: String { t("OK", "好", "好", "OK", "확인", "OK") }
    static func networkRequestFailed(code: Int) -> String {
        t("Network request failed (HTTP \(code)). Check your connection or proxy settings.", "网络请求失败（HTTP \(code)）。请检查网络连接或代理设置。", "網路請求失敗（HTTP \(code)）。請檢查網路連線或代理設定。", "ネットワークリクエストに失敗しました（HTTP \(code)）。接続またはプロキシ設定を確認してください。", "네트워크 요청에 실패했습니다 (HTTP \(code)). 연결 또는 프록시 설정을 확인하세요.", "Échec de la requête réseau (HTTP \(code)). Vérifiez votre connexion ou votre proxy.")
    }
    static var emptyServerResponse: String { t("Server returned an empty response.", "服务器返回了空响应。", "伺服器返回了空響應。", "サーバーが空の応答を返しました。", "서버가 빈 응답을 반환했습니다.", "Le serveur a renvoyé une réponse vide.") }
    static var fileDownloadFailed: String { t("File download failed. This may be a network issue.", "文件下载失败，可能是网络问题。", "檔案下載失敗，可能是網路問題。", "ファイルのダウンロードに失敗しました。ネットワークの問題の可能性があります。", "파일 다운로드에 실패했습니다. 네트워크 문제일 수 있습니다.", "Échec du téléchargement du fichier. Il s'agit peut-être d'un problème réseau.") }
    static func installFailed(_ reason: String) -> String { t("Installation failed: \(reason)", "安装失败：\(reason)", "安裝失敗：\(reason)", "インストールに失敗しました：\(reason)", "설치에 실패했습니다: \(reason)", "Échec de l'installation : \(reason)") }
    static var noReleaseAvailable: String { t("No release available.", "暂无可用发布版本。", "暫無可用釋出版本。", "利用可能なリリースがありません。", "사용 가능한 릴리스가 없습니다.", "Aucune version disponible.") }
    static var updateRateLimitedStatus: String {
        t("GitHub API rate limited. Try again later.", "GitHub API 已限流，请稍后重试。", "GitHub API 已限流，請稍後重試。", "GitHub API がレート制限中のため、しばらくしてから再試行してください。", "GitHub API 사용량이 제한되었습니다. 잠시 후 다시 시도하세요.", "Limite de l'API GitHub atteinte. Réessayez plus tard.")
    }
    static func updateRateLimitedRetryAt(_ time: String) -> String {
        t("GitHub API can be retried after: \(time)", "GitHub 接口可重试时间：\(time)", "GitHub 介面可重試時間：\(time)", "GitHub API の再試行可能日時：\(time)", "GitHub API 재시도 가능 시간: \(time)", "L'API GitHub pourra être sollicitée après : \(time)")
    }
    static var updateUnexpectedRedirect: String {
        t("The update server returned an unexpected redirect.", "更新服务器返回了意外的跳转。", "更新伺服器回傳了意外的跳轉。", "アップデートサーバーが予期しないリダイレクトを返しました。", "업데이트 서버가 예상치 못한 리디렉션을 반환했습니다.", "Le serveur de mise à jour a renvoyé une redirection inattendue.")
    }
    static var updateAssetSizeUnavailable: String {
        t("The update file size is unavailable.", "无法获取更新文件大小。", "無法取得更新檔案大小。", "更新ファイルのサイズを取得できません。", "업데이트 파일 크기를 가져올 수 없습니다.", "La taille du fichier de mise à jour est indisponible.")
    }

    static func minutesAgo(_ n: Int) -> String { t("\(n)m ago", "\(n) 分钟前", "\(n) 分鐘前", "\(n)分前", "\(n)분 전", "il y a \(n) min") }
    static func hoursAgo(_ n: Int) -> String { t("\(n)h ago", "\(n) 小时前", "\(n) 小時前", "\(n)時間前", "\(n)시간 전", "il y a \(n) h") }
    static func daysAgo(_ n: Int) -> String { t("\(n)d ago", "\(n) 天前", "\(n) 天前", "\(n)日前", "\(n)일 전", "il y a \(n) j") }
    static func activeDays(_ n: Int) -> String { t("\(n) active days", "\(n) 个活跃日", "\(n) 個活躍日", "\(n) アクティブ日", "활동일 \(n)일", "\(n) jours actifs") }
    static func activeDaysThisWeek(_ n: Int) -> String { t("\(n) active days this week", "本周 \(n) 个活跃日", "本週 \(n) 個活躍日", "今週 \(n) アクティブ日", "이번 주 활동일 \(n)일", "\(n) jours actifs cette semaine") }
    static func tokensToday(_ tokens: String) -> String { t("📊 Today: \(tokens) tokens", "📊 今日：\(tokens) tokens", "📊 今日：\(tokens) tokens", "📊 今日：\(tokens) tokens", "📊 오늘: \(tokens) tokens", "📊 Aujourd'hui : \(tokens) tokens") }
    static func tokensSpentToday(tokens: String, cost: String) -> String {
        t("📈 \(tokens) tokens — \(cost) spent today", "📈 今日 \(tokens) tokens，花费 \(cost)", "📈 今日 \(tokens) tokens，花費 \(cost)", "📈 今日 \(tokens) tokens、\(cost) 使用", "📈 오늘 \(tokens) tokens, \(cost) 지출", "📈 \(tokens) tokens — \(cost) dépensés aujourd'hui")
    }
    static func aiInvestedToday(_ cost: String) -> String { t("💰 \(cost) invested in AI so far", "💰 今日 AI 投入：\(cost)", "💰 今日 AI 投入：\(cost)", "💰 これまでの AI 投資：\(cost)", "💰 지금까지 AI 투자: \(cost)", "💰 \(cost) investis dans l'IA jusqu'ici") }
    static func billToday(cost: String, tokens: String) -> String {
        t("🧾 Today's bill: \(cost) for \(tokens) tokens", "🧾 今日账单：\(cost)，\(tokens) tokens", "🧾 今日賬單：\(cost)，\(tokens) tokens", "🧾 今日の請求：\(cost)（\(tokens) tokens）", "🧾 오늘 청구: \(cost), \(tokens) tokens", "🧾 Facture du jour : \(cost) pour \(tokens) tokens")
    }
    static func aiTabToday(_ cost: String) -> String { t("💳 AI tab today: \(cost)", "💳 今日 AI 账单：\(cost)", "💳 今日 AI 賬單：\(cost)", "💳 今日の AI 利用料：\(cost)", "💳 오늘 AI 비용: \(cost)", "💳 Note IA du jour : \(cost)") }
    static func sevenDayTotal(_ tokens: String) -> String { t("📅 7-day total: \(tokens) tokens", "📅 7 天总计：\(tokens) tokens", "📅 7 天總計：\(tokens) tokens", "📅 7日間合計：\(tokens) tokens", "📅 7일 합계: \(tokens) tokens", "📅 Total 7 jours : \(tokens) tokens") }
    static var perfectStreak: String { t("🏆 7/7 active days — perfect streak!", "🏆 7/7 活跃日，完美连续！", "🏆 7/7 活躍日，完美連續！", "🏆 7/7 アクティブ日 — 完璧な連続記録！", "🏆 7/7 활동일 — 완벽한 연속 기록!", "🏆 7/7 jours actifs — série parfaite !") }
    static func thirtyDayTotal(_ tokens: String) -> String { t("📆 30-day total: \(tokens) tokens", "📆 30 天总计：\(tokens) tokens", "📆 30 天總計：\(tokens) tokens", "📆 30日間合計：\(tokens) tokens", "📆 30일 합계: \(tokens) tokens", "📆 Total 30 jours : \(tokens) tokens") }
    static func averagingPerDay(_ tokens: String) -> String { t("📊 Averaging ~\(tokens)/day this month", "📊 本月平均约 \(tokens)/天", "📊 本月平均約 \(tokens)/天", "📊 今月は平均約 \(tokens)/日", "📊 이번 달 하루 평균 ~\(tokens)", "📊 Moyenne de ~\(tokens)/jour ce mois-ci") }
    static func streakDays(_ n: Int) -> String { t("🔥 \(n)-day streak! Keep it going", "🔥 连续 \(n) 天！继续保持", "🔥 連續 \(n) 天！繼續保持", "🔥 \(n)日連続！この調子で", "🔥 \(n)일 연속! 계속 가요", "🔥 Série de \(n) jours ! Continuez ainsi") }
    static func activeDaysAllTime(_ n: Int) -> String { t("📈 \(n) active days all-time!", "📈 累计 \(n) 个活跃日！", "📈 累計 \(n) 個活躍日！", "📈 累計 \(n) アクティブ日！", "📈 누적 활동일 \(n)일!", "📈 \(n) jours actifs au total !") }
    static func topModel(_ name: String, _ percent: String) -> String { t("🥇 Top model: \(name) (\(percent))", "🥇 最常用模型：\(name)（\(percent)）", "🥇 最常用模型：\(name)（\(percent)）", "🥇 最も使用したモデル：\(name)（\(percent)）", "🥇 최다 사용 모델: \(name) (\(percent))", "🥇 Modèle n°1 : \(name) (\(percent))") }
    static func runnerUp(_ name: String, _ percent: String) -> String { t("🥈 Runner-up: \(name) at \(percent)", "🥈 第二名：\(name)，\(percent)", "🥈 第二名：\(name)，\(percent)", "🥈 2位：\(name)（\(percent)）", "🥈 2위: \(name), \(percent)", "🥈 2e place : \(name) à \(percent)") }
    static func modelCount(_ count: Int) -> String { t("🧰 Using \(count) different models", "🧰 使用了 \(count) 个不同模型", "🧰 使用了 \(count) 個不同模型", "🧰 \(count) 種類のモデルを使用中", "🧰 서로 다른 모델 \(count)개 사용 중", "🧰 \(count) modèles différents utilisés") }
    static func multiToolSetup(_ names: String) -> String { t("🔀 Multi-tool setup: \(names)", "🔀 多工具组合：\(names)", "🔀 多工具組合：\(names)", "🔀 マルチツール構成：\(names)", "🔀 멀티 툴 구성: \(names)", "🔀 Configuration multi-outils : \(names)") }
    static func conversationsToday(_ count: Int) -> String {
        t("💬 \(count) conversation\(count == 1 ? "" : "s") today", "💬 今日 \(count) 次对话", "💬 今日 \(count) 次對話", "💬 今日 \(count) 件の会話", "💬 오늘 대화 \(count)건", "💬 \(count) conversation\(count == 1 ? "" : "s") aujourd'hui")
    }
    static func busyTalker(_ count: Int) -> String { t("🗣️ \(count) chats! Busy talker today", "🗣️ \(count) 次聊天，今天很忙", "🗣️ \(count) 次聊天，今天很忙", "🗣️ \(count) 回のチャット！今日はおしゃべり", "🗣️ 채팅 \(count)회! 오늘 수다스럽네요", "🗣️ \(count) discussions ! Journée bavarde") }

    static var syncingQuips: [String] {
        tArr(
            ["⏳ Crunching numbers...", "📡 Fetching latest data!", "🔄 One moment, syncing...", "🧮 Counting your tokens~"],
            ["⏳ 正在计算数据...", "📡 正在获取最新数据！", "🔄 稍等，正在同步...", "🧮 正在统计 tokens~"],
            ["⏳ 正在計算資料...", "📡 正在獲取最新資料！", "🔄 稍等，正在同步...", "🧮 正在統計 tokens~"],
            ["⏳ 計算中...", "📡 最新データを取得中！", "🔄 少々お待ちを、同期中...", "🧮 トークンを数えています~"],
            ["⏳ 계산 중...", "📡 최신 데이터 가져오는 중!", "🔄 잠시만요, 동기화 중...", "🧮 토큰을 세는 중~"]
        , ["⏳ Calcul en cours...", "📡 Récupération des données !", "🔄 Un instant, synchronisation...", "🧮 Comptage de vos tokens~"])
    }
    static var emptyTodayQuips: [String] {
        tArr(
            ["😴 No tokens yet today", "💬 Start chatting to wake me up!", "🌙 Quiet day so far...", "⌨️ Waiting for your first prompt", "💤 Zzz... nothing to count", "🌅 The calm before the storm?", "✨ I'm ready when you are!"],
            ["😴 今天还没有 tokens", "💬 发起一次对话来唤醒我！", "🌙 今天暂时很安静...", "⌨️ 等待你的第一个 prompt", "💤 Zzz... 还没有可统计内容", "🌅 风暴前的平静？", "✨ 我已经准备好了！"],
            ["😴 今天還沒有 tokens", "💬 發起一次對話來喚醒我！", "🌙 今天暫時很安靜...", "⌨️ 等待你的第一個 prompt", "💤 Zzz... 還沒有可統計內容", "🌅 風暴前的平靜？", "✨ 我已經準備好了！"],
            ["😴 今日はまだトークンなし", "💬 話しかけて起こして！", "🌙 今のところ静かな一日...", "⌨️ 最初のプロンプトを待っています", "💤 Zzz... 数えるものがありません", "🌅 嵐の前の静けさ？", "✨ いつでも準備OK！"],
            ["😴 오늘은 아직 토큰이 없어요", "💬 말을 걸어 깨워주세요!", "🌙 아직은 조용한 하루...", "⌨️ 첫 프롬프트를 기다리는 중", "💤 Zzz... 셀 게 없네요", "🌅 폭풍 전의 고요?", "✨ 준비됐어요!"]
        , ["😴 Pas encore de tokens aujourd'hui", "💬 Lancez une discussion pour me réveiller !", "🌙 Journée calme jusqu'ici...", "⌨️ En attente de votre premier prompt", "💤 Zzz... rien à compter", "🌅 Le calme avant la tempête ?", "✨ Prêt quand vous l'êtes !"])
    }
    static var warmupQuips: [String] {
        tArr(["☕ Just warming up!", "🌱 A gentle start"], ["☕ 刚刚热身！", "🌱 温和开局"], ["☕ 剛剛熱身！", "🌱 溫和開局"], ["☕ ウォームアップ中！", "🌱 穏やかな滑り出し"], ["☕ 이제 막 시동 중!", "🌱 잔잔한 출발"], ["☕ Petit échauffement !", "🌱 Un début en douceur"])
    }
    static var flowQuips: [String] {
        tArr(["🎯 Getting into the flow!", "💪 Solid progress today"], ["🎯 开始进入状态！", "💪 今天进展不错"], ["🎯 開始進入狀態！", "💪 今天進展不錯"], ["🎯 調子が出てきた！", "💪 今日は順調"], ["🎯 흐름을 타는 중!", "💪 오늘 순조로워요"], ["🎯 Dans le rythme !", "💪 Belle progression aujourd'hui"])
    }
    static var busyQuips: [String] {
        tArr(["🔥 Busy day!", "⚡ You're on a roll!"], ["🔥 今天很忙！", "⚡ 状态正佳！"], ["🔥 今天很忙！", "⚡ 狀態正佳！"], ["🔥 忙しい一日！", "⚡ 絶好調！"], ["🔥 바쁜 하루!", "⚡ 물 올랐어요!"], ["🔥 Journée chargée !", "⚡ Vous êtes sur une lancée !"])
    }
    static var heavyQuips: [String] {
        tArr(["🚀 Heavy usage today!", "🖨️ Token machine goes brrr"], ["🚀 今天用量很高！", "🖨️ Token 机器启动"], ["🚀 今天用量很高！", "🖨️ Token 機器啟動"], ["🚀 今日は使用量が多い！", "🖨️ トークンマシン全開"], ["🚀 오늘 사용량 많네요!", "🖨️ 토큰 머신 풀가동"], ["🚀 Grosse utilisation aujourd'hui !", "🖨️ La machine à tokens tourne à fond"])
    }
    static var massiveQuips: [String] {
        tArr(["🤯 MASSIVE day!", "🔥 Token counter on fire!"], ["🤯 今天用量爆表！", "🔥 Token 计数器燃起来了！"], ["🤯 今天用量爆表！", "🔥 Token 計數器燃起來了！"], ["🤯 爆発的な一日！", "🔥 トークンカウンター炎上中！"], ["🤯 폭발적인 하루!", "🔥 토큰 카운터 불났어요!"], ["🤯 Journée ÉNORME !", "🔥 Le compteur de tokens est en feu !"])
    }
    static var personalityQuips: [String] {
        tArr(
            ["👆 Tap me for more!", "📋 I count so you don't have to", "✨ Every token tells a story", "🤝 Your AI spending buddy", "👋 Hey there~"],
            ["👆 点我查看更多！", "📋 我来帮你计数", "✨ 每个 token 都有故事", "🤝 你的 AI 花费伙伴", "👋 你好呀~"],
            ["👆 點我檢視更多！", "📋 我來幫你計數", "✨ 每個 token 都有故事", "🤝 你的 AI 花費夥伴", "👋 你好呀~"],
            ["👆 タップして詳細表示！", "📋 数えるのは私にお任せ", "✨ どのトークンにも物語がある", "🤝 あなたの AI 支出の相棒", "👋 やあ~"],
            ["👆 더 보려면 탭하세요!", "📋 세는 건 제가 할게요", "✨ 모든 토큰엔 이야기가 있죠", "🤝 당신의 AI 지출 친구", "👋 안녕하세요~"]
        , ["👆 Cliquez pour en voir plus !", "📋 Je compte pour vous éviter de le faire", "✨ Chaque token raconte une histoire", "🤝 Votre compagnon de dépenses IA", "👋 Salut~"])
    }

    static func limitAccessibility(toolName: String, label: String, percent: Int, reset: String?, modeSuffix: String, expires: Bool = false) -> String {
        let base = t("\(toolName) \(label) limit, \(percent)% \(modeSuffix)", "\(toolName) \(label) 限额，\(percent)% \(modeSuffix)", "\(toolName) \(label) 限額，\(percent)% \(modeSuffix)", "\(toolName) \(label) 上限、\(percent)% \(modeSuffix)", "\(toolName) \(label) 한도, \(percent)% \(modeSuffix)", "Limite \(toolName) \(label), \(percent)% \(modeSuffix)")
        guard let reset else { return base }
        if expires {
            return t("\(base), expires in \(reset)", "\(base)，\(reset) 后到期", "\(base)，\(reset) 後到期", "\(base)、\(reset) 後に期限切れ", "\(base), \(reset) 후 만료", "\(base), expire dans \(reset)")
        }
        return t("\(base), resets in \(reset)", "\(base)，\(reset) 后重置", "\(base)，\(reset) 後重置", "\(base)、\(reset) 後にリセット", "\(base), \(reset) 후 초기화", "\(base), réinitialisation dans \(reset)")
    }

    /// One window's line in the explain popover. Adds only what the bar doesn't
    /// already show: pace status + a current-rate projection. Concise on purpose.
    static func limitWindowExplainLine(label: String, used: Int, expected: Int?, over: Bool, runsOutEta: String?, projectedEnd: Int?, remainingMode: Bool) -> String {
        // In remaining mode every percentage flips to "how much is left".
        func projection(_ usedPct: Int) -> Int { remainingMode ? 100 - usedPct : usedPct }
        guard expected != nil else {
            if remainingMode {
                let left = projection(used)
                return t("\(label): \(left)% left", "\(label)：剩余 \(left)%", "\(label)：剩餘 \(left)%", "\(label)：残り \(left)%", "\(label): \(left)% 남음", "\(label) : \(left)% restants")
            }
            return t("\(label): \(used)% used", "\(label)：已用 \(used)%", "\(label)：已用 \(used)%", "\(label)：\(used)% 使用", "\(label): \(used)% 사용", "\(label) : \(used)% utilisés")
        }
        if over {
            if let eta = runsOutEta {
                return t("\(label): ahead of pace, ~\(eta) to limit",
                         "\(label)：偏快，约 \(eta) 后用完",
                         "\(label)：偏快，約 \(eta) 後用完",
                         "\(label)：速い、約 \(eta) で上限",
                         "\(label): 빠름, 약 \(eta) 후 소진", "\(label) : en avance, ~\(eta) avant la limite")
            }
            let pct = projection(projectedEnd ?? 100)
            if remainingMode {
                return t("\(label): ahead of pace, ~\(pct)% left by reset",
                         "\(label)：偏快，预计剩余 \(pct)%",
                         "\(label)：偏快，預計剩餘 \(pct)%",
                         "\(label)：速い、リセットまでに残り約 \(pct)%",
                         "\(label): 빠름, 초기화 전 약 \(pct)% 남음", "\(label) : en avance, ~\(pct)% restants à la réinitialisation")
            }
            return t("\(label): ahead of pace, ~\(pct)% by reset",
                     "\(label)：偏快，预计用到 \(pct)%",
                     "\(label)：偏快，預計用到 \(pct)%",
                     "\(label)：速い、リセットまでに約 \(pct)%",
                     "\(label): 빠름, 초기화 전 약 \(pct)%", "\(label) : en avance, ~\(pct)% à la réinitialisation")
        }
        let pct = projection(projectedEnd ?? used)
        if remainingMode {
            return t("\(label): on track, ~\(pct)% left by reset",
                     "\(label)：节奏正常，预计剩余 \(pct)%",
                     "\(label)：節奏正常，預計剩餘 \(pct)%",
                     "\(label)：順調、リセットまでに残り約 \(pct)%",
                     "\(label): 양호, 초기화 전 약 \(pct)% 남음", "\(label) : dans les temps, ~\(pct)% restants à la réinitialisation")
        }
        return t("\(label): on track, ~\(pct)% by reset",
                 "\(label)：节奏正常，预计用到 \(pct)%",
                 "\(label)：節奏正常，預計用到 \(pct)%",
                 "\(label)：順調、リセットまでに約 \(pct)%",
                 "\(label): 양호, 초기화 전 약 \(pct)%", "\(label) : dans les temps, ~\(pct)% à la réinitialisation")
    }

    /// Explanation shown in the side popover when a provider block is clicked.
    /// Teaches how to read the bars — especially the pace mark.
    static func limitsExplainBody(remaining: Bool) -> String {
        if remaining {
            // Remaining mode fills with leftover quota: ahead = fill falls short.
            return t(
                "The mark is the even-pace point; fill short of it means you're ahead.",
                "竖标为匀速到现在应到的位置，填充不足即为偏快。",
                "豎標為勻速到現在應到的位置，填充不足即為偏快。",
                "目盛りは一定ペースの位置。塗りが届かないと速いペースです。",
                "표시선은 균일 페이스 위치이며, 채움이 못 미치면 빠른 편입니다."
            , "Le repère indique le rythme régulier ; en dessous signifie que vous avez de l'avance.")
        }
        return t(
            "The mark is the even-pace point; fill past it means you're ahead.",
            "竖标为匀速到现在应到的位置，填充超过即为偏快。",
            "豎標為勻速到現在應到的位置，填充超過即為偏快。",
            "目盛りは一定ペースの位置。塗りが超えると速いペースです。",
            "표시선은 균일 페이스 위치이며, 채움이 넘으면 빠른 편입니다."
        , "Le repère indique le rythme régulier ; au-delà signifie que vous avez de l'avance.")
    }

    private static func agentName(_ source: String?) -> String {
        switch source {
        case "claude": return "Claude"
        case "codex": return "Codex"
        case "gemini": return "Gemini"
        case "codebuddy": return "CodeBuddy"
        case "workbuddy": return "WorkBuddy"
        case "workbuddy-ai": return "WorkBuddy AI"
        case "opencode": return "OpenCode"
        case "acode": return "AStudio"
        case "every-code": return "Every Code"
        default: return "AI"
        }
    }

    /// Pet bubble while an AI agent is blocked on the user.
    static func agentWaitingFor(source: String?) -> String {
        let name = agentName(source)
        return t("\(name) is waiting for you 👋", "\(name) 在等你回复 👋", "\(name) 在等你回覆 👋", "\(name) があなたを待っています 👋", "\(name)가 답을 기다려요 👋", "\(name) t'attend 👋")
    }

    static func agentCompleted(source: String) -> String {
        let name = agentName(source)
        return t("\(name) finished a turn ✓", "\(name) 已完成一轮回复 ✓", "\(name) 已完成一輪回覆 ✓", "\(name) の応答が完了 ✓", "\(name) 응답 완료 ✓", "\(name) a terminé son tour ✓")
    }

    /// Pet bubble while an AI agent works: tool kind only.
    static func agentActivity(tool: String?, sessions: Int, source: String? = nil) -> String {
        let label: String
        switch tool {
        case nil:
            label = t("Thinking…", "正在思考…", "正在思考…", "考え中…", "생각 중…", "Réfléchit…")
        case "Bash":
            label = t("Running a command 💻", "正在运行命令 💻", "正在執行指令 💻", "コマンド実行中 💻", "명령 실행 중 💻", "Exécution d'une commande 💻")
        case "Edit", "Write", "MultiEdit", "NotebookEdit":
            label = t("Writing code ✍️", "正在写代码 ✍️", "正在寫程式 ✍️", "コードを書いています ✍️", "코드 작성 중 ✍️", "Écriture de code ✍️")
        case "Read", "Grep", "Glob", "LS":
            label = t("Reading files 📖", "正在阅读文件 📖", "正在閱讀檔案 📖", "ファイルを読んでいます 📖", "파일 읽는 중 📖", "Lecture de fichiers 📖")
        case "WebFetch", "WebSearch":
            label = t("Searching the web 🌐", "正在搜索网络 🌐", "正在搜尋網路 🌐", "ウェブ検索中 🌐", "웹 검색 중 🌐", "Recherche sur le web 🌐")
        case "Task", "Agent":
            label = t("Delegating to a sub-agent 🤝", "正在委派子代理 🤝", "正在委派子代理 🤝", "サブエージェントに委任中 🤝", "하위 에이전트에 위임 중 🤝", "Délégation à un sous-agent 🤝")
        default:
            label = t("Using a tool 🔧", "正在使用工具 🔧", "正在使用工具 🔧", "ツールを使用中 🔧", "도구 사용 중 🔧", "Utilisation d'un outil 🔧")
        }
        let text = "\(agentName(source)) · \(label)"
        return sessions > 1 ? "×\(sessions) · \(text)" : text
    }

    static func randomTokenIncrementMessage(delta: String) -> String {
        let pool = tArr(
            [
                "Gulp! Swallowed +\(delta) tokens! 😋",
                "Claude had a feast of +\(delta)! 🍲",
                "Summoned +\(delta) tokens! ✨",
                "Huff puff... processed +\(delta)! 📝",
                "Brainstorming! Consumed +\(delta) tokens 🧠",
                "Done! Swallowed +\(delta) tokens 🚀"
            ],
            [
                "咕噜，吞掉了 +\(delta) 个 Token！😋",
                "Claude 饱餐了 +\(delta) 个 Token！🍲",
                "刚刚召唤了 +\(delta) 个 Token！✨",
                "呼哧呼哧...搞定了 +\(delta)！📝",
                "脑暴中！消耗了 +\(delta) 🧠",
                "完成！吞噬了 +\(delta) 个 Token 🚀"
            ],
            [
                "咕嚕，吞掉了 +\(delta) 個 Token！😋",
                "Claude 飽餐了 +\(delta) 個 Token！🍲",
                "剛剛召喚了 +\(delta) 個 Token！✨",
                "呼哧呼哧...搞定了 +\(delta)！📝",
                "腦暴中！消耗了 +\(delta) 🧠",
                "完成！吞噬了 +\(delta) 個 Token 🚀"
            ],
            [
                "ゴクッ！+\(delta) トークンを飲み込みました！😋",
                "Claude が +\(delta) トークンを平らげました！🍲",
                "+\(delta) トークンを召喚しました！✨",
                "ふぅふぅ...+\(delta) トークンを処理しました！📝",
                "ブレインストーミング中！+\(delta) トークン消費 🧠",
                "完了！+\(delta) トークンを吸収しました 🚀"
            ],
            [
                "꿀꺽! 토큰 +\(delta)개 삼켰어요! 😋",
                "Claude가 +\(delta)개 토큰을 해치웠어요! 🍲",
                "토큰 +\(delta)개 소환 완료! ✨",
                "영차영차... +\(delta)개 처리했어요! 📝",
                "브레인스토밍 중! 토큰 +\(delta)개 소비 🧠",
                "완료! 토큰 +\(delta)개 삼켰습니다 🚀"
            ]
        , [
                "Gloups ! +\(delta) tokens avalés ! 😋",
                "Claude s'est régalé de +\(delta) ! 🍲",
                "+\(delta) tokens invoqués ! ✨",
                "Ouf... +\(delta) traités ! 📝",
                "Remue-méninges ! +\(delta) tokens consommés 🧠",
                "Fait ! +\(delta) tokens avalés 🚀"
            ])
        return pool.randomElement() ?? "AI Model · +\(delta)"
    }

    // MARK: - Reset Radar

    private static func resetRadarProviderName(_ provider: String) -> String {
        let trimmed = provider.trimmingCharacters(in: .whitespacesAndNewlines)
        switch trimmed.lowercased() {
        case "", "unknown": return "AI"
        case "codex": return "Codex"
        case "claude": return "Claude"
        case "antigravity": return "Antigravity"
        default:
            return trimmed.prefix(1).uppercased() + trimmed.dropFirst()
        }
    }

    static func resetRadarBubble(provider: String, stage: String, kind: String) -> String {
        let name = resetRadarProviderName(provider)
        switch kind {
        case "banked_reset_credit":
            switch stage {
            case "confirmed":
                return t(
                    "\(name) reset credit arrived! Tap to view",
                    "\(name) 赠送的重置券已到账！点我查看",
                    "\(name) 贈送的重置券已到帳！點我查看",
                    "\(name) のリセット特典が届きました！タップで確認",
                    "\(name) 리셋 크레딧이 도착했어요! 눌러서 확인",
                    "Crédit de réinitialisation \(name) reçu ! Cliquez pour voir"
                )
            case "rolling_out":
                return t(
                    "\(name) reset credits may be rolling out, tap to check",
                    "\(name) 可能正在发放重置券，点我查看",
                    "\(name) 可能正在發放重置券，點我查看",
                    "\(name) のリセット特典が順次配布中です。タップで確認",
                    "\(name) 리셋 크레딧이 순차 지급 중일 수 있어요. 눌러서 확인",
                    "Des crédits de réinitialisation \(name) arrivent, cliquez pour voir"
                )
            default:
                return t(
                    "\(name) announced a bonus reset credit, tap to view",
                    "\(name) 宣布赠送重置券，点我查看",
                    "\(name) 宣布贈送重置券，點我查看",
                    "\(name) がリセット特典の付与を発表しました。タップで確認",
                    "\(name) 리셋 크레딧 지급이 예고됐어요. 눌러서 확인",
                    "\(name) a annoncé un crédit de réinitialisation, cliquez pour voir"
                )
            }
        case "limit_boost":
            switch stage {
            case "confirmed":
                return t(
                    "\(name) quota boost is live! Tap to view",
                    "\(name) 额度提升已生效！点我查看",
                    "\(name) 額度提升已生效！點我查看",
                    "\(name) の上限アップが適用されました！タップで確認",
                    "\(name) 한도 상향이 적용됐어요! 눌러서 확인",
                    "La hausse de quota \(name) est active ! Cliquez pour voir"
                )
            case "rolling_out":
                return t(
                    "\(name) quota boost is rolling out, tap to check",
                    "\(name) 额度提升正在推送中，点我查看",
                    "\(name) 額度提升正在推送中，點我查看",
                    "\(name) の上限アップが順次展開中です。タップで確認",
                    "\(name) 한도 상향이 순차 적용 중이에요. 눌러서 확인",
                    "Une hausse de quota \(name) est en cours, cliquez pour voir"
                )
            default:
                return t(
                    "\(name) announced a quota boost, tap to view",
                    "\(name) 宣布提升额度，点我查看",
                    "\(name) 宣布提升額度，點我查看",
                    "\(name) が上限アップを発表しました。タップで確認",
                    "\(name) 한도 상향이 발표됐어요. 눌러서 확인",
                    "\(name) a annoncé une hausse de quota, cliquez pour voir"
                )
            }
        default:
            switch stage {
            case "confirmed":
                return t(
                    "\(name) quota has globally reset! Tap to view",
                    "\(name) 额度已全局重置！点我查看",
                    "\(name) 額度已全域重置！點我查看",
                    "\(name) の上限がグローバルリセットされました！タップで確認",
                    "\(name) 한도가 전역 초기화됐어요! 눌러서 확인",
                    "Réinitialisation globale du quota \(name) ! Cliquez pour voir"
                )
            case "rolling_out":
                return t(
                    "\(name) may be resetting quotas, tap to check",
                    "\(name) 可能正在重置额度，点我查看",
                    "\(name) 可能正在重設額度，點我查看",
                    "\(name) の上限がリセット中のようです。タップで確認",
                    "\(name) 한도가 리셋되는 중일 수 있어요. 눌러서 확인",
                    "\(name) réinitialise peut-être les quotas, cliquez pour voir"
                )
            default:
                return t(
                    "\(name) global reset coming soon, tap to view",
                    "\(name) 即将全局重置，点我查看",
                    "\(name) 即將全域重置，點我查看",
                    "\(name) のグローバルリセットが間もなく始まります。タップで確認",
                    "\(name) 전역 초기화가 곧 시작돼요. 눌러서 확인",
                    "Réinitialisation globale \(name) bientôt, cliquez pour voir"
                )
            }
        }
    }

    static func resetRadarNotificationTitle(provider: String) -> String {
        let name = resetRadarProviderName(provider)
        return t(
            "\(name) Reset Radar",
            "\(name) 重置雷达",
            "\(name) 重置雷達",
            "\(name) リセットレーダー",
            "\(name) 리셋 레이더",
            "Radar de réinitialisation \(name)"
        )
    }

    static func resetRadarNotificationBody(provider: String, stage: String, kind: String) -> String {
        let name = resetRadarProviderName(provider)
        switch kind {
        case "banked_reset_credit":
            switch stage {
            case "confirmed":
                return t(
                    "A bonus \(name) reset credit has arrived in your account.",
                    "你的 \(name) 账号已收到赠送的重置券。",
                    "你的 \(name) 帳號已收到贈送的重置券。",
                    "\(name) アカウントにリセット特典が付与されました。",
                    "\(name) 계정에 증정 리셋 크레딧이 도착했습니다.",
                    "Un crédit de réinitialisation bonus \(name) est arrivé sur votre compte."
                )
            case "rolling_out":
                return t(
                    "\(name) bonus reset credits are rolling out now. Click to view details.",
                    "\(name) 正在推送赠送重置券，点击查看详情。",
                    "\(name) 正在推送贈送重置券，點擊查看詳情。",
                    "\(name) のリセット特典が順次配布されています。クリックして詳細を確認。",
                    "\(name) 리셋 크레딧이 순차 지급 중입니다. 클릭하여 자세히 보기.",
                    "Les crédits de réinitialisation \(name) sont en cours de distribution. Cliquez pour voir les détails."
                )
            default:
                return t(
                    "\(name) just announced a bonus reset credit. Click to view details.",
                    "\(name) 刚刚宣布赠送重置券，点击查看详情。",
                    "\(name) 剛剛宣布贈送重置券，點擊查看詳情。",
                    "\(name) がリセット特典の配布を発表しました。クリックして詳細を確認。",
                    "\(name)에서 리셋 크레딧 지급을 발표했습니다. 클릭하여 자세히 보기.",
                    "\(name) vient d'annoncer un crédit de réinitialisation. Cliquez pour voir les détails."
                )
            }
        case "limit_boost":
            switch stage {
            case "confirmed":
                return t(
                    "Your local \(name) quota boost is now active.",
                    "你的本地 \(name) 额度提升已确认生效。",
                    "你的本機 \(name) 額度提升已確認生效。",
                    "ローカルの \(name) 上限アップが確認されました。",
                    "로컬 \(name) 한도 상향이 확인되었습니다.",
                    "Votre hausse de quota locale \(name) est maintenant active."
                )
            case "rolling_out":
                return t(
                    "A \(name) quota boost is rolling out now. Click to view details.",
                    "\(name) 额度提升正在推送中，点击查看详情。",
                    "\(name) 額度提升正在推送中，點擊查看詳情。",
                    "\(name) の上限アップが順次展開されています。クリックして詳細を確認。",
                    "\(name) 한도 상향이 순차 적용 중입니다. 클릭하여 자세히 보기.",
                    "Une hausse de quota \(name) est en cours de déploiement. Cliquez pour voir les détails."
                )
            default:
                return t(
                    "A \(name) quota boost was just announced. Click to view details.",
                    "\(name) 刚刚宣布额度提升，点击查看详情。",
                    "\(name) 剛剛宣布額度提升，點擊查看詳情。",
                    "\(name) の上限アップが発表されました。クリックして詳細を確認。",
                    "\(name) 한도 상향이 발표되었습니다. 클릭하여 자세히 보기.",
                    "Une hausse de quota \(name) vient d'être annoncée. Cliquez pour voir les détails."
                )
            }
        default:
            switch stage {
            case "confirmed":
                return t(
                    "Your local \(name) quota just recovered from a global reset.",
                    "你的本地 \(name) 额度已在本次全局重置中恢复。",
                    "你的本機 \(name) 額度已在本次全域重置中恢復。",
                    "ローカルの \(name) 上限がグローバルリセットで回復しました。",
                    "로컬 \(name) 한도가 전역 초기화로 복구되었습니다.",
                    "Votre quota local \(name) vient d'être restauré après une réinitialisation globale."
                )
            case "rolling_out":
                return t(
                    "A global \(name) quota reset is rolling out now. Click to view details.",
                    "\(name) 全局额度正在重置中，点击查看详情。",
                    "\(name) 全域額度正在重設中，點擊查看詳情。",
                    "\(name) のグローバル上限をリセット中です。クリックして詳細を確認。",
                    "\(name) 전역 한도가 리셋 중입니다. 클릭하여 자세히 보기.",
                    "Une réinitialisation globale du quota \(name) est en cours. Cliquez pour voir les détails."
                )
            default:
                return t(
                    "A global \(name) quota reset was just announced. Click to view details.",
                    "\(name) 刚刚宣布全局额度重置，点击查看详情。",
                    "\(name) 剛剛宣布全域額度重置，點擊查看詳情。",
                    "\(name) のグローバル上限リセットが発表されました。クリックして詳細を確認。",
                    "\(name) 전역 한도 초기화가 발표되었습니다. 클릭하여 자세히 보기.",
                    "Une réinitialisation globale du quota \(name) vient d'être annoncée. Cliquez pour voir les détails."
                )
            }
        }
    }

    static func resetRadarCelebrationToast(provider: String, kind: String) -> String {
        let name = resetRadarProviderName(provider)
        switch kind {
        case "banked_reset_credit":
            return t(
                "\(name) bonus reset credit arrived",
                "\(name) 赠送重置券已到账",
                "\(name) 贈送重置券已到帳",
                "\(name) のリセット特典が届きました",
                "\(name) 증정 리셋 크레딧 도착",
                "Crédit de réinitialisation \(name) reçu"
            )
        case "limit_boost":
            return t(
                "\(name) quota boost is live",
                "\(name) 额度提升已生效",
                "\(name) 額度提升已生效",
                "\(name) の上限アップが適用されました",
                "\(name) 한도 상향 적용 완료",
                "Hausse de quota \(name) active"
            )
        default:
            return t(
                "\(name) global quota reset confirmed",
                "\(name) 全局额度重置已到账",
                "\(name) 全域額度重置已到帳",
                "\(name) のグローバル上限リセットを確認",
                "\(name) 전역 한도 초기화 확인",
                "Réinitialisation globale \(name) confirmée"
            )
        }
    }
}
