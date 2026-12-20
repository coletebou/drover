import DroverKit
import SwiftUI

/// The composer's status row: what the session is doing right now, live ("● working · 1m 12s · Bash npm test"), and Stop
/// while it works (`sessions.interrupt`, Command-period; Escape in its pane on an older daemon). Nothing when there is
/// nothing to say.
struct ActivityStatusRow: View {
    let session: SessionItem
    @Environment(AppModel.self) private var model

    var body: some View {
        // The board's current row: an `activity` event updates it between boards.
        let s = model.session(forKey: session.key) ?? session
        if s.isWorking || !s.activityLine().isEmpty {
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                HStack(spacing: 8) {
                    StateGlyph(state: model.shownState(s), size: 11, uncertain: s.activity?.isFromScreen == true)
                    Text(line(s, now: ctx.date))
                        .font(.callout).foregroundStyle(Theme.ink2).lineLimit(1).truncationMode(.middle)
                    if s.activity?.isFromScreen == true {
                        Text("from the screen").font(.caption2).foregroundStyle(Theme.ink4)
                            .help("Nothing structured reports this session: its state was read from the pane")
                    }
                    Spacer(minLength: 6)
                    if s.isWorking && !s.isManager { stopButton(s) }
                }
            }
            .accessibilityElement(children: .combine)
        }
    }

    private func line(_ s: SessionItem, now: Date) -> String {
        let text = s.activityLine(now: now)
        return text.isEmpty ? s.state.words : text
    }

    private func stopButton(_ s: SessionItem) -> some View {
        Button { Task { await model.interrupt(s) } } label: {
            HStack(spacing: 4) {
                if model.stopping.contains(s.key) { ProgressView().controlSize(.mini) } else { Image(systemName: "stop.fill") }
                Text("Stop")
            }
        }
        .controlSize(.small)
        .disabled(model.stopping.contains(s.key))
        .help("Stop the running turn (Command-period)")
        .accessibilityLabel("Stop \(s.name)'s running turn")
    }
}

/// How the last send went, under the sent turn: "typed into the pane", "queued: it runs after the current turn". Kept two
/// minutes, or until the next send.
struct ReceiptLine: View {
    let sent: SentReceipt

    static let keepSeconds: TimeInterval = 120

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: icon).font(.caption).foregroundStyle(color).accessibilityHidden(true)
            Text(sent.receipt.text).font(.caption).foregroundStyle(color)
            Text("· " + Self.excerpt(sent.text)).font(.caption).foregroundStyle(Theme.ink4).lineLimit(1).truncationMode(.tail)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16).padding(.vertical, 4)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Your message: \(sent.receipt.text)")
    }

    private var color: Color {
        switch sent.receipt.kind {
        case .ok: Theme.ink3
        case .queued: Theme.steel
        case .warn: Theme.amber
        case .refused: Theme.brick
        }
    }

    private var icon: String {
        switch sent.receipt.kind {
        case .ok: "checkmark"
        case .queued: "clock"
        case .warn: "exclamationmark.triangle"
        case .refused: "hand.raised"
        }
    }

    /// The first line of what was sent, cut.
    static func excerpt(_ text: String) -> String {
        let first = text.split(separator: "\n").first.map(String.init) ?? text
        return first.count > 60 ? String(first.prefix(59)) + "…" : first
    }
}
