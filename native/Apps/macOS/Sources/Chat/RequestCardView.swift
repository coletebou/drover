import DroverKit
import SwiftUI

/// What a session waits on, answered by its id (CONTRACT "One session": `sessions.answer { request, decision | answers }`).
/// It replaces the composer: an approval shows its title, tool, summary and the whole command or diff (folded past 15
/// lines), an optional note, then Allow and Deny; a question shows each option with its description, and "Type something
/// else". One click answers; the card then goes, and the daemon closes the dialog in the pane (through the hook, or with
/// keys after a screen check). A request answered elsewhere first (in the pane, another client) comes back refused: the
/// card goes all the same and says so.
///
/// Styles: `.card` in Chat, `.inline` on a board row (an approval's buttons, a one-question request's options).
struct RequestCardView: View {
    enum Style { case card, inline }

    let session: SessionItem
    let card: RequestCard
    var style: Style = .card
    /// "Write a message instead": show the composer under the card (its send goes past the request).
    var onWriteInstead: (() -> Void)? = nil

    @Environment(AppModel.self) private var model
    @State private var note = ""
    @State private var showNote = false
    @State private var showAllDetail = false
    /// Question text -> the labels picked (a multi-select question, or several questions answered together).
    @State private var picked: [String: [String]] = [:]
    /// Question text -> the "Type something else" text.
    @State private var typed: [String: String] = [:]
    @FocusState private var typingFocus: String?

    private var pressing: Bool { model.answering[session.key] != nil }
    private var notice: AnswerNote? { model.answerNotice[session.key] }
    /// One single-select question: a click on an option answers at once.
    private var answersInOneClick: Bool { card.questions.count == 1 && !card.questions[0].multiSelect }

    var body: some View {
        switch style {
        case .card: full
        case .inline: inline
        }
    }

    // MARK: the card

