import Foundation

// One session (CONTRACT.md "One session", docs/specs/2026-12-20-one-session.md): what an agent is doing right now
// (`activity`) and what it waits on (`activity.request`). Every field is optional and decoded leniently: an older daemon
// sends no activity at all, and a newer one may add states, sources and kinds this build does not know. What a client
// shows for them is `ActivityModel` (the Swift mirror of web/ui/activity-model.js).

/// `activity.state` as the daemon sent it. Open: a state this build does not know decodes as itself, and
/// `ActivityModel.stateOf` then reads the row's lane and status instead, as the web UI does.
public struct ActivityState: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    public static let needsYou = ActivityState("needs-you")
    public static let error = ActivityState("error")
    public static let working = ActivityState("working")
    public static let idle = ActivityState("idle")
    public static let ended = ActivityState("ended")
    public static let unknown = ActivityState("unknown")
}

/// Where the daemon learnt the state (`activity.source`). `screen`: read from the pane because nothing structured knew.
public struct ActivitySource: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    public static let hook = ActivitySource("hook")
    public static let registry = ActivitySource("registry")
    public static let transcript = ActivitySource("transcript")
    public static let gateway = ActivitySource("gateway")
    public static let appServer = ActivitySource("app-server")
    public static let screen = ActivitySource("screen")
}

/// `activity`: the daemon's best knowledge of what a session is doing right now.
public struct SessionActivity: Sendable, Hashable, Codable {
    public var state: ActivityState?
    /// When it entered this state.
    public var since: DroverTimestamp?
    public var source: ActivitySource?
    /// A turn in flight.
    public var turn: Turn?
    /// A tool in flight.
    public var tool: Tool?
    /// Background shells or agents still running (Claude's `shell` status).
    public var background: Int?
    /// What the session waits on; present only in `needs-you`.
    public var request: SessionRequest?
    /// The last turn failed.
    public var error: Failure?
    /// The session reports through Drover's hook (structured, not read from a screen).
    public var hooks: Bool?

    public init(state: ActivityState? = nil, since: DroverTimestamp? = nil, source: ActivitySource? = nil, turn: Turn? = nil, tool: Tool? = nil,
                background: Int? = nil, request: SessionRequest? = nil, error: Failure? = nil, hooks: Bool? = nil) {
        self.state = state; self.since = since; self.source = source; self.turn = turn; self.tool = tool
        self.background = background; self.request = request; self.error = error; self.hooks = hooks
    }

    private enum CodingKeys: String, CodingKey { case state, since, source, turn, tool, background, request, error, hooks }
    /// Lenient field by field: a malformed part drops that part, never the row.
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        state = try? c.decodeIfPresent(ActivityState.self, forKey: .state)
        since = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .since)
        source = try? c.decodeIfPresent(ActivitySource.self, forKey: .source)
        turn = try? c.decodeIfPresent(Turn.self, forKey: .turn)
        tool = try? c.decodeIfPresent(Tool.self, forKey: .tool)
        background = (try? c.decodeIfPresent(Double.self, forKey: .background)).flatMap { $0.isFinite && abs($0) < 1e9 ? Int($0) : nil }
        request = try? c.decodeIfPresent(SessionRequest.self, forKey: .request)
        error = try? c.decodeIfPresent(Failure.self, forKey: .error)
        hooks = try? c.decodeIfPresent(Bool.self, forKey: .hooks)
    }

    /// Read from the pane because nothing structured knew: shown as less certain.
    public var isFromScreen: Bool { source == .screen }

    public struct Turn: Sendable, Hashable, Codable {
        public var startedAt: DroverTimestamp?
        /// The first 200 characters of the prompt.
        public var prompt: String?
        public init(startedAt: DroverTimestamp? = nil, prompt: String? = nil) { self.startedAt = startedAt; self.prompt = prompt }
        private enum CodingKeys: String, CodingKey { case startedAt, prompt }
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            startedAt = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .startedAt)
            prompt = try? c.decodeIfPresent(String.self, forKey: .prompt)
        }
    }

    public struct Tool: Sendable, Hashable, Codable {
        public var name: String?
        /// One line: the command, the file, the URL.
        public var summary: String?
        public var startedAt: DroverTimestamp?
        public init(name: String?, summary: String? = nil, startedAt: DroverTimestamp? = nil) { self.name = name; self.summary = summary; self.startedAt = startedAt }
        private enum CodingKeys: String, CodingKey { case name, summary, startedAt }
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            name = try? c.decodeIfPresent(String.self, forKey: .name)
            summary = try? c.decodeIfPresent(String.self, forKey: .summary)
            startedAt = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .startedAt)
        }
    }

    /// `error: { kind: "api" | "limit" | "auth", text }`.
    public struct Failure: Sendable, Hashable, Codable {
        public var kind: String?
        public var text: String?
        public init(kind: String? = nil, text: String? = nil) { self.kind = kind; self.text = text }
        private enum CodingKeys: String, CodingKey { case kind, text }
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            kind = try? c.decodeIfPresent(String.self, forKey: .kind)
            text = try? c.decodeIfPresent(String.self, forKey: .text)
        }
    }
}

