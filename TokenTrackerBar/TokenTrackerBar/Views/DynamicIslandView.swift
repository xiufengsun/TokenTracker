import SwiftUI

/// SwiftUI content of the Dynamic Island panel.
///
/// Collapsed: a notch-hugging black bar — today's tokens on the left wing,
/// today's cost on the right wing, the center occluded by the hardware notch.
/// Hover: expands into a spend summary (today / 7d / 30d / total) plus the
/// provider limits. The spend summary follows the local usage queue.
///
/// The panel window is always the expanded size; only this black shape
/// animates. Growing from a top-aligned outer frame (instead of resizing the
/// window mid-animation) keeps the top edge glued to the screen so no
/// wallpaper seam flashes through.
struct DynamicIslandView: View {
    @ObservedObject var viewModel: DashboardViewModel
    @ObservedObject var state: DynamicIslandState
    @ObservedObject private var radarService = ResetRadarService.shared
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    /// Reports the measured wing width (max of both labels + breathing room)
    /// so the controller can shrink the hit-test pill to hug the text.
    let onWingWidthChanged: (CGFloat) -> Void
    /// Reports the rendered island height after layout so the controller can
    /// size the expanded hit-test rect to the actual black shape.
    let onExpandedHeightChanged: (CGFloat) -> Void
    /// Toggles pin-open mode so the island stays expanded until explicitly closed.
    let onTogglePin: () -> Void
    /// Explicitly collapses the island (and clears pin).
    let onCollapseRequested: () -> Void
    /// Flips between 2x3 concentric ring grid and detailed bar list.
    let onToggleLimitsStyle: () -> Void

    /// Horizontal breathing room added around the widest wing label.
    private static let wingPadding: CGFloat = 16

    /// Width / height of the menu-bar icon. Only changes with the icon style,
    /// so per-frame ticks never invalidate this view. `IslandMenuBarIcon`
    /// owns the frame image itself.
    @State private var menuBarIconAspect: CGFloat = 1
    @State private var wingMetrics = WingSelection.default
    @State private var compactModeEnabled = false
    @State private var materialStyle = DynamicIslandMaterialStyle.liquidGlass
    @State private var glassDegree = DynamicIslandGlassCurve.defaultGlassDegree
    @State private var floatingCapsuleEnabled = true
    @State private var localUsage: IslandUsageSnapshot?
    @State private var localUsageReadFailed = false

    private var usesLiquidGlass: Bool {
        materialStyle == .liquidGlass && !reduceTransparency
    }

    var body: some View {
        // Referenced so currency/locale changes force a re-render.
        let _ = state.settingsTick
        ZStack(alignment: .top) {
            VStack(spacing: 6) {
                island
                if !state.isExpanded && floatingCapsuleEnabled && state.visibilityProgress > 0.95 {
                    DynamicIslandFloatingCapsuleView(
                        limits: viewModel.usageLimits,
                        radarEvent: radarService.primaryActiveEvent,
                        useLiquidGlass: usesLiquidGlass
                    )
                    .transition(.opacity.combined(with: .scale(scale: 0.94, anchor: .top)))
                }
            }
        }
        // Fixed root frame matching the (always-expanded) panel exactly — a
        // fluid root on a borderless panel triggers NSWindow constraint
        // updates that crash (same trap DesktopPetHost avoids).
        .frame(width: state.panelSize.width, height: state.panelSize.height, alignment: .top)
        // The panel covers the menu-bar / notch safe area; never let SwiftUI
        // inset the black fill or a top seam appears.
        .ignoresSafeArea()
        // The island is always a dark surface — force dark styling for the
        // embedded summary cards and limit bars regardless of system theme.
        .environment(\.colorScheme, .dark)
        .preferredColorScheme(.dark)
        .onReceive(NotificationCenter.default.publisher(for: .menuBarIconFrameUpdated)) { note in
            guard let image = note.object as? NSImage else { return }
            let aspect = Self.aspect(of: image)
            if abs(aspect - menuBarIconAspect) > 0.01 { menuBarIconAspect = aspect }
        }
        .onAppear {
            if let icon = StatusBarController.currentMenuBarIcon {
                self.menuBarIconAspect = Self.aspect(of: icon)
            }
            refreshPreferences()
        }
        .onChange(of: state.settingsTick) { _ in
            refreshPreferences()
        }
        .task(id: state.isPanelVisible ? state.localUsageRevision : nil) {
            guard state.isPanelVisible else { return }
            if localUsage?.today.to != DateHelpers.todayString() { localUsage = nil }
            do {
                let snapshot = try await APIClient.shared.fetchLocalIslandUsage()
                try Task.checkCancellation()
                localUsage = snapshot
                localUsageReadFailed = false
            } catch {
                if !Task.isCancelled { localUsageReadFailed = true }
            }
        }
    }

    private func refreshPreferences() {
        wingMetrics = resolveWingMetrics()
        compactModeEnabled = DynamicIslandCompactPolicy.isEnabled()
        materialStyle = DynamicIslandPreferences.materialStyle()
        glassDegree = DynamicIslandPreferences.glassDegree()
        floatingCapsuleEnabled = DynamicIslandPreferences.floatingCapsuleEnabled()
    }

