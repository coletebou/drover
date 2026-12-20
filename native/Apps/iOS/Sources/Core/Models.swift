import DroverKit
import Foundation

// Models mirror CONTRACT.md and the server's real responses (~/code/drover/web core/api.js).
// When DroverKit lands with Fixtures/*.json, these are replaced by its types (see Apps/iOS/README.md).

/// The server's local host alias. Ops sent with this host (or none) run on the daemon's own machine.
let localHostName = "local"

/// A session on a specific host: the unit every detail screen, deep link and notification points at.
struct SessionRef: Hashable, Codable, Sendable, Identifiable {
    var id: String
    /// Fleet host alias; nil or "local" means the daemon's own machine.
    var host: String?

    var hostArg: String? { (host == nil || host == localHostName || host?.isEmpty == true) ? nil : host }
    var displayHost: String { hostArg ?? localHostName }
    var key: String { "\(displayHost)/\(id)" }

    static let manager = SessionRef(id: "manager", host: nil)
}

enum Engine: String, Codable, Sendable, CaseIterable {
    case claude, codex, headless, openclaw, grok, antigravity, hermes, cursor, unknown

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = Engine(rawValue: raw) ?? .unknown
    }

    var label: String {
        switch self {
        case .claude: "Claude"
        case .codex: "Codex"
        case .headless: "Headless"
        case .openclaw: "Manager"
        case .grok: "Grok bot"
        case .antigravity: "Antigravity"
        case .hermes: "Hermes"
        case .cursor: "Cursor"
        case .unknown: "Agent"
        }
    }
}

/// Board state of a session, the only thing colour is used for.
enum BoardState: String, Codable, Sendable {
    case waiting, working, idle, error, manager
}

extension BoardState {
    var label: String {
        switch self {
        case .waiting: "Waiting on you"
        case .working: "Working"
        case .idle: "Idle"
        case .error: "Error"
        case .manager: "Manager"
        }
    }

    var symbol: String {
        switch self {
        case .waiting: "hand.raised.fill"
        case .working: "gearshape.2.fill"
        case .idle: "moon.zzz.fill"
        case .error: "exclamationmark.triangle.fill"
        case .manager: "person.crop.circle.badge.checkmark"
        }
    }

    /// Maps a sessions.list status string to a board state.
    init(status: String?, engine: Engine = .unknown) {
        if engine == .openclaw { self = .manager; return }
        switch status?.lowercased() ?? "" {
        case "waiting", "dialog", "needs-you", "blocked": self = .waiting
        case "busy", "working", "running", "active", "inprogress": self = .working
        case "error", "failed", "down": self = .error
        default: self = .idle
        }
    }
}

// MARK: native.summary

struct NativeSummary: Codable, Sendable, Hashable {
    var generatedAt: LooseDate?
    var hosts: [HostSummary]
    var waiting: [WaitingItem]
    var working: [WorkingItem]
    var totals: Totals
    var manager: ManagerHealth?

    struct HostSummary: Codable, Sendable, Hashable, Identifiable {
        var name: String
        var up: Bool
        var waiting: Int
        var working: Int
        var idle: Int
        var id: String { name }
    }

    struct WaitingItem: Codable, Sendable, Hashable, Identifiable {
        var id: String
        var name: String?
        var host: String?
        var engine: Engine?
        var since: LooseDate?
        /// decision | question | finished
        var kind: String?
        /// At most 140 chars, no secrets (server guarantees).
        var headline: String?
        /// How it is answered: `keys`, `reply`, or `approval` (a Grok bot's request, answered by its id). New values
        /// are kept as sent.
        var answer: String? = nil
        /// A Grok bot's approval request (`answer` is `approval`); `kind` stays `decision` for older clients.
        var approval: ApprovalRequest? = nil
        /// How many more requests from the same bot wait behind this one.
        var moreApprovals: Int? = nil
        /// The dialog the session shows (`answer` is `keys` or `reply`): its question and options, the `hash` of the
        /// screen it was read from (`expect` of `sessions.answer`), and the `keys` that answer it, in display order.
        var dialog: SessionDialog? = nil
        var hash: String? = nil
        var keys: [String]? = nil
        /// The session reports this dialog itself (a Hermes approval or question its gateway holds): answer it with
        /// `sessions.answer` like any other, but never read or drive the pane for it.
        var reported: Bool? = nil
        /// The request it waits on, widget-sized (`{ id, kind, tool, summary }`; CONTRACT "One session"). The full one is
        /// on the session's `activity`.
        var request: SessionRequest? = nil
        var ref: SessionRef { SessionRef(id: id, host: host) }
        var title: String { name?.isEmpty == false ? name! : id }
        /// The bot's name for "Asked by Alpha, a Grok bot".
        var botName: String? { ApprovalFormat.botName(bot: approval?.bot, fallback: name) }
    }

