import DroverKit
import SwiftUI

extension Theme {
    /// A state token's colour (DroverKit `StateToken`, the web's `STATE_TOKEN`). `info` (done) is the manager's lilac,
    /// the one hue no other state uses; the glyph (✓) carries it too.
    static func color(for token: StateToken) -> Color {
        switch token {
        case .attention: waiting
        case .error: error
        case .info: manager
        case .working: working
        case .idle: idle
        case .muted: textSecondary
        }
    }
}

/// A session's state as its glyph in its colour (◉ needs you, ✗ error, ✓ done, ● working, ○ idle, ▪ ended, · unknown).
struct StateGlyph: View {
    let state: SessionState
    var size: CGFloat = 12

    var body: some View {
        Text(state.glyph())
            .font(.system(size: size, weight: .semibold))
            .foregroundStyle(Theme.color(for: state.token))
            .accessibilityLabel(state.words)
    }
}

/// What a session waits on, answered by its id (CONTRACT "One session"): it takes the composer's place. An approval shows
/// its title, tool, summary and the whole command (folded past 15 lines), an optional note, then Allow and Deny; a
/// question shows each option with its description, and "Type something else". One tap answers; the daemon closes the
/// dialog in the pane through the hook (or with keys after a screen check). Answered elsewhere first: refused, and the
/// card goes all the same.
struct RequestCardView: View {
    let ref: SessionRef
    let card: RequestCard
    /// "Write a message instead": the composer comes back under the card (its send goes past the request).
    var onWriteInstead: (() -> Void)? = nil

    @Environment(AppModel.self) private var model
    @State private var note = ""
    @State private var showNote = false
    @State private var showAllDetail = false
    @State private var picked: [String: [String]] = [:]
    @State private var typed: [String: String] = [:]

