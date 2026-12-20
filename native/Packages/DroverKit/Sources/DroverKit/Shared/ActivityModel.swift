import Foundation

// One session, one live state (docs/specs/2026-12-20-one-session.md): what every Apple client shows for an agent's
// activity, the same way as the web UI, the TUI and Drover Deck. This is the Swift mirror of web/ui/activity-model.js
// (same names, same rules); its tests (Tests/DroverKitTests/ActivityModelTests.swift) run the same cases as
// web/test/ui-activity-model.test.js. Pure, apart from DoneTracker's load and save.
//
// One difference by design: `requestModel` answers nil where the JS falls back to answerModel (a screen dialog answered
// with keys, a Grok bot's approval, a question answered in text). Each Apple app already has that card; it shows it
// when there is no request card.

/// What a client shows for a session, strongest first: the roll-up of a group takes the first one any member is in.
public enum SessionState: String, Sendable, Hashable, CaseIterable, Codable {
    case needsYou = "needs-you", error, done, working, idle, ended, unknown

    /// needs-you 6 > error 5 > done 4 > working 3 > idle 1 > ended, unknown 0.
    public var rank: Int {
        switch self {
        case .needsYou: 6
        case .error: 5
        case .done: 4
        case .working: 3
        case .idle: 1
        case .ended, .unknown: 0
        }
    }

    /// A different shape per state, never colour alone. ASCII for narrow screens.
    public func glyph(ascii: Bool = false) -> String {
        switch self {
        case .needsYou: ascii ? "!" : "◉"
        case .error: ascii ? "x" : "✗"
        case .done: ascii ? "v" : "✓"
        case .working: ascii ? "*" : "●"
        case .idle: ascii ? "o" : "○"
        case .ended: ascii ? "_" : "▪"
        case .unknown: ascii ? "." : "·"
        }
    }

    /// Words for screen readers, a header and the details panel.
    public var words: String {
        switch self {
        case .needsYou: "needs you"
        default: rawValue
        }
    }

    /// The colour token (web CSS var suffix, TUI theme key): what each app maps to its own palette.
    public var token: StateToken {
        switch self {
        case .needsYou: .attention
        case .error: .error
        case .done: .info
        case .working: .working
        case .idle: .idle
        case .ended, .unknown: .muted
        }
    }

    /// Something for the owner to look at: a request, a failure, or a turn that finished since they last looked.
    public var wantsAttention: Bool { self == .needsYou || self == .error || self == .done }
}

/// The colour a state takes (`STATE_TOKEN`): attention amber, error brick, info, working steel, idle moss, muted.
public enum StateToken: String, Sendable, Hashable, CaseIterable {
    case attention, error, info, working, idle, muted
}

/// What ActivityModel reads of a row: a `sessions.list` row, a board strip, a summary item, or an app's own row type.
/// Every field is optional, as in the JS (a row is whatever object a client holds).
public struct ActivityRow: Sendable, Hashable {
    public var activity: SessionActivity?
    /// The board lane an older daemon sent: `wait`, `work`, `idle`.
    public var lane: String?
    /// The row asks the owner something (an older client's own marker).
    public var asked: Bool
    public var status: String?
    public var live: Bool?
    /// What the session asked, when it is not a request (`ask.text`).
    public var askText: String?
    public var question: String?
    public var host: String?
    public var id: String?
    public var sessionId: String?
    /// A request on the row itself (summary and notification items carry `request`, not `activity`).
    public var request: SessionRequest?

    public init(activity: SessionActivity? = nil, lane: String? = nil, asked: Bool = false, status: String? = nil, live: Bool? = nil,
                askText: String? = nil, question: String? = nil, host: String? = nil, id: String? = nil, sessionId: String? = nil,
                request: SessionRequest? = nil) {
        self.activity = activity; self.lane = lane; self.asked = asked; self.status = status; self.live = live
        self.askText = askText; self.question = question; self.host = host; self.id = id; self.sessionId = sessionId; self.request = request
    }
}

public extension ActivityRow {
    /// A `sessions.list` row, listed from `host`.
    init(_ s: SessionInfo, host: String? = nil) {
        self.init(activity: s.activity, status: s.status, live: s.live, host: host, id: s.id)
    }