    struct WorkingItem: Codable, Sendable, Hashable, Identifiable {
        var id: String
        var name: String?
        var host: String?
        var engine: Engine?
        var headline: String?
        var ref: SessionRef { SessionRef(id: id, host: host) }
        var title: String { name?.isEmpty == false ? name! : id }
    }

    struct Totals: Codable, Sendable, Hashable {
        var waiting: Int
        var working: Int
        var idle: Int
        var hosts: Int
    }

    struct ManagerHealth: Codable, Sendable, Hashable {
        var up: Bool?
        var lastNoteAt: LooseDate?
    }
}

extension NativeSummary.WaitingItem {
    /// The fields an older client knew decode as before; the answer fields are new and optional, so a malformed one is
    /// ignored, never fatal to the summary.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name)
        host = try c.decodeIfPresent(String.self, forKey: .host)
        engine = try c.decodeIfPresent(Engine.self, forKey: .engine)
        since = try c.decodeIfPresent(LooseDate.self, forKey: .since)
        kind = try c.decodeIfPresent(String.self, forKey: .kind)
        headline = try c.decodeIfPresent(String.self, forKey: .headline)
        answer = c.lenient(String.self, forKey: .answer)
        approval = c.lenient(ApprovalRequest.self, forKey: .approval)
        moreApprovals = c.lenient(Int.self, forKey: .moreApprovals)
        dialog = c.lenient(SessionDialog.self, forKey: .dialog)
        hash = c.lenient(String.self, forKey: .hash)
        keys = c.lenient([String].self, forKey: .keys)
        reported = c.lenient(Bool.self, forKey: .reported)
        request = c.lenient(SessionRequest.self, forKey: .request)
    }
}

// MARK: dialogs (sessions.answer)

/// The dialog a session shows or reports: `{question, options[{n, label, selected?}]}` (CONTRACT.md "Ops added
/// 2026-10-20"). A reply-type question has no options. Tolerant: a malformed option is dropped.
struct SessionDialog: Codable, Sendable, Hashable {
    struct Option: Codable, Sendable, Hashable, Identifiable {
        var n: Int
        var label: String
        var selected: Bool? = nil
        var id: Int { n }

        init(n: Int, label: String, selected: Bool? = nil) { self.n = n; self.label = label; self.selected = selected }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            if let i = c.lenient(Int.self, forKey: .n) { n = i }
            else if let s = c.lenient(String.self, forKey: .n), let i = Int(s.trimmingCharacters(in: .whitespaces)) { n = i }
            else { throw DecodingError.dataCorruptedError(forKey: .n, in: c, debugDescription: "dialog option number") }
            label = c.lenient(String.self, forKey: .label) ?? ""
            selected = c.lenient(Bool.self, forKey: .selected)
        }
    }

    var question: String
    var options: [Option]

    init(question: String, options: [Option] = []) { self.question = question; self.options = options }

    enum CodingKeys: String, CodingKey { case question, options }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        question = c.lenient(String.self, forKey: .question) ?? ""
        options = (c.lenient([Lossy<Option>].self, forKey: .options) ?? []).compactMap(\.value)
    }
}

// MARK: native.notifications

struct NotificationFeed: Codable, Sendable, Hashable {
    var cursor: LooseString?
    var items: [Item]