    private var island: some View {
        let geo = state.geometry
        let expanded = state.isExpanded
        let islandWidth = expanded
            ? max(DynamicIslandGeometry.expandedWidth, geo.collapsedWidth)
            : geo.collapsedWidth
        let shoulderRadius = expanded ? CGFloat(8) : min(6, geo.collapsedHeight / 4)
        let renderedWidth = islandWidth + shoulderRadius * 2
        let revealWidth = DynamicIslandVisibilityPolicy.revealWidth(
            progress: state.visibilityProgress,
            fullWidth: renderedWidth,
            centerGapWidth: geo.centerGapWidth,
            hasNotch: geo.hasNotch,
            isDismissing: state.isVisibilityDismissing
        )
        let shape = IslandRoundedRectangle(
            topShoulderRadius: shoulderRadius,
            bottomRadius: expanded ? 24 : min(12, geo.collapsedHeight / 2.5)
        )

        return VStack(spacing: 0) {
            if !expanded {
                collapsedRow
                    .transition(.opacity)
            } else {
                expandedHeaderRow
                    .transition(.opacity)
                expandedContent
                    .transition(.opacity)
            }
        }
        // Width is always explicit. Height: nil when expanded lets the VStack
        // size naturally to its content; explicit when collapsed.
        .frame(width: islandWidth, height: expanded ? nil : geo.collapsedHeight, alignment: .top)
        // The native notch shoulder flares outward at the screen edge, then
        // curves inward to the content body. Keep that flare outside the
        // content width so it never squeezes either metric wing.
        .padding(.horizontal, shoulderRadius)
        .fixedSize(horizontal: false, vertical: expanded)
        .clipShape(shape)
        .background(
            islandShellBackground(shape: shape, expanded: expanded)
        )
        .overlay(
            Group {
                if expanded {
                    shape
                        .stroke(
                            LinearGradient(
                                colors: [
                                    Color.white.opacity(usesLiquidGlass ? 0.24 : 0.18),
                                    Color.white.opacity(0.06),
                                    Color.white.opacity(usesLiquidGlass ? 0.14 : 0.08)
                                ],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            ),
                            lineWidth: 0.6
                        )
                }
            }
        )
        // Report the rendered island height back to the controller for
        // hit-test sizing. This runs AFTER layout so it reads the actual
        // natural content height — no chicken-and-egg.
        .background(
            GeometryReader { proxy in
                Color.clear.preference(key: IslandRenderedHeightKey.self, value: proxy.size.height)
            }
        )
        .onPreferenceChange(IslandRenderedHeightKey.self) { h in
            onExpandedHeightChanged(h)
        }
        // Reveal from the center without scaling the contents.
        .mask(alignment: .center) {
            Rectangle()
                .frame(width: revealWidth)
        }
        // Top-align inside the always-expanded panel so height/width springs
        // grow downward / outward instead of from the view's center (which
        // would pull the top edge away from the screen and flash wallpaper).
        .frame(maxWidth: .infinity, alignment: .top)
    }

