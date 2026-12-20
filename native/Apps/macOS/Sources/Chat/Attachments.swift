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

    /// What the composer says after a delivered message the daemon warned about (`MessageResult.warning`, an older
    /// daemon's slash command through the inbox): the warning as shown, and the text to offer for the pane (Terminal's
    /// paste field, the one place pasting is offered), only when the session has a pane. nil when there is no warning.
    static func warningNotice(_ warning: String?, body: String, hasPane: Bool) -> (text: String, paneText: String?)? {
        guard let warning = warning?.trimmingCharacters(in: .whitespacesAndNewlines), !warning.isEmpty else { return nil }
        return (warning, hasPane ? body : nil)
    }

    /// What came of a send, for the composer: the request it ran into (its card takes the composer's place), another
    /// refusal (offer Send anyway), or sent, with an older daemon's warning (offer the text to Terminal's paste field).
    enum SendOutcome: Equatable {
        case request(SessionRequest)
        case refused(String)
        /// `waitingOn`: delivered to a session that waits on a request; it runs after that request is answered.
        case sent(warning: SendWarning?, waitingOn: SessionRequest?)
    }

    struct SendWarning: Equatable {
        var text: String
        var terminalText: String?
    }

    static func outcome(_ r: MessageResult, body: String, hasPane: Bool) -> SendOutcome {
        if r.refusedForRequest, let request = r.delivery?.request, request.isCard { return .request(request) }
        if r.refused { return .refused(r.receipt.text) }
        let w = warningNotice(r.warning, body: body, hasPane: hasPane)
        return .sent(warning: w.map { SendWarning(text: $0.text, terminalText: $0.paneText) }, waitingOn: r.delivery?.waitingOn)
    }

    /// What the composer adds when the message waits behind a request.
    static func waitingNote(_ r: SessionRequest) -> String {
        let what = [r.tool, r.summary.map { "(\($0))" }].compactMap { $0 }.joined(separator: " ")
        return "Delivered: it runs after \(what.isEmpty ? "its request" : what) is answered."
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
