import SwiftUI

struct PeriodPickerView: View {
    @Binding var selection: DateHelpers.Period
    let onChange: (DateHelpers.Period) -> Void
    @State private var cursorPushedFor: DateHelpers.Period?

    var body: some View {
        HStack(spacing: 2) {
            ForEach(DateHelpers.Period.allCases) { period in
                Button {
                    onChange(period)
                } label: {
                    Text(period.label)
                        .font(.system(size: 11))
                        .modifier(FontWeightModifier(weight: selection == period ? .semibold : .regular))
                        .foregroundStyle(selection == period ? .primary : .secondary)
                        // Enlarged hit target: caption2 glyphs alone are too small to click.
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(Capsule().fill(Color.primary.opacity(selection == period ? 0.08 : 0)))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .onHover { hovering in
                    if hovering {
                        if cursorPushedFor != period {
                            if cursorPushedFor != nil {
                                NSCursor.pop()
                            }
                            NSCursor.pointingHand.push()
                            cursorPushedFor = period
                        }
                    } else if cursorPushedFor == period {
                        NSCursor.pop()
                        cursorPushedFor = nil
                    }
                }
            }
        }
        // Optical alignment: the last label, not its padding, meets the margin.
        .padding(.trailing, -8)
        .onDisappear {
            if cursorPushedFor != nil {
                NSCursor.pop()
                cursorPushedFor = nil
            }
        }
    }
}