    /// A `native.board` strip.
    init(_ s: NativeBoard.Strip) {
        self.init(activity: s.activity, lane: s.lane.rawValue, status: s.status, askText: s.ask?.text, host: s.host, id: s.id,
                  sessionId: s.sessionId)
    }

    /// A `native.summary` waiting item: it is in the waiting lane.
    init(_ w: NativeSummary.WaitingItem) {
        self.init(lane: "wait", question: w.dialog?.question, host: w.host, id: w.id, request: w.request)
    }
}

/// What a send's receipt says (`receiptText`).
public struct Receipt: Sendable, Hashable {
    public enum Kind: String, Sendable, Hashable { case ok, queued, warn, refused }
    public var text: String
    public var kind: Kind
    public init(_ text: String, _ kind: Kind) { self.text = text; self.kind = kind }
}

/// The card for what a session waits on: an approval (allow, deny) or a question (options, or free text), answered by
/// its id (`requestAnswer`).
public struct RequestCard: Sendable, Hashable, Identifiable {
    public var id: String
    public var kind: RequestKind
    public var tool: String?
    public var title: String
    public var summary: String
    public var detail: String?
    public var questions: [Question]
    public var choices: [SessionRequest.Choice]
    public var via: String
    public var answer: String
    /// Where to send the answer (`local`: the daemon's own machine).
    public var host: String
    public var sessionId: String?
    public var askedAt: DroverTimestamp?

    public struct Question: Sendable, Hashable {
        public var question: String
        public var header: String?
        public var multiSelect: Bool
        public var options: [Option]
    }

    /// Option `n` (from 1) of a question.
    public struct Option: Sendable, Hashable, Identifiable {
        public var n: Int
        public var label: String
        public var description: String?
        public var id: Int { n }
    }

    public var isApproval: Bool { kind == .approval }
    /// The detail is long enough to fold (more than `foldLines` lines).
    public var detailFolds: Bool { (detail?.split(separator: "\n", omittingEmptySubsequences: false).count ?? 0) > Self.foldLines }
    /// A request's detail is folded past this many lines (CONTRACT: "folded past 15 lines").
    public static let foldLines = 15
}

/// A choice on a request card: what `requestAnswer` turns into `sessions.answer` arguments.
public enum RequestChoice: Sendable, Hashable {
    /// `allow` or `deny` (an approval).
    case decision(String)
    /// Every question's answer, by its text.
    case answers([String: RequestAnswerValue])
    /// Option `n` of a one-question request.
    case option(Int)
    /// Type something else: the text is a label of its own.
    case text(String)

    public static let allow = RequestChoice.decision("allow")
    public static let deny = RequestChoice.decision("deny")
}

/// One question's answer: a label, or several for a multi-select question.
public enum RequestAnswerValue: Sendable, Hashable {
    case label(String)
    case labels([String])

    public var json: JSONValue {
        switch self {
        case .label(let s): .string(s)
        case .labels(let a): .array(a.map { .string($0) })
        }
    }
}

/// `sessions.answer { id, request, decision, message? }` or `{ id, request, answers }`, for `host`.
public struct RequestAnswer: Sendable, Hashable {
    public var id: String?
    public var request: String
    public var decision: String?
    public var message: String?
    public var answers: [String: RequestAnswerValue]?
    public var host: String

    /// The op's arguments, with the actor who answered.
    public func arguments(actor: String) -> [String: JSONValue] {
        var a: [String: JSONValue] = ["request": .string(request), "actor": .string(actor)]
        if let id { a["id"] = .string(id) }
        if let decision { a["decision"] = .string(decision) }
        if let message { a["message"] = .string(message) }
        if let answers { a["answers"] = .object(answers.mapValues(\.json)) }
        if !host.isEmpty, host != "local" { a["host"] = .string(host) }
        return a
    }
}

/// A choice the card does not offer (the JS throws the same words).
public struct RequestAnswerError: Error, Sendable, Hashable, CustomStringConvertible, LocalizedError {
    public var message: String
    public init(_ message: String) { self.message = message }
    public var description: String { message }
    public var errorDescription: String? { message }
}

