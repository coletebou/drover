import Foundation

/// An agent's one state word, the same on every surface (CONTRACT.md "Agents"; the daemon's `web/ui/agents.js`).
/// Board strips carry it as `state`; a strip from an older daemon has only `lane`, and `init(lane:)` reads that.
public enum AgentState: String, Sendable, Hashable, Codable, CaseIterable {
    /// It needs its owner: a dialog, a question, an approval.
    case blocked
    /// Its last turn failed.
    case error
    /// It finished and nobody has looked since (opening it marks it seen: `agents.seen`).
    case done
    case working
    case idle
    /// Nothing says.
    case unknown
    /// It is gone.
    case ended

    /// A word from the wire, or nil for one this client does not know (fall back to the lane then).
    public init?(wire: String?) {
        guard let wire, let s = AgentState(rawValue: wire.lowercased()) else { return nil }
        self = s
    }

    /// What an older daemon's lane says: wait is blocked, work is working, anything else idle.
    public init(lane: String?) {
        switch lane {
        case "wait": self = .blocked
        case "work": self = .working
        default: self = .idle
        }
    }

    /// `state` when the daemon sent a word this client knows, else the lane's.
    public init(wire: String?, lane: String?) {
        self = AgentState(wire: wire) ?? AgentState(lane: lane)
    }

    /// An unknown word decodes as `.unknown` rather than failing the whole row.
    public init(from decoder: any Decoder) throws {
        self = AgentState(wire: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }

    /// The word every surface shows (the web UI's `STATE_LABEL`).
    public var label: String {
        switch self {
        case .blocked: "needs you"
        case .error: "failed"
        case .done: "done"
        case .working: "working"
        case .idle: "idle"
        case .unknown: "unknown"
        case .ended: "ended"
        }
    }

    /// `label` with a capital first letter, for a heading or a badge.
    public var title: String { label.prefix(1).uppercased() + label.dropFirst() }

    /// An SF Symbol drawn next to the word: state is never told by colour alone.
    public var symbol: String {
        switch self {
        case .blocked: "hand.raised.fill"
        case .error: "exclamationmark.triangle.fill"
        case .done: "checkmark.circle.fill"
        case .working: "gearshape.2.fill"
        case .idle: "moon.zzz.fill"
        case .unknown: "questionmark.circle"
        case .ended: "stop.circle"
        }
    }

    /// Most urgent first: blocked, error, done, working, idle, then unknown and ended.
    public var priority: Int {
        switch self {
        case .blocked: 6
        case .error: 5
        case .done: 4
        case .working: 3
        case .idle: 1
        case .unknown, .ended: 0
        }
    }

    /// The lane an older surface draws it in.
    public var lane: BoardLane { self == .blocked ? .wait : self == .working ? .work : .idle }
}

/// `agents.send` (CONTRACT.md "Agents"): delivered (`ok: true`, `via` inbox or pane), or refused. `blocked: true` carries
/// what the agent asks (`ask`, `dialog`, `keys`, `hash`, `answer`) on both: a message to a blocked agent with an inbox
/// is delivered there to wait (`ok`, `queued`, `blocked`: read once the dialog is answered), and what would be typed
/// over the dialog is refused (a slash command, an agent with no inbox, `via: "pane"`). Show the ask, answer it with
/// `sessions.answer` / `agents.answer`, or send a refused one again with `force: true` (typed into its terminal: Enter
/// would answer the dialog).
public struct AgentSendResult: Sendable, Hashable, Codable {
    public struct Agent: Sendable, Hashable, Codable {
        public var id: String?
        public var name: String?
        public var host: String?
        public var engine: String?
        public var state: String?
        public init(id: String? = nil, name: String? = nil, host: String? = nil, engine: String? = nil, state: String? = nil) {
            self.id = id; self.name = name; self.host = host; self.engine = engine; self.state = state
        }
    }

    /// The inbox could not be written to and the agent sat at its prompt: the message was typed instead.
    public struct Fallback: Sendable, Hashable, Codable {
        public var from: String?
        public var why: String?
        public init(from: String? = nil, why: String? = nil) { self.from = from; self.why = why }
    }