    /// Expanded shell backdrop: top pure-black apron melting via quintic
    /// smoothstep into native macOS 26 Liquid Glass (or translucent material
    /// on macOS 12–25), falling back cleanly to solid black when Classic Solid
    /// or Reduce Transparency is active.
    @ViewBuilder
    private func islandShellBackground(shape: IslandRoundedRectangle, expanded: Bool) -> some View {
        if expanded && usesLiquidGlass {
            let gradientStops = DynamicIslandGlassCurve.blackGradientStops(glassDegree: glassDegree)
                .map { Gradient.Stop(color: Color.black.opacity(Double($0.alpha)), location: $0.location) }
            ZStack {
                if #available(macOS 26, *) {
                    Color.clear
                        .glassEffect(.clear, in: shape)
                } else {
                    shape.fill(.ultraThinMaterial)
                }
                shape.fill(Color.black.opacity(0.24))
                shape.fill(
                    LinearGradient(
                        gradient: Gradient(stops: gradientStops),
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
            }
            .shadow(color: .black.opacity(0.28), radius: 14, x: 0, y: 6)
        } else {
            shape.fill(Color.black)
                .shadow(color: .black.opacity(expanded ? 0.25 : 0), radius: expanded ? 10 : 0, x: 0, y: expanded ? 5 : 0)
                .shadow(color: .black.opacity(expanded ? 0.15 : 0), radius: expanded ? 3 : 0, x: 0, y: expanded ? 1 : 0)
        }
    }

    // MARK: - Collapsed wings

    /// Tokens left, cost right; the center gap sits behind the hardware notch
    /// (or is plain filler on the simulated island). Also kept as the header
    /// row while expanded so the numbers never jump around.
    private var collapsedRow: some View {
        let geo = state.geometry
        let metrics = wingMetrics
        return HStack(spacing: 0) {
            Group {
                if compactModeEnabled {
                    compactRingWingView()
                } else {
                    buildWingView(for: metrics.left)
                }
            }
            .frame(width: geo.wingWidth)
            Spacer()
                .frame(width: geo.centerGapWidth)
            buildWingView(for: metrics.right, suppressValue: compactModeEnabled)
                .frame(width: geo.wingWidth)
        }
        .frame(height: geo.collapsedHeight)
        // Invisible natural-size copies of both wings: their measured max
        // drives the shared wing width, keeping the island tight + symmetric.
        .background(
            HStack(spacing: 0) {
                if compactModeEnabled {
                    measured(compactRingWingView())
                } else {
                    measured(buildWingView(for: metrics.left, liveIcon: false))
                }
                measured(buildWingView(for: metrics.right, suppressValue: compactModeEnabled, liveIcon: false))
            }
            .hidden()
        )
        .onPreferenceChange(WingNaturalWidthKey.self) { natural in
            onWingWidthChanged(ceil(natural) + Self.wingPadding)
        }
    }

    /// The two collapsed-wing metrics: the user's two menu-bar slots, kept
    /// positional so an explicit "none" slot leaves that wing empty. Hidden
    /// providers are filtered exactly like the menu bar. Reads preferences
    /// once per render.
    private func resolveWingMetrics() -> WingSelection {
        let hidden = LimitsSettingsStore.shared.hiddenProviders
        let ids = MenuBarDisplayPreferences.read()
        func metric(at index: Int, fallback: MenuBarDisplayMetric) -> MenuBarDisplayMetric? {
            guard ids.indices.contains(index) else { return fallback }
            let id = ids[index]
            // Explicit "show nothing" slot (issue #379).
            if id == MenuBarDisplayPreferences.noneID { return nil }
            guard let parsed = MenuBarDisplayMetric(rawValue: id) else { return fallback }
            if let provider = parsed.providerKey, hidden.contains(provider) { return nil }
            return parsed
        }
        return WingSelection(
            left: metric(at: 0, fallback: .todayTokens),
            right: metric(at: 1, fallback: .todayCost)
        )
    }

    private static func aspect(of image: NSImage) -> CGFloat {
        guard image.size.width > 0, image.size.height > 0 else { return 1 }
        return image.size.width / image.size.height
    }

    /// `liveIcon: false` is for the hidden measurement copies: they only need
    /// the icon's footprint, not its animation frames.
    @ViewBuilder
    private func buildWingView(
        for metric: MenuBarDisplayMetric?,
        suppressValue: Bool = false,
        liveIcon: Bool = true
    ) -> some View {
        if let metric {
            buildMetricWingView(for: metric, suppressValue: suppressValue, liveIcon: liveIcon)
        } else {
            // Explicit "none" slot: contribute nothing to the wing (the
            // shared minWingWidth floor keeps the island shape balanced).
            Color.clear.frame(width: 0, height: 0)
        }
    }

    private func buildMetricWingView(
        for metric: MenuBarDisplayMetric,
        suppressValue: Bool = false,
        liveIcon: Bool = true
    ) -> some View {
        let content = wingContent(for: metric)
        return HStack(spacing: 4) {
            if let providerKey = metric.providerKey,
               let iconName = LimitsSettingsStore.iconNames[providerKey] {
                Image(iconName)
                    .renderingMode(.original)
                    .resizable()
                    .interpolation(.high)
                    .scaledToFit()
                    .frame(width: 10.5, height: 10.5)
            } else if metric == .todayTokens, StatusBarController.currentMenuBarIcon != nil {
                Group {
                    if liveIcon {
                        IslandMenuBarIcon(isLive: state.isPanelVisible)
                    } else {
                        Color.clear
                    }
                }
                .frame(width: 15.5 * menuBarIconAspect, height: 15.5)
            } else if let icon = content.icon {
                Image(systemName: icon)
                    .font(.system(size: 9, weight: .bold))
                    .foregroundStyle(Color.white.opacity(0.92))
            }

            if let label = content.label {
                Text(label)
                    .font(.system(size: 10, weight: .bold, design: .rounded))
                    .foregroundStyle(Color.white.opacity(0.55))
            }

            if !content.value.isEmpty && !(metric == .todayTokens && suppressValue) {
                wingLabel(content.value)
            }
        }
    }

    private var ringMetric: MenuBarDisplayMetric? {
        DynamicIslandCompactPolicy.resolveRingMetric(
            primarySlot: wingMetrics.left,
            secondarySlot: wingMetrics.right,
            limits: viewModel.usageLimits,
            hiddenProviders: LimitsSettingsStore.shared.hiddenProviders
        )
    }

    private var ringValues: (trim: Double, color: Double)? {
        guard let ringMetric else { return nil }
        return DynamicIslandCompactPolicy.ringValues(
            pct: viewModel.usageLimits?.utilizationPercent(for: ringMetric),
            displayMode: LimitsSettingsStore.shared.displayMode
        )
    }

    private func compactRingWingView() -> some View {
        let metric = ringMetric
        let values = ringValues
        let icon = metric.flatMap(\.providerKey).flatMap { LimitsSettingsStore.iconNames[$0] }
        let fallbackIcon = NSApp.applicationIconImage ?? NSImage(named: NSImage.applicationIconName) ?? NSImage()
        let tier = DynamicIslandCompactPolicy.quotaColor(colorValue: values?.color ?? 0)
        let color: Color = switch tier {
        case .green: .green
        case .yellow: .yellow
        case .red: .red
        }

        return ZStack {
            Circle()
                .stroke(Color.white.opacity(0.15), lineWidth: 2.5)
            if let values {
                Circle()
                    .trim(from: 0, to: values.trim)
                    .stroke(color, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                    .animation(.easeInOut(duration: 0.35), value: values.trim)
            }
            if let icon {
                Image(icon)
                    .renderingMode(.original)
                    .resizable()
                    .interpolation(.high)
                    .scaledToFit()
                    .frame(width: 9, height: 9)
            } else {
                Image(nsImage: fallbackIcon)
                    .resizable()
                    .interpolation(.high)
                    .scaledToFit()
                    .frame(width: 9, height: 9)
            }
        }
        .frame(width: 18, height: 18)
        .id(metric?.rawValue ?? "empty")
    }

    private func wingContent(for metric: MenuBarDisplayMetric) -> (icon: String?, label: String?, value: String) {
        switch metric {
        case .todayTokens:
            let val = localUsage.map { TokenFormatter.formatCompact($0.today.totals.totalTokens) } ?? "—"
            return ("bolt.fill", nil, val)
        case .todayCost:
            let val = localUsage.map { TokenFormatter.formatCostFromString($0.today.totals.totalCostUsd) } ?? "—"
            return (nil, nil, val)
        case .last7dTokens:
            let val = localUsage.map { TokenFormatter.formatCompact($0.today.rolling.last7d.totals.billableTotalTokens) } ?? "—"
            return ("clock.fill", "7d", val)
        case .totalTokens:
            let val = localUsage.map { TokenFormatter.formatCompact($0.total.totalTokens) } ?? "—"
            return ("chart.bar.fill", "Tot", val)
        case .totalCost:
            let val = localUsage.map { TokenFormatter.formatCostFromString($0.total.totalCostUsd) } ?? "—"
            return (nil, "All", val)
        case .claude5h, .codex5h, .codexSpark5h, .kimi5h, .antigravityClaude5h, .antigravityGemini5h:
            return (nil, "5h", limitPercentText(for: metric) ?? "--")
        case .claude7d, .codex7d, .codexSpark7d, .antigravityClaudeWeekly, .antigravityGeminiWeekly:
            return (nil, "7d", limitPercentText(for: metric) ?? "--")
        case .cursorPlan:
            return (nil, "Plan", limitPercentText(for: metric) ?? "--")
        case .cursorAuto:
            return (nil, "Auto", limitPercentText(for: metric) ?? "--")
        case .cursorAPI:
            return (nil, "API", limitPercentText(for: metric) ?? "--")
        case .geminiPro:
            return (nil, "Pro", limitPercentText(for: metric) ?? "--")
        case .geminiFlash:
            return (nil, "Flash", limitPercentText(for: metric) ?? "--")
        case .geminiLite:
            return (nil, "Lite", limitPercentText(for: metric) ?? "--")
        default:
            return (nil, metric.menuLabel, limitPercentText(for: metric) ?? "--")
        }
    }

    /// Limit percent for a wing, sharing the menu bar's guards (configured,
    /// no error) and its display-mode/rounding rules so both surfaces agree.
    private func limitPercentText(for metric: MenuBarDisplayMetric) -> String? {
        guard let pct = viewModel.usageLimits?.utilizationPercent(for: metric) else { return nil }
        return LimitsSettingsStore.formatPercentText(pct)
    }

    private func measured<Content: View>(_ content: Content) -> some View {
        content
            .fixedSize()
            .background(GeometryReader { proxy in
                Color.clear.preference(key: WingNaturalWidthKey.self, value: proxy.size.width)
            })
    }

    private func wingLabel(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 11, weight: .bold, design: .rounded))
            .foregroundStyle(Color.white.opacity(0.95))
            .lineLimit(1)
            .minimumScaleFactor(0.8)
    }

