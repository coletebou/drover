import DroverKit
import SwiftUI

/// Detail for `model.selectedSession`: one session, its header (state glyph and what it is doing), then the tab picker
/// bound to `model.detailTab`: Chat -> ChatView(session:), Terminal -> TerminalView(session:) (the live pane, the only
/// place for raw keys and pasting), Info -> SessionInfoView(session:).
/// The manager (its sidebar entry, or its strip on the board) gets the full manager chat instead.
struct DetailView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        Group {
            if model.showsManager {
                ManagerView()
            } else if let s = model.selectedSession {
                VStack(alignment: .leading, spacing: 0) {
                    header(s)
                    Picker("Detail", selection: $model.detailTab) {
                        ForEach(DetailTab.allCases) { Text($0.title).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .padding(.horizontal, 16).padding(.bottom, 10)
                    Divider().overlay(Theme.line)
                    Group {
                        switch model.detailTab {
                        case .chat: ChatView(session: s)
                        case .terminal: TerminalView(session: s)
                        case .info: SessionInfoView(session: s)
                        }
                    }
                    .id(s.key)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                ContentUnavailableView("Select a session", systemImage: "rectangle.stack",
                                       description: Text("Pick one on the board, or press j and k. The manager is at the top of the sidebar."))
            }
        }
        .background(Theme.bg)
    }

    private func header(_ s: SessionItem) -> some View {
        let state = model.shownState(s)
        return HStack(alignment: .top) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 7) {
                    StateGlyph(state: state, size: 15, uncertain: s.activity?.isFromScreen == true)
                    Text(s.label.primary).font(Theme.titleFont(20)).foregroundStyle(Theme.ink).lineLimit(1)
                }
                Text(BoardFormat.rowSubtitle(s) + " · " + BoardFormat.shortId(s.transcriptId))
                    .font(Theme.mono).foregroundStyle(Theme.ink3).lineLimit(1)
                // What it is doing, live (the elapsed time ticks while it works).
                TimelineView(.periodic(from: .now, by: s.isWorking ? 1 : 30)) { ctx in
                    let line = s.activityLine(now: ctx.date)
                    if !line.isEmpty {
                        Text(line).font(.callout).foregroundStyle(Theme.ink2).lineLimit(1).truncationMode(.middle)
                    }
                }
            }
            Spacer()
            StateChip(state: state, label: Self.chipLabel(s, state: state), uncertain: s.activity?.isFromScreen == true)
        }
        .padding(.horizontal, 16).padding(.top, 14).padding(.bottom, 10)
        .accessibilityElement(children: .combine)
    }

    /// The chip: the state's words, or what kind of wait it is (a request, a dialog on screen, a held message).
    static func chipLabel(_ s: SessionItem, state: SessionState) -> String {
        if state == .needsYou {
            if let card = s.requestCard { return card.isApproval ? "Needs your approval" : "Asks you" }
            if s.answersWithKeys { return s.held ? "Held message" : "Dialog on screen" }
            return "Needs you"
        }
        return state.words.prefix(1).uppercased() + state.words.dropFirst()
    }
}
