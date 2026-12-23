import Foundation

public enum NativeLocalization {
    public static let preferenceKey = "tokentracker-locale"
    public static let systemPreference = "system"
    public static let englishLocale = "en"
    public static let chineseLocale = "zh-CN"
    public static let traditionalChineseLocale = "zh-TW"
    public static let japaneseLocale = "ja"
    public static let koreanLocale = "ko"
    public static let frenchLocale = "fr"

    private static var sharedDefaults: UserDefaults? {
        UserDefaults(suiteName: WidgetSharedConstants.appGroupIdentifier)
    }

    /// Map a BCP-47-ish language tag to one of the supported resolved locales.
    /// Traditional Chinese covers the Hant script and the Taiwan/Hong Kong/Macau
    /// regions; everything else under zh-* (zh, zh-Hans, zh-CN, zh-SG, …) is Simplified.
    /// Unrecognized tags fall back to English.
    private static func classify(_ tag: String) -> String {
        let lower = tag.lowercased()
        if lower.range(of: #"^zh([-_]|$)"#, options: .regularExpression) != nil {
            if lower.range(of: #"^zh[-_](hant|tw|hk|mo)([-_]|$)"#, options: .regularExpression) != nil {
                return traditionalChineseLocale
            }
            return chineseLocale
        }
        if lower.range(of: #"^ja([-_]|$)"#, options: .regularExpression) != nil { return japaneseLocale }
        if lower.range(of: #"^ko([-_]|$)"#, options: .regularExpression) != nil { return koreanLocale }
        if lower.range(of: #"^fr([-_]|$)"#, options: .regularExpression) != nil { return frenchLocale }
        return englishLocale
    }

    public static func normalizePreference(_ value: Any?) -> String {
        guard let raw = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return systemPreference }
        if raw == systemPreference { return systemPreference }
        return classify(raw)
    }

    public static var currentPreference: String {
        if let profile = NativeQAProfile.current {
            return normalizePreference(profile.defaults.string(forKey: preferenceKey))
        }
        // The dashboard writes the main-app preference. Prefer it when present
        // so an old widget App Group value cannot force the menu bar back to a
        // previous language after an update.
        if let local = UserDefaults.standard.string(forKey: preferenceKey) {
            return normalizePreference(local)
        }
        return normalizePreference(sharedDefaults?.string(forKey: preferenceKey))
    }

    public static var currentResolvedLocale: String {
        resolveLocale(preference: currentPreference)
    }

    public static var usesChinese: Bool {
        let resolved = currentResolvedLocale
        return resolved == chineseLocale || resolved == traditionalChineseLocale
    }

    public static func resolveLocale(
        preference: String? = nil,
        preferredLanguages: [String] = Locale.preferredLanguages
    ) -> String {
        let normalized = normalizePreference(preference ?? currentPreference)
        guard normalized == systemPreference else { return normalized }
        // Use only the primary (most preferred) language, not any zh entry in the list.
        // Many English macOS users keep zh-Hans-CN as a secondary preferred language for
        // input methods or fallback menus — scanning the whole array mis-resolves their
        // primary "en" to Chinese. See issue #54.
        let primary = preferredLanguages
            .lazy
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty }
        guard let primary else { return englishLocale }
        return classify(primary)
    }

    public static func storePreference(_ value: Any?) {
        let normalized = normalizePreference(value)
        if let profile = NativeQAProfile.current {
            profile.defaults.set(normalized, forKey: preferenceKey)
            return
        }
        UserDefaults.standard.set(normalized, forKey: preferenceKey)
        sharedDefaults?.set(normalized, forKey: preferenceKey)
    }

    /// Repair an App Group preference left behind by an older build.
    public static func synchronizeSharedPreference() {
        guard NativeQAProfile.current == nil else { return }
        guard let local = UserDefaults.standard.string(forKey: preferenceKey) else { return }
        sharedDefaults?.set(normalizePreference(local), forKey: preferenceKey)
    }
}

/// The two historical IDs identify different usage sources. The `grok`
/// quota, unlike its local token history, covers the whole product pool.
enum GrokBuild {
    static let card = "Grok"
    static let account = "Grok Build"
    static let pool = "Grok Build"

    static func usageSourceName(_ id: String) -> String? {
        switch id.lowercased() {
        case "cursor", "grok": return "Grok"
        default: return nil
        }
    }

    /// The host and widget localize the snapshot's English suffix at display time.
    enum Window: String {
        case plan = "Plan"
        case grokModels = "Grok models"
        case otherModels = "Other models"
        case bot = "Grok Bot"
        case weekly = "Weekly"
        case daily = "Daily"
        case month = "Month"
        case onDemand = "Additional usage"

        func label(locale: String = NativeLocalization.currentResolvedLocale) -> String {
            func t(_ zhCN: String, _ zhTW: String, _ ja: String, _ ko: String, _ fr: String) -> String {
                switch locale {
                case NativeLocalization.chineseLocale: return zhCN
                case NativeLocalization.traditionalChineseLocale: return zhTW
                case NativeLocalization.japaneseLocale: return ja
                case NativeLocalization.koreanLocale: return ko
                case NativeLocalization.frenchLocale: return fr
                default: return rawValue
                }
            }

            switch self {
            case .plan: return t("套餐", "套餐", "プラン", "플랜", "Forfait")
            case .grokModels: return t("Grok 模型", "Grok 模型", "Grok モデル", "Grok 모델", "Modèles Grok")
            case .otherModels: return t("其他模型", "其他模型", "その他のモデル", "기타 모델", "Autres modèles")
            case .bot: return rawValue
            case .weekly: return t("周", "週", "週間", "주간", "Hebdomadaire")
            case .daily: return t("日", "日", "日", "일", "Quotidien")
            case .month: return t("月度", "月度", "月間", "월간", "Mois")
            case .onDemand: return t("额外用量", "額外用量", "追加利用", "추가 사용량", "Utilisation supplémentaire")
            }
        }
    }
}