    struct Item: Codable, Sendable, Hashable, Identifiable {
        var id: String
        var at: LooseDate?
        /// decision|question|finished|error|mr|launch|manager (tolerate unknown values)
        var kind: String?
        /// The web UI's alert category: needs-you|finished|error|held|mr|launch|manager
        var category: String?
        /// True for `notify.test` alerts.
        var test: Bool?
        var title: String
        var body: String?
        var sessionId: String?
        var host: String?
        /// `approval` for a Grok bot's approval request (answered by its id), as on waiting items.
        var answer: String? = nil
        var approval: ApprovalRequest? = nil
        /// A session's dialog (`answer` `keys` or `reply`), as on waiting items; `reported` for one it reports itself.
        var dialog: SessionDialog? = nil
        var hash: String? = nil
        var keys: [String]? = nil
        var reported: Bool? = nil
        var ref: SessionRef? { sessionId.map { SessionRef(id: $0, host: host) } }
    }
}

extension NotificationFeed.Item {
    /// As before for the fields an older client knew; the answer fields are optional and a malformed one is ignored.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        at = try c.decodeIfPresent(LooseDate.self, forKey: .at)
        kind = try c.decodeIfPresent(String.self, forKey: .kind)
        category = try c.decodeIfPresent(String.self, forKey: .category)
        test = try c.decodeIfPresent(Bool.self, forKey: .test)
        title = try c.decode(String.self, forKey: .title)
        body = try c.decodeIfPresent(String.self, forKey: .body)
        sessionId = try c.decodeIfPresent(String.self, forKey: .sessionId)
        host = try c.decodeIfPresent(String.self, forKey: .host)
        answer = c.lenient(String.self, forKey: .answer)
        approval = c.lenient(ApprovalRequest.self, forKey: .approval)
        dialog = c.lenient(SessionDialog.self, forKey: .dialog)
        hash = c.lenient(String.self, forKey: .hash)
        keys = c.lenient([String].self, forKey: .keys)
        reported = c.lenient(Bool.self, forKey: .reported)
    }
}

// MARK: sessions.list

struct SessionInfo: Codable, Sendable, Hashable, Identifiable {
    var id: String
    var engine: Engine
    var name: String?
    /// busy, idle, waiting, dead, transcript, rollout, ready, down, ... (engine specific)
    var status: String?
    var cwd: String?
    /// tmux target like `native:@95.%100` when the session runs in tmux.
    var tmux: String?
    var live: Bool?
    var startedAt: LooseDate?
    var updatedAt: LooseDate?
    /// Set by the client to the host it was listed from.
    var host: String?
    /// The status comes from a registry that has not changed for a long while: it may be out of date.
    var statusStale: Bool? = nil
    /// The daemon corrected the status after reading the screen: it was `from`, for `why`.
    var statusReconciled: StatusReconciled? = nil
    /// What the session is doing right now and what it waits on (CONTRACT "One session"); nil on an older daemon. SSE
    /// `activity` events replace it between reads (`AppModel.apply(activity:)`).
    var activity: SessionActivity? = nil

    struct StatusReconciled: Codable, Sendable, Hashable {
        var from: String?
        var why: String?

        init(from: String? = nil, why: String? = nil) { self.from = from; self.why = why }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            from = c.lenient(String.self, forKey: .from)
            why = c.lenient(String.self, forKey: .why)
        }
    }

    var ref: SessionRef { SessionRef(id: id, host: host) }
    var title: String { name?.isEmpty == false ? name! : String(id.prefix(8)) }
    var isLive: Bool { live ?? false }

    enum CodingKeys: String, CodingKey {
        case id, engine, name, status, cwd, tmux, live, startedAt, updatedAt, host, statusStale, statusReconciled, activity
    }

    init(id: String, engine: Engine, name: String? = nil, status: String? = nil, cwd: String? = nil,
         tmux: String? = nil, live: Bool? = nil, startedAt: LooseDate? = nil, updatedAt: LooseDate? = nil,
         host: String? = nil, statusStale: Bool? = nil, statusReconciled: StatusReconciled? = nil, activity: SessionActivity? = nil) {
        self.id = id; self.engine = engine; self.name = name; self.status = status; self.cwd = cwd
        self.tmux = tmux; self.live = live; self.startedAt = startedAt; self.updatedAt = updatedAt; self.host = host
        self.statusStale = statusStale; self.statusReconciled = statusReconciled; self.activity = activity
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(LooseString.self, forKey: .id).value
        engine = c.lenient(Engine.self, forKey: .engine) ?? .unknown
        name = c.lenient(String.self, forKey: .name)
        status = c.lenient(String.self, forKey: .status)
        cwd = c.lenient(String.self, forKey: .cwd)
        tmux = c.lenient(String.self, forKey: .tmux)
        live = c.lenient(Bool.self, forKey: .live)
        startedAt = c.lenient(LooseDate.self, forKey: .startedAt)
        updatedAt = c.lenient(LooseDate.self, forKey: .updatedAt)
        host = c.lenient(String.self, forKey: .host)
        statusStale = c.lenient(Bool.self, forKey: .statusStale)
        statusReconciled = c.lenient(StatusReconciled.self, forKey: .statusReconciled)
        activity = c.lenient(SessionActivity.self, forKey: .activity)
    }
}

