import Foundation

/// When an event stream retries, and how soon: one policy for the Mac app, the menu bar and the iOS app (it was written
/// three times, with three different caps). Pure.
///
/// CONTRACT.md "Transport": a 401 or 403 stops the stream (the token is wrong; retrying cannot help, say so). Any other
/// end retries with backoff, and the backoff starts over only after a connection stayed open at least `stableAfter`
/// seconds (a daemon that sends `hello` and drops at once still backs off). After a reconnect, refresh what the stream
/// would have told you.
public enum StreamReconnect {
    /// A stream that stayed open this long counts as having worked.
    public static let stableAfter: TimeInterval = 10
    /// The longest wait between attempts.
    public static let maxDelay: TimeInterval = 30

    /// The attempt number for the reconnect that follows a connection which ended. `openFor` is how long it stayed open
    /// (nil: it never opened).
    public static func attempt(after attempt: Int, openFor: TimeInterval?) -> Int {
        let base = (openFor ?? 0) >= stableAfter ? 0 : attempt
        return base + 1
    }

    /// 1, 2, 4, 8, 16, 30, 30 ... seconds, times `jitter` (0.8 to 1.2 in the apps).
    public static func delay(attempt: Int, jitter: Double = 1) -> TimeInterval {
        min(maxDelay, pow(2.0, Double(min(max(attempt, 1) - 1, 5)))) * jitter
    }

    /// A status that retrying cannot fix: 401 (the token is rejected) or 403 (the daemon refuses it).
    public static func isAuthFailure(status: Int) -> Bool { status == 401 || status == 403 }

    /// Words for an auth failure status; nil for any other (a dropped connection, a 5xx, a restarting daemon).
    public static func authFailureMessage(status: Int) -> String? {
        switch status {
        case 401: "The daemon rejected the token."
        case 403: "The daemon refused this token (HTTP 403). Check the token in Settings."
        default: nil
        }
    }
}

/// Things that happen to the machine rather than to the daemon, each a reason to drop any backoff wait, reconnect the
/// stream and refresh at once (a stream that looks open after a sleep may be dead).
public enum LifecycleSignal: String, Sendable, CaseIterable {
    case wokeFromSleep, networkChanged, becameActive
}

/// What to do about a lifecycle signal. Pure policy so every app coalesces the same way: a wake from sleep usually arrives
/// with a network change a moment later, and an app that was already live should not drop a good stream just because the
/// user clicked back to it.
public struct LifecycleGate: Sendable, Equatable {
    public enum Action: String, Sendable, Equatable {
        /// Drop any backoff wait, reconnect the stream and refresh now.
        case reconnectAndRefresh
        /// Refresh now; the stream is fine.
        case refreshOnly
    }

    /// Signals closer together than this are one event.
    public var coalesceWindow: TimeInterval
    /// An active app with a live stream refreshes only if its data is older than this.
    public var staleAfter: TimeInterval

    private var lastReconnectAt: Date?
    private var lastRefreshAt: Date?
    private var lastPath: String?

    public init(coalesceWindow: TimeInterval = 2, staleAfter: TimeInterval = 20) {
        self.coalesceWindow = coalesceWindow; self.staleAfter = staleAfter
    }

    /// A network path update: `signature` is any string that changes when the route does (status plus interfaces). The
    /// first one only records where things stand, and an identical one is not a change.
    public mutating func networkPath(_ signature: String, now: Date = Date()) -> Action? {
        defer { lastPath = signature }
        guard let last = lastPath, last != signature else { return nil }
        return decide(.networkChanged, now: now, streamLive: false, dataAge: nil)
    }

    /// A wake or activation signal. `streamLive`: the stream looks open; `dataAge`: seconds since the data shown arrived.
    public mutating func signal(_ signal: LifecycleSignal, now: Date = Date(), streamLive: Bool, dataAge: TimeInterval?) -> Action? {
        decide(signal, now: now, streamLive: streamLive, dataAge: dataAge)
    }

    private mutating func decide(_ signal: LifecycleSignal, now: Date, streamLive: Bool, dataAge: TimeInterval?) -> Action? {
        switch signal {
        case .wokeFromSleep, .networkChanged:
            // A stream that looks open after a sleep may be dead: reconnect, once for a burst.
            if let t = lastReconnectAt, now.timeIntervalSince(t) < coalesceWindow { return nil }
            lastReconnectAt = now; lastRefreshAt = now
            return .reconnectAndRefresh
        case .becameActive:
            if !streamLive {
                if let t = lastReconnectAt, now.timeIntervalSince(t) < coalesceWindow { return nil }
                lastReconnectAt = now; lastRefreshAt = now
                return .reconnectAndRefresh
            }
            if let t = lastRefreshAt, now.timeIntervalSince(t) < coalesceWindow { return nil }
            guard (dataAge ?? .infinity) >= staleAfter else { return nil }
            lastRefreshAt = now
            return .refreshOnly
        }
    }
}