    public var ok: Bool
    public var refused: Bool
    /// A dialog or question is on the agent's screen (the ask fields say what): why it was refused, or what a
    /// delivered message waits behind.
    public var blocked: Bool
    /// `inbox` or `pane`: the channel it went by, or the one that refused.
    public var via: String?
    public var agent: Agent?
    /// It went while the agent was mid-turn (read at its next step), or while it was blocked (`blocked`: read once the
    /// dialog is answered).
    public var queued: Bool
    /// A slash command (`/compact`): typed into the terminal, where commands run.
    public var command: String?
    public var fallback: Fallback?
    /// No host was named and the agent lives on another one: the host that took it.
    public var routedTo: String?
    public var reason: String?
    public var ask: NativeBoard.Ask?
    public var answer: AnswerMode?
    public var keys: [String]?
    public var hash: String?
    public var dialog: DialogInfo?
    /// The request its hook holds, when the dialog it waits on is one: answer that by its id, not with the keys.
    public var request: AgentRequest?
    public var hint: String?
    /// Something to say beside a delivered message (a command that went through the inbox as plain words).
    public var note: String?
    /// An older daemon's `sessions.message` warning (delivered, maybe not as meant).
    public var warning: String?
    /// The same idempotency key within ten minutes: not sent twice.
    public var duplicate: Bool
    /// Built from an older daemon's `sessions.message` / `tmux.send` (it has no `agents.*` ops). Never on the wire.
    public var legacy: Bool

    public init(ok: Bool, refused: Bool = false, blocked: Bool = false, via: String? = nil, agent: Agent? = nil, queued: Bool = false,
                command: String? = nil, fallback: Fallback? = nil, routedTo: String? = nil, reason: String? = nil,
                ask: NativeBoard.Ask? = nil, answer: AnswerMode? = nil, keys: [String]? = nil, hash: String? = nil,
                dialog: DialogInfo? = nil, hint: String? = nil, note: String? = nil, warning: String? = nil,
                duplicate: Bool = false, legacy: Bool = false) {
        self.ok = ok; self.refused = refused; self.blocked = blocked; self.via = via; self.agent = agent; self.queued = queued
        self.command = command; self.fallback = fallback; self.routedTo = routedTo; self.reason = reason; self.ask = ask
        self.answer = answer; self.keys = keys; self.hash = hash; self.dialog = dialog; self.hint = hint; self.note = note
        self.warning = warning; self.duplicate = duplicate; self.legacy = legacy
    }

    private enum CodingKeys: String, CodingKey {
        case ok, refused, blocked, via, agent, queued, command, fallback, routedTo, reason, ask, answer, keys, hash, dialog, hint, note, warning, duplicate, request
    }

    /// Lenient: only `ok` matters; a malformed optional field reads as absent.
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        refused = (try? c.decodeIfPresent(Bool.self, forKey: .refused)) == true
        ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? !refused
        blocked = (try? c.decodeIfPresent(Bool.self, forKey: .blocked)) == true
        via = try? c.decodeIfPresent(String.self, forKey: .via)
        agent = try? c.decodeIfPresent(Agent.self, forKey: .agent)
        queued = (try? c.decodeIfPresent(Bool.self, forKey: .queued)) == true
        command = try? c.decodeIfPresent(String.self, forKey: .command)
        fallback = try? c.decodeIfPresent(Fallback.self, forKey: .fallback)
        routedTo = try? c.decodeIfPresent(String.self, forKey: .routedTo)
        reason = try? c.decodeIfPresent(String.self, forKey: .reason)
        ask = try? c.decodeIfPresent(NativeBoard.Ask.self, forKey: .ask)
        answer = try? c.decodeIfPresent(AnswerMode.self, forKey: .answer)
        keys = try? c.decodeIfPresent([String].self, forKey: .keys)
        hash = try? c.decodeIfPresent(String.self, forKey: .hash)
        dialog = try? c.decodeIfPresent(DialogInfo.self, forKey: .dialog)
        request = try? c.decodeIfPresent(AgentRequest.self, forKey: .request)
        hint = try? c.decodeIfPresent(String.self, forKey: .hint)
        note = try? c.decodeIfPresent(String.self, forKey: .note)
        warning = try? c.decodeIfPresent(String.self, forKey: .warning)
        duplicate = (try? c.decodeIfPresent(Bool.self, forKey: .duplicate)) == true
        legacy = false
    }