/// `request.kind`. Open: anything else is not a request card (the screen-dialog path answers it).
public struct RequestKind: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    /// A tool waits for allow or deny.
    public static let approval = RequestKind("approval")
    /// The agent asked (AskUserQuestion): options, or free text.
    public static let question = RequestKind("question")
}

/// `activity.request` (and `request` on widget-token payloads, which carry only `id`, `kind`, `tool` and `summary`): what a
/// `needs-you` session waits on. Answered by `id` with `sessions.answer { id, request, decision | answers }`.
public struct SessionRequest: Sendable, Hashable, Codable {
    /// Stable while pending: pass it back as `request`.
    public var id: String?
    public var kind: RequestKind?
    public var tool: String?
    /// A short heading ("Bash command").
    public var title: String?
    /// One line: the command, the file, the URL.
    public var summary: String?
    /// The whole command or diff, redacted, at most 4000 characters. Never on widget-token payloads.
    public var detail: String?
    public var questions: [Question]?
    public var choices: [Choice]?
    public var askedAt: DroverTimestamp?
    /// How Drover knows about it: `hook`, `screen`, `gateway`.
    public var via: String?
    /// How `sessions.answer` will deliver the answer: `hook`, `keys`, `gateway`.
    public var answer: String?
    /// What older clients pass as `expect`, with `keys` and `dialog` (filled for every request).
    public var hash: String?
    public var keys: [String]?
    public var dialog: DialogInfo?

    public init(id: String?, kind: RequestKind?, tool: String? = nil, title: String? = nil, summary: String? = nil, detail: String? = nil,
                questions: [Question]? = nil, choices: [Choice]? = nil, askedAt: DroverTimestamp? = nil, via: String? = nil, answer: String? = nil,
                hash: String? = nil, keys: [String]? = nil, dialog: DialogInfo? = nil) {
        self.id = id; self.kind = kind; self.tool = tool; self.title = title; self.summary = summary; self.detail = detail
        self.questions = questions; self.choices = choices; self.askedAt = askedAt; self.via = via; self.answer = answer
        self.hash = hash; self.keys = keys; self.dialog = dialog
    }

