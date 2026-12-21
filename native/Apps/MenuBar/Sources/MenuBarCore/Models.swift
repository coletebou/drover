import DroverKit
import Foundation

// Wire models for the Drover ops the menu bar uses. Shapes follow CONTRACT.md (`native.summary`,
// `native.notifications`). Decoding is tolerant: unknown enum values and missing optional fields
// never fail a whole summary. When DroverKit lands, these map 1:1 onto its models (see DroverKitBridge note
// in README.md).

/// `{ ok: true, result, ms, cache }` or `{ ok: false, error }`.
struct OpEnvelope<T: Decodable & Sendable>: Decodable, Sendable {
    let ok: Bool
    let result: T?
    let error: String?
}

/// An op result we do not inspect (mutations: reply, sweep, mute).
struct AnyResult: Decodable, Sendable {
    init(from decoder: Decoder) throws {}
    init() {}
}

/// `sessions.message` result: only the `warning` matters to the menu bar. Plain text, never markup; blank reads as none.
/// What a reply refused by its agent says (`agents.send`, native/CONTRACT.md "Agents"): that it waits on you and what
/// it asks, with its options; any other refusal, its reason.
enum ReplyRefusalText {
    static func text(_ r: AgentSendResult) -> String {
        guard r.isBlockedRefusal else { return "Not sent: \(r.reason ?? "the daemon refused it")" }
        var out = "Not sent: it is waiting on you."
        if let q = r.question { out += " It asks: \(q)" }
        let options = r.options.map { "\($0.n) \($0.label)" }
        if !options.isEmpty { out += " (\(options.joined(separator: " \u{00B7} ")))" }
        return out
    }
}

struct MessageResult: Decodable, Sendable, Equatable {
    var warning: String?

    private enum CodingKeys: String, CodingKey { case warning }

    init(warning: String? = nil) { self.warning = warning }

    init(from decoder: Decoder) throws {
        let c = try? decoder.container(keyedBy: CodingKeys.self)
        let w = (try? c?.decodeIfPresent(String.self, forKey: .warning))?.trimmingCharacters(in: .whitespacesAndNewlines)
        warning = (w?.isEmpty == false) ? w : nil
    }
}

enum WaitingKind: String, Codable, Sendable {
    /// `resource`: a machine short of memory, disk or CPU (CONTRACT.md: its own kind and category).
    case decision, question, finished, resource, unknown

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = WaitingKind(rawValue: raw) ?? .unknown
    }
}

struct SummaryHost: Codable, Sendable, Hashable, Identifiable {
    var name: String
    var up: Bool
    var waiting: Int
    var working: Int
    var idle: Int
    /// The host did not answer the last read: its counts are the last known (CONTRACT "freshness"). nil: an older daemon.
    var stale: Bool? = nil
    /// ISO 8601 time its data was read; kept as a string like `since` (see `asOfDate`).
    var asOf: String? = nil
    var error: String? = nil
    var id: String { name }

    var isStale: Bool { stale == true }
    var asOfDate: Date? { asOf.flatMap(ISODate.parse) }
}

extension SummaryHost {
    /// The core fields are strict; the freshness ones are optional and new, so a malformed one reads as absent.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        up = try c.decode(Bool.self, forKey: .up)
        waiting = try c.decode(Int.self, forKey: .waiting)
        working = try c.decode(Int.self, forKey: .working)
        idle = try c.decode(Int.self, forKey: .idle)
        stale = try? c.decodeIfPresent(Bool.self, forKey: .stale)
        asOf = try? c.decodeIfPresent(String.self, forKey: .asOf)
        error = try? c.decodeIfPresent(String.self, forKey: .error)
    }
}

/// One option of an on-screen dialog: its number, its cleaned label, and whether it is the highlighted
/// one (what Enter picks).
struct DialogOption: Codable, Sendable, Hashable {
    var n: Int
    var label: String
    var selected: Bool?

    init(n: Int, label: String, selected: Bool? = nil) {
        self.n = n
        self.label = label
        self.selected = selected
    }
}

extension DialogOption {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if let n = try? c.decode(Int.self, forKey: .n) {
            self.n = n
        } else if let s = try? c.decode(String.self, forKey: .n), let n = Int(s) {
            self.n = n
        } else {
            throw DecodingError.dataCorruptedError(forKey: .n, in: c, debugDescription: "option number")
        }
        label = (try? c.decode(String.self, forKey: .label)) ?? ""
        selected = try? c.decodeIfPresent(Bool.self, forKey: .selected)
    }
}

