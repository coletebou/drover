import Foundation

/// One server-sent event from `/api/stream`.
public struct ServerEvent: Sendable, Equatable {
    public enum Kind: String, Sendable {
        case hello, mutation, notify, alerts, snapshot, fleet, probe, settings, turn, headless, codex
        /// `native.board`'s result (`GET /api/stream?topics=board`).
        case board
        /// `native.summary`'s result.
        case summary
        /// A manager reply streaming (`phase` start|delta|done|error, `text` so far, `turnId`, `inReplyTo`).
        case manager
        /// The session the owner is looking at changed (`focus`: `{id, host, name, source, at}`).
        case focus
        /// A session's activity changed (`activity`: `{host, id, activity}`).
        case activity
        case unknown
    }

    /// Raw event name ("message" when the server sent none).
    public let name: String
    /// Joined data lines.
    public let data: String
    public let id: String?

    public init(name: String, data: String, id: String? = nil) {
        self.name = name
        self.data = data
        self.id = id
    }

    public var kind: Kind { Kind(rawValue: name) ?? .unknown }

    /// A `manager` event's payload.
    public struct ManagerDelta: Sendable, Hashable, Decodable {
        public var phase: String?
        public var text: String?
        public var turnId: String?
        public var inReplyTo: String?
        public var thread: String?
        public var error: String?
        /// The manager's host (newer daemons relay a remote manager's events and name it).
        public var host: String?
        /// `sweep` for a sweep's progress (`SweepEvent`); absent on a reply's events.
        public var type: String?
    }

    /// The payload when this is a `manager` event about a sweep (`type: "sweep"`), else nil.
    public var sweepEvent: SweepEvent? {
        guard kind == .manager else { return nil }
        return try? decode(SweepEvent.self)
    }

    /// The payload of an `activity` event.
    public var activityEvent: ActivityEvent? {
        guard kind == .activity else { return nil }
        return try? decode(ActivityEvent.self)
    }

    /// The payload of a `focus` event.
    public var focusEvent: Focus? {
        guard kind == .focus else { return nil }
        return try? decode(Focus.self)
    }

    public func decode<T: Decodable>(_ type: T.Type) throws -> T {
        try JSONDecoder().decode(type, from: Data(data.utf8))
    }
}