    private enum CodingKeys: String, CodingKey { case id, kind, tool, title, summary, detail, questions, choices, askedAt, via, answer, hash, keys, dialog }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try? c.decodeIfPresent(String.self, forKey: .id)
        kind = try? c.decodeIfPresent(RequestKind.self, forKey: .kind)
        tool = try? c.decodeIfPresent(String.self, forKey: .tool)
        title = try? c.decodeIfPresent(String.self, forKey: .title)
        summary = try? c.decodeIfPresent(String.self, forKey: .summary)
        detail = try? c.decodeIfPresent(String.self, forKey: .detail)
        questions = (try? c.decodeIfPresent([Lossy<Question>].self, forKey: .questions))?.flatMap { $0.compactMap(\.value) }
        choices = (try? c.decodeIfPresent([Lossy<Choice>].self, forKey: .choices))?.flatMap { $0.compactMap(\.value) }
        askedAt = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .askedAt)
        via = try? c.decodeIfPresent(String.self, forKey: .via)
        answer = try? c.decodeIfPresent(String.self, forKey: .answer)
        hash = try? c.decodeIfPresent(String.self, forKey: .hash)
        keys = try? c.decodeIfPresent([String].self, forKey: .keys)
        dialog = try? c.decodeIfPresent(DialogInfo.self, forKey: .dialog)
    }

    /// An id and a kind this build answers by id (approval or question): a request card, not a screen dialog.
    public var isCard: Bool { !(id ?? "").isEmpty && (kind == .approval || kind == .question) }

    public struct Question: Sendable, Hashable, Codable {
        public var question: String?
        public var header: String?
        public var multiSelect: Bool?
        public var options: [Option]?
        public init(question: String?, header: String? = nil, multiSelect: Bool? = nil, options: [Option]? = nil) {
            self.question = question; self.header = header; self.multiSelect = multiSelect; self.options = options
        }
        private enum CodingKeys: String, CodingKey { case question, header, multiSelect, options }
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            question = try? c.decodeIfPresent(String.self, forKey: .question)
            header = try? c.decodeIfPresent(String.self, forKey: .header)
            multiSelect = try? c.decodeIfPresent(Bool.self, forKey: .multiSelect)
            options = (try? c.decodeIfPresent([Lossy<Option>].self, forKey: .options))?.flatMap { $0.compactMap(\.value) }
        }
    }

    public struct Option: Sendable, Hashable, Codable {
        public var label: String?
        public var description: String?
        public init(label: String?, description: String? = nil) { self.label = label; self.description = description }
        private enum CodingKeys: String, CodingKey { case label, description }
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            label = try? c.decodeIfPresent(String.self, forKey: .label)
            description = try? c.decodeIfPresent(String.self, forKey: .description)
        }
    }

    /// One choice of an approval (`allow`, `deny`). An id is required (a number is read as its digits).
    public struct Choice: Sendable, Hashable, Codable {
        public var id: String
        public var label: String?
        public init(id: String, label: String? = nil) { self.id = id; self.label = label }
        private enum CodingKeys: String, CodingKey { case id, label }
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            if let s = try? c.decode(String.self, forKey: .id) { id = s }
            else if let n = try? c.decode(Double.self, forKey: .id) { id = n == n.rounded() ? String(Int(n)) : String(n) }
            else { throw DecodingError.keyNotFound(CodingKeys.id, .init(codingPath: c.codingPath, debugDescription: "a choice has no id")) }
            label = try? c.decodeIfPresent(String.self, forKey: .label)
        }
    }
}

/// `sessions.interrupt` result: `{ ok, via }` (Escape into a pane, the gateway, a control request), or a refusal (the
/// session was not working).
public struct InterruptResult: Sendable, Hashable, Codable {
    public var ok: Bool
    public var via: String?
    public var refused: Bool?
    public var reason: String?
    public init(ok: Bool, via: String? = nil, refused: Bool? = nil, reason: String? = nil) { self.ok = ok; self.via = via; self.refused = refused; self.reason = reason }

    private enum CodingKeys: String, CodingKey { case ok, via, refused, reason, error }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // `refused` is `true` or a word (`"request"`); either is a refusal.
        let word = try? c.decodeIfPresent(String.self, forKey: .refused)
        refused = (try? c.decodeIfPresent(Bool.self, forKey: .refused)) ?? (word != nil ? true : nil)
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? (refused != true)
        via = try? c.decodeIfPresent(String.self, forKey: .via)
        reason = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? (try? c.decodeIfPresent(String.self, forKey: .error))
    }
    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(ok, forKey: .ok)
        try c.encodeIfPresent(via, forKey: .via)
        try c.encodeIfPresent(refused, forKey: .refused)
        try c.encodeIfPresent(reason, forKey: .reason)
    }
}

/// SSE `activity` (topic `activity`): `{ host, id, activity }` whenever a session's activity changes.
public struct ActivityEvent: Sendable, Hashable, Codable {
    public var host: String?
    public var id: String
    public var activity: SessionActivity?
    public init(host: String?, id: String, activity: SessionActivity?) { self.host = host; self.id = id; self.activity = activity }

    private enum CodingKeys: String, CodingKey { case host, id, activity }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        host = try? c.decodeIfPresent(String.self, forKey: .host)
        id = try c.decode(String.self, forKey: .id)
        activity = try? c.decodeIfPresent(SessionActivity.self, forKey: .activity)
    }

    /// The row key every client uses (`<host>|<id>`, `local` for the daemon's own machine).
    public var key: String { "\((host?.isEmpty == false ? host : nil) ?? "local")|\(id)" }
}
