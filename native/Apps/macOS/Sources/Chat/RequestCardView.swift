import DroverKit
import SwiftUI

/// A request a session's hook holds, answered by its id (AppModel.answerRequest), in place of the dialog's keys: an
/// approval shows its tool, summary and detail (folded past 15 lines) with Allow, Deny and Deny with a note; a question
/// shows its options with their descriptions and a field for the owner's own words. A refusal stays on the card.
///
/// Styles as DialogAnswerView: `.card` at the bottom of Chat, `.bar` above Screen's pane, `.inline` in a board row
/// (Allow and Deny, or the options, only when the row shows all of it; else Open reads it whole).
struct RequestCardView: View {
    let session: SessionItem
    let request: AgentRequest
    var style: DialogAnswerView.Style = .card
    @Environment(AppModel.self) private var model
    @State private var full = false
    @State private var note: String? = nil
    @State private var words: String? = nil
    @FocusState private var fieldFocused: Bool

    private var busy: Bool { model.answering[session.key] != nil }
    private var notice: AnswerNote? { model.answerNotice[session.key] }
    private var title: String { request.kind == .question ? "Asks you" : "Asks to \(request.headline.prefix(1).lowercased() + request.headline.dropFirst())" }
    /// Whether a row may answer it in one tap: an approval whose detail it shows whole, or one question to pick from.
    private var oneTap: Bool {
        request.kind == .approval ? (RequestText.detail(request, full: true)?.lines ?? 1) <= 6 : request.singleQuestion != nil
    }

    var body: some View {
        switch style {
        case .card: card
        case .bar: card.padding(.horizontal, 4)
        case .inline: inline
        }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: request.kind == .question ? "questionmark.bubble" : "hand.raised").foregroundStyle(Theme.amber).accessibilityHidden(true)
                Text(title).font(.headline).foregroundStyle(Theme.ink)
                if let tool = request.tool, request.kind == .approval { Text(tool).font(.caption.monospaced()).foregroundStyle(Theme.ink3) }
                if let from = request.from { Text("(\(from))").font(.caption).foregroundStyle(Theme.ink3) }
                Spacer()
                if busy { ProgressView().controlSize(.small) }
            }
            if request.kind == .approval { approval } else { question }
            if let notice { Text(notice.text).font(.callout).foregroundStyle(notice.isError ? Theme.brick : Theme.ink3).textSelection(.enabled).lineLimit(4) }
            Text(request.answer == "keys" ? "No hook waits on it any more: the answer is typed into its dialog, if that is still on its screen."
                 : "Its hook waits on this answer: the dialog closes by itself. Its terminal can still answer it; the first answer wins.")
                .font(.caption).foregroundStyle(Theme.ink3)
        }
        .padding(12)
        .background(Theme.wash(Theme.amber), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.amber.opacity(0.55), lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(title). \(request.summary)")
    }

    @ViewBuilder private var approval: some View {
        if !request.summary.isEmpty { Text(request.summary).font(.callout.monospaced()).foregroundStyle(Theme.ink).textSelection(.enabled) }
        if let d = RequestText.detail(request, full: full) {
            ScrollView { Text(d.text).font(.caption.monospaced()).foregroundStyle(Theme.ink).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }
                .frame(maxHeight: 220)
                .padding(8).background(Theme.bg2, in: RoundedRectangle(cornerRadius: 6))
            if d.lines > RequestText.detailLines { Button(full ? "Fold" : "Show all \(d.lines) lines") { full.toggle() }.buttonStyle(.link) }
        }
        HStack(spacing: 8) {
            Button("Allow") { answer(.allow) }.buttonStyle(AnswerButtonStyle(kind: .confirm, selected: false)).help("Allow \(request.tool ?? "it"), this once")
            Button("Deny") { answer(.deny(message: note)) }.buttonStyle(AnswerButtonStyle(kind: .cancel, selected: false)).help(note == nil ? "Deny it" : "Deny it, and send the note")
            if note == nil { Button("Deny with a note…") { note = ""; fieldFocused = true }.buttonStyle(.link) }
            Spacer(minLength: 0)
        }
        .disabled(busy)
        if note != nil {
            TextField("Why not, or what to do instead (sent with Deny)", text: Binding(get: { note ?? "" }, set: { note = $0 }))
                .textFieldStyle(.roundedBorder).focused($fieldFocused).onSubmit { answer(.deny(message: note)) }
        }
    }

    @ViewBuilder private var question: some View {
        let q = request.questions.first
        Text(q?.question ?? request.summary).foregroundStyle(Theme.ink).textSelection(.enabled).lineLimit(6)
        if let one = request.singleQuestion {
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(one.options.enumerated()), id: \.offset) { i, o in
                    Button { answer(.option(i + 1)) } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("\(i + 1). \(o.label)").multilineTextAlignment(.leading)
                            if let d = o.description { Text(d).font(.caption).foregroundStyle(Theme.ink3) }
                        }.frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(AnswerButtonStyle(kind: .option, selected: false, fill: true))
                }
            }
            .disabled(busy)
            if words != nil {
                HStack(spacing: 8) {
                    TextField("Your answer, in your own words", text: Binding(get: { words ?? "" }, set: { words = $0 }))
                        .textFieldStyle(.roundedBorder).focused($fieldFocused).onSubmit { sendWords() }
                    Button("Send") { sendWords() }.disabled((words ?? "").trimmingCharacters(in: .whitespaces).isEmpty || busy)
                }
            }
        } else {
            Text("It asks more than one thing: answer it in the browser's card or in its terminal.").font(.callout).foregroundStyle(Theme.ink3)
        }
        HStack(spacing: 8) {
            if request.singleQuestion != nil, words == nil { Button("Answer in your own words…") { words = ""; fieldFocused = true }.buttonStyle(.link) }
            Button("Dismiss") { answer(.deny()) }.buttonStyle(.link).help("Dismiss the question (Esc in its terminal)")
            Spacer(minLength: 0)
        }
        .disabled(busy)
    }

    private var inline: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(request.kind == .question ? (request.questions.first?.question ?? request.summary) : "\(request.headline): \(request.summary)")
                .font(.caption).foregroundStyle(Theme.ink).lineLimit(3)
            FlowLayout(spacing: 5) {
                if !oneTap {
                    Button("Open to answer") { model.select(session) }.buttonStyle(AnswerButtonStyle(kind: .other, selected: false, compact: true))
                } else if request.kind == .approval {
                    Button("Allow") { answer(.allow) }.buttonStyle(AnswerButtonStyle(kind: .confirm, selected: false, compact: true))
                    Button("Deny") { answer(.deny()) }.buttonStyle(AnswerButtonStyle(kind: .cancel, selected: false, compact: true))
                } else if let one = request.singleQuestion {
                    ForEach(Array(one.options.enumerated()), id: \.offset) { i, o in
                        Button(o.label.count > 22 ? String(o.label.prefix(21)) + "…" : o.label) { answer(.option(i + 1)) }
                            .buttonStyle(AnswerButtonStyle(kind: .option, selected: false, compact: true)).help(o.label)
                    }
                }
            }
            .disabled(busy)
            if let notice { Text(notice.text).font(.caption).foregroundStyle(notice.isError ? Theme.brick : Theme.ink3).lineLimit(3) }
        }
    }

    private func sendWords() {
        let t = (words ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        answer(.words(t))
    }

    private func answer(_ choice: RequestChoice) {
        let s = session
        Task { await model.answerRequest(s, choice: choice) }
    }
}
