import Foundation

// Contract additions 2026-12 (feat/latency-cohesion): one "needs you" number computed by the daemon (`attention`),
// one identity per session (`identity`). Every field here is OPTIONAL on the wire (an older daemon, or a remote host on
// older code, sends none): decoding is lenient, a malformed field drops itself, and unknown fields are ignored.

/// `identity` on strips, waiting and working items, attention items and prompt rows: what a person calls the session.
public struct SessionIdentity: Sendable, Hashable, Codable {
    /// The session's current title (a strip's `name`).
    public var title: String?
    /// The last part of its working directory.
    public var folder: String?
    public var host: String?
    /// The tmux `session:window`, when it has one (board and prompts only; never in widget-token payloads).
    public var window: String?

    public init(title: String? = nil, folder: String? = nil, host: String? = nil, window: String? = nil) {
        self.title = title; self.folder = folder; self.host = host; self.window = window
    }

    private enum CodingKeys: String, CodingKey { case title, folder, host, window }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        title = Self.string(c, .title); folder = Self.string(c, .folder); host = Self.string(c, .host); window = Self.string(c, .window)
    }

    private static func string(_ c: KeyedDecodingContainer<CodingKeys>, _ key: CodingKeys) -> String? {
        guard let s = try? c.decodeIfPresent(String.self, forKey: key) else { return nil }
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }

    public var isEmpty: Bool { title == nil && folder == nil && host == nil && window == nil }
}

/// Why a session needs the owner (`attention.items[].kind`). Open: unknown values decode as themselves.
public struct AttentionKind: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    // The waiting lane (the session is blocked on a person right now).
    public static let decision = AttentionKind("decision")
    public static let question = AttentionKind("question")
    public static let held = AttentionKind("held")
    // Stalled work (fleet.summary stalls that are not in the waiting lane).
    public static let ownerAsk = AttentionKind("owner-ask")
    public static let unsentInput = AttentionKind("unsent-input")
    public static let unfinished = AttentionKind("unfinished")

    /// In the waiting lane (an open dialog, a held message, a question) rather than stalled work.
    public var isWaitingLane: Bool { Self.waitingLane.contains(self) }
    private static let waitingLane: Set<AttentionKind> = [.decision, .question, .held]

    /// "needs a decision", "asked a question", "holds a message", "asked you", "has unsent input", "stopped unfinished".
    public var phrase: String {
        switch rawValue {
        case "decision": "needs a decision"
        case "question": "asked a question"
        case "held": "holds a message"
        case "owner-ask": "asked you"
        case "unsent-input": "has unsent input"
        case "unfinished": "stopped unfinished"
        default: rawValue
        }
    }
}

/// `attention` of `native.summary` and `native.board`: the number every badge, meter and banner shows. The daemon
/// counts one per session: the waiting lane plus stalled work. A client never counts it itself when this is present.
public struct Attention: Sendable, Hashable, Codable {
    /// Sessions that need the owner.
    public var count: Int
    /// The waiting lane (= `totals.waiting`).
    public var waiting: Int
    /// Stalled work not already in the waiting lane.
    public var stalled: Int
    public var oldestSince: DroverTimestamp?
    /// Waiting first, then stalled, oldest first inside each; at most 50.
    public var items: [Item]

    public init(count: Int, waiting: Int, stalled: Int, oldestSince: DroverTimestamp? = nil, items: [Item] = []) {
        self.count = count; self.waiting = waiting; self.stalled = stalled; self.oldestSince = oldestSince; self.items = items
    }

    public struct Item: Sendable, Hashable, Codable, Identifiable {
        public var id: String
        public var name: String?
        public var host: String?
        public var engine: Engine?
        public var kind: AttentionKind?
        public var since: DroverTimestamp?
        public var headline: String?
        public var identity: SessionIdentity?

        public init(id: String, name: String? = nil, host: String? = nil, engine: Engine? = nil, kind: AttentionKind? = nil,
                    since: DroverTimestamp? = nil, headline: String? = nil, identity: SessionIdentity? = nil) {
            self.id = id; self.name = name; self.host = host; self.engine = engine; self.kind = kind; self.since = since
            self.headline = headline; self.identity = identity
        }

        private enum CodingKeys: String, CodingKey { case id, name, host, engine, kind, since, headline, identity }

        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            name = try? c.decodeIfPresent(String.self, forKey: .name)
            host = try? c.decodeIfPresent(String.self, forKey: .host)
            engine = try? c.decodeIfPresent(Engine.self, forKey: .engine)
            kind = try? c.decodeIfPresent(AttentionKind.self, forKey: .kind)
            since = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .since)
            headline = try? c.decodeIfPresent(String.self, forKey: .headline)
            identity = try? c.decodeIfPresent(SessionIdentity.self, forKey: .identity)
        }

        /// Two hosts can hold the same session id: key rows by both.
        public var hostKey: String { "\(host ?? "local")|\(id)" }
        public var isStalled: Bool { !(kind?.isWaitingLane ?? true) }
    }

    private enum CodingKeys: String, CodingKey { case count, waiting, stalled, oldestSince, items }

    /// Fails only when the object is not one at all (the caller then reads `attention` as absent).
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func int(_ key: CodingKeys) -> Int? { (try? c.decodeIfPresent(Double.self, forKey: key)).map { Int($0) } }
        let w = max(0, int(.waiting) ?? 0), s = max(0, int(.stalled) ?? 0)
        waiting = w; stalled = s
        count = max(0, int(.count) ?? (w + s))
        oldestSince = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .oldestSince)
        items = ((try? c.decodeIfPresent([Lossy<Item>].self, forKey: .items)) ?? []).compactMap(\.value)
    }

    /// The stalled items (waiting-lane ones are on the board's own lanes).
    public var stalledItems: [Item] { items.filter(\.isStalled) }
    public var waitingItems: [Item] { items.filter { !$0.isStalled } }
}

/// What a badge, a menu bar count or a "waiting" header says. One rule for every surface: the daemon's
/// `attention.count` when it sent one, else today's number (`fallbackWaiting`: `totals.waiting`, or the client's own
/// count of waiting strips on a daemon that predates `attention`).
public enum AttentionBadge {
    public static func count(_ attention: Attention?, fallbackWaiting: Int) -> Int {
        max(0, attention?.count ?? fallbackWaiting)
    }

    /// "2 waiting · 5 stalled" (a part with none is left out); nil without `attention` or with nothing to say.
    public static func split(_ attention: Attention?) -> String? {
        guard let a = attention else { return nil }
        var parts: [String] = []
        if a.waiting > 0 { parts.append("\(a.waiting) waiting") }
        if a.stalled > 0 { parts.append("\(a.stalled) stalled") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// The Dock badge: the count as text, nil at zero.
    public static func badgeLabel(_ count: Int) -> String? { count > 0 ? String(count) : nil }

    /// A one-line tooltip: "7 need you: 2 waiting · 5 stalled", "1 needs you", "Nothing needs you".
    public static func tooltip(_ attention: Attention?, fallbackWaiting: Int) -> String {
        let n = count(attention, fallbackWaiting: fallbackWaiting)
        if n == 0 { return "Nothing needs you" }
        var line = n == 1 ? "1 needs you" : "\(n) need you"
        if let split = split(attention), attention?.stalled ?? 0 > 0 { line += ": " + split }
        return line
    }
}
