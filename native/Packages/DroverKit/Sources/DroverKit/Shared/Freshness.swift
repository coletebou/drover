import Foundation

/// One rule for the connection label on every surface (CONTRACT additions 2026-12, section 2). "Live" only when ALL hold:
/// the event stream is open (or, with no stream, the last poll succeeded), the last request did not fail or time out,
/// and the data is younger than 60 s. Otherwise it says what is true: "Reconnecting…", "Updated 2 min ago", or the
/// error. A failed load never replaces the list with an empty one (keep the last good data and say it is old); a first
/// load in flight is a loading state, not an empty state. Pure.
public struct DataFreshness: Sendable, Equatable {
    public enum Kind: String, Sendable, Equatable {
        case notConfigured, loading, live, reconnecting, old, failed, unauthorized
    }

    public var kind: Kind
    /// The line to show: "Live", "Reconnecting…", "Updated 2 min ago", "Offline: <error>", "Token rejected: pair again".
    public var label: String
    /// A second line when one helps: how old the data is while reconnecting, or while the last request failed.
    public var detail: String?
    /// Age of the data shown, in seconds (nil: nothing loaded yet).
    public var dataAge: TimeInterval?

    public var isLive: Bool { kind == .live }
    /// The data on screen is not current (anything but live or loading).
    public var isOld: Bool { kind != .live && kind != .loading && kind != .notConfigured }

    /// Data older than this is not live, even with the stream open.
    public static let maxLiveAge: TimeInterval = 60

    public struct Input: Sendable, Equatable {
        public var configured: Bool
        /// Something good is on screen (a first load has landed).
        public var hasData: Bool
        /// The surface holds an event stream (false: it only polls).
        public var streamExpected: Bool
        public var streamOpen: Bool
        /// The last request failed or timed out (its words); nil when it succeeded.
        public var requestError: String?
        /// The daemon rejected the token (401 or 403).
        public var unauthorized: Bool
        /// When the data on screen was received or confirmed current.
        public var dataAsOf: Date?

        public init(configured: Bool = true, hasData: Bool, streamExpected: Bool = true, streamOpen: Bool, requestError: String? = nil,
                    unauthorized: Bool = false, dataAsOf: Date?) {
            self.configured = configured; self.hasData = hasData; self.streamExpected = streamExpected; self.streamOpen = streamOpen
            self.requestError = requestError; self.unauthorized = unauthorized; self.dataAsOf = dataAsOf
        }
    }

    public static func evaluate(_ i: Input, now: Date = Date(), maxLiveAge: TimeInterval = DataFreshness.maxLiveAge) -> DataFreshness {
        let age = i.dataAsOf.map { max(0, now.timeIntervalSince($0)) }
        let aged = i.dataAsOf.map { RelativeTime.updated($0, now: now) }
        guard i.configured else { return DataFreshness(kind: .notConfigured, label: "Not configured", detail: nil, dataAge: nil) }
        if i.unauthorized {
            return DataFreshness(kind: .unauthorized, label: "Token rejected: pair again", detail: i.hasData ? aged : nil, dataAge: age)
        }
        if let e = i.requestError, !e.isEmpty {
            return DataFreshness(kind: .failed, label: "Offline: \(e)", detail: i.hasData ? aged : nil, dataAge: age)
        }
        if !i.hasData {
            return DataFreshness(kind: .loading, label: i.streamExpected && !i.streamOpen ? "Connecting…" : "Loading…", detail: nil, dataAge: nil)
        }
        if i.streamExpected && !i.streamOpen {
            return DataFreshness(kind: .reconnecting, label: "Reconnecting…", detail: aged, dataAge: age)
        }
        if let age, age >= maxLiveAge {
            return DataFreshness(kind: .old, label: aged ?? "Updated a while ago", detail: nil, dataAge: age)
        }
        return DataFreshness(kind: .live, label: "Live", detail: nil, dataAge: age)
    }
}

/// How old a host's rows are, for a host whose read failed and whose last good read is kept (`stale`, `asOf`).
public enum HostFreshness {
    /// "box-a: last known 3 min ago"; "box-a: last known" without `asOf`.
    public static func lastKnown(host: String, asOf: Date?, now: Date = Date()) -> String {
        guard let asOf else { return "\(host): last known" }
        let a = RelativeTime.ago(asOf, now: now)
        return a == "now" ? "\(host): last known just now" : "\(host): last known \(a)"
    }

    /// The age of a stale host's rows ("3 min ago"); nil for a current host or no `asOf`.
    public static func age(stale: Bool, asOf: Date?, now: Date = Date()) -> String? {
        guard stale, let asOf else { return nil }
        return RelativeTime.ago(asOf, now: now)
    }

    /// The oldest `asOf` among stale hosts (the age of the stalest rows on screen); nil when no host is stale.
    public static func oldestStale(_ hosts: [(stale: Bool, asOf: Date?)]) -> Date? {
        hosts.filter(\.stale).compactMap(\.asOf).min()
    }
}

/// The manager's three states (CONTRACT additions section 3): up, its host did not answer (retrying), or down. The
/// host is sticky: one failed read never clears it.
public struct ManagerPresence: Sendable, Equatable {
    public enum State: String, Sendable, Equatable { case up, unreachable, down }
    public var state: State

    public init(up: Bool, reachable: Bool?) {
        if reachable == false { state = .unreachable } else { state = up ? .up : .down }
    }

    /// "Up", "Host unreachable, retrying", "Down".
    public var label: String {
        switch state {
        case .up: "Up"
        case .unreachable: "Host unreachable, retrying"
        case .down: "Down"
        }
    }

    public var isUp: Bool { state == .up }
}

/// Remembers where the manager lives. A failed or partial read must never nil the host: it is set once a manager has
/// been seen and changes only when a read names another one.
public struct ManagerHostMemory: Sendable, Equatable {
    public private(set) var host: String?
    public init(host: String? = nil) { self.host = host }

    /// Feed every board or summary's `manager.host`; an absent one keeps the last.
    public mutating func observe(_ seen: String?) {
        if let seen, !seen.isEmpty { host = seen }
    }

    public mutating func reset() { host = nil }
}

/// Manager reply policy (CONTRACT additions section 4): after a send show the user's turn at once, then a "thinking… 12 s"
/// timer, then the streamed text as deltas arrive. If no `manager` event arrives within `streamGrace` seconds of the send,
/// poll the transcript every `pollInterval` (an older remote host does not relay events), and keep the timer honest.
public enum ManagerReplyPolicy {
    public static let streamGrace: TimeInterval = 20
    public static let pollInterval: TimeInterval = 3
    /// Give up on a reply after this long (the manager may be down); the timer stops and the composer says so.
    public static let giveUpAfter: TimeInterval = 900

    /// "thinking… 12 s" while no text yet, "answering… 12 s" once deltas stream.
    public static func timerLabel(elapsed: TimeInterval, streaming: Bool) -> String {
        "\(streaming ? "answering" : "thinking")… \(RelativeTime.elapsed(elapsed))"
    }

    /// Whether the transcript should be polled now: a reply is due, no `manager` event arrived for it, and the grace
    /// since the send has passed.
    public static func shouldPoll(sentAt: Date, lastEventAt: Date?, now: Date = Date(), grace: TimeInterval = streamGrace) -> Bool {
        if let lastEventAt, now.timeIntervalSince(lastEventAt) < grace { return false }
        return now.timeIntervalSince(sentAt) >= grace
    }
}
