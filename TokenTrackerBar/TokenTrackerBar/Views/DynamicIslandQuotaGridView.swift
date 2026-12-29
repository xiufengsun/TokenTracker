import SwiftUI

/// Lightweight card model for the 2x3 cross-agent concentric ring overview
/// inside the expanded Dynamic Island.
struct IslandQuotaTile: Identifiable, Equatable {
    enum Layout: Equatable {
        /// Concentric dual rings: outer = secondary (e.g. 7d), inner = primary (e.g. 5h).
        case concentric(
            primaryLabel: String,
            primaryUsed: Double,
            secondaryLabel: String,
            secondaryUsed: Double,
            resetLabel: String?
        )
        /// Dual independent pools side-by-side (e.g. Antigravity Gemini & Claude/GPT).
        case dualPool(
            leftLabel: String,
            leftUsed: Double,
            rightLabel: String,
            rightUsed: Double
        )
        /// Single quota ring (e.g. Cursor Plan, Gemini, Copilot).
        case single(label: String, used: Double, resetLabel: String?)
        /// Pure currency balance display (e.g. DeepSeek account balance).
        case balance(amountText: String, currency: String, subtitle: String)
    }

    let id: String
    let title: String
    let iconAssetName: String?
    let layout: Layout
}

/// Builds ordered 2x3 quota ring tiles from `UsageLimitsResponse`, honoring the
/// user's `LimitsSettingsStore` provider visibility and display order.
enum IslandQuotaTileBuilder {
    static func tiles(
        from limits: UsageLimitsResponse,
        settings: LimitsSettingsStore = .shared,
        maxTiles: Int = 6
    ) -> [IslandQuotaTile] {
        var result: [IslandQuotaTile] = []

        for providerID in settings.providerOrder {
            guard result.count < maxTiles else { break }
            guard settings.isVisible(providerID) else { continue }
            if let tile = buildTile(id: providerID, limits: limits) {
                result.append(tile)
            }
        }
        return result
    }

    private static let isoFractionalFormatter: ISO8601DateFormatter = {
        let fmt = ISO8601DateFormatter()
        fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fmt
    }()

    private static let isoStandardFormatter = ISO8601DateFormatter()

    private static func relativeReset(_ iso: String?) -> String? {
        guard let iso, !iso.isEmpty else { return nil }
        let date = Self.isoFractionalFormatter.date(from: iso) ?? Self.isoStandardFormatter.date(from: iso)
        guard let date else { return nil }
        return relativeReset(unixSeconds: Int(date.timeIntervalSince1970))
    }

    private static func relativeReset(unixSeconds: Int?) -> String? {
        guard let unixSeconds else { return nil }
        let delta = max(0, TimeInterval(unixSeconds) - Date().timeIntervalSince1970)
        if delta < 60 { return "<1m" }
        let mins = Int(delta / 60)
        if mins < 60 { return "\(mins)m" }
        let hours = mins / 60
        if hours < 24 { return "\(hours)h" }
        let days = hours / 24
        return "\(days)d"
    }

