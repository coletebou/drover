import DroverKit
import Foundation

/// The words around a request card and a send (CONTRACT "One session"), shared by the detail screen, its notices and
/// the logic tests. Pure.
enum RequestText {
    /// "allowed", "denied", "answered Amber": what an answer did, in a few words.
    static func answered(_ a: RequestAnswer) -> String {
        if let d = a.decision { return d == "allow" ? "allowed" : d == "deny" ? "denied" : d }
        let labels = (a.answers ?? [:]).values.map { v -> String in
            switch v {
            case .label(let l): l
            case .labels(let ls): ls.joined(separator: ", ")
            }
        }
        return labels.isEmpty ? "answered" : "answered \(labels.sorted().joined(separator: "; "))"
    }

    /// Where the answer goes, under the card.
    static func via(_ card: RequestCard, name: String) -> String {
        switch card.answer {
        case "hook": "Answered through \(name)'s hook: nothing is typed into its pane."
        case "keys": "Answered with keys in its pane, after a check that the dialog is still the one shown."
        case "gateway": "Answered through its gateway."
        default: "Answered by its id."
        }
    }

    /// A message delivered to a session that waits on a request: it runs after that request.
    static func waiting(_ r: SessionRequest) -> String {
        let what = [r.tool, r.summary.map { "(\($0))" }].compactMap { $0 }.joined(separator: " ")
        return "Delivered: it runs after \(what.isEmpty ? "its request" : what) is answered."
    }

    /// The header chip: what kind of wait it is, or the state's words.
    static func chip(_ state: SessionState, card: RequestCard?) -> String {
        if state == .needsYou, let card { return card.isApproval ? "Needs your approval" : "Asks you" }
        return state.words.prefix(1).uppercased() + state.words.dropFirst()
    }

    /// What came of a send, for the composer: the request it ran into (its card takes the composer's place), another
    /// refusal (offer Send anyway), or sent (with what it waits behind, if anything).
    enum Outcome: Equatable {
        case request(SessionRequest)
        case refused(String)
        case sent(waitingOn: SessionRequest?)
    }

    static func outcome(_ r: MessageResult) -> Outcome {
        if r.refusedForRequest, let request = r.outcome?.request, request.isCard { return .request(request) }
        if r.refused { return .refused(r.receipt.text) }
        return .sent(waitingOn: r.outcome?.waitingOn)
    }
}
