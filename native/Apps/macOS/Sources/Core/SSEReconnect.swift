import Foundation

/// When the event stream retries, and how soon. Pure, harness-tested (LiveDroverService.events runs the loop).
enum SSEReconnect {
    /// A stream that stayed open this long counts as having worked: the backoff starts over. One that drops sooner (a
    /// proxy that accepts and then closes) keeps backing off, instead of reconnecting once a second for ever.
    static let stableAfter: TimeInterval = 10

    /// The attempt number for the reconnect that follows a connection which ended. `openFor` is how long it stayed open
    /// (nil: it never opened).
    static func attempt(after attempt: Int, openFor: TimeInterval?) -> Int {
        let base = (openFor ?? 0) >= stableAfter ? 0 : attempt
        return base + 1
    }

    /// 1, 2, 4, 8, 16, 30, 30 ... seconds, times `jitter` (0.8 to 1.2 in the app).
    static func delay(attempt: Int, jitter: Double) -> TimeInterval {
        min(30.0, pow(2.0, Double(min(max(attempt, 1) - 1, 5)))) * jitter
    }

    /// Words for an error that retrying cannot fix: the token is rejected (401) or refused (403). nil for anything that
    /// may pass (a dropped connection, a 5xx, a daemon that is restarting).
    static func authFailure(_ error: Error) -> String? {
        if let e = error as? DroverError, e == .unauthorized { return e.errorDescription }
        if let f = error as? SSEConnection.Failure, case .status(let code) = f {
            if code == 401 { return DroverError.unauthorized.errorDescription }
            if code == 403 { return "The daemon refused this token (HTTP 403). Check the token in Settings." }
        }
        return nil
    }
}

/// `elsewhere` on an op's error body (`error.elsewhere.json`): the session was not found on the host asked, but the board
/// last saw it on these.
struct ElsewhereHint: Equatable, Sendable {
    var host: String
    var route: String?
    var id: String
    var name: String?
    var engine: String?
    var status: String?
    var seenAgoS: Int?
}

enum ErrorHints {
    static func elsewhere(_ v: JSONValue?) -> [ElsewhereHint] {
        (v?.array ?? []).compactMap { e in
            guard e.object != nil, let host = e["host"]?.text, let id = e["id"]?.text else { return nil }
            return ElsewhereHint(host: host, route: e["route"]?.text, id: id, name: e["name"]?.text, engine: e["engine"]?.text,
                                 status: e["status"]?.text, seenAgoS: e["seenAgoS"]?.int)
        }
    }

    /// "demo-box: demo-build (Claude, idle), 12 s ago".
    static func describe(_ h: ElsewhereHint) -> String {
        var who = h.name ?? h.id
        let facts = [h.engine.map(BoardFormat.engineLabel), h.status].compactMap { $0 }
        if !facts.isEmpty { who += " (\(facts.joined(separator: ", ")))" }
        var t = "\(h.host): \(who)"
        if let s = h.seenAgoS, s >= 0 { t += ", \(s < 120 ? "\(s) s" : "\(s / 60) min") ago" }
        return t
    }

    /// The daemon's error, with where the session was seen when its words do not already name that host (they usually do:
    /// "resend with host ..."). At most three hosts.
    static func message(_ error: String, elsewhere v: JSONValue?) -> String {
        let missing = elsewhere(v).filter { !error.localizedCaseInsensitiveContains($0.host) }
        guard !missing.isEmpty else { return error }
        let base = error.trimmingCharacters(in: CharacterSet(charactersIn: " .\n"))
        return base + ". Last seen on " + missing.prefix(3).map(describe).joined(separator: "; ") + "."
    }
}