extension SessionInfo {
    /// What the shared activity model reads of this row.
    var activityRow: ActivityRow { ActivityRow(activity: activity, status: status, live: live, host: host ?? localHostName, id: id) }
    /// The state every client shows (before "done", which `AppModel.shownState` adds).
    var state: SessionState { ActivityModel.stateOf(activityRow) }
    /// The request card, when the daemon holds a request for this session (an approval or a question).
    var requestCard: RequestCard? { ActivityModel.requestModel(activityRow) }
    /// Working right now: the Stop button shows.
    var isWorking: Bool { state == .working }
}

extension SessionInfo {
    /// A few words beside the state badge when the status is not the registry's plain word: "stale" (it has not
    /// changed for a long while) or "was busy" (the daemon corrected it from the screen). nil when it is plain.
    var statusNote: String? {
        if statusStale == true { return "stale" }
        if let r = statusReconciled { return r.from?.isEmpty == false ? "was \(r.from!)" : "corrected" }
        return nil
    }

    /// The full sentence for the detail screen.
    var statusExplanation: String? {
        if let r = statusReconciled {
            let why = r.why?.trimmingCharacters(in: CharacterSet(charactersIn: " .\n")) ?? ""
            let from = r.from?.isEmpty == false ? " from \(r.from!)" : ""
            return "Drover corrected this status\(from) after reading the screen" + (why.isEmpty ? "." : ": \(why).")
        }
        if statusStale == true { return "This status has not changed for a long while and may be out of date." }
        return nil
    }
}

struct SessionList: Decodable, Sendable {
    var sessions: [SessionInfo]
    var host: String?
}

// MARK: sessions.transcript

struct TranscriptPage: Decodable, Sendable, Hashable {
    var engine: Engine?
    var turns: [Turn]
    /// Opaque cursor for the next incremental read (byte offset for Claude, turn count for others).
    var offset: Int?
    /// True for agents held by the daemon: `turns` is then a rolling full snapshot, never incremental.
    var headless: Bool?

    enum CodingKeys: String, CodingKey { case engine, turns, offset, headless }

    init(engine: Engine?, turns: [Turn], offset: Int?, headless: Bool? = nil) {
        self.engine = engine; self.turns = turns; self.offset = offset; self.headless = headless
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        engine = c.lenient(Engine.self, forKey: .engine)
        // Number the turns so entries without a server uuid (Codex, title, queue) keep distinct ids
        // even when role, time and text repeat ("continue", the same tool command twice).
        turns = (c.lenient([Turn].self, forKey: .turns) ?? []).enumerated().map { i, t in
            var t = t; t.seq = i; return t
        }
        offset = c.lenient(Int.self, forKey: .offset) ?? c.lenient(Double.self, forKey: .offset).map { Int($0) }
        headless = c.lenient(Bool.self, forKey: .headless)
    }
}

struct Turn: Codable, Sendable, Hashable, Identifiable {
    /// user, assistant, tool_result, tool, thinking, title, queue, result
    var role: String
    var ts: LooseDate?
    var uuid: String?
    var text: String?
    var model: String?
    /// Tool calls on an assistant turn, loosely shaped; shown as a compact list of names.
    var tools: [JSONValue]?
    var meta: Bool?
    /// The turn's own id (manager and Grok bot turns carry one; `uuid` is Claude's). Dedupe by it.
    var turnID: String?
    /// A tool_result turn's outputs: `[{toolUseId, isError, text, chars}]`.
    var results: [ToolResult]?
    /// A user turn relayed through an inbox: `drover` (with the `actor` who typed it), `peer` (with `from`), or, with
    /// `queued`, `queued` (the owner typed it while a turn ran) or `coordinator`.
    var via: String?
    var actor: String?
    var from: String?
    /// A user turn that reached the session while a turn ran: show it as sent mid-turn, never hide it.
    var queued: Bool?
    /// The manager's reply in flight: a last turn whose text is so far.
    var pending: Bool?
    /// Position in the page it came from (set by `TranscriptPage`, not by the server).
    var seq: Int?

