import SwiftUI

/// Compact terminal keycap strip for sending single keys to the tmux pane.
struct KeyButtonsRow: View {
    let ref: SessionRef
    let target: String
    let screen: ScreenStore
    @Environment(AppModel.self) private var model

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(PaneKey.allCases) { key in
                        Button {
                            Haptics.tap()
                            Task {
                                await screen.sendKey(key, host: ref.hostArg, target: target, api: model.api)
                                A11y.announce(screen.keyError ?? "Sent \(key.accessibilityLabel.lowercased())")
                            }
                        } label: {
                            Text(key.label)
                                .font(Theme.mono(.footnote).weight(.medium))
                                .lineLimit(1)
                        }
                        .buttonStyle(TerminalKeyButtonStyle())
                        .disabled(!model.hasMainToken)
                        .accessibilityLabel(key.accessibilityLabel)
                        .accessibilityHint("Sends this key to the terminal")
                        .accessibilityShowsLargeContentViewer()
                    }
                }
                .padding(.horizontal, 12)
            }
            if let err = screen.keyError {
                Text(err).font(.caption).foregroundStyle(Theme.error).padding(.horizontal, 12)
            }
        }
        .padding(.vertical, 6)
        .background(Theme.surface)
        .overlay(alignment: .top) { Divider() }
    }
}

/// Sleek keycap style (32 pt visual height, generous tap hit area) that avoids iOS 26 bordered capsule bloat.
private struct TerminalKeyButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(isEnabled ? Theme.textPrimary : Theme.textSecondary)
            .padding(.horizontal, 10)
            .frame(minWidth: 38, minHeight: 32)
            .background(
                Theme.surfaceRaised.opacity(isEnabled ? 1.0 : 0.5),
                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .stroke(Theme.separator, lineWidth: 0.75)
            )
            .opacity(configuration.isPressed ? 0.65 : 1.0)
            .contentShape(Rectangle())
    }
}