public enum ActivityModel {
    /// Every state, strongest first.
    public static let states = SessionState.allCases

    // MARK: state

    private static let endedWords: Set<String> = ["exited", "stopped", "dead", "done", "completed", "finished", "failed", "error", "errored",
                                                  "crashed", "killed", "ended", "cancelled", "canceled", "terminated"]
    private static let workingWords = ["busy", "working", "running", "active", "starting"]
    private static let idleWords = ["idle", "ready", "shell", "waiting"]

    /// The state a row is in: the daemon's activity.state when it sent a known one (never `done`: done is per client);
    /// else what an older daemon's lane and status say (wait -> needs you, work -> working).
    public static func stateOf(_ x: ActivityRow) -> SessionState {
        if let raw = x.activity?.state?.rawValue, let s = SessionState(rawValue: raw), s != .done { return s }
        if x.lane == "wait" || x.asked { return .needsYou }
        if x.lane == "work" { return .working }
        let st = (x.status ?? "").lowercased()
        if endedWords.contains(st) || x.live == false { return .ended }
        if x.lane == "idle" { return .idle }
        if workingWords.contains(where: { st.contains($0) }) { return .working }
        if idleWords.contains(where: { st.contains($0) }) { return .idle }
        return .unknown
    }

    /// The strongest state of a group (a host, a project, a folded tree). An empty group is unknown.
    public static func rollup<S: Sequence>(_ states: S) -> SessionState where S.Element == SessionState {
        var best = SessionState.unknown, rank = -1
        for s in states where s.rank > rank { best = s; rank = s.rank }
        return best
    }

    /// The glyph for a state name as sent (an unknown name is `·`, `.` in ASCII).
    public static func glyphOf(_ state: String, ascii: Bool = false) -> String {
        (SessionState(rawValue: state) ?? .unknown).glyph(ascii: ascii)
    }

    // MARK: text

    /// 45s, 3m 05s, 2h 07m: how long, compact. `ms` milliseconds; '' for a negative or not finite time.
    public static func elapsed(_ ms: Double) -> String {
        guard ms.isFinite, ms >= 0 else { return "" }
        let s = Int(ms / 1000)
        if s < 60 { return "\(s)s" }
        let m = s / 60
        if m < 60 { return "\(m)m \(pad2(s % 60))s" }
        return "\(m / 60)h \(pad2(m % 60))m"
    }

    private static func pad2(_ n: Int) -> String { n < 10 ? "0\(n)" : "\(n)" }

    /// Whitespace runs to one space, trimmed, cut to `n` characters with an ellipsis.
    static func clip(_ t: String?, _ n: Int) -> String {
        let s = (t ?? "").split(whereSeparator: { $0.isWhitespace || $0.isNewline }).joined(separator: " ")
        return s.count > n ? String(s.prefix(max(0, n - 1))) + "…" : s
    }

    private static func nonEmpty(_ s: String?) -> String? { s?.isEmpty == false ? s : nil }

    /// One line of what the agent is doing: "working · 1m 12s · Bash npm test", "asks to run Bash: rm -rf dist",
    /// "asks: Which color?", "idle · 1 background job", "error: rate limited". '' when there is nothing to say.
    public static func activityText(_ x: ActivityRow, now: Date = Date(), width: Int = 80) -> String {
        let a = x.activity
        let state = stateOf(x)
        let since = a?.turn?.startedAt?.date ?? a?.since?.date
        let took = since.map { elapsed(now.timeIntervalSince($0) * 1000) } ?? ""
        switch state {
        case .needsYou:
            if let r = a?.request {
                if r.kind == .question { return clip("asks: \(r.questions?.first?.question ?? r.summary ?? r.title ?? "a question")", width) }
                return clip("asks to run \(r.tool ?? "a tool")\(nonEmpty(r.summary).map { ": \($0)" } ?? "")", width)
            }
            return clip(x.askText ?? x.question ?? "needs you", width)
        case .working:
            let tool = a?.tool.map { t in "\(t.name ?? "")\(nonEmpty(t.summary).map { " \($0)" } ?? "")" } ?? ""
            return clip(["working", took, tool].filter { !$0.isEmpty }.joined(separator: " · "), width)
        case .error:
            return clip("error: \(a?.error?.text ?? a?.error?.kind ?? "the last turn failed")", width)
        case .idle:
            if let n = a?.background, n > 0 { return clip("idle · \(n) background \(n == 1 ? "job" : "jobs")", width) }
            return ""
        default:
            return ""
        }
    }