/// `dialog` on waiting items and alerts (the UX overhaul contract): the question and at most nine options.
struct DialogInfo: Codable, Sendable, Hashable {
    var question: String?
    var options: [DialogOption]

    init(question: String?, options: [DialogOption]) {
        self.question = question
        self.options = options
    }

    var selectedOption: DialogOption? { options.first { $0.selected == true } }
}

extension DialogInfo {
    /// Tolerant: a malformed option is dropped instead of failing the whole summary.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        question = try? c.decodeIfPresent(String.self, forKey: .question)
        options = ((try? c.decodeIfPresent([Lossy<DialogOption>].self, forKey: .options)) ?? []).compactMap(\.value)
    }
}

/// How a waiting item is answered: `keys` (press one of `keys` on the dialog), `reply` (send a message: the agent
/// asked in text) or `approval` (a Grok bot's approval request, answered by its id). Unknown values decode as `unknown`.
enum AnswerMode: String, Codable, Sendable {
    case keys, reply, approval, unknown

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = AnswerMode(rawValue: raw) ?? .unknown
    }
}

/// The human name of an agent engine (`engine` on the wire is the daemon's lowercase id): "Claude", "OpenClaw",
/// "Antigravity". An engine this app does not know is its id, capitalized.
enum EngineLabel {
    static func human(_ engine: String?) -> String {
        let e = (engine ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        switch e.lowercased() {
        case "": return "Agent"
        case "claude": return "Claude"
        case "codex": return "Codex"
        case "hermes": return "Hermes"
        case "antigravity": return "Antigravity"
        case "cursor": return "Cursor"
        case "grok": return "Grok"
        case "openclaw": return "OpenClaw"
        case "headless": return "Headless"
        case "shell": return "Shell"
        default: return e.prefix(1).uppercased() + e.dropFirst()
        }
    }
}

/// Decodes `T` or nothing, so one bad array element does not fail its container.
struct Lossy<T: Decodable & Sendable>: Decodable, Sendable {
    let value: T?
    init(from decoder: Decoder) throws { value = try? T(from: decoder) }
}

struct WaitingItem: Codable, Sendable, Hashable, Identifiable {
    var id: String
    var name: String
    var host: String
    var engine: String
    /// ISO 8601 UTC time the session started waiting (kept as a string; see `sinceDate`).
    var since: String?
    var kind: WaitingKind
    /// At most 140 chars, no secrets (server guarantees).
    var headline: String
    /// The dialog on screen, when there is one (daemons from before the UX overhaul send none).
    var dialog: DialogInfo? = nil
    /// The screen hash to pass back as `sessions.answer` `expect`.
    var hash: String? = nil
    /// The keys this dialog takes, in display order.
    var keys: [String]? = nil
    var answer: AnswerMode? = nil
    /// A Grok bot's approval request (`answer` is `approval`; `kind` stays `decision` for older clients).
    var approval: ApprovalInfo? = nil
    /// How many more requests from the same bot wait behind this one.
    var moreApprovals: Int? = nil
    /// The dialog is one the session reports itself (a Hermes approval or question its gateway holds), not one drawn in
    /// its pane. Answered the same way: `sessions.answer` with `hash` as `expect`.
    var reported: Bool? = nil
    /// Title, folder, host and window as the daemon names them; nil on an older daemon (CONTRACT "identity").
    var identity: SessionIdentity? = nil
    /// A request its hook holds (CONTRACT "Agents"), as native.summary carries it: `{ id, kind, tool, summary }`.
    /// Answered by its id (`agents.answer`), never with the dialog's keys; those stay for older clients.
    var request: AgentRequest? = nil

