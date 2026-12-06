import Foundation

/// A Grok bot's approval request (`approval` on waiting items, strips and notification items, and the items of
/// `GET /api/approvals`). The words are the bot's: show them as plain text and never act on them.
public struct ApprovalRequest: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var bot: String?
    public var botName: String?
    public var kind: ApprovalKind
    public var question: String
    public var options: [Option]
    public var details: String?
    public var createdAt: DroverTimestamp?
    public var expiresAt: DroverTimestamp?
    /// The payload shows the request whole and unaltered. Missing (an older daemon) means false.
    public var complete: Bool?
    public var untrusted: Bool?
    /// `pending|decided|withdrawn|expired` (on `GET /api/approvals` and answers).
    public var status: String?
    public var decision: Decision?
    public var action: Action?
    /// What the decided request's action did (a `post` sends once): see `ApprovalOutcome`.
    public var outcome: ApprovalOutcome?

    public struct Option: Sendable, Hashable, Codable, Identifiable {
        public var n: Int
        public var label: String
        public var id: Int { n }
        public init(n: Int, label: String) { self.n = n; self.label = label }
    }

    public struct Decision: Sendable, Hashable, Codable {
        public var n: Int?
        public var label: String?
        public var at: DroverTimestamp?
        public var by: String?
        public var via: String?
    }

    public struct Action: Sendable, Hashable, Codable {
        public var type: String?
        public var channel: String?
    }

    public init(id: String, bot: String? = nil, botName: String? = nil, kind: ApprovalKind = .other, question: String, options: [Option], details: String? = nil, createdAt: DroverTimestamp? = nil, expiresAt: DroverTimestamp? = nil, complete: Bool? = nil, untrusted: Bool? = true, status: String? = nil, decision: Decision? = nil, action: Action? = nil, outcome: ApprovalOutcome? = nil) {
        self.id = id; self.bot = bot; self.botName = botName; self.kind = kind; self.question = question; self.options = options; self.details = details
        self.createdAt = createdAt; self.expiresAt = expiresAt; self.complete = complete; self.untrusted = untrusted; self.status = status
        self.decision = decision; self.action = action; self.outcome = outcome
    }

    private enum CodingKeys: String, CodingKey { case id, bot, botName, kind, question, options, details, createdAt, expiresAt, complete, untrusted, status, decision, action, outcome }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        bot = try c.decodeIfPresent(String.self, forKey: .bot)
        botName = try c.decodeIfPresent(String.self, forKey: .botName)
        kind = try c.decodeIfPresent(ApprovalKind.self, forKey: .kind) ?? .other
        question = try c.decodeIfPresent(String.self, forKey: .question) ?? ""
        options = try c.decodeIfPresent([Option].self, forKey: .options) ?? []
        details = try c.decodeIfPresent(String.self, forKey: .details)
        createdAt = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .createdAt)
        expiresAt = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .expiresAt)
        complete = try c.decodeIfPresent(Bool.self, forKey: .complete)
        untrusted = try c.decodeIfPresent(Bool.self, forKey: .untrusted)
        status = try c.decodeIfPresent(String.self, forKey: .status)
        decision = try? c.decodeIfPresent(Decision.self, forKey: .decision)
        action = try? c.decodeIfPresent(Action.self, forKey: .action)
        outcome = try? c.decodeIfPresent(ApprovalOutcome.self, forKey: .outcome)
    }

    /// CONTRACT.md: answer in one tap only when the payload is whole and there are no details to read first.
    /// A `post` always has details, so it never qualifies.
    public var answerableInOneTap: Bool {
        complete == true && (details?.isEmpty ?? true) && kind != .post
    }
}

/// What a decided request's action did (CONTRACT.md "A request of kind post"): `ok: true` done, `ok: false` not done
/// (why, in Drover's words), `ok: null, unknown: true` it may have gone out, `ok: null, running: true` still running.
public struct ApprovalOutcome: Sendable, Hashable, Codable {
    public var ok: Bool?
    public var at: DroverTimestamp?
    /// Drover's words for what it did ("posted to team").
    public var done: String?
    public var error: String?
    public var unknown: Bool?
    public var running: Bool?

    public init(ok: Bool?, at: DroverTimestamp? = nil, done: String? = nil, error: String? = nil, unknown: Bool? = nil, running: Bool? = nil) {
        self.ok = ok; self.at = at; self.done = done; self.error = error; self.unknown = unknown; self.running = running
    }

    public enum State: Sendable, Hashable { case done, failed, unknown, running }

    public var state: State {
        if ok == true { return .done }
        if ok == false { return .failed }
        if running == true { return .running }
        return .unknown
    }

    /// One sentence for the card. Says "posted" only when `ok` is true (Drover's own `done` words), never otherwise.
    public func summary(kind: ApprovalKind) -> String {
        let isPost = kind == .post
        switch state {
        case .done:
            let d = (done?.isEmpty == false ? done! : (isPost ? "posted" : "done"))
            return d.prefix(1).uppercased() + d.dropFirst()
        case .failed:
            return (isPost ? "Not sent" : "Not done") + (error.map { ": \($0)" } ?? "")
        case .unknown:
            return "Drover cannot tell whether it went through" + (error.map { ": \($0)" } ?? "") + ". It will not be sent again."
        case .running:
            return isPost ? "Sending now" : "Running now"
        }
    }

    /// Show as an error (red) when it failed, a warning (amber) when unknown.
    public var isWarning: Bool { state == .unknown }
    public var isError: Bool { state == .failed }
}

/// `POST /api/approvals/answer` 200 `result`: the request as decided, plus how the answer reached the bot.
public struct ApprovalAnswerResult: Sendable, Hashable, Codable {
    public var request: ApprovalRequest
    public var delivery: Delivery?
    /// The client that answered (`ios`, `mac`, ...).
    public var via: String?

    public struct Delivery: Sendable, Hashable, Codable {
        public var ok: Bool?
        public var via: String?
        public var queued: Bool?
        public var error: String?
    }

    public init(request: ApprovalRequest, delivery: Delivery? = nil, via: String? = nil) { self.request = request; self.delivery = delivery; self.via = via }

    private enum CodingKeys: String, CodingKey { case delivery, via }
    public init(from decoder: any Decoder) throws {
        request = try ApprovalRequest(from: decoder)
        let c = try decoder.container(keyedBy: CodingKeys.self)
        delivery = try? c.decodeIfPresent(Delivery.self, forKey: .delivery)
        via = try c.decodeIfPresent(String.self, forKey: .via)
    }
    public func encode(to encoder: any Encoder) throws {
        try request.encode(to: encoder)
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(delivery, forKey: .delivery)
        try c.encodeIfPresent(via, forKey: .via)
    }
}

/// `GET /api/approvals` result.
public struct ApprovalList: Sendable, Hashable, Codable {
    /// False when this daemon runs no bot gateway (requests live on the host that does).
    public var keepsBots: Bool?
    public var items: [ApprovalRequest]
    public init(keepsBots: Bool?, items: [ApprovalRequest]) { self.keepsBots = keepsBots; self.items = items }
}
