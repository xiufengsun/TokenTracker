import SwiftUI

struct TopModelsView: View {
    let models: [TopModel]

    var body: some View {
        if !models.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                SectionHeader(title: Strings.topModelsTitle)
                ForEach(Array(models.enumerated()), id: \.element.id) { index, model in
                    HStack(spacing: 8) {
                        Text(model.name)
                            .font(.system(size: 12))
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Spacer(minLength: 4)
                        Text(TokenFormatter.formatCompact(model.tokens))
                            .font(.system(size: 11).monospacedDigit())
                            .foregroundStyle(.secondary)
                        Text(model.percent + "%")
                            .font(.system(size: 11, weight: .medium).monospacedDigit())
                            .foregroundStyle(.primary)
                            .frame(width: 42, alignment: .trailing)
                    }
                    .padding(.horizontal, 8)
                    .frame(height: 24)
                    // The bar is the share, so one hue is enough: rank colours
                    // meant nothing elsewhere in the popover.
                    .background(alignment: .leading) {
                        GeometryReader { geo in
                            RoundedRectangle(cornerRadius: 5)
                                .fill(Color.accentColor.opacity(index == 0 ? 0.18 : 0.11))
                                .frame(width: max(5, geo.size.width * CGFloat(min(max((Double(model.percent) ?? 0) / 100, 0), 1))))
                        }
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(
                        Strings.topModelAccessibility(
                            name: model.name,
                            source: model.source,
                            tokens: TokenFormatter.formatCompact(model.tokens),
                            percent: model.percent
                        )
                    )
                }
            }
        }
    }

}