    /// The two lines every surface shows for a session: its title (else its name), then `folder · host`.
    var label: SessionLabel { SessionLabel.session(name: name, identity: identity, host: host) }
    var sinceDate: Date? { since.flatMap(ISODate.parse) }
    /// "Claude", "Hermes": the engine as a person reads it.
    var engineLabel: String { EngineLabel.human(engine) }
    /// What the row asks, in full: the dialog's own question when the daemon sent one (the headline is at most 140
    /// characters), else the headline.
    var displayQuestion: String {
        let q = dialog?.question?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return q.isEmpty ? headline : q
    }
    /// The bot's name, for "Asked by Alpha, a Grok bot".
    var botName: String? { ApprovalFormat.botName(bot: approval?.bot, fallback: name) }
}

extension WaitingItem {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        host = try c.decode(String.self, forKey: .host)
        engine = try c.decode(String.self, forKey: .engine)
        since = try c.decodeIfPresent(String.self, forKey: .since)
        kind = try c.decode(WaitingKind.self, forKey: .kind)
        headline = try c.decode(String.self, forKey: .headline)
        // The answer fields are optional and new: a malformed one is ignored, never fatal.
        dialog = try? c.decodeIfPresent(DialogInfo.self, forKey: .dialog)
        hash = try? c.decodeIfPresent(String.self, forKey: .hash)
        keys = try? c.decodeIfPresent([String].self, forKey: .keys)
        answer = try? c.decodeIfPresent(AnswerMode.self, forKey: .answer)
        approval = try? c.decodeIfPresent(ApprovalInfo.self, forKey: .approval)
        moreApprovals = try? c.decodeIfPresent(Int.self, forKey: .moreApprovals)
        reported = try? c.decodeIfPresent(Bool.self, forKey: .reported)
        identity = try? c.decodeIfPresent(SessionIdentity.self, forKey: .identity)
        request = try? c.decodeIfPresent(AgentRequest.self, forKey: .request)
    }
}

struct WorkingItem: Codable, Sendable, Hashable, Identifiable {
    var id: String
    var name: String
    var host: String
    var engine: String
    var headline: String
    var identity: SessionIdentity? = nil

    var engineLabel: String { EngineLabel.human(engine) }
    var label: SessionLabel { SessionLabel.session(name: name, identity: identity, host: host) }
}

extension WorkingItem {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        host = try c.decode(String.self, forKey: .host)
        engine = try c.decode(String.self, forKey: .engine)
        headline = try c.decode(String.self, forKey: .headline)
        identity = try? c.decodeIfPresent(SessionIdentity.self, forKey: .identity)
    }
}

extension WorkingItem {
    /// Stable across summaries and distinct across hosts: the same session id can run on two machines.
    var key: String { "\(host)\u{0}\(id)" }
}

struct SummaryTotals: Codable, Sendable, Hashable {
    var waiting: Int
    var working: Int
    var idle: Int
    var hosts: Int
}

struct ManagerState: Codable, Sendable, Hashable {
    var up: Bool
    var lastNoteAt: String?
    /// The host the manager runs on, as an op `host` argument (`local` or nil: the daemon's own machine).
    var host: String? = nil
    /// `false`: the manager's host did not answer the last read, so `up` and `host` are last known. nil: an older daemon.
    var reachable: Bool? = nil
    /// ISO 8601 time a live manager session was last seen on its host.
    var lastSeenAt: String? = nil

    var lastSeenDate: Date? { lastSeenAt.flatMap(ISODate.parse) }
    /// Up, host unreachable (retrying) or down (DroverKit's rule, shared by every surface).
    var presence: ManagerPresence { ManagerPresence(up: up, reachable: reachable) }

    /// The `host` argument for manager ops: nil for the daemon's own machine.
    var opHost: String? {
        guard let host, !host.isEmpty, host != "local" else { return nil }
        return host
    }
}

extension ManagerState {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        up = try c.decode(Bool.self, forKey: .up)
        lastNoteAt = try c.decodeIfPresent(String.self, forKey: .lastNoteAt)
        host = try c.decodeIfPresent(String.self, forKey: .host)
        reachable = try? c.decodeIfPresent(Bool.self, forKey: .reachable)
        lastSeenAt = try? c.decodeIfPresent(String.self, forKey: .lastSeenAt)
    }
}

/// `native.summary` result.
struct Summary: Codable, Sendable, Hashable {
    var generatedAt: String
    var hosts: [SummaryHost]
    var waiting: [WaitingItem]
    var working: [WorkingItem]
    var totals: SummaryTotals
    var manager: ManagerState?
    /// The daemon's owner (`DROVER_OWNER`): their turns read "You" (`AppIdentifiers.isOwner`). Older daemons send none.
    var owner: String? = nil
    /// What needs the owner: waiting plus stalled, the daemon's count and the stalled items. nil on an older daemon, then
    /// the waiting lane is the number (`attentionCount`).
    var attention: Attention? = nil

