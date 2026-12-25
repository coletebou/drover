import DroverKit
import SwiftUI

/// One session on the board. A dialog waiting on you shows its answer buttons right here.
struct SessionRow: View {
    let session: SessionItem
    let isSelected: Bool
    @Environment(AppModel.self) private var model
    @State private var hovering = false

    private var laneColor: Color { Theme.color(for: session.lane) }
    private var dotColor: Color { session.isManager ? Theme.lilac : Theme.color(for: session.state) }

    /// "last known 3 min ago" when this row is the last good read of a host that did not answer now.
    private var staleNote: String? { BoardFormat.staleNote(session, hosts: model.board.hosts) }

    private var spoken: String {
        let base = "\(session.label.primary), \(staleNote.map { $0 + ", " } ?? "")\(session.state.label), \(session.headline ?? BoardFormat.statusText(session))"
        return session.unread > 0 ? base + ", \(session.unread) unread" : base
    }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            // The state's glyph, never its colour alone (the word is on the right).
            Image(systemName: session.isManager ? "person.crop.circle.badge.checkmark" : session.state.symbol)
                .font(.caption).foregroundStyle(dotColor).frame(width: 14).padding(.top, 3)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(session.label.primary).font(.body).foregroundStyle(Theme.ink).lineLimit(1)
                Text(BoardFormat.rowSubtitle(session)).font(Theme.mono).foregroundStyle(Theme.ink3).lineLimit(1)
                // A bot's approval question shows unclipped: a click on the row's buttons answers what is on show.
                Text(BoardFormat.summaryLine(session))
                    .font(.caption).foregroundStyle(Theme.ink2).lineLimit(session.approval == nil ? 2 : nil)
                    .fixedSize(horizontal: false, vertical: true)
                if session.lane == .waiting, let approval = session.approval {
                    // One view per request: the bot's next request starts afresh, and a press on the last one's buttons ends with it.
                    ApprovalAnswerView(session: session, approval: approval, style: .inline).id(approval.id)
                        .padding(.top, 4)
                } else if session.lane == .waiting && model.showsAnswerCard(session) {
                    DialogAnswerView(session: session, style: .inline)
                        .padding(.top, 4)
                }
            }
            Spacer(minLength: 4)
            VStack(alignment: .trailing, spacing: 3) {
                Text(BoardFormat.relative(session.updatedAt))
                    .font(.caption).foregroundStyle(Theme.ink4).lineLimit(1)
                if !session.isManager { StateBadge(state: session.state, showsWord: true).help(session.stateWhy ?? "") }
                if let note = staleNote {
                    Text(note).font(.caption2).foregroundStyle(Theme.amber).lineLimit(1)
                        .help("This machine did not answer the last read: these rows are what the daemon saw last")
                }
                if session.unread > 0 {
                    Text("\(session.unread) new").font(.caption2.weight(.medium)).foregroundStyle(Theme.ink)
                        .padding(.horizontal, 6).padding(.vertical, 1)
                        .background(Capsule().fill(Theme.wash(Theme.steel)))
                        .help("Replies you have not read")
                }
                if let marker = BoardFormat.statusMarker(session) {
                    Text(marker).font(.caption2).foregroundStyle(Theme.ink3)
                        .help(BoardFormat.statusHelp(session) ?? "")
                }
            }
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 6)
                .fill(isSelected ? Theme.wash(laneColor) : (hovering ? Theme.bg3 : Color.clear)))
        .overlay {
            if isSelected { RoundedRectangle(cornerRadius: 6).stroke(laneColor, lineWidth: 1) }
        }
        // A host that did not answer keeps its rows, dimmed and labelled with their age: totals do not fall.
        .opacity(staleNote == nil ? 1 : 0.6)
        .contentShape(Rectangle())
        .onHover { hovering = $0 }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(spoken)
        .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
    }
}
