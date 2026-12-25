import DroverKit
import Foundation

/// What a request card says (pure): the done line of a receipt, and which lines of a long detail it shows first.
enum RequestText {
    /// Lines of an approval's detail the card shows before "Show all".
    static let detailLines = 15

    /// "Allowed Bash", "Denied Bash", "Dismissed the question", "Answered: Pear"; "(typed into its dialog)" when no hook
    /// waited on it any more and the daemon typed the answer.
    static func done(_ r: AgentRequest, choice: RequestChoice, via: String?) -> String {
        let how = via == "keys" ? " (typed into its dialog)" : ""
        switch choice {
        case .allow: return "allowed \(r.tool ?? "it")\(how)"
        case .deny: return (r.kind == .question ? "dismissed the question" : "denied \(r.tool ?? "it")") + how
        case .option(let n):
            let label = r.singleQuestion.flatMap { n >= 1 && n <= $0.options.count ? $0.options[n - 1].label : nil } ?? "option \(n)"
            return "answered \(label)\(how)"
        case .words(let t): return "answered \(t)\(how)"
        }
    }

    /// The detail as the card shows it: the first `detailLines` lines unless `full`, and how many lines it has.
    static func detail(_ r: AgentRequest, full: Bool) -> (text: String, lines: Int)? {
        guard let d = r.extraDetail else { return nil }
        let lines = d.split(separator: "\n", omittingEmptySubsequences: false)
        return (full || lines.count <= detailLines ? d : lines.prefix(detailLines).joined(separator: "\n"), lines.count)
    }
}