    private var pressing: Bool { model.answeringRequests[ref.key] != nil }
    private var canWrite: Bool { model.hasMainToken }
    private var oneTap: Bool { card.questions.count == 1 && !card.questions[0].multiSelect }
    private var name: String { model.session(for: ref)?.title ?? String(ref.id.prefix(8)) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            if card.isApproval { approval } else { questions }
            HStack(alignment: .firstTextBaseline) {
                Text(RequestText.via(card, name: name)).font(.caption2).foregroundStyle(Theme.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 6)
                if let onWriteInstead {
                    Button("Write instead", action: onWriteInstead).font(.caption.weight(.semibold))
                        .accessibilityHint("Shows the composer: a message sent now goes past this request")
                }
            }
            if !canWrite {
                Text("Read-only token: add the main token in Settings to answer.").font(.caption).foregroundStyle(Theme.textSecondary)
            }
        }
        .padding(12)
        .background(Theme.waiting.opacity(0.10), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(Theme.waiting.opacity(0.45), lineWidth: 0.75))
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(Theme.surface)
        .overlay(alignment: .top) { Divider() }
        .accessibilityElement(children: .contain)
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            StateGlyph(state: .needsYou, size: 13)
            Text(card.title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.textPrimary)
            if card.isApproval, let tool = card.tool, tool != card.title {
                Text(tool).font(Theme.mono(.caption)).foregroundStyle(Theme.textSecondary)
            }
            Spacer(minLength: 4)
            if pressing { ProgressView().controlSize(.mini) }
            if let at = card.askedAt?.date { Text(at.relativeLabel).font(.caption2).foregroundStyle(Theme.textSecondary) }
        }
    }

    // MARK: approval

    private var approval: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !card.summary.isEmpty {
                Text(verbatim: card.summary).font(Theme.mono(.subheadline)).foregroundStyle(Theme.textPrimary)
                    .textSelection(.enabled).lineLimit(4)
            }
            if let detail = card.detail, !detail.isEmpty, detail != card.summary { detailView(detail) }
            if showNote {
                TextField("A note for the agent", text: $note, axis: .vertical)
                    .font(.subheadline).lineLimit(1...3)
                    .padding(8).background(Theme.surfaceRaised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            HStack(spacing: 8) {
                ForEach(card.choices, id: \.id) { c in
                    Button { answer(.decision(c.id)) } label: { Text(c.label ?? c.id).font(.subheadline.weight(.semibold)) }
                        .buttonStyle(DroverActionButtonStyle(tint: c.id == "allow" ? Theme.working : Theme.error, emphasized: c.id == "allow", centered: true))
                        .disabled(pressing || !canWrite)
                        .accessibilityLabel("\(c.label ?? c.id): \(card.summary)")
                }
            }
            if !showNote {
                Button("Add a note") { showNote = true }.font(.caption.weight(.semibold))
            }
        }
    }

    private func detailView(_ detail: String) -> some View {
        let lines = detail.split(separator: "\n", omittingEmptySubsequences: false)
        let folded = lines.count > RequestCard.foldLines && !showAllDetail
        return VStack(alignment: .leading, spacing: 4) {
            ScrollView(.horizontal, showsIndicators: false) {
                Text(verbatim: folded ? lines.prefix(RequestCard.foldLines).joined(separator: "\n") : detail)
                    .font(Theme.mono(.caption)).foregroundStyle(Theme.textSecondary).textSelection(.enabled)
                    .fixedSize(horizontal: true, vertical: true).padding(8)
            }
            .frame(maxWidth: .infinity, maxHeight: showAllDetail ? 320 : nil, alignment: .leading)
            .background(Theme.terminalBackground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            if lines.count > RequestCard.foldLines {
                Button(showAllDetail ? "Fold" : "Show all \(lines.count) lines") { showAllDetail.toggle() }.font(.caption)
            }
        }
    }

    // MARK: questions

    private var questions: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(card.questions, id: \.question) { q in
                VStack(alignment: .leading, spacing: 6) {
                    if let h = q.header, !h.isEmpty { Text(h).font(.caption.weight(.semibold)).foregroundStyle(Theme.textSecondary) }
                    Text(q.question).font(.subheadline).foregroundStyle(Theme.textPrimary).fixedSize(horizontal: false, vertical: true)
                    ForEach(q.options) { o in option(q, o) }
                    HStack(spacing: 6) {
                        TextField("Type something else", text: Binding(get: { typed[q.question] ?? "" }, set: { typed[q.question] = $0 }))
                            .font(.subheadline)
                            .padding(8).background(Theme.surfaceRaised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            .submitLabel(.send)
                            .onSubmit { if oneTap { sendTyped(q) } }
                        if oneTap {
                            Button("Send") { sendTyped(q) }.font(.subheadline.weight(.semibold))
                                .disabled(pressing || !canWrite || (typed[q.question] ?? "").trimmingCharacters(in: .whitespaces).isEmpty)
                        }
                    }
                }
            }
            if card.questions.isEmpty {
                Text(card.summary.isEmpty ? "The agent asked a question." : card.summary).font(.subheadline).foregroundStyle(Theme.textPrimary)
            } else if !oneTap {
                Button("Send answers") { submitAll() }
                    .buttonStyle(DroverActionButtonStyle(tint: Theme.working, emphasized: true, centered: true))
                    .disabled(pressing || !canWrite || !card.questions.allSatisfy { value($0) != nil })
            }
        }
    }

    private func option(_ q: RequestCard.Question, _ o: RequestCard.Option) -> some View {
        let isPicked = picked[q.question]?.contains(o.label) == true
        return Button { pick(q, o) } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(q.multiSelect ? (isPicked ? "☑" : "☐") : "\(o.n)").font(Theme.mono(.footnote)).foregroundStyle(Theme.textSecondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(o.label).font(.subheadline).foregroundStyle(Theme.textPrimary).multilineTextAlignment(.leading)
                    if let d = o.description, !d.isEmpty {
                        Text(d).font(.caption).foregroundStyle(Theme.textSecondary).multilineTextAlignment(.leading)
                    }
                }
                Spacer(minLength: 0)
            }
        }
        .buttonStyle(DroverActionButtonStyle(tint: isPicked ? Theme.waiting : Theme.textSecondary, emphasized: isPicked))
        .disabled(pressing || !canWrite)
        .accessibilityLabel(o.description.map { "\(o.label), \($0)" } ?? o.label)
        .accessibilityAddTraits(isPicked ? .isSelected : [])
    }

    // MARK: actions

    private func answer(_ choice: RequestChoice) {
        Haptics.tap()
        let m = note.trimmingCharacters(in: .whitespacesAndNewlines)
        let ref = ref, card = card
        Task { await model.answerRequest(ref, card, choice, message: m.isEmpty ? nil : m) }
    }

    private func pick(_ q: RequestCard.Question, _ o: RequestCard.Option) {
        if oneTap { answer(.option(o.n)); return }
        var labels = picked[q.question] ?? []
        if q.multiSelect { if let i = labels.firstIndex(of: o.label) { labels.remove(at: i) } else { labels.append(o.label) } }
        else { labels = [o.label] }
        picked[q.question] = labels
    }

    private func sendTyped(_ q: RequestCard.Question) {
        let text = (typed[q.question] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty { answer(.text(text)) }
    }

    private func value(_ q: RequestCard.Question) -> RequestAnswerValue? {
        let text = (typed[q.question] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let labels = (picked[q.question] ?? []) + (text.isEmpty ? [] : [text])
        if labels.isEmpty { return nil }
        return q.multiSelect ? .labels(labels) : .label(labels.last!)
    }

    private func submitAll() {
        var answers: [String: RequestAnswerValue] = [:]
        for q in card.questions { if let v = value(q) { answers[q.question] = v } }
        if answers.count == card.questions.count { answer(.answers(answers)) }
    }
}

/// The composer's status row: what the session is doing, live, and Stop while it works.
struct ActivityStatusRow: View {
    let ref: SessionRef
    @Environment(AppModel.self) private var model
    @State private var stopError: String?

    var body: some View {
        if let s = model.session(for: ref), s.isWorking || !ActivityModel.activityText(s.activityRow).isEmpty {
            TimelineView(.periodic(from: .now, by: 1)) { ctx in
                HStack(spacing: 6) {
                    StateGlyph(state: model.shownState(ref), size: 11)
                    Text(line(s, now: ctx.date)).font(.caption).foregroundStyle(Theme.textSecondary).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 4)
                    if s.isWorking && s.engine != .openclaw {
                        Button {
                            Haptics.tap()
                            Task {
                                stopError = await model.interrupt(ref)
                                A11y.announce(stopError.map { "Not stopped. \($0)" } ?? "Stopped")
                            }
                        } label: {
                            HStack(spacing: 4) {
                                if model.stopping.contains(ref.key) { ProgressView().controlSize(.mini) } else { Image(systemName: "stop.fill") }
                                Text("Stop")
                            }
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .background(Theme.surfaceRaised, in: Capsule())
                            .overlay(Capsule().stroke(Theme.separator, lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)
                        .disabled(model.stopping.contains(ref.key) || !model.hasMainToken)
                        .accessibilityLabel("Stop \(s.title)'s running turn")
                    }
                }
            }
            if let stopError {
                Text(stopError).font(.caption).foregroundStyle(Theme.error)
            }
        }
    }

    private func line(_ s: SessionInfo, now: Date) -> String {
        let t = ActivityModel.activityText(s.activityRow, now: now, width: 60)
        return t.isEmpty ? s.state.words : t
    }
}
