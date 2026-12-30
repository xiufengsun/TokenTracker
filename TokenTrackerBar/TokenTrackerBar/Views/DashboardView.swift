import SwiftUI

struct DashboardView: View {
    @ObservedObject var viewModel: DashboardViewModel
    @ObservedObject var serverManager: ServerManager
    @ObservedObject private var localization = LocalizationObserver.shared

    var body: some View {
        VStack(spacing: 0) {
            // Clawd companion replaces the old header + Today card
            ClawdCompanionView(viewModel: viewModel)

            switch serverManager.status {
            case .idle, .starting:
                ServerStartingView()
            case .running:
                if viewModel.isSyncing && viewModel.summary == nil {
                    syncingView
                } else if viewModel.isLoading && viewModel.summary == nil {
                    loadingView
                } else {
                    ScrollView(.vertical, showsIndicators: false) {
                        LazyVStack(spacing: 16) {
                            if viewModel.syncWarnings.contains("qoder_unreadable") {
                                syncNotice(Strings.qoderUnreadable)
                            }
                            if viewModel.syncWarnings.contains("cursor_export_failed") {
                                syncNotice(Strings.cursorExportFailed)
                            }
                            if let until = viewModel.cloudUploadPausedUntil {
                                TimelineView(.periodic(from: .now, by: 15)) { context in
                                    if until > context.date {
                                        syncNotice(Strings.cloudUploadPaused(until.formatted(date: .omitted, time: .standard)))
                                    }
                                }
                            }
                            SummaryCardsView(
                                todayTokens: viewModel.todayTokens,
                                todayCost: viewModel.todayCost,
                                last7dTokens: viewModel.last7dTokens,
                                last7dActiveDays: viewModel.last7dActiveDays,
                                last30dTokens: viewModel.last30dTokens,
                                last30dAvgPerDay: viewModel.last30dAvgPerDay,
                                totalTokens: viewModel.totalTokens,
                                totalCost: viewModel.totalCost
                            )
                            UsageLimitsView(limits: viewModel.usageLimits, subscriptions: viewModel.subscriptions)
                            ActivityHeatmapView(
                                heatmap: viewModel.heatmap,
                                showsTransientLocalData: viewModel.activityShowsTransientLocalData
                            )
                            UsageTrendChartWrapper(
                                daily: viewModel.daily,
                                monthly: viewModel.monthly,
                                hourly: viewModel.hourly,
                                period: $viewModel.period,
                                onPeriodChange: { viewModel.switchPeriod($0) }
                            )
                            TopModelsView(models: viewModel.topModels)
                        }
                        .padding(.horizontal, 20)
                        .padding(.top, 4)
                        .padding(.bottom, 12)
                    }
                }
            case .failed(let message):
                ServerOfflineView(message: message) {
                    await serverManager.retry()
                    if serverManager.isServerRunning {
                        // A Dashboard window that gave up while the server was
                        // down keeps its stale overlay unless it is told to
                        // reload too. No-op when no window is open.
                        DashboardWindowController.shared.reload()
                        await viewModel.loadAll()
                    }
                }
            }

            Divider()
            FooterView()
        }
        .modifier(PopoverSurfaceBackground())
        .id(localization.revision)
    }

    private func syncNotice(_ message: String) -> some View {
        Label(message, systemImage: "exclamationmark.triangle")
            .font(.caption)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
    }

    private var syncingView: some View {
        VStack(spacing: 10) {
            Spacer()
            ProgressView()
                .controlSize(.regular)
            Text(Strings.syncingUsageData)
                .font(.caption)
                .foregroundStyle(.secondary)
            Text(Strings.syncingFirstLaunchHint)
                .font(.caption2)
                .foregroundStyle(.tertiary)
            Spacer()
        }
        .frame(maxWidth: .infinity)
    }

    private var loadingView: some View {
        VStack(spacing: 10) {
            Spacer()
            ProgressView()
                .controlSize(.regular)
            Text(Strings.loadingData)
                .font(.caption)
                .foregroundStyle(.tertiary)
            Spacer()
        }
        .frame(maxWidth: .infinity)
    }
}

/// Adaptive progressive Liquid Glass backdrop for the menu-bar popover.
///
/// Anchors the top header (Clawd companion + bubble) with a soft adaptive veil
/// that melts via the same 16-segment quintic smoothstep curve into clear
/// Liquid Glass toward the lower body. On macOS 26+ this layers gently over the
/// system `NSPopover` chrome's native `NSGlassEffectView` without mounting a
/// duplicate blur; older macOS versions back it with `.ultraThinMaterial`.
private struct PopoverSurfaceBackground: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        content
            .background {
                progressiveBackdrop
                    .ignoresSafeArea()
            }
    }

    @ViewBuilder
    private var progressiveBackdrop: some View {
        if reduceTransparency {
            Color(nsColor: .windowBackgroundColor)
        } else {
            let isDark = colorScheme == .dark
            let baseTint: Color = isDark ? .black : .white
            let stops = ProgressiveLiquidGlassCurve.stops(
                glassDegree: ProgressiveLiquidGlassCurve.defaultPopoverGlassDegree,
                topAlpha: isDark ? 0.40 : 0.46,
                bottomAlpha: 0.0,
                fadeFraction: 0.72
            ).map {
                Gradient.Stop(color: baseTint.opacity(Double($0.alpha)), location: $0.location)
            }

            ZStack {
                if #available(macOS 26, *) {
                    Color.clear
                } else {
                    Rectangle().fill(.ultraThinMaterial)
                }

                // Progressive vertical veil: grounded header fading smoothly into clear glass.
                LinearGradient(
                    gradient: Gradient(stops: stops),
                    startPoint: .top,
                    endPoint: .bottom
                )

                // Subtle specular rim near the top edge to accentuate the glass refraction.
                LinearGradient(
                    colors: [
                        Color.white.opacity(isDark ? 0.09 : 0.36),
                        Color.clear
                    ],
                    startPoint: .top,
                    endPoint: UnitPoint(x: 0.5, y: 0.24)
                )
            }
        }
    }
}
