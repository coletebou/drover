import DroverKit
import Foundation

/// A file queued in the composer.
struct Attachment: Identifiable, Equatable, Sendable {
    enum Status: Equatable, Sendable {
        case uploading
        /// Absolute path on the session's host.
        case ready(String)
        case failed(String)
    }
    let id = UUID()
    var name: String
    var status: Status

    var readyPath: String? {
        if case .ready(let p) = status { return p }
        return nil
    }
}

enum ComposerLogic {
    static let maxUploadBytes = 20 * 1024 * 1024

    static func hostLabel(_ host: String) -> String {
        host.isEmpty || host == "local" ? "this machine" : host
    }

    /// What the composer says after a delivered message the daemon warned about (`MessageResult.warning`): the warning
    /// as shown, and the text to offer to type into the pane instead ("Send to pane": `tmux.send` of the same text),
    /// only when the session has a pane. nil when there is no warning.
    static func warningNotice(_ warning: String?, body: String, hasPane: Bool) -> (text: String, paneText: String?)? {
        guard let warning = warning?.trimmingCharacters(in: .whitespacesAndNewlines), !warning.isEmpty else { return nil }
        return (warning, hasPane ? body : nil)
    }

    /// What a refused send says (the text stays in the editor): for a dialog, what the agent asks, and its options when
    /// no answer buttons come up for them (a question answered with a message, or no screen hash); else the reason.
    static func refusalText(_ r: AgentSendResult) -> String {
        guard r.isBlockedRefusal else { return "Not sent: \(r.reason ?? "the daemon refused it")" }
        var out = "Not sent: it is waiting on you."
        if let q = r.question { out += " It asks: \(q)" }
        if DialogResolver.reading(fromSend: r) == nil, !r.options.isEmpty {
            out += " (" + r.options.map { "\($0.n) \($0.label)" }.joined(separator: " · ") + ")"
        }
        return out
    }

    /// The receipt after a delivered send: "Sent", "Queued: read at its next step", "Ran /compact in its terminal",
    /// with where it went when the daemon routed it to another host, and the daemon's note (or an older manager's reply).
    static func receiptText(_ r: AgentSendResult) -> String {
        var out = r.receipt ?? "Sent"
        if let host = r.routedTo, !host.isEmpty { out += " (on \(host))" }
        if let note = r.note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty { out += ". \(note)" }
        return out
    }

    /// Same wording as the web UI: the text, then a pointer to the uploaded files.
    static func compose(text: String, attachmentPaths: [String], host: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !attachmentPaths.isEmpty else { return text }
        let n = attachmentPaths.count
        var out = trimmed.isEmpty ? "" : "\(trimmed)\n\n"
        out += "Attached file\(n > 1 ? "s" : "") on \(hostLabel(host)) (read \(n > 1 ? "them" : "it") with the Read tool):\n"
        out += attachmentPaths.map { "- \($0)" }.joined(separator: "\n")
        return out
    }
}
