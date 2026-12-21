import Foundation

/// A request a session's hook holds (CONTRACT.md "Agents", "Answers by request id"): a Claude Code permission dialog or
/// an AskUserQuestion its hook handed to the daemon, answered by its id with `agents.answer`, never with keys. A client
/// that knows it draws a request card in place of the dialog's key buttons: an approval's tool, summary and detail with
/// Allow and Deny, or a question's options. `native.board` strips carry it whole; `native.summary` waiting items carry
/// only `id`, `kind`, `tool` and `summary`. Decoded leniently: a malformed request drops that field, never the strip.
public struct AgentRequest: Sendable, Hashable, Codable, Identifiable {
    public enum Kind: String, Sendable, Hashable, Codable { case approval, question }

    public struct Option: Sendable, Hashable, Codable {
        public var label: String
        public var description: String?
        public init(label: String, description: String? = nil) { self.label = label; self.description = description }
    }

    public struct Question: Sendable, Hashable, Codable {
        public var question: String
        public var header: String?
        public var multiSelect: Bool
        public var options: [Option]
        public init(question: String, header: String? = nil, multiSelect: Bool = false, options: [Option] = []) {
            self.question = question; self.header = header; self.multiSelect = multiSelect; self.options = options
        }
        private enum CodingKeys: String, CodingKey { case question, header, multiSelect, options }
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            question = try c.decode(String.self, forKey: .question)
            header = try? c.decodeIfPresent(String.self, forKey: .header)
            multiSelect = (try? c.decodeIfPresent(Bool.self, forKey: .multiSelect)) == true
            options = ((try? c.decodeIfPresent([Option].self, forKey: .options)) ?? []).filter { !$0.label.isEmpty }
        }
    }

    /// The request id (`rq_...`): pass it as `request` to `agents.answer`.
    public var id: String
    public var kind: Kind
    public var tool: String?
    /// "Run a command", "Edit a file", a question's header.
    public var title: String?
    /// One line: the command, the path, the URL, or the question.
    public var summary: String
    /// The whole command, diff or plan, redacted (board strips only).
    public var detail: String?
    /// A question's questions, with their options (board strips only).
    public var questions: [Question]
    public var askedAt: DroverTimestamp?
    /// `hook` (its hook waits on the answer) or `keys` (none does any more: the daemon types it into the dialog).
    public var answer: String?
    /// A subagent's request: who asked ("the general-purpose agent").
    public var from: String?

    public init(id: String, kind: Kind, tool: String? = nil, title: String? = nil, summary: String, detail: String? = nil,
                questions: [Question] = [], askedAt: DroverTimestamp? = nil, answer: String? = nil, from: String? = nil) {
        self.id = id; self.kind = kind; self.tool = tool; self.title = title; self.summary = summary; self.detail = detail
        self.questions = questions; self.askedAt = askedAt; self.answer = answer; self.from = from
    }

    private enum CodingKeys: String, CodingKey { case id, kind, tool, title, summary, detail, questions, askedAt, answer, from }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        kind = try c.decode(Kind.self, forKey: .kind)
        tool = try? c.decodeIfPresent(String.self, forKey: .tool)
        title = try? c.decodeIfPresent(String.self, forKey: .title)
        summary = (try? c.decodeIfPresent(String.self, forKey: .summary)) ?? ""
        detail = try? c.decodeIfPresent(String.self, forKey: .detail)
        questions = kind == .question ? ((try? c.decodeIfPresent([Question].self, forKey: .questions)) ?? []).filter { !$0.question.isEmpty } : []
        askedAt = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .askedAt)
        answer = try? c.decodeIfPresent(String.self, forKey: .answer)
        from = try? c.decodeIfPresent(String.self, forKey: .from)
    }

    /// The one question with options to pick and nothing to tick, which a card answers in one tap; nil otherwise (it
    /// asks several things, or its options did not come with it: answer it on the board's card or in its terminal).
    public var singleQuestion: Question? {
        guard kind == .question, questions.count == 1, let q = questions.first, !q.multiSelect, !q.options.isEmpty else { return nil }
        return q
    }

    /// The detail when it says more than the summary, else nil.
    public var extraDetail: String? {
        guard let d = detail?.trimmingCharacters(in: .whitespacesAndNewlines), !d.isEmpty,
              d != summary.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
        return d
    }

    /// What a card's head says: "Run a command", or the question.
    public var headline: String {
        kind == .question ? (singleQuestion?.question ?? questions.first?.question ?? summary) : (title ?? "Use \(tool ?? "a tool")")
    }
}

/// One answer on a request card.
public enum RequestChoice: Sendable, Hashable {
    case allow
    /// Deny an approval, or dismiss a question; the message tells the agent why (only the owner's clients send words).
    case deny(message: String? = nil)
    /// Option `n` (1-based) of a one-question request.
    case option(Int)
    /// The owner's own words for a one-question request.
    case words(String)
}

public enum RequestAnswer {
    public enum Failure: Error, Equatable, Sendable {
        case notAChoice(String)
    }

    /// `agents.answer { id, request, decision | answers, message?, actor, host? }` for one choice on `request`'s card.
    /// `id` is the agent (its session id). Throws on a choice the request does not offer.
    public static func args(id: String, request: AgentRequest, choice: RequestChoice, host: String?, actor: String) throws -> [String: JSONValue] {
        var a: [String: JSONValue] = ["id": .string(id), "request": .string(request.id), "actor": .string(actor)]
        if let host, !host.isEmpty, host != "local" { a["host"] = .string(host) }
        switch choice {
        case .allow:
            guard request.kind == .approval else { throw Failure.notAChoice("a question is answered with one of its options") }
            a["decision"] = .string("allow")
        case .deny(let message):
            a["decision"] = .string("deny")
            if let m = message?.trimmingCharacters(in: .whitespacesAndNewlines), !m.isEmpty { a["message"] = .string(m) }
        case .option(let n):
            guard let q = request.singleQuestion, n >= 1, n <= q.options.count else { throw Failure.notAChoice("not an option of that question: \(n)") }
            a["answers"] = .object([q.question: .string(q.options[n - 1].label)])
        case .words(let text):
            let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let q = request.singleQuestion ?? (request.kind == .question && request.questions.count == 1 ? request.questions.first : nil), !t.isEmpty else {
                throw Failure.notAChoice("write an answer to its one question")
            }
            a["answers"] = .object([q.question: .string(t)])
        }
        return a
    }

    /// What answering did, in a few words for a receipt.
    public static func receipt(_ r: AnswerResult, request: AgentRequest, choice: RequestChoice) -> String {
        if r.wasRefused { return "Not answered: \(r.reason ?? "it was answered elsewhere")" }
        let how = r.via == "keys" ? " (typed into its dialog)" : ""
        switch choice {
        case .allow: return "Allowed \(request.tool ?? "it")\(how)"
        case .deny: return (request.kind == .question ? "Dismissed the question" : "Denied \(request.tool ?? "it")") + how
        case .option(let n): return "Answered: \(request.singleQuestion.map { n >= 1 && n <= $0.options.count ? $0.options[n - 1].label : "" } ?? "")\(how)"
        case .words(let t): return "Answered: \(t)\(how)"
        }
    }
}