    // MARK: the request card

    /// The card for what a session waits on, when the daemon holds a request for it (an approval or a question,
    /// answered by its id). nil otherwise: then the app's screen-dialog card (keys), a Grok bot's approval, or a reply.
    public static func requestModel(_ x: ActivityRow) -> RequestCard? {
        guard let r = x.activity?.request ?? x.request, r.isCard, let id = r.id, let kind = r.kind else { return nil }
        let questions = (r.questions ?? []).map { q in
            RequestCard.Question(question: q.question ?? "", header: q.header, multiSelect: q.multiSelect ?? false,
                                 options: (q.options ?? []).enumerated().map { i, o in RequestCard.Option(n: i + 1, label: o.label ?? "", description: o.description) })
        }
        let choices: [SessionRequest.Choice] = kind == .approval
            ? ((r.choices?.isEmpty == false ? r.choices! : [.init(id: "allow", label: "Allow"), .init(id: "deny", label: "Deny")])
                .map { .init(id: $0.id, label: $0.label ?? $0.id) })
            : []
        return RequestCard(
            id: id, kind: kind, tool: r.tool,
            title: r.title ?? (kind == .question ? "Question" : "\(r.tool ?? "Tool") request"),
            summary: r.summary ?? "", detail: r.detail, questions: questions, choices: choices,
            via: r.via ?? "hook", answer: r.answer ?? "hook",
            host: x.host ?? "local", sessionId: x.sessionId ?? x.id, askedAt: r.askedAt)
    }

    /// The sessions.answer arguments for one choice on a request card. Throws on a choice the card does not offer.
    public static func requestAnswer(_ m: RequestCard, _ choice: RequestChoice, message: String? = nil) throws -> RequestAnswer {
        var out = RequestAnswer(id: m.sessionId, request: m.id, decision: nil, message: nil, answers: nil, host: m.host)
        if m.kind == .approval {
            guard case .decision(let c) = choice, m.choices.contains(where: { $0.id == c }) else {
                throw RequestAnswerError("not a choice of that request: \(describe(choice))")
            }
            out.decision = c
            if let message, !message.isEmpty { out.message = message }
            return out
        }
        if case .answers(let answers) = choice { out.answers = answers; return out }
        guard let q = m.questions.first else { throw RequestAnswerError("the request has no question") }
        switch choice {
        case .text(let text):
            out.answers = [q.question: .label(text)]
        case .option(let n):
            guard let o = q.options.first(where: { $0.n == n }) else { throw RequestAnswerError("not an option of that question: \(n)") }
            out.answers = [q.question: .label(o.label)]
        default:
            throw RequestAnswerError("not an option of that question: \(describe(choice))")
        }
        return out
    }

    private static func describe(_ c: RequestChoice) -> String {
        switch c {
        case .decision(let d): d
        case .option(let n): String(n)
        case .text(let t): t
        case .answers: "answers"
        }
    }

    /// What a key does on a request card (the watch, a keyboard): y/Enter allow, n/Escape deny, a digit picks an option.
    public static func requestKey(_ m: RequestCard, _ key: String) -> RequestChoice? {
        if m.kind == .approval {
            if key == "y" || key == "Enter" { return m.choices.contains { $0.id == "allow" } ? .allow : nil }
            if key == "n" || key == "Escape" { return m.choices.contains { $0.id == "deny" } ? .deny : nil }
            return nil
        }
        guard key.count == 1, let n = Int(key), (1...9).contains(n), m.questions.count == 1,
              m.questions[0].options.contains(where: { $0.n == n }) else { return nil }
        return .option(n)
    }

    // MARK: send receipts