    @StateObject private var starStore = GitHubStarStore.shared
    @State private var hoveringBrand = false
    @State private var hoveringStar = false
    @State private var hoveringStyleToggle = false
    @State private var hoveringPin = false
    @State private var hoveringCollapse = false
    @State private var hoveringGear = false

    /// Shared height for the header's glass controls so they read as one family.
    private static let headerControlHeight: CGFloat = 24

    private var expandedHeaderRow: some View {
        let geo = state.geometry
        let appIcon = NSApp.applicationIconImage ?? NSImage(named: NSImage.applicationIconName) ?? NSImage()
        return HStack(spacing: 0) {
            Button(action: {
                if let url = URL(string: "https://www.tokentracker.cc") {
                    NSWorkspace.shared.open(url)
                }
            }) {
                HStack(spacing: 6) {
                    Image(nsImage: appIcon)
                        .resizable()
                        .interpolation(.high)
                        .scaledToFit()
                        .frame(width: 18, height: 18)
                        .cornerRadius(4)
                        .shadow(color: .black.opacity(0.35), radius: 1.5, x: 0, y: 1)

                    Text("TokenTracker")
                        .font(.system(size: 12.5, weight: .regular, design: .rounded))
                        .foregroundStyle(Color.white.opacity(hoveringBrand ? 1.0 : 0.85))
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .pointingHandCursor()
            .onHover { hovering in
                withAnimation(.easeOut(duration: 0.12)) { hoveringBrand = hovering }
            }
            .accessibilityLabel(Strings.openTokenTrackerWebsite)
            .help(Strings.openTokenTrackerWebsite)

            Text(localUsageReadFailed ? Strings.localUsageUnavailable : Strings.localUsage)
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(.leading, 8)

            Spacer()

            HStack(spacing: 6) {
                Button(action: {
                    if let url = URL(string: "https://github.com/xiufengsun/TokenTracker") {
                        NSWorkspace.shared.open(url)
                    }
                }) {
                    HStack(spacing: 4) {
                        GithubLogoView(size: 11)
                            .opacity(hoveringStar ? 1.0 : 0.9)

                        Text(Strings.starButton)
                            .font(.system(size: 10.5, weight: .medium, design: .rounded))
                            .foregroundStyle(Color.white.opacity(hoveringStar ? 1.0 : 0.90))

                        if let stars = starStore.starCount {
                            Text(String(stars))
                                .font(.system(size: 9.5, weight: .regular, design: .rounded))
                                .foregroundStyle(Color.white.opacity(hoveringStar ? 0.75 : 0.55))
                        }
                    }
                    .padding(.horizontal, 8)
                    .frame(height: Self.headerControlHeight)
                    .background(
                        Capsule()
                            .fill(Color.white.opacity(hoveringStar ? 0.16 : 0.09))
                            .overlay(Capsule().strokeBorder(Color.white.opacity(hoveringStar ? 0.28 : 0.15), lineWidth: 0.5))
                    )
                }
                .buttonStyle(.plain)
                .pointingHandCursor()
                .onHover { hovering in
                    withAnimation(.easeOut(duration: 0.12)) { hoveringStar = hovering }
                }
                .accessibilityLabel(Strings.menuStarOnGitHub)
                .help(Strings.menuStarOnGitHub)

                // Toggle between 2x3 Concentric Ring Grid and Detailed Bars
                islandHeaderCircleButton(
                    systemName: state.limitsStyle == .ringGrid ? "list.bullet" : "square.grid.2x2",
                    active: false,
                    hovering: hoveringStyleToggle,
                    helpText: state.limitsStyle == .ringGrid ? Strings.islandSwitchToBars : Strings.islandSwitchToRingGrid,
                    action: onToggleLimitsStyle,
                    onHover: { hoveringStyleToggle = $0 }
                )

                // Pin open toggle
                islandHeaderCircleButton(
                    systemName: state.isPinned ? "pin.fill" : "pin",
                    active: state.isPinned,
                    hovering: hoveringPin,
                    helpText: state.isPinned ? Strings.islandUnpin : Strings.islandPin,
                    action: onTogglePin,
                    onHover: { hoveringPin = $0 }
                )

                // Explicit collapse button
                islandHeaderCircleButton(
                    systemName: "chevron.up",
                    active: false,
                    hovering: hoveringCollapse,
                    helpText: Strings.islandCollapse,
                    action: onCollapseRequested,
                    onHover: { hoveringCollapse = $0 }
                )

                // Settings gear
                islandHeaderCircleButton(
                    systemName: "gearshape.fill",
                    active: false,
                    hovering: hoveringGear,
                    helpText: Strings.menuSettings,
                    action: { StatusBarController.showContextMenuFromIslandGear() },
                    onHover: { hoveringGear = $0 }
                )
            }
        }
        .padding(.horizontal, 14)
        .frame(height: geo.collapsedHeight)
    }

    private func islandHeaderCircleButton(
        systemName: String,
        active: Bool,
        hovering: Bool,
        helpText: String,
        action: @escaping () -> Void,
        onHover: @escaping (Bool) -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(
                    active
                        ? Color.black
                        : Color.white.opacity(hovering ? 0.98 : 0.72)
                )
                .frame(width: Self.headerControlHeight, height: Self.headerControlHeight)
                .background(
                    Circle()
                        .fill(
                            active
                                ? Color.white.opacity(0.92)
                                : Color.white.opacity(hovering ? 0.18 : 0.09)
                        )
                        .overlay(
                            Circle().strokeBorder(
                                Color.white.opacity(active ? 0.5 : (hovering ? 0.28 : 0.15)),
                                lineWidth: 0.5
                            )
                        )
                )
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .pointingHandCursor()
        .onHover { h in
            withAnimation(.easeOut(duration: 0.12)) { onHover(h) }
        }
        .accessibilityLabel(helpText)
        .help(helpText)
    }

    // MARK: - Expanded detail

    /// Cap for the limits list: island chrome (header + summary cards +
    /// divider + footer + paddings) stays under ~240pt, so this keeps the
    /// whole island within `maxExpandedHeight` and the panel's bounds.
    private var expandedContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let radarEvent = radarService.primaryActiveEvent {
                DynamicIslandResetRadarBanner(event: radarEvent) {
                    radarService.dismiss(eventID: radarEvent.id)
                }
            }

            if let localUsage {
                let rolling = localUsage.today.rolling
                SummaryCardsView(
                    todayTokens: localUsage.today.totals.totalTokens,
                    todayCost: TokenFormatter.formatCostFromString(localUsage.today.totals.totalCostUsd),
                    last7dTokens: rolling.last7d.totals.billableTotalTokens,
                    last7dActiveDays: rolling.last7d.activeDays,
                    last30dTokens: rolling.last30d.totals.billableTotalTokens,
                    last30dAvgPerDay: rolling.last30d.avgPerActiveDay ?? 0,
                    totalTokens: localUsage.total.totalTokens,
                    totalCost: TokenFormatter.formatCostFromString(localUsage.total.totalCostUsd)
                )
            } else {
                Text(localUsageReadFailed ? "—" : Strings.loadingData)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            // Self-sizing up to the cap (outer `.fixedSize` makes the scroll
            // view hug its content), scrollable beyond it — many configured
            // providers must not push the island past the panel's bottom.
            ScrollView(.vertical, showsIndicators: false) {
                if state.limitsStyle == .ringGrid {
                    DynamicIslandQuotaGridView(limits: viewModel.usageLimits)
                } else {
                    UsageLimitsView(limits: viewModel.usageLimits, subscriptions: viewModel.subscriptions)
                }
            }
            .frame(maxHeight: DynamicIslandLayoutPolicy.limitsHeight(panelHeight: state.panelSize.height))

            Divider()
                .opacity(0.4)
                .padding(.vertical, 2)

            FooterView(horizontalPadding: 4, verticalPadding: 2)
        }
        .padding(.horizontal, 14)
        .padding(.top, 10)
        .padding(.bottom, 10)
    }
}

private struct WingSelection: Equatable {
    let left: MenuBarDisplayMetric?
    let right: MenuBarDisplayMetric?