    /// One tool output of a tool_result turn.
    struct ToolResult: Codable, Sendable, Hashable {
        var toolUseId: String?
        var isError: Bool?
        var text: String?
        var chars: Int?

        init(toolUseId: String? = nil, isError: Bool? = nil, text: String? = nil, chars: Int? = nil) {
            self.toolUseId = toolUseId; self.isError = isError; self.text = text; self.chars = chars
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            toolUseId = c.lenient(String.self, forKey: .toolUseId)
            isError = c.lenient(Bool.self, forKey: .isError)
            text = c.lenient(String.self, forKey: .text)
            chars = c.lenient(Int.self, forKey: .chars)
        }
    }

    /// Stable id: the server's uuid or turn id when present, else position, role, time and a content hash.
    var id: String {
        uuid ?? turnID ?? "\(seq ?? -1)-\(role)-\(ts?.date.timeIntervalSince1970 ?? 0)-\(text?.hashValue ?? 0)"
    }

    enum CodingKeys: String, CodingKey {
        case role, ts, uuid, text, model, tools, meta, results, via, actor, from, queued, pending
        case turnID = "id"
    }

    init(role: String, ts: LooseDate? = nil, uuid: String? = nil, text: String? = nil, model: String? = nil,
         tools: [JSONValue]? = nil, meta: Bool? = nil, turnID: String? = nil, results: [ToolResult]? = nil,
         via: String? = nil, actor: String? = nil, from: String? = nil, queued: Bool? = nil, pending: Bool? = nil) {
        self.role = role; self.ts = ts; self.uuid = uuid; self.text = text; self.model = model
        self.tools = tools; self.meta = meta; self.turnID = turnID; self.results = results; self.via = via
        self.actor = actor; self.from = from; self.queued = queued; self.pending = pending
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        role = c.lenient(String.self, forKey: .role) ?? "unknown"
        ts = c.lenient(LooseDate.self, forKey: .ts)
        uuid = c.lenient(String.self, forKey: .uuid)
        text = c.lenient(String.self, forKey: .text)
        model = c.lenient(String.self, forKey: .model)
        tools = c.lenient([JSONValue].self, forKey: .tools)
        meta = c.lenient(Bool.self, forKey: .meta)
        turnID = c.lenient(LooseString.self, forKey: .turnID)?.value
        results = c.lenient([Lossy<ToolResult>].self, forKey: .results).map { $0.compactMap(\.value) }
        via = c.lenient(String.self, forKey: .via)
        actor = c.lenient(String.self, forKey: .actor)
        from = c.lenient(String.self, forKey: .from)
        queued = c.lenient(Bool.self, forKey: .queued)
        pending = c.lenient(Bool.self, forKey: .pending)
    }

    var toolNames: [String] {
        (tools ?? []).compactMap { $0["name"]?.string ?? $0.string }
    }

    /// One line per tool call: its name and the daemon's one-line `summary` of the input when it sent one.
    var toolLines: [String] {
        (tools ?? []).compactMap { t in
            guard let name = t["name"]?.string ?? t.string, !name.isEmpty else { return nil }
            let summary = (t["summary"]?.string ?? t["description"]?.string)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return summary.isEmpty ? name : "\(name): \(summary)"
        }
    }

    /// What a tool_result turn shows: its `text`, else its results' outputs, in order.
    var resultText: String {
        let own = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !own.isEmpty { return own }
        return (results ?? []).compactMap { $0.text?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            .joined(separator: "\n")
    }
}

// MARK: sessions.lastReply

struct LastReply: Decodable, Sendable, Hashable {
    var id: String?
    var name: String?
    var engine: Engine?
    var text: String?
    var line: String?
    var ts: LooseDate?
}

// MARK: tmux.capture / tmux.send / tmux.keys

struct ScreenCapture: Decodable, Sendable, Hashable {
    var target: String?
    var text: String
    var screen: Screen?

