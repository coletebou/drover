import DroverKit
import Foundation

/// Pure helpers for the board slice, kept static so the harness can test them.
enum BoardFormat {
    /// Short relative time like "2 min ago". Static (no ticking) so rows do not jitter. "now" under 10 s. One rule for
    /// every client (DroverKit `RelativeTime`), not the system formatter's locale-dependent words.
    static func relative(_ date: Date?, now: Date = Date()) -> String {
        guard let date else { return "" }
        return RelativeTime.ago(date, now: now)
    }

    /// `drover://session/<id>?host=<host>`; host omitted when empty or "local".
    static func droverLink(for session: SessionItem) -> URL {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/")
        var c = URLComponents()
        c.scheme = "drover"
        c.host = "session"
        c.percentEncodedPath = "/" + (session.id.addingPercentEncoding(withAllowedCharacters: allowed) ?? "")
        if !session.host.isEmpty && session.host != "local" {
            var q = CharacterSet.urlQueryAllowed
            q.remove(charactersIn: "&+=#")
            c.percentEncodedQuery = "host=" + (session.host.addingPercentEncoding(withAllowedCharacters: q) ?? "")
        }
        return c.url ?? URL(fileURLWithPath: "/")
    }

    /// "2 waiting · 1 working", "idle" when all zero, "offline · <error>" when down, "· last known 3 min ago" when the daemon
    /// could not reach the host and shows what it saw last (the age when it says when).
    static func hostCaption(_ h: HostItem, now: Date = Date()) -> String {
        if !h.up {
            if let e = h.error, !e.isEmpty { return "offline · \(e)" }
            return "offline"
        }
        var parts: [String] = []
        if h.waiting > 0 { parts.append("\(h.waiting) waiting") }
        if h.working > 0 { parts.append("\(h.working) working") }
        if parts.isEmpty { parts.append("idle") }
        if h.stale { parts.append(HostFreshness.age(stale: true, asOf: h.asOf, now: now).map { "last known \($0)" } ?? "last known") }
        return parts.joined(separator: " · ")
    }

    static func laneCounts(_ sessions: [SessionItem]) -> [Lane: Int] {
        var out: [Lane: Int] = [:]
        for s in sessions { out[s.lane, default: 0] += 1 }
        return out
    }

    /// The engine as a person names it: Claude, Codex, Hermes, Antigravity, Cursor, Grok, OpenClaw, Headless, Shell. An
    /// engine this app does not know shows as the daemon sent it, capitalized; none at all reads "Unknown".
    static func engineLabel(_ engine: String) -> String {
        let e = engine.trimmingCharacters(in: .whitespaces)
        switch e.lowercased() {
        case "": return "Unknown"
        case "claude": return "Claude"
        case "codex": return "Codex"
        case "hermes": return "Hermes"
        case "antigravity", "agy": return "Antigravity"
        case "cursor": return "Cursor"
        case "grok": return "Grok"
        case "openclaw": return "OpenClaw"
        case "headless": return "Headless"
        case "shell": return "Shell"
        default: return e.prefix(1).uppercased() + e.dropFirst()
        }
    }

    /// The status with its caveat: "busy (stale)" when the daemon has not seen the session change for a long while,
    /// "idle (was busy)" when it corrected the status after reading the screen.
    static func statusText(_ s: SessionItem) -> String {
        if s.statusStale { return "\(s.status) (stale)" }
        if let r = s.statusReconciled { return "\(s.status) (was \(r.from))" }
        return s.status
    }

    /// One word for a row: "stale" or "corrected"; nil when the status is as reported.
    static func statusMarker(_ s: SessionItem) -> String? {
        if s.statusStale { return "stale" }
        return s.statusReconciled == nil ? nil : "corrected"
    }

    /// What the marker means, for a tooltip; nil when there is none.
    static func statusHelp(_ s: SessionItem) -> String? {
        var parts: [String] = []
        if s.statusStale {
            parts.append("Drover has not seen this session change or write for a long while, so this status may be out of date.")
        }
        if let r = s.statusReconciled { parts.append("Drover corrected this status from \(r.from): \(r.why).") }
        return parts.isEmpty ? nil : parts.joined(separator: " ")
    }

    /// The whole question a session asked, for the reply hint: the dialog's own question (never cut), else what the strip
    /// says it asked, else its headline.
    static func replyQuestion(_ s: SessionItem) -> String? {
        for c in [s.dialog?.question, s.askText, s.headline] {
            if let c, !c.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return c }
        }
        return nil
    }

    /// "host · engine" plus " · target" when the session has a pane.
    static func subtitle(_ s: SessionItem) -> String {
        var t = "\(s.host) · \(engineLabel(s.engine))"
        if let target = s.tmuxTarget, !target.isEmpty { t += " · \(target)" }
        return t
    }

    /// A row's second line, by the one rule every surface shares: `folder · host` (and the window), then the engine. The
    /// first line is `session.label.primary` (the title the session has, else its name).
    static func rowSubtitle(_ s: SessionItem) -> String {
        let l = s.label.secondary
        return l.isEmpty ? engineLabel(s.engine) : "\(l) · \(engineLabel(s.engine))"
    }

    /// "last known 3 min ago" for a row of a host that did not answer; nil for a fresh one.
    static func staleNote(_ s: SessionItem, hosts: [HostItem], now: Date = Date()) -> String? {
        guard s.stale || hosts.first(where: { $0.name == s.host })?.stale == true else { return nil }
        let asOf = hosts.first(where: { $0.name == s.host })?.asOf
        return asOf.map { "last known \(RelativeTime.ago($0, now: now))" } ?? "last known"
    }

    /// Second line of a row: a bot's approval question (whole: the headline may be cut), else the headline, else a
    /// recent "finished" note, else the wait kind, else why it is in its state, else raw status (which can contradict the
    /// state word beside it: an `unknown` agent's status may still read idle).
    static func summaryLine(_ s: SessionItem) -> String {
        if s.lane == .waiting, let q = s.approval?.question, !q.isEmpty { return q }
        if let h = s.headline, !h.isEmpty { return h }
        if let f = s.finished?.text, !f.isEmpty { return f }
        if let w = s.waitKind?.label { return w }
        if let why = s.stateWhy, !why.isEmpty { return why }
        return s.status
    }

    static func shortId(_ id: String) -> String { String(id.prefix(8)) }
}