    static let `default` = WingSelection(left: .todayTokens, right: .todayCost)
}

/// The animated menu-bar icon inside a wing. Frames arrive up to 24/s; as a
/// SwiftUI `Image` each one re-ran layout for the whole island tree. This
/// leaf swaps a CALayer mask instead, so a tick never reaches SwiftUI.
private struct IslandMenuBarIcon: NSViewRepresentable {
    /// False while the panel is hidden: ticks are dropped instead of
    /// updating an off-screen layer.
    let isLive: Bool

    func makeNSView(context: Context) -> IslandMenuBarIconView {
        let view = IslandMenuBarIconView()
        view.isLive = isLive
        return view
    }

    func updateNSView(_ view: IslandMenuBarIconView, context: Context) {
        view.isLive = isLive
    }
}

/// Template-style rendering on Core Animation: a white fill masked by the
/// frame's alpha. Each frame is rasterized once per size and cached, so the
/// animator's drawing-handler images are not re-filled on every tick.
private final class IslandMenuBarIconView: NSView {
    var isLive = false {
        didSet {
            guard isLive, !oldValue, let icon = StatusBarController.currentMenuBarIcon else { return }
            show(icon)
        }
    }

    private let maskLayer = CALayer()
    private var observer: NSObjectProtocol?
    private var current: NSImage?
    /// Weak keys: frames of a style that is switched away are released.
    private var rasterCache = NSMapTable<NSImage, CGImage>(keyOptions: .weakMemory, valueOptions: .strongMemory)
    private var rasterPixelSize: CGSize = .zero

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.white.withAlphaComponent(0.95).cgColor
        maskLayer.contentsGravity = .resizeAspect
        layer?.mask = maskLayer
        observer = NotificationCenter.default.addObserver(
            forName: .menuBarIconFrameUpdated,
            object: nil,
            queue: .main
        ) { [weak self] note in
            guard let image = note.object as? NSImage else { return }
            MainActor.assumeIsolated {
                guard let self, self.isLive else { return }
                self.show(image)
            }
        }
        current = StatusBarController.currentMenuBarIcon
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    deinit {
        if let observer { NotificationCenter.default.removeObserver(observer) }
    }