    /// The number the badge shows: `attention.count` when the daemon sends it, else the waiting lane.
    var attentionCount: Int { AttentionBadge.count(attention, fallbackWaiting: totals.waiting) }

    static let empty = Summary(
        generatedAt: "", hosts: [], waiting: [], working: [],
        totals: SummaryTotals(waiting: 0, working: 0, idle: 0, hosts: 0), manager: nil)
}

extension Summary {
    private enum CodingKeys: String, CodingKey { case generatedAt, hosts, waiting, working, totals, manager, owner, attention }

    /// The core fields are strict (a summary without them is not one); the newer optional ones read as absent when malformed.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = try c.decode(String.self, forKey: .generatedAt)
        hosts = try c.decode([SummaryHost].self, forKey: .hosts)
        waiting = try c.decode([WaitingItem].self, forKey: .waiting)
        working = try c.decode([WorkingItem].self, forKey: .working)
        totals = try c.decode(SummaryTotals.self, forKey: .totals)
        manager = try c.decodeIfPresent(ManagerState.self, forKey: .manager)
        owner = try? c.decodeIfPresent(String.self, forKey: .owner)
        attention = try? c.decodeIfPresent(Attention.self, forKey: .attention)
    }
}

struct NotificationItem: Codable, Sendable, Hashable, Identifiable {
    var id: String
    var at: String
    /// `decision|question|finished|error|mr|launch|manager|resource`; kept as a string so new kinds decode.
    var kind: String
    var title: String
    var body: String?
    var sessionId: String?
    var host: String?
    /// The web UI's alert category (`needs-you|finished|error|resource|held|mr|launch|manager`).
    var category: String?
    /// True for `notify.test` alerts.
    var test: Bool?
    /// Dialog fields, as on waiting items (only while a dialog or a held peer message is on screen).
    var dialog: DialogInfo? = nil
    var hash: String? = nil
    var keys: [String]? = nil
    var answer: AnswerMode? = nil
    /// A tmux window target, for an agent seen only as a window (no session id).
    var target: String? = nil
    /// A Grok bot's approval request, answered by its id (as on waiting items).
    var approval: ApprovalInfo? = nil
    /// The dialog is one the session reports itself (as on waiting items).
    var reported: Bool? = nil

    var isNeedsYou: Bool { category == "needs-you" || kind == "decision" || kind == "question" }
    var isHeld: Bool { category == "held" }
    /// A machine short of memory, disk or CPU (`resource`: no session, nothing to answer).
    var isResource: Bool { category == "resource" || kind == "resource" }
    /// The `id` for `sessions.answer`: the session, else the window.
    var answerID: String? { sessionId ?? target }
}

extension NotificationItem {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        at = try c.decode(String.self, forKey: .at)
        kind = try c.decode(String.self, forKey: .kind)
        title = try c.decode(String.self, forKey: .title)
        body = try c.decodeIfPresent(String.self, forKey: .body)
        sessionId = try c.decodeIfPresent(String.self, forKey: .sessionId)
        host = try c.decodeIfPresent(String.self, forKey: .host)
        category = try c.decodeIfPresent(String.self, forKey: .category)
        test = try c.decodeIfPresent(Bool.self, forKey: .test)
        dialog = try? c.decodeIfPresent(DialogInfo.self, forKey: .dialog)
        hash = try? c.decodeIfPresent(String.self, forKey: .hash)
        keys = try? c.decodeIfPresent([String].self, forKey: .keys)
        answer = try? c.decodeIfPresent(AnswerMode.self, forKey: .answer)
        target = try? c.decodeIfPresent(String.self, forKey: .target)
        approval = try? c.decodeIfPresent(ApprovalInfo.self, forKey: .approval)
        reported = try? c.decodeIfPresent(Bool.self, forKey: .reported)
    }
}

/// `native.notifications` result.
struct NotificationsPage: Codable, Sendable, Hashable {
    var cursor: String?
    var items: [NotificationItem]
}

enum ISODate {
    static func parse(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return d }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: s)
    }
}