    /// What a sessions.message result says happened, for the sent turn and a toast. An older daemon sends no `via`:
    /// then it says "sent".
    public static func receiptText(_ r: MessageDelivery?) -> Receipt {
        guard let r else { return Receipt("sent", .ok) }
        if r.isRefused {
            return Receipt(r.reason ?? (r.request != nil ? "the session is waiting on a request: answer it first" : "refused"), .refused)
        }
        if r.queued == true && (nonEmpty(r.mailbox) != nil || r.via == "mailbox") {
            return Receipt("waiting in \(nonEmpty(r.host).map { "\($0)'s" } ?? "the") mailbox until it is collected", .queued)
        }
        if let w = nonEmpty(r.warning) { return Receipt(w, .warn) }
        // The daemon's transport words, and an engine's own method names for the same thing.
        if r.via == "typed" || r.via == "tmux paste" { return Receipt("typed into the pane", .ok) }
        if r.queuedBehindTurn == true || r.status == "queued" { return Receipt("queued: it runs after the current turn", .queued) }
        if r.via == "queue" || r.via == "codex queue" { return Receipt("queued for the thread", .queued) }
        if r.pending == true { return Receipt("sent, the reply streams", .ok) }
        return Receipt("sent", .ok)
    }
}

/// "Done": a session whose turn finished since the owner last looked, per client (herder's idea). Feed it every row as it
/// arrives (`observe`) and tell it what the owner opened (`seen`); `shown(key, state)` is the state to display. Only the
/// done set is kept across launches (`load`, `save`; the App Group defaults), at most 500 keys, newest last.
public struct DoneTracker: Sendable, Equatable, Codable {
    private var prev: [String: SessionState] = [:]
    /// Insertion order, as the JS Set keeps it (an add of a key already there does not move it).
    private var order: [String] = []
    private var members: Set<String> = []

    public init(done: [String] = []) {
        for k in done where members.insert(k).inserted { order.append(k) }
    }

    /// A row arrived in this state. `focused`: the owner is looking at it now (no done for what is on screen).
    @discardableResult
    public mutating func observe(_ key: String, _ state: SessionState, focused: Bool = false) -> SessionState {
        let before = prev[key]
        prev[key] = state
        if state == .working || state == .needsYou { remove(key) }
        else if before == .working && (state == .idle || state == .ended) && !focused { add(key) }
        return shown(key, state)
    }

    public mutating func seen(_ key: String) { remove(key) }
    public func shown(_ key: String, _ state: SessionState) -> SessionState { state == .idle && members.contains(key) ? .done : state }
    public func isDone(_ key: String) -> Bool { members.contains(key) }
    public var count: Int { members.count }
    public var done: [String] { order }

    private mutating func add(_ k: String) { if members.insert(k).inserted { order.append(k) } }
    private mutating func remove(_ k: String) { if members.remove(k) != nil { order.removeAll { $0 == k } } }

    // Only `done` is saved (the JS toJSON): `{ "done": [...] }`, the newest 500.
    private enum CodingKeys: String, CodingKey { case done }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let saved = (try? c.decodeIfPresent([Lossy<String>].self, forKey: .done))?.flatMap { $0.compactMap(\.value) } ?? []
        self.init(done: saved)
    }
    public func encode(to encoder: any Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(Array(order.suffix(500)), forKey: .done)
    }

    public static func == (a: DoneTracker, b: DoneTracker) -> Bool { a.order == b.order && a.prev == b.prev }

    /// The App Group defaults key. Each app passes its own (`drover.done.mac`, `drover.done.ios`...): done is per client.
    public static let defaultsKey = "drover.done"

    /// The tracker saved under `key` in `defaults` (the App Group's, when nil), or an empty one.
    public static func load(_ defaults: UserDefaults? = UserDefaults(suiteName: DroverIdentifiers.appGroup), key: String = defaultsKey) -> DoneTracker {
        guard let data = defaults?.data(forKey: key), let t = try? JSONDecoder().decode(DoneTracker.self, from: data) else { return DoneTracker() }
        return t
    }

    public func save(_ defaults: UserDefaults? = UserDefaults(suiteName: DroverIdentifiers.appGroup), key: String = defaultsKey) {
        guard let data = try? JSONEncoder().encode(self) else { return }
        defaults?.set(data, forKey: key)
    }
}