    /// SwiftUI sizes the view via `setFrameSize` without a layout pass, so
    /// the mask frame follows here rather than in `layout()`.
    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        if let current { show(current) }
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        if let current { show(current) }
    }

    /// Display only: clicks and hover belong to the island around it.
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    private func show(_ image: NSImage) {
        current = image
        let scale = window?.backingScaleFactor ?? 2
        let pixelSize = CGSize(width: ceil(bounds.width * scale), height: ceil(bounds.height * scale))
        guard pixelSize.width > 0, pixelSize.height > 0 else { return }
        if pixelSize != rasterPixelSize {
            rasterCache.removeAllObjects()
            rasterPixelSize = pixelSize
        }
        let raster: CGImage
        if let cached = rasterCache.object(forKey: image) {
            raster = cached
        } else {
            guard let rendered = Self.rasterize(image, pixelSize: pixelSize) else { return }
            rasterCache.setObject(rendered, forKey: image)
            raster = rendered
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        maskLayer.frame = bounds
        maskLayer.contentsScale = scale
        maskLayer.contents = raster
        CATransaction.commit()
    }

    /// Aspect-fits the image into `pixelSize`; only the alpha channel matters.
    private static func rasterize(_ image: NSImage, pixelSize: CGSize) -> CGImage? {
        guard image.size.width > 0, image.size.height > 0,
              let ctx = CGContext(
                  data: nil,
                  width: Int(pixelSize.width),
                  height: Int(pixelSize.height),
                  bitsPerComponent: 8,
                  bytesPerRow: 0,
                  space: CGColorSpaceCreateDeviceRGB(),
                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
              )
        else { return nil }
        let fit = min(pixelSize.width / image.size.width, pixelSize.height / image.size.height)
        let drawn = CGSize(width: image.size.width * fit, height: image.size.height * fit)
        let rect = CGRect(
            x: (pixelSize.width - drawn.width) / 2,
            y: (pixelSize.height - drawn.height) / 2,
            width: drawn.width,
            height: drawn.height
        )
        ctx.interpolationQuality = .high
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
        image.draw(in: rect, from: .zero, operation: .sourceOver, fraction: 1)
        NSGraphicsContext.restoreGraphicsState()
        return ctx.makeImage()
    }
}

/// Rendered height of the island shape, reported after layout for hit-testing.
private struct IslandRenderedHeightKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

/// Widest natural wing-label width; both wings adopt the max so the island
/// stays symmetric around the notch center.
private struct WingNaturalWidthKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

/// Notch-like silhouette with inverse upper shoulders and rounded lower
/// corners. At the screen edge the black shape is wider, then curves inward
/// to the content body — matching the concave transition of a native notch.
struct IslandRoundedRectangle: Shape {
    var topShoulderRadius: CGFloat
    var bottomRadius: CGFloat

