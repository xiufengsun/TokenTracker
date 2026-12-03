import SwiftUI
import WidgetKit

// Rate-limit progress widget. The bars ARE the widget. Providers are ordered
// by their hottest window, while windows within a provider keep snapshot order
// so paired quotas (5h, weekly, Spark 5h, Spark 7d) stay predictable.

struct UsageLimitsWidget: Widget {
    let kind: String = "TokenTrackerLimitsWidget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: StaticSnapshotProvider()) { entry in
            UsageLimitsWidgetView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName(WidgetStrings.limitsName)
        .description(WidgetStrings.limitsDescription)
        .supportedFamilies([.systemMedium, .systemLarge])
    }
}

struct UsageLimitsWidgetView: View {
    @Environment(\.widgetFamily) var family
    let entry: StaticEntry

    private var maxRows: Int {
        family == .systemMedium ? 4 : 8
    }

    /// Sort providers so all windows from the same source stay adjacent
    /// (Claude · 7d next to Claude · 5h). Sources are ordered by their
    /// hottest window so the most-urgent provider floats to the top.
    /// Within a source, keep the snapshot order emitted by the host app.
    private var orderedRows: [LimitProvider] {
        let grouped = Dictionary(grouping: entry.snapshot.limits, by: { $0.source })
        // Order groups by their hottest window. Tie-break on source so equal-
        // pressure providers keep a stable order instead of relying on the
        // Dictionary's unstable iteration order (would reshuffle between refreshes).
        let orderedGroups = grouped.values.sorted { lhs, rhs in
            let lf = lhs.map(\.fraction).max() ?? 0
            let rf = rhs.map(\.fraction).max() ?? 0
            if lf != rf { return lf > rf }
            return (lhs.first?.source ?? "") < (rhs.first?.source ?? "")
        }
        let flat = orderedGroups.flatMap { $0 }
        return Array(flat.prefix(maxRows))
    }

    var body: some View {
        let trimmed = orderedRows
        if trimmed.isEmpty {
            WidgetEmptyState(message: WidgetStrings.noConfiguredProviders)
        } else {
            // Uniform spacing across all rows. The grouping (Claude windows
            // adjacent to each other) is communicated by the dot color and
            // shared "Claude · …" label — no extra gap needed. Vertical
            // centering via top/bottom Spacers; the inner VStack uses
            // fixedSize so it doesn't get stretched by the surrounding
            // GeometryReader inside LimitRow.
            VStack(spacing: 0) {
                Spacer(minLength: 0)
                VStack(alignment: .leading, spacing: rowGap) {
                    ForEach(trimmed) { (limit: LimitProvider) in
                        LimitRow(limit: limit, displayMode: entry.snapshot.limitsDisplayMode)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private var rowGap: CGFloat { family == .systemMedium ? 9 : 12 }
}

private struct LimitRow: View {
    let limit: LimitProvider
    let displayMode: WidgetLimitDisplayMode

    var body: some View {
        let presentation = limit.presentation(for: displayMode)
        let reset = WidgetFormat.relativeReset(limit.resetsAt)
        let barColor = WidgetTheme.limitBarColor(presentation.usedFraction)
        let textColor: Color = presentation.isUrgent ? barColor : .primary

        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Circle()
                    .fill(WidgetTheme.sourceColor(limit.source))
                    .frame(width: 6, height: 6)
                Text(WidgetStrings.limitLabel(limit))
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(textColor)
                    .lineLimit(1)
                Spacer(minLength: 6)
                if let reset {
                    Text(reset)
                        .font(.system(size: 10))
                        .foregroundColor(.secondary)
                        .monospacedDigit()
                }
                Text(WidgetFormat.percent(presentation.displayFraction * 100, decimals: 0))
                    .font(.system(size: 11, weight: .semibold, design: .rounded))
                    .foregroundStyle(textColor)
                    .monospacedDigit()
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 3)
                        .fill(WidgetTheme.limitTrack)
                    RoundedRectangle(cornerRadius: 3)
                        .fill(barColor)
                        .frame(width: max(geo.size.width * presentation.displayFraction, presentation.displayFraction > 0 ? 4 : 0))
                }
            }
            .frame(height: 5)
        }
    }
}
