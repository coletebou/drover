import DroverKit
import SwiftUI

extension Theme {
    /// The colour of a state token (DroverKit `StateToken`, the web's `STATE_TOKEN`): attention amber, error brick, working
    /// steel, idle moss, muted ink. `info` (done: a turn that finished since you looked) is lilac, the one AA-checked hue no
    /// other state uses on this board; the glyph (✓) carries it too, never the colour alone.
    static func color(for token: StateToken) -> Color {
        switch token {
        case .attention: amber
        case .error: brick
        case .info: lilac
        case .working: steel
        case .idle: moss
        case .muted: ink3
        }
    }

    static func color(for state: SessionState) -> Color { color(for: state.token) }
}

/// A session's state as its glyph in its colour (◉ needs you, ✗ error, ✓ done, ● working, ○ idle, ▪ ended, · unknown): a
/// different shape per state, so it never rests on colour alone. Spoken as the state's words.
struct StateGlyph: View {
    let state: SessionState
    var size: CGFloat = 12
    /// Read from the pane because nothing structured knew: drawn lighter.
    var uncertain = false

    var body: some View {
        Text(state.glyph())
            .font(.system(size: size, weight: .semibold))
            .foregroundStyle(Theme.color(for: state).opacity(uncertain ? 0.7 : 1))
            .frame(minWidth: size + 2)
            .accessibilityLabel(state.words)
            .help(uncertain ? "\(state.words) (read from the screen)" : state.words)
    }
}

/// The header's state chip: the glyph and the state's words, washed in its colour.
struct StateChip: View {
    let state: SessionState
    var label: String? = nil
    var uncertain = false

    var body: some View {
        HStack(spacing: 5) {
            StateGlyph(state: state, size: 11, uncertain: uncertain)
            Text(label ?? state.words.prefix(1).uppercased() + state.words.dropFirst())
                .font(.caption.weight(.medium))
        }
        .foregroundStyle(Theme.color(for: state))
        .padding(.horizontal, 8).padding(.vertical, 3)
        .background(Capsule().fill(Theme.wash(Theme.color(for: state))))
        .accessibilityElement(children: .combine)
    }
}