    var animatableData: AnimatablePair<CGFloat, CGFloat> {
        get { AnimatablePair(topShoulderRadius, bottomRadius) }
        set {
            topShoulderRadius = newValue.first
            bottomRadius = newValue.second
        }
    }

    func path(in rect: CGRect) -> Path {
        let shoulder = min(max(0, topShoulderRadius), min(rect.width / 4, rect.height / 2))
        let bodyLeft = rect.minX + shoulder
        let bodyRight = rect.maxX - shoulder
        let bodyWidth = max(0, bodyRight - bodyLeft)
        let bottom = min(max(0, bottomRadius), min(bodyWidth, rect.height) / 2)
        var path = Path()
        path.move(to: CGPoint(x: rect.minX, y: rect.minY))
        path.addLine(to: CGPoint(x: rect.maxX, y: rect.minY))
        path.addCurve(
            to: CGPoint(x: bodyRight, y: rect.minY + shoulder),
            control1: CGPoint(x: rect.maxX - shoulder * 0.55, y: rect.minY),
            control2: CGPoint(x: bodyRight, y: rect.minY + shoulder * 0.45)
        )
        path.addLine(to: CGPoint(x: bodyRight, y: rect.maxY - bottom))
        path.addQuadCurve(
            to: CGPoint(x: bodyRight - bottom, y: rect.maxY),
            control: CGPoint(x: bodyRight, y: rect.maxY)
        )
        path.addLine(to: CGPoint(x: bodyLeft + bottom, y: rect.maxY))
        path.addQuadCurve(
            to: CGPoint(x: bodyLeft, y: rect.maxY - bottom),
            control: CGPoint(x: bodyLeft, y: rect.maxY)
        )
        path.addLine(to: CGPoint(x: bodyLeft, y: rect.minY + shoulder))
        path.addCurve(
            to: CGPoint(x: rect.minX, y: rect.minY),
            control1: CGPoint(x: bodyLeft, y: rect.minY + shoulder * 0.45),
            control2: CGPoint(x: rect.minX + shoulder * 0.55, y: rect.minY)
        )
        path.closeSubpath()
        return path
    }
}

@MainActor
final class GitHubStarStore: ObservableObject {
    static let shared = GitHubStarStore()
    @Published var starCount: Int? = nil

    private static let cacheKey = "GitHubStarCountCache"

    private init() {
        // Serve the last known count immediately; refresh in the background.
        let cached = UserDefaults.standard.integer(forKey: Self.cacheKey)
        if cached > 0 { starCount = cached }
        fetchStars()
    }