    struct Screen: Decodable, Sendable, Hashable {
        /// dialog | busy | idle | unknown
        var state: String
        var reason: String?
    }
}

struct PaneSendResult: Decodable, Sendable, Hashable {
    var ok: Bool?
    /// True when the server refused because a dialog is on screen (read the pane first).
    var refused: Bool?
    var reason: String?
    var error: String?
}

/// Keys the key-buttons row may send through `tmux.keys` (tmux key names the server accepts).
enum PaneKey: String, CaseIterable, Sendable, Identifiable {
    case enter = "Enter", escape = "Escape", yes = "y", no = "n"
    case one = "1", two = "2", three = "3", up = "Up", down = "Down", tab = "Tab"
    var id: String { rawValue }
    var label: String {
        switch self {
        case .enter: "Enter"
        case .escape: "Esc"
        case .up: "Up"
        case .down: "Down"
        case .tab: "Tab"
        default: rawValue
        }
    }
    var accessibilityLabel: String {
        switch self {
        case .enter: "Press Enter"
        case .escape: "Press Escape"
        case .yes: "Answer yes"
        case .no: "Answer no"
        case .one: "Choose option 1"
        case .two: "Choose option 2"
        case .three: "Choose option 3"
        case .up: "Arrow up"
        case .down: "Arrow down"
        case .tab: "Press Tab"
        }
    }
}

// MARK: sessions.message / uploads.put

struct MessageResult: Decodable, Sendable, Hashable {
    var ok: Bool?
    /// True when the session was busy and the message waits for the current turn.
    var queuedBehindTurn: Bool?
    /// The manager's reply when id is "manager".
    var reply: String?
    var error: String?
    /// The message was delivered, but not the way it was meant: an older daemon's slash command through the inbox is
    /// plain user text and does not run. Shown to the sender, with a way to Terminal (where pasting is offered).
    var warning: String?
    /// The whole result as DroverKit reads it (CONTRACT "One session"): how it went (`via`), or why it was not sent
    /// (`refused`, the `request`), and `waitingOn`.
    var outcome: MessageDelivery?

    enum CodingKeys: String, CodingKey { case ok, queuedBehindTurn, reply, error, delivery, warning }

    init(ok: Bool? = true, queuedBehindTurn: Bool? = nil, reply: String? = nil, error: String? = nil, warning: String? = nil,
         outcome: MessageDelivery? = nil) {
        self.ok = ok; self.queuedBehindTurn = queuedBehindTurn; self.reply = reply; self.error = error; self.warning = warning
        self.outcome = outcome
    }

    /// What the sent turn's receipt says (the shared rule).
    var receipt: Receipt { ActivityModel.receiptText(outcome) }
    /// Not sent: refused for a request (show it), or another refusal (offer Send anyway).
    var refused: Bool { outcome?.isRefused == true }
    var refusedForRequest: Bool { outcome?.isRefusedForRequest == true }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let delivery = c.lenient(JSONValue.self, forKey: .delivery)
        ok = c.lenient(Bool.self, forKey: .ok) ?? delivery?["ok"]?.bool
        queuedBehindTurn = c.lenient(Bool.self, forKey: .queuedBehindTurn) ?? delivery?["queuedBehindTurn"]?.bool
        reply = c.lenient(String.self, forKey: .reply) ?? delivery?["reply"]?.string
        error = c.lenient(String.self, forKey: .error) ?? delivery?["error"]?.string
        warning = (c.lenient(String.self, forKey: .warning) ?? delivery?["warning"]?.string)
            .flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
        outcome = try? MessageDelivery(from: decoder)
    }
}

struct UploadResult: Decodable, Sendable, Hashable {
    /// Absolute path on the session's host; put it in the message so the agent can Read it.
    var path: String
    var size: Int?
}

// MARK: SSE

struct ServerEvent: Sendable, Hashable {
    /// mutation, notify, snapshot, fleet, probe, hello, or anything new (tolerate unknown).
    var name: String
    var data: String
}