    private static func buildTile(id: String, limits: UsageLimitsResponse) -> IslandQuotaTile? {
        let icon = LimitsSettingsStore.iconNames[id]
        switch id {
        case "codex" where limits.codex.configured && limits.codex.error == nil:
            let p = limits.codex.primaryWindow
            let s = limits.codex.secondaryWindow
            if let p, let s {
                return IslandQuotaTile(
                    id: id,
                    title: "Codex",
                    iconAssetName: icon,
                    layout: .concentric(
                        primaryLabel: "5h",
                        primaryUsed: Double(p.usedPercent),
                        secondaryLabel: "7d",
                        secondaryUsed: Double(s.usedPercent),
                        resetLabel: relativeReset(unixSeconds: s.resetAt ?? p.resetAt)
                    )
                )
            } else if let w = s ?? p {
                return IslandQuotaTile(
                    id: id,
                    title: "Codex",
                    iconAssetName: icon,
                    layout: .single(
                        label: s != nil ? "7d" : "5h",
                        used: Double(w.usedPercent),
                        resetLabel: relativeReset(unixSeconds: w.resetAt)
                    )
                )
            }
            return nil

        case "claude" where limits.claude.configured && limits.claude.error == nil:
            let p = limits.claude.fiveHour
            let s = limits.claude.sevenDay
            if let p, let s {
                return IslandQuotaTile(
                    id: id,
                    title: "Claude",
                    iconAssetName: icon,
                    layout: .concentric(
                        primaryLabel: "5h",
                        primaryUsed: p.utilization,
                        secondaryLabel: "7d",
                        secondaryUsed: s.utilization,
                        resetLabel: relativeReset(p.resetsAt ?? s.resetsAt)
                    )
                )
            } else if let w = p ?? s {
                return IslandQuotaTile(
                    id: id,
                    title: "Claude",
                    iconAssetName: icon,
                    layout: .single(
                        label: p != nil ? "5h" : "7d",
                        used: w.utilization,
                        resetLabel: relativeReset(w.resetsAt)
                    )
                )
            }
            return nil

        case "antigravity" where limits.antigravity.configured && limits.antigravity.error == nil:
            let gemini = limits.antigravity.tertiaryWindow ?? limits.antigravity.quaternaryWindow
            let claudeGpt = limits.antigravity.primaryWindow ?? limits.antigravity.secondaryWindow
            if let g = gemini, let c = claudeGpt {
                return IslandQuotaTile(
                    id: id,
                    title: "Antigravity",
                    iconAssetName: icon,
                    layout: .dualPool(
                        leftLabel: "Gemini",
                        leftUsed: g.usedPercent,
                        rightLabel: "Claude/GPT",
                        rightUsed: c.usedPercent
                    )
                )
            } else if let w = gemini ?? claudeGpt {
                return IslandQuotaTile(
                    id: id,
                    title: "Antigravity",
                    iconAssetName: icon,
                    layout: .single(label: "Pool", used: w.usedPercent, resetLabel: relativeReset(w.resetAt))
                )
            }
            return nil

        case "kimi":
            guard let kimi = limits.kimi, kimi.configured, kimi.error == nil else { return nil }
            let p = kimi.secondaryWindow
            let s = kimi.primaryWindow
            if let p, let s {
                return IslandQuotaTile(
                    id: id,
                    title: "Kimi",
                    iconAssetName: icon,
                    layout: .concentric(
                        primaryLabel: "5h",
                        primaryUsed: p.usedPercent,
                        secondaryLabel: "7d",
                        secondaryUsed: s.usedPercent,
                        resetLabel: relativeReset(p.resetAt ?? s.resetAt)
                    )
                )
            } else if let w = p ?? s {
                return IslandQuotaTile(
                    id: id,
                    title: "Kimi",
                    iconAssetName: icon,
                    layout: .single(label: p != nil ? "5h" : "7d", used: w.usedPercent, resetLabel: relativeReset(w.resetAt))
                )
            }
            return nil

        case "cursor" where limits.cursor.configured && limits.cursor.error == nil:
            guard let w = limits.cursor.primaryWindow ?? limits.cursor.secondaryWindow else { return nil }
            return IslandQuotaTile(
                id: id,
                title: "Cursor",
                iconAssetName: icon,
                layout: .single(label: Strings.cursorPlanLabel, used: w.usedPercent, resetLabel: relativeReset(w.resetAt))
            )

        case "gemini" where limits.gemini.configured && limits.gemini.error == nil:
            guard let w = limits.gemini.primaryWindow ?? limits.gemini.secondaryWindow else { return nil }
            return IslandQuotaTile(
                id: id,
                title: "Gemini",
                iconAssetName: icon,
                layout: .single(label: "24h", used: w.usedPercent, resetLabel: relativeReset(w.resetAt))
            )

        case "deepseek":
            guard let ds = limits.deepseek, ds.configured, ds.error == nil,
                  let bal = ds.balances?.first else { return nil }
            let amount = String(format: "%.2f", bal.total)
            return IslandQuotaTile(
                id: id,
                title: "DeepSeek",
                iconAssetName: icon,
                layout: .balance(amountText: amount, currency: bal.currency, subtitle: Strings.islandAccountBalance)
            )

        case "copilot":
            guard let copilot = limits.copilot, copilot.configured, copilot.error == nil,
                  let w = copilot.primaryWindow ?? copilot.secondaryWindow else { return nil }
            return IslandQuotaTile(
                id: id,
                title: "Copilot",
                iconAssetName: icon,
                layout: .single(label: "Plan", used: w.usedPercent, resetLabel: relativeReset(w.resetAt))
            )

        case "opencodeGo":
            guard let og = limits.opencodeGo, og.configured, og.error == nil else { return nil }
            if let p = og.primaryWindow, let s = og.secondaryWindow {
                return IslandQuotaTile(
                    id: id,
                    title: "OpenCode",
                    iconAssetName: icon,
                    layout: .concentric(
                        primaryLabel: "5h",
                        primaryUsed: p.usedPercent,
                        secondaryLabel: "7d",
                        secondaryUsed: s.usedPercent,
                        resetLabel: relativeReset(p.resetAt ?? s.resetAt)
                    )
                )
            }
            return nil

        case "devin":
            guard let devin = limits.devin, devin.configured, devin.error == nil,
                  let w = devin.primaryWindow ?? devin.secondaryWindow else { return nil }
            return IslandQuotaTile(
                id: id,
                title: "Devin",
                iconAssetName: icon,
                layout: .single(label: "ACU", used: w.usedPercent, resetLabel: relativeReset(w.resetAt))
            )

        default:
            return nil
        }
    }
}