    func fetchStars() {
        guard let url = URL(string: "https://api.github.com/repos/xiufengsun/TokenTracker") else { return }
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        Task {
            do {
                let (data, response) = try await URLSession.shared.data(for: request)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { return }
                if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let count = json["stargazers_count"] as? Int {
                    self.starCount = count
                    UserDefaults.standard.set(count, forKey: Self.cacheKey)
                }
            } catch {
                // Ignore network errors gracefully
            }
        }
    }
}

struct GithubLogoView: View {
    var size: CGFloat = 12
    var body: some View {
        Canvas { context, size in
            var path = Path()
            let s = size.width / 16.0
            path.move(to: CGPoint(x: 8 * s, y: 0))
            path.addCurve(to: CGPoint(x: 16 * s, y: 8 * s), control1: CGPoint(x: 12.42 * s, y: 0), control2: CGPoint(x: 16 * s, y: 3.58 * s))
            path.addCurve(to: CGPoint(x: 10.55 * s, y: 15.59 * s), control1: CGPoint(x: 16 * s, y: 11.54 * s), control2: CGPoint(x: 13.68 * s, y: 14.54 * s))
            path.addCurve(to: CGPoint(x: 10 * s, y: 15.21 * s), control1: CGPoint(x: 10.15 * s, y: 15.67 * s), control2: CGPoint(x: 10 * s, y: 15.42 * s))
            path.addCurve(to: CGPoint(x: 10.01 * s, y: 13.01 * s), control1: CGPoint(x: 10 * s, y: 14.94 * s), control2: CGPoint(x: 10.01 * s, y: 14.08 * s))
            path.addCurve(to: CGPoint(x: 9.47 * s, y: 11.53 * s), control1: CGPoint(x: 10.01 * s, y: 12.26 * s), control2: CGPoint(x: 9.76 * s, y: 11.78 * s))
            path.addCurve(to: CGPoint(x: 13.12 * s, y: 7.58 * s), control1: CGPoint(x: 11.25 * s, y: 11.33 * s), control2: CGPoint(x: 13.12 * s, y: 10.65 * s))
            path.addCurve(to: CGPoint(x: 12.3 * s, y: 5.43 * s), control1: CGPoint(x: 13.12 * s, y: 6.7 * s), control2: CGPoint(x: 12.81 * s, y: 5.99 * s))
            path.addCurve(to: CGPoint(x: 12.22 * s, y: 3.31 * s), control1: CGPoint(x: 12.38 * s, y: 5.23 * s), control2: CGPoint(x: 12.66 * s, y: 4.41 * s))
            path.addCurve(to: CGPoint(x: 10.02 * s, y: 4.13 * s), control1: CGPoint(x: 12.22 * s, y: 3.31 * s), control2: CGPoint(x: 11.55 * s, y: 3.09 * s))
            path.addCurve(to: CGPoint(x: 8 * s, y: 3.86 * s), control1: CGPoint(x: 9.38 * s, y: 3.95 * s), control2: CGPoint(x: 8.7 * s, y: 3.86 * s))
            path.addCurve(to: CGPoint(x: 5.98 * s, y: 4.13 * s), control1: CGPoint(x: 7.3 * s, y: 3.86 * s), control2: CGPoint(x: 6.62 * s, y: 3.95 * s))
            path.addCurve(to: CGPoint(x: 3.78 * s, y: 3.31 * s), control1: CGPoint(x: 4.45 * s, y: 3.09 * s), control2: CGPoint(x: 3.78 * s, y: 3.31 * s))
            path.addCurve(to: CGPoint(x: 3.7 * s, y: 5.43 * s), control1: CGPoint(x: 3.34 * s, y: 4.41 * s), control2: CGPoint(x: 3.62 * s, y: 5.23 * s))
            path.addCurve(to: CGPoint(x: 2.88 * s, y: 7.58 * s), control1: CGPoint(x: 3.19 * s, y: 5.99 * s), control2: CGPoint(x: 2.88 * s, y: 6.71 * s))
            path.addCurve(to: CGPoint(x: 6.52 * s, y: 11.53 * s), control1: CGPoint(x: 2.88 * s, y: 10.64 * s), control2: CGPoint(x: 4.74 * s, y: 11.33 * s))
            path.addCurve(to: CGPoint(x: 6.01 * s, y: 12.6 * s), control1: CGPoint(x: 6.29 * s, y: 11.73 * s), control2: CGPoint(x: 6.08 * s, y: 12.08 * s))
            path.addCurve(to: CGPoint(x: 3.68 * s, y: 11.94 * s), control1: CGPoint(x: 5.55 * s, y: 12.81 * s), control2: CGPoint(x: 4.4 * s, y: 12.47 * s))
            path.addCurve(to: CGPoint(x: 2.45 * s, y: 11.12 * s), control1: CGPoint(x: 3.53 * s, y: 11.7 * s), control2: CGPoint(x: 3.08 * s, y: 11.11 * s))
            path.addCurve(to: CGPoint(x: 2.46 * s, y: 11.65 * s), control1: CGPoint(x: 1.78 * s, y: 11.13 * s), control2: CGPoint(x: 2.18 * s, y: 11.5 * s))
            path.addCurve(to: CGPoint(x: 3.28 * s, y: 12.78 * s), control1: CGPoint(x: 2.8 * s, y: 11.84 * s), control2: CGPoint(x: 3.19 * s, y: 12.55 * s))
            path.addCurve(to: CGPoint(x: 5.97 * s, y: 13.72 * s), control1: CGPoint(x: 3.44 * s, y: 13.23 * s), control2: CGPoint(x: 3.96 * s, y: 14.09 * s))
            path.addCurve(to: CGPoint(x: 5.98 * s, y: 15.21 * s), control1: CGPoint(x: 5.97 * s, y: 14.39 * s), control2: CGPoint(x: 5.98 * s, y: 15.02 * s))
            path.addCurve(to: CGPoint(x: 5.43 * s, y: 15.59 * s), control1: CGPoint(x: 5.98 * s, y: 15.42 * s), control2: CGPoint(x: 5.83 * s, y: 15.67 * s))
            path.addCurve(to: CGPoint(x: 0, y: 8 * s), control1: CGPoint(x: 2.32 * s, y: 14.54 * s), control2: CGPoint(x: 0, y: 11.54 * s))
            path.addCurve(to: CGPoint(x: 8 * s, y: 0), control1: CGPoint(x: 0, y: 3.58 * s), control2: CGPoint(x: 3.58 * s, y: 0))
            path.closeSubpath()

            context.fill(path, with: .color(.white))
        }
        .frame(width: size, height: size)
    }
}