    private var full: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            if card.isApproval { approvalBody } else { questionBody }
            if let notice { Text(notice.text).font(.callout).foregroundStyle(notice.isError ? Theme.brick : Theme.ink3).textSelection(.enabled) }
            footer
        }
        .padding(12)
        .background(Theme.wash(Theme.amber), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.amber.opacity(0.55), lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(session.name) \(card.isApproval ? "asks to run \(card.tool ?? "a tool")" : "asks a question"): \(card.summary)")
    }

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            StateGlyph(state: .needsYou, size: 13)
            Text(card.title).font(.headline).foregroundStyle(Theme.ink)
            if let tool = card.tool, tool != card.title, card.isApproval {
                Text(tool).font(Theme.mono).foregroundStyle(Theme.ink3)
            }
            if !card.isApproval, let h = card.questions.first?.header, !h.isEmpty, card.questions.count == 1 {
                Text(h).font(.caption.weight(.medium)).foregroundStyle(Theme.ink2)
                    .padding(.horizontal, 6).padding(.vertical, 1)
                    .background(Capsule().fill(Theme.bg3))
            }
            Spacer(minLength: 4)
            if pressing { ProgressView().controlSize(.small) }
            if let at = card.askedAt?.date {
                Text("asked \(BoardFormat.relative(at))").font(.caption).foregroundStyle(Theme.ink4)
            }
        }
    }

    // MARK: approval

    private var approvalBody: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !card.summary.isEmpty {
                Text(card.summary).font(Theme.monoBody).foregroundStyle(Theme.ink).textSelection(.enabled)
                    .lineLimit(4).fixedSize(horizontal: false, vertical: true)
            }
            if let detail = card.detail, !detail.isEmpty, detail != card.summary { detailView(detail) }
            if showNote {
                TextField("A note for the agent (sent with Allow or Deny)", text: $note, axis: .vertical)
                    .textFieldStyle(.roundedBorder).lineLimit(1...4)
            }
            HStack(spacing: 8) {
                ForEach(card.choices, id: \.id) { c in
                    Button { answer(.decision(c.id)) } label: { Text(c.label ?? c.id).frame(minWidth: 56) }
                        .buttonStyle(AnswerButtonStyle(kind: c.id == "allow" ? .confirm : (c.id == "deny" ? .cancel : .other), selected: c.id == "allow"))
                        .disabled(pressing)
                        .help(c.id == "allow" ? "Allow this \(card.tool ?? "tool") call" : c.id == "deny" ? "Deny it; the agent hears why if you add a note" : c.label ?? c.id)
                        .accessibilityLabel("\(c.label ?? c.id): \(card.summary)")
                }
                if !showNote {
                    Button("Add a note") { showNote = true }.buttonStyle(.link).font(.callout)
                }
                Spacer(minLength: 0)
            }
        }
    }

    private func detailView(_ detail: String) -> some View {
        let lines = detail.split(separator: "\n", omittingEmptySubsequences: false)
        let folded = lines.count > RequestCard.foldLines && !showAllDetail
        let shown = folded ? lines.prefix(RequestCard.foldLines).joined(separator: "\n") : detail
        return VStack(alignment: .leading, spacing: 4) {
            ScrollView(.horizontal, showsIndicators: false) {
                Text(shown).font(Theme.monoSmall).foregroundStyle(Theme.ink2).textSelection(.enabled)
                    .fixedSize(horizontal: true, vertical: true)
                    .padding(8)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.bg2, in: RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(Theme.line, lineWidth: 1))
            if lines.count > RequestCard.foldLines {
                Button(showAllDetail ? "Fold" : "Show all \(lines.count) lines") { showAllDetail.toggle() }
                    .buttonStyle(.link).font(.caption)
            }
        }
    }

    // MARK: question

    private var questionBody: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(card.questions, id: \.question) { q in
                VStack(alignment: .leading, spacing: 6) {
                    if card.questions.count > 1, let h = q.header, !h.isEmpty {
                        Text(h).font(.caption.weight(.semibold)).foregroundStyle(Theme.ink3)
                    }
                    Text(q.question).foregroundStyle(Theme.ink).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    ForEach(q.options) { o in optionRow(q, o) }
                    otherField(q)
                }
            }
            if card.questions.isEmpty {
                Text(card.summary.isEmpty ? "The agent asked a question." : card.summary).foregroundStyle(Theme.ink)
            }
            if !answersInOneClick && !card.questions.isEmpty {
                HStack {
                    Button("Send answers") { submitAll() }
                        .buttonStyle(AnswerButtonStyle(kind: .confirm, selected: true))
                        .disabled(pressing || !allAnswered)
                        .help(allAnswered ? "Send every answer" : "Answer each question first")
                    Spacer()
                }
            }
        }
    }

    private func optionRow(_ q: RequestCard.Question, _ o: RequestCard.Option) -> some View {
        let isPicked = picked[q.question]?.contains(o.label) == true
        return Button { pick(q, o) } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(q.multiSelect ? (isPicked ? "☑" : "☐") : "\(o.n)").font(Theme.mono).foregroundStyle(Theme.ink3).frame(minWidth: 14)
                VStack(alignment: .leading, spacing: 2) {
                    Text(o.label).foregroundStyle(Theme.ink).multilineTextAlignment(.leading)
                    if let d = o.description, !d.isEmpty {
                        Text(d).font(.caption).foregroundStyle(Theme.ink3).multilineTextAlignment(.leading)
                    }
                }
                Spacer(minLength: 4)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(AnswerButtonStyle(kind: .option, selected: isPicked, fill: true))
        .disabled(pressing)
        .help(answersInOneClick ? "Answer \(o.label)" : (q.multiSelect ? "Tick \(o.label)" : "Pick \(o.label)"))
        .accessibilityLabel(o.description.map { "\(o.label), \($0)" } ?? o.label)
        .accessibilityAddTraits(isPicked ? .isSelected : [])
    }

    private func otherField(_ q: RequestCard.Question) -> some View {
        HStack(spacing: 8) {
            TextField("Type something else", text: Binding(get: { typed[q.question] ?? "" }, set: { typed[q.question] = $0 }))
                .textFieldStyle(.roundedBorder)
                .focused($typingFocus, equals: q.question)
                .onSubmit { if answersInOneClick { sendTyped(q) } }
            if answersInOneClick {
                Button("Send") { sendTyped(q) }
                    .disabled(pressing || (typed[q.question] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
    }

    private var footer: some View {
        HStack(spacing: 8) {
            Text(viaNote).font(.caption).foregroundStyle(Theme.ink4)
            Spacer()
            if let onWriteInstead {
                Button("Write a message instead") { onWriteInstead() }.buttonStyle(.link).font(.caption)
                    .help("Show the composer: a message sent now goes past this request")
            }
        }
    }

    /// Where the answer goes: through the hook (no keys), or as keys after a screen check.
    private var viaNote: String {
        switch card.answer {
        case "hook": "Answered through \(session.name)'s hook: nothing is typed into its pane."
        case "keys": "Answered with keys in its pane, after a check that the dialog is still the one shown."
        case "gateway": "Answered through its gateway."
        default: "Answered by id."
        }
    }

    // MARK: inline (a board row)

    private var inline: some View {
        FlowLayout(spacing: 5) {
            if card.isApproval {
                ForEach(card.choices, id: \.id) { c in
                    Button(c.label ?? c.id) { answer(.decision(c.id)) }
                        .buttonStyle(AnswerButtonStyle(kind: c.id == "allow" ? .confirm : .cancel, selected: false, compact: true))
                        .disabled(pressing)
                        .help("\(c.label ?? c.id): \(card.summary)")
                }
            } else if answersInOneClick {
                ForEach(card.questions[0].options) { o in
                    Button(o.label.count > 22 ? String(o.label.prefix(21)) + "…" : o.label) { answer(.option(o.n)) }
                        .buttonStyle(AnswerButtonStyle(kind: .option, selected: false, compact: true))
                        .disabled(pressing)
                        .help(o.description.map { "\(o.label): \($0)" } ?? o.label)
                }
            } else {
                Button("Answer") { model.select(session); model.detailTab = .chat }
                    .buttonStyle(AnswerButtonStyle(kind: .confirm, selected: false, compact: true))
                    .help("Open the questions")
            }
        }
    }

    // MARK: actions

    private func answer(_ choice: RequestChoice) {
        let s = session, c = card
        let message = note.trimmingCharacters(in: .whitespacesAndNewlines)
        Task { await model.answerRequest(s, c, choice, message: message.isEmpty ? nil : message) }
    }

    private func pick(_ q: RequestCard.Question, _ o: RequestCard.Option) {
        if answersInOneClick { answer(.option(o.n)); return }
        var labels = picked[q.question] ?? []
        if q.multiSelect {
            if let i = labels.firstIndex(of: o.label) { labels.remove(at: i) } else { labels.append(o.label) }
        } else {
            labels = [o.label]
        }
        picked[q.question] = labels
        typed[q.question] = nil
    }

    private func sendTyped(_ q: RequestCard.Question) {
        let text = (typed[q.question] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        answer(.text(text))
    }

    /// Every question has a pick or typed text.
    private var allAnswered: Bool { card.questions.allSatisfy { answerValue($0) != nil } }

    private func answerValue(_ q: RequestCard.Question) -> RequestAnswerValue? {
        let text = (typed[q.question] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let labels = (picked[q.question] ?? []) + (text.isEmpty ? [] : [text])
        if labels.isEmpty { return nil }
        return q.multiSelect ? .labels(labels) : .label(labels.last!)
    }

    private func submitAll() {
        var answers: [String: RequestAnswerValue] = [:]
        for q in card.questions { if let v = answerValue(q) { answers[q.question] = v } }
        guard answers.count == card.questions.count else { return }
        answer(.answers(answers))
    }
}