/// 2x3 Cross-Agent Concentric Ring Grid rendered inside the expanded Dynamic Island.
struct DynamicIslandQuotaGridView: View {
    let limits: UsageLimitsResponse?
    @ObservedObject private var settings = LimitsSettingsStore.shared

    private let columns = [
        GridItem(.flexible(), spacing: 8),
        GridItem(.flexible(), spacing: 8),
        GridItem(.flexible(), spacing: 8),
    ]

    var body: some View {
        if let limits {
            let tiles = IslandQuotaTileBuilder.tiles(from: limits, settings: settings, maxTiles: 6)
            if tiles.isEmpty {
                EmptyView()
            } else {
                LazyVGrid(columns: columns, spacing: 8) {
                    ForEach(tiles) { tile in
                        IslandQuotaTileCard(tile: tile, displayMode: settings.displayMode)
                    }
                }
            }
        }
    }
}

private struct IslandQuotaTileCard: View {
    let tile: IslandQuotaTile
    let displayMode: LimitDisplayMode

    private func displayPercent(used: Double) -> Double {
        let clamped = min(100, max(0, used))
        return displayMode == .remaining ? (100 - clamped) : clamped
    }

    private func ringColor(used: Double) -> Color {
        if used >= 90 { return Color(red: 1.0, green: 0.32, blue: 0.32) }
        if used >= 70 { return Color(red: 1.0, green: 0.72, blue: 0.18) }
        return Color(red: 0.22, green: 0.90, blue: 0.44)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 5) {
                if let asset = tile.iconAssetName {
                    Image(asset)
                        .renderingMode(.original)
                        .resizable()
                        .interpolation(.high)
                        .scaledToFit()
                        .frame(width: 12, height: 12)
                }
                Text(tile.title)
                    .font(.system(size: 10.5, weight: .semibold, design: .rounded))
                    .foregroundStyle(Color.white.opacity(0.92))
                    .lineLimit(1)
                Spacer(minLength: 0)
            }

