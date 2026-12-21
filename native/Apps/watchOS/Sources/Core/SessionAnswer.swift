import Foundation

/// What `sessions.answer` came to. A refusal is a normal answer: show the reason and refresh.
enum SessionAnswerResult: Sendable, Equatable {
    /// The key reached the dialog.
    case answered(key: String)
    /// The daemon refused: no dialog shows, or the screen changed since it was read (`expect` no longer matches).
    case refused(reason: String)
}

/// One button of a session's dialog: the key `sessions.answer` takes, and what it does.
struct AnswerChoice: Sendable, Equatable, Hashable, Identifiable {
    var key: String
    var label: String
    var selected: Bool
    var id: String { key }
}

/// How the detail view answers a waiting session (`answer` from the daemon), and the words around it. Pure.
enum AnswerFormat {
    /// The keys `sessions.answer` accepts that answer a dialog. Up, Down, Tab and Space move or tick inside it and are
    /// left to the Mac and iPhone.
    private static let answerKeys: Set<String> = ["Enter", "Escape", "y", "n", "1", "2", "3", "4", "5", "6", "7", "8", "9"]

    enum Mode: Equatable, Sendable {
        /// A question: answered with a message (ReplyBar), the way it always was.
        case reply
        /// A dialog: answered with one key, for the screen the daemon showed (`hash`).
        case keys(choices: [AnswerChoice], hash: String)
        /// A request the session's hook holds, answered by its id: Allow and Deny, or a question's options.
        case request(choices: [AnswerChoice], request: RequestBrief)
        /// No buttons, and why: no main token, no screen to answer for, nothing to press.
        case blocked(String)
    }

    /// `answer == "keys"` answers with `sessions.answer`; everything else (`reply`, none, an unknown value) replies.
    /// An approval request has its own card and never comes here.
    static func mode(for item: WaitingItem, canAnswer: Bool) -> Mode {
        // A request the hook holds comes first (the strip keeps answer "keys" for older watches).
        if let r = item.request, r.isAnswerable {
            if !canAnswer { return .blocked("Answer on your iPhone") }
            let list = requestChoices(for: item, request: r)
            if list.isEmpty { return .blocked("Answer this one on your iPhone: its options are not shown here.") }
            return .request(choices: list, request: r)
        }
        guard item.answer == "keys" else { return .reply }
        if !canAnswer { return .blocked("Answer on your iPhone") }
        guard let hash = item.hash, !hash.isEmpty else { return .blocked("Answer this one on your iPhone: its screen is not known here.") }
        let list = choices(for: item)
        if list.isEmpty { return .blocked("Answer this one on your iPhone: it shows no choices here.") }
        return .keys(choices: list, hash: hash)
    }

    /// The daemon's `keys` in its display order, labelled from `dialog.options`. Numbered options are the choices; y,
    /// n, Enter and Escape are offered only when the dialog lists no numbered option they would repeat. Without
    /// `keys`, the dialog's own options (1 to 9) stand in.
    static func choices(for item: WaitingItem) -> [AnswerChoice] {
        let options = item.dialog?.options ?? []
        let label = { (n: Int) -> String? in
            options.first { $0.n == n }.map { $0.label.trimmingCharacters(in: .whitespacesAndNewlines) }.flatMap { $0.isEmpty ? nil : $0 }
        }
        let selected = { (n: Int) -> Bool in options.first { $0.n == n }?.selected == true }
        var keys = (item.keys ?? []).filter { answerKeys.contains($0) }
        if item.keys == nil { keys = options.map { String($0.n) }.filter { answerKeys.contains($0) } }
        var seen = Set<String>()
        keys = keys.filter { seen.insert($0).inserted }
        let numbered = keys.filter { Int($0) != nil }
        let list: [String] = numbered.isEmpty ? keys : numbered
        return list.map { key in
            if let n = Int(key) {
                return AnswerChoice(key: key, label: label(n) ?? "Option \(n)", selected: selected(n))
            }
            let highlighted = options.first { $0.selected == true }.flatMap { label($0.n) }
            switch key {
            case "y": return AnswerChoice(key: key, label: "Yes", selected: false)
            case "n": return AnswerChoice(key: key, label: "No", selected: false)
            case "Enter": return AnswerChoice(key: key, label: highlighted ?? "Enter", selected: highlighted != nil)
            default: return AnswerChoice(key: key, label: key, selected: false)
            }
        }
    }

