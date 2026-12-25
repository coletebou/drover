import Foundation

/// Pure rules for answering the dialog a session shows or reports (`sessions.answer`, CONTRACT.md "Ops added
/// 2026-10-20"): which buttons a dialog gets, who may press them, and what a press came to in words.
enum DialogAnswer {
    /// One button: the `key` it sends and the words on it.
    struct Button: Equatable, Sendable, Identifiable {
        var key: String
        var title: String
        /// The option the screen has highlighted (`selected`): Enter would pick it.
        var selected: Bool
        var id: String { key }
    }

    /// Whether `item` can be answered with keys: the daemon sent keys for it and it is not a Grok bot's approval request
    /// (answered by its id) or a question to reply to in words (`answer: reply`).
    static func isAnswerable(_ item: NativeSummary.WaitingItem) -> Bool {
        item.approval == nil && item.answer != "approval" && item.answer != "reply" && !(item.keys ?? []).isEmpty
    }

    /// The buttons for a dialog, in the daemon's key order (`keys`: display order, y/n only where the prompt takes them).
    /// A numbered key shows its option's label whole; `y` and `n` show as Yes and No only when the dialog lists no
    /// options (with options, the numbered buttons already say it); any other key shows as sent. No keys, no buttons.
    static func buttons(dialog: SessionDialog?, keys: [String]?) -> [Button] {
        let options = dialog?.options ?? []
        var seen = Set<String>()
        var out: [Button] = []
        for raw in keys ?? [] {
            let key = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !key.isEmpty, seen.insert(key).inserted else { continue }
            if let n = Int(key) {
                let option = options.first { $0.n == n }
                let label = option?.label.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                out.append(Button(key: key, title: label.isEmpty ? "Option \(n)" : label, selected: option?.selected == true))
            } else if key.lowercased() == "y" || key.lowercased() == "n" {
                if options.isEmpty { out.append(Button(key: key, title: key.lowercased() == "y" ? "Yes" : "No", selected: false)) }
            } else {
                out.append(Button(key: key, title: key, selected: false))
            }
        }
        return out
    }

    /// The buttons for `item`: a request its hook holds is answered by its id, so an approval is Allow and Deny (keys
    /// `allow` and `deny`, sent as a decision) and a question its options by number (the daemon maps the digit to that
    /// option of the request); never the dialog's own keys beside them. Without a request, the dialog's keys.
    static func buttons(for item: NativeSummary.WaitingItem) -> [Button] {
        guard let r = item.request else { return buttons(dialog: item.dialog, keys: item.keys) }
        if r.isApproval { return [Button(key: "allow", title: "Allow", selected: true), Button(key: "deny", title: "Deny", selected: false)] }
        return (item.dialog?.options ?? []).compactMap { o in
            let label = o.label.trimmingCharacters(in: .whitespacesAndNewlines)
            return (1...9).contains(o.n) && !label.isEmpty ? Button(key: String(o.n), title: label, selected: false) : nil
        }
    }

    /// Short 2-3 button prompts (e.g. Enter/Escape, Yes/No, Allow/Deny) fit side-by-side on one row so they don't
    /// eat vertical screen space on a phone.
    static func prefersHorizontalLayout(_ buttons: [Button]) -> Bool {
        (2...3).contains(buttons.count) && buttons.allSatisfy { $0.title.count <= 14 }
    }

    /// The question to show above the buttons: the dialog's, else the waiting item's headline.
    static func question(_ item: NativeSummary.WaitingItem) -> String? {
        // A request says what it asks itself: "Bash: npm test", or the question.
        if let r = item.request, r.isApproval { return [r.tool, r.summary].compactMap { $0 }.joined(separator: ": ") }
        let q = item.dialog?.question.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !q.isEmpty { return q }
        let h = item.headline?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return h.isEmpty ? nil : h
    }

    /// The words of the key that was pressed: its option's label, "Yes" or "No" for y and n, else the key.
    static func label(forKey key: String, dialog: SessionDialog?) -> String {
        if key == "allow" { return "Allow" }
        if key == "deny" { return "Deny" }
        return buttons(dialog: dialog, keys: [key]).first?.title
            ?? (key.lowercased() == "y" ? "Yes" : key.lowercased() == "n" ? "No" : key)
    }

    /// What a press came to, in one line. A refusal (the screen changed, or nothing waits) is a normal answer: its
    /// reason, in the daemon's words, so the owner can read the dialog again.
    static func outcome(_ result: Result<SessionAnswerResult, Error>, key: String, dialog: SessionDialog?)
        -> (text: String, isError: Bool, isWarning: Bool) {
        switch result {
        case .success(let r):
            if r.refused == true || r.ok == false {
                return ("Not answered: \(trimmed(r.reason ?? r.error ?? "")).", true, false)
            }
            let answered = "Answered \"\(label(forKey: key, dialog: dialog))\"."
            if r.screenState == "dialog" { return ("\(answered) A dialog is still on screen.", false, true) }
            return (answered, false, false)
        case .failure(let error):
            return ("Not answered: \(trimmed(error.localizedDescription)).", true, false)
        }
    }

    private static func trimmed(_ s: String) -> String {
        let t = s.trimmingCharacters(in: CharacterSet(charactersIn: " .\n"))
        return t.isEmpty ? "the daemon refused" : t
    }
}