            tileBody
                .frame(maxWidth: .infinity, minHeight: 62)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(Color.white.opacity(0.075))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(Color.white.opacity(0.10), lineWidth: 0.5)
                )
        )
    }

    @ViewBuilder
    private var tileBody: some View {
        switch tile.layout {
        case let .concentric(pLabel, pUsed, sLabel, sUsed, _):
            let primaryPct = displayPercent(used: pUsed)
            let secondaryPct = displayPercent(used: sUsed)
            let pColor = ringColor(used: pUsed)
            let sColor = ringColor(used: sUsed)
            VStack(spacing: 4) {
                ZStack {
                    // Outer ring: longer window (7d)
                    Circle()
                        .stroke(Color.white.opacity(0.12), lineWidth: 4.5)
                    Circle()
                        .trim(from: 0, to: secondaryPct / 100.0)
                        .stroke(sColor, style: StrokeStyle(lineWidth: 4.5, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                    // Inner ring: shorter window (5h)
                    Circle()
                        .stroke(Color.white.opacity(0.10), lineWidth: 3.5)
                        .padding(6.5)
                    Circle()
                        .trim(from: 0, to: primaryPct / 100.0)
                        .stroke(pColor, style: StrokeStyle(lineWidth: 3.5, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                        .padding(6.5)
                    Text("\(Int(round(primaryPct)))%")
                        .font(.system(size: 11.5, weight: .bold, design: .rounded))
                        .foregroundStyle(Color.white)
                        .monospacedDigit()
                }
                .frame(width: 48, height: 48)

                HStack(spacing: 6) {
                    legendDot(color: pColor, label: pLabel)
                    legendDot(color: sColor, label: sLabel)
                }
            }

        case let .dualPool(leftLabel, leftUsed, rightLabel, rightUsed):
            HStack(spacing: 8) {
                miniRing(label: leftLabel, used: leftUsed)
                miniRing(label: rightLabel, used: rightUsed)
            }

        case let .single(label, used, resetLabel):
            let pct = displayPercent(used: used)
            let color = ringColor(used: used)
            VStack(spacing: 4) {
                ZStack {
                    Circle()
                        .stroke(Color.white.opacity(0.12), lineWidth: 4.5)
                    Circle()
                        .trim(from: 0, to: pct / 100.0)
                        .stroke(color, style: StrokeStyle(lineWidth: 4.5, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                    Text("\(Int(round(pct)))%")
                        .font(.system(size: 12, weight: .bold, design: .rounded))
                        .foregroundStyle(Color.white)
                        .monospacedDigit()
                }
                .frame(width: 48, height: 48)

                Text(resetLabel.map { "\(label) · \($0)" } ?? label)
                    .font(.system(size: 9, weight: .medium, design: .rounded))
                    .foregroundStyle(Color.white.opacity(0.62))
                    .lineLimit(1)
            }

        case let .balance(amountText, currency, subtitle):
            VStack(spacing: 4) {
                Spacer(minLength: 2)
                HStack(alignment: .firstTextBaseline, spacing: 3) {
                    Text(amountText)
                        .font(.system(size: 17, weight: .bold, design: .rounded))
                        .foregroundStyle(Color.white)
                        .monospacedDigit()
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                    Text(currency)
                        .font(.system(size: 9.5, weight: .semibold, design: .rounded))
                        .foregroundStyle(Color.white.opacity(0.65))
                }
                Spacer(minLength: 2)
                Text(subtitle)
                    .font(.system(size: 9, weight: .medium, design: .rounded))
                    .foregroundStyle(Color.white.opacity(0.58))
                    .lineLimit(1)
            }
        }
    }

    private func miniRing(label: String, used: Double) -> some View {
        let pct = displayPercent(used: used)
        let color = ringColor(used: used)
        return VStack(spacing: 4) {
            ZStack {
                Circle()
                    .stroke(Color.white.opacity(0.12), lineWidth: 3.5)
                Circle()
                    .trim(from: 0, to: pct / 100.0)
                    .stroke(color, style: StrokeStyle(lineWidth: 3.5, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                Text("\(Int(round(pct)))%")
                    .font(.system(size: 9.5, weight: .bold, design: .rounded))
                    .foregroundStyle(Color.white)
                    .monospacedDigit()
            }
            .frame(width: 38, height: 38)

            Text(label)
                .font(.system(size: 8.5, weight: .medium, design: .rounded))
                .foregroundStyle(Color.white.opacity(0.62))
                .lineLimit(1)
                .minimumScaleFactor(0.75)
        }
    }

    private func legendDot(color: Color, label: String) -> some View {
        HStack(spacing: 2.5) {
            Circle()
                .fill(color)
                .frame(width: 4.5, height: 4.5)
            Text(label)
                .font(.system(size: 8.5, weight: .medium, design: .rounded))
                .foregroundStyle(Color.white.opacity(0.62))
                .lineLimit(1)
        }
    }
}

/// Compact floating quota capsule displayed directly below the collapsed notch bar
/// when enabled, showing the user's primary configured quota at a glance.
struct DynamicIslandFloatingCapsuleView: View {
    let limits: UsageLimitsResponse?
    let radarEvent: ResetRadarEvent?
    let useLiquidGlass: Bool
    @ObservedObject private var settings = LimitsSettingsStore.shared

    var body: some View {
        if let content = primaryCapsuleSummary {
            HStack(spacing: 6) {
                ZStack {
                    Circle()
                        .stroke(Color.white.opacity(0.18), lineWidth: 2)
                    Circle()
                        .trim(from: 0, to: content.fraction)
                        .stroke(content.color, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                }
                .frame(width: 12, height: 12)

                Text(content.text)
                    .font(.system(size: 10.5, weight: .semibold, design: .rounded))
                    .foregroundStyle(Color.white.opacity(0.92))
                    .monospacedDigit()
                    .lineLimit(1)

                if let radarEvent {
                    Circle()
                        .fill(radarEvent.stage == .confirmed ? Color.green : Color.orange)
                        .frame(width: 5, height: 5)
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 26)
            .background(capsuleBackground)
            .overlay(
                Capsule()
                    .strokeBorder(Color.white.opacity(0.16), lineWidth: 0.5)
            )
            .shadow(color: .black.opacity(0.28), radius: 6, x: 0, y: 2)
        }
    }

    @ViewBuilder
    private var capsuleBackground: some View {
        if useLiquidGlass {
            if #available(macOS 26, *) {
                ZStack {
                    Color.clear
                        .glassEffect(.clear, in: Capsule())
                    Capsule()
                        .fill(Color.black.opacity(0.32))
                }
            } else {
                Capsule().fill(.ultraThinMaterial)
            }
        } else {
            Capsule().fill(Color.black.opacity(0.88))
        }
    }

    private struct CapsuleSummary {
        let fraction: Double
        let color: Color
        let text: String
    }

    private var primaryCapsuleSummary: CapsuleSummary? {
        guard let limits else { return nil }
        guard let firstTile = IslandQuotaTileBuilder.tiles(from: limits, settings: settings, maxTiles: 1).first else {
            return nil
        }

        func formatPct(_ used: Double) -> (pct: Int, fraction: Double, color: Color) {
            let clamped = min(100, max(0, used))
            let shown = settings.displayMode == .remaining ? (100 - clamped) : clamped
            let color: Color = used >= 90 ? .red : (used >= 70 ? .orange : .green)
            return (Int(round(shown)), shown / 100.0, color)
        }

        switch firstTile.layout {
        case let .concentric(pLabel, pUsed, sLabel, sUsed, resetLabel):
            let p = formatPct(pUsed)
            let s = formatPct(sUsed)
            let suffix = resetLabel.map { " · \($0)" } ?? ""
            return CapsuleSummary(
                fraction: p.fraction,
                color: p.color,
                text: "\(firstTile.title) \(pLabel) \(p.pct)% · \(sLabel) \(s.pct)%\(suffix)"
            )
        case let .dualPool(_, leftUsed, _, rightUsed):
            let worstUsed = max(leftUsed, rightUsed)
            let w = formatPct(worstUsed)
            return CapsuleSummary(
                fraction: w.fraction,
                color: w.color,
                text: "\(firstTile.title) \(w.pct)%"
            )
        case let .single(_, used, resetLabel):
            let w = formatPct(used)
            let suffix = resetLabel.map { " · \($0)" } ?? ""
            return CapsuleSummary(
                fraction: w.fraction,
                color: w.color,
                text: "\(firstTile.title) \(w.pct)%\(suffix)"
            )
        case let .balance(amountText, currency, _):
            return CapsuleSummary(
                fraction: 1.0,
                color: .green,
                text: "\(firstTile.title) \(amountText) \(currency)"
            )
        }
    }
}

/// Compact Reset Radar notification banner shown at the top of the expanded
/// Dynamic Island when a public reset announcement or local arrival confirmation
/// is active.
struct DynamicIslandResetRadarBanner: View {
    let event: ResetRadarEvent
    let onDismiss: () -> Void

    private var accentColor: Color {
        switch event.stage {
        case .confirmed: return Color(red: 0.22, green: 0.90, blue: 0.44)
        case .rollingOut: return Color(red: 1.0, green: 0.65, blue: 0.16)
        case .announced: return Color(red: 0.35, green: 0.68, blue: 1.0)
        }
    }

    private var stageLabel: String {
        switch event.stage {
        case .confirmed: return Strings.radarStageConfirmed
        case .rollingOut: return Strings.radarStageRollingOut
        case .announced: return Strings.radarStageAnnounced
        }
    }

    var body: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(accentColor)
                .frame(width: 7, height: 7)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(event.title)
                        .font(.system(size: 11, weight: .semibold, design: .rounded))
                        .foregroundStyle(Color.white)
                        .lineLimit(1)
                    Text(stageLabel)
                        .font(.system(size: 9.5, weight: .semibold, design: .rounded))
                        .foregroundStyle(accentColor)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(accentColor.opacity(0.18)))
                }
                Text(event.summary)
                    .font(.system(size: 10))
                    .foregroundStyle(Color.white.opacity(0.68))
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(Color.white.opacity(0.65))
                    .frame(width: 20, height: 20)
                    .background(Circle().fill(Color.white.opacity(0.10)))
            }
            .buttonStyle(.plain)
            .pointingHandCursor()
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(accentColor.opacity(0.10))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(accentColor.opacity(0.32), lineWidth: 0.7)
                )
        )
    }
}