    /// Refused because of something on the agent's screen: show the ask and its answer keys, keep the text.
    public var isBlockedRefusal: Bool { !ok && refused && blocked }

    /// `queue: true` gets past the refusal: only when the inbox refused (a terminal has no queue). A current daemon
    /// never refuses the inbox for a dialog (the message waits there), so this is for one that still does.
    public var canQueue: Bool { isBlockedRefusal && via == "inbox" }

    /// Delivered to a blocked agent: it waits in the inbox, read once the dialog is answered. The ask fields say what.
    public var isQueuedBehindAsk: Bool { ok && blocked && via == "inbox" }

    /// What the agent asks, as one line to show: the dialog's question, else the ask's text.
    public var question: String? {
        for t in [dialog?.question, ask?.text] { if let t, !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return t } }
        return nil
    }

    /// The options to show with the question: the dialog's, else the ask's.
    public var options: [DialogOption] {
        if let o = dialog?.options, !o.isEmpty { return o }
        return ask?.options ?? []
    }

    /// The short receipt after a delivered send ("Sent", "Queued: read at its next step", "Queued: read once its
    /// question is answered", "Ran /compact in its terminal"); nil for a refusal.
    public var receipt: String? {
        guard ok else { return nil }
        if duplicate { return "Already sent" }
        if let command, via == "pane" { return "Ran \(command) in its terminal" }
        if isQueuedBehindAsk { return "Queued: read once its question is answered" }
        if queued { return "Queued: read at its next step" }
        if fallback != nil { return "Sent: typed into its terminal, its inbox did not take it" }
        return "Sent"
    }
}

/// `agents.send` arguments, the old-daemon rule and the results built from the older ops. Pure; every Apple client
/// uses it so they send alike.
public enum AgentSend {
    /// `agents.send { id, text, host?, via?, queue?, force?, key?, actor }`. `via` nil means auto (the daemon picks).
    public static func args(id: String, text: String, host: String?, queue: Bool = false, force: Bool = false,
                            via: String? = nil, key: String? = nil, actor: String) -> [String: JSONValue] {
        var a: [String: JSONValue] = ["id": .string(id), "text": .string(text), "actor": .string(actor)]
        if let host, !host.isEmpty, host != "local" { a["host"] = .string(host) }
        if queue { a["queue"] = .bool(true) }
        if force { a["force"] = .bool(true) }
        if let via, via == "inbox" || via == "pane" { a["via"] = .string(via) }
        if let key, !key.isEmpty { a["key"] = .string(key) }
        return a
    }

    /// `agents.seen { id, host? }`.
    public static func seenArgs(id: String, host: String?) -> [String: JSONValue] {
        var a: [String: JSONValue] = ["id": .string(id)]
        if let host, !host.isEmpty, host != "local" { a["host"] = .string(host) }
        return a
    }

    /// An older daemon has no `agents.*` ops: the error says `unknown op agents.<name>`. Send the old way then
    /// (`sessions.message` for a session, `tmux.send` for a window).
    public static func isUnknownOp(_ message: String?) -> Bool {
        guard let message else { return false }
        return message.range(of: "unknown op agents.", options: .caseInsensitive) != nil
    }

    /// A `sessions.message` answer as an `agents.send` result.
    public static func fromMessage(queuedBehindTurn: Bool, warning: String?) -> AgentSendResult {
        AgentSendResult(ok: true, via: "inbox", queued: queuedBehindTurn, warning: warning, legacy: true)
    }

    /// A `tmux.send` answer as an `agents.send` result: its refusal is a dialog on screen.
    public static func fromPane(refused: Bool, reason: String?) -> AgentSendResult {
        refused
            ? AgentSendResult(ok: false, refused: true, blocked: true, via: "pane", reason: reason ?? "a dialog is on its screen: answer that first", legacy: true)
            : AgentSendResult(ok: true, via: "pane", legacy: true)
    }
}

extension DroverError {
    /// The daemon predates `agents.*` (see `AgentSend.isUnknownOp`).
    public var isUnknownAgentsOp: Bool {
        if case .server(_, let m, _) = self { return AgentSend.isUnknownOp(m) }
        return false
    }
}