    /// An approval: Allow, Deny (sent as `decision`). A question: its options by number (sent as the option's digit, which
    /// the daemon reads as that option of the request); the watch offers no free text, the iPhone does.
    static func requestChoices(for item: WaitingItem, request r: RequestBrief) -> [AnswerChoice] {
        if r.isApproval {
            return [AnswerChoice(key: "allow", label: "Allow", selected: true), AnswerChoice(key: "deny", label: "Deny", selected: false)]
        }
        return (item.dialog?.options ?? []).compactMap { o in
            let label = o.label.trimmingCharacters(in: .whitespacesAndNewlines)
            guard (1...9).contains(o.n), !label.isEmpty else { return nil }
            return AnswerChoice(key: String(o.n), label: label, selected: false)
        }
    }

    /// What a request asks, in one line: "Bash: rm -rf dist", or the question.
    static func requestLine(_ r: RequestBrief, item: WaitingItem) -> String {
        if r.isQuestion { return (r.summary?.isEmpty == false ? r.summary : nil) ?? question(of: item) }
        let tool = r.tool ?? "A tool"
        return r.summary.map { "\(tool): \($0)" } ?? tool
    }

    /// The dialog's own question, else the headline: what the buttons answer.
    static func question(of item: WaitingItem) -> String {
        let q = item.dialog?.question.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return q.isEmpty ? item.headline : q
    }

    /// "Answered "Yes"." / "Not answered: the screen changed since you read it; read it again."
    static func outcome(_ result: Result<SessionAnswerResult, Error>, choice: AnswerChoice) -> (text: String, isError: Bool) {
        switch result {
        case .success(.answered): return ("Answered \"\(choice.label)\".", false)
        case .success(.refused(let reason)): return ("Not answered: \(trimmed(reason)).", true)
        case .failure(let error):
            let m = (error as? WatchClientError)?.message ?? "Send failed"
            return ("Not answered: \(trimmed(m)).", true)
        }
    }

    private static func trimmed(_ s: String) -> String {
        let t = s.trimmingCharacters(in: CharacterSet(charactersIn: " .\n"))
        return t.isEmpty ? "the daemon refused" : t
    }
}

enum AnswerPhase: Equatable, Sendable {
    case idle
    /// The key was pressed and is on its way.
    case sending(String)
    /// Answered: the buttons go (the dialog is gone, or about to be).
    case answered(String)
    /// Refused or not sent: the reason, and the buttons stay (the screen was refreshed, so the next press answers what shows).
    case failed(String)
}

/// Pure state machine for a dialog's buttons: one press at a time, and no second key once one took.
struct AnswerFlow: Equatable, Sendable {
    private(set) var phase: AnswerPhase = .idle

    var isBusy: Bool {
        if case .sending = phase { return true }
        return false
    }

    var showsButtons: Bool {
        if case .answered = phase { return false }
        return true
    }

    var sending: String? {
        if case .sending(let k) = phase { return k }
        return nil
    }

    /// The key to send, or nil while one is on its way or after the dialog was answered.
    mutating func press(_ key: String) -> String? {
        switch phase {
        case .sending, .answered: return nil
        case .idle, .failed:
            phase = .sending(key)
            return key
        }
    }

    mutating func finished(_ result: Result<SessionAnswerResult, Error>, choice: AnswerChoice) {
        guard case .sending = phase else { return }
        let o = AnswerFormat.outcome(result, choice: choice)
        phase = o.isError ? .failed(o.text) : .answered(o.text)
    }
}
