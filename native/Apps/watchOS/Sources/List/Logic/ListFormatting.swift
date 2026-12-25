import DroverKit
import Foundation

/// The human name of an agent engine (`engine` in `native.summary` is the daemon's lowercase id).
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

/// Pure formatting for the waiting list. Foundation only so it compiles in the macOS logic tests.
enum ListFormatting {
    /// Compact age: "now", "5m", "3h", "2d". Integer floor; future dates read "now".
    static func relative(_ since: Date?, now: Date) -> String {
        guard let since else { return "" }
        let s = Int(now.timeIntervalSince(since).rounded(.down))
        if s < 60 { return "now" }
        if s < 3600 { return "\(s / 60)m" }
        if s < 86400 { return "\(s / 3600)h" }
        return "\(s / 86400)d"
    }

    /// Last `max` characters of the text, with a leading ellipsis when cut.
    static func tail(_ text: String, max: Int = 800) -> String {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.count <= max { return t }
        let rest = String(t.suffix(max)).drop(while: { $0.isWhitespace || $0.isNewline })
        return "…" + rest
    }

    static func totalsLine(_ s: NativeSummary) -> String {
        let hosts = s.totals.hosts > 0 ? s.totals.hosts : s.hosts.count
        var line = "\(s.totals.working) working, \(s.totals.idle) idle, \(hosts) \(hosts == 1 ? "host" : "hosts")"
        let down = s.hosts.filter { !$0.up }.count
        if down > 0 { line += ", \(down) down" }
        return line
    }

    static func kindWord(_ kind: WaitingKind) -> String {
        switch kind {
        case .decision: return "decision"
        case .question: return "question"
        case .finished: return "finished"
        case .resource: return "resource alert"
        case .other: return "waiting"
        }
    }

    /// The badge of a waiting item: "Approval" for a Grok bot's approval request, else its kind ("Decision").
    static func kindLabel(_ item: WaitingItem) -> String {
        if item.approval != nil { return "Approval" }
        let w = kindWord(item.kind)
        return w.prefix(1).uppercased() + w.dropFirst()
    }

    /// The agent's state as every Drover surface shows it (DroverKit `AgentState`, glyph and word). `native.summary`
    /// names no state, so it is read from the list the item is in, as the phone does: the waiting list is the board's
    /// `wait` lane (blocked, "needs you"), and a turn that finished there is done. nil for a machine's resource alert,
    /// which is not an agent.
    static func agentState(_ item: WaitingItem) -> AgentState? {
        switch item.kind {
        case .resource: nil
        case .finished: .done
        default: AgentState(lane: "wait")
        }
    }

    static func spokenAge(_ since: Date, now: Date) -> String {
        let s = Int(now.timeIntervalSince(since).rounded(.down))
        if s < 60 { return "just now" }
        if s < 3600 { let m = s / 60; return "\(m) \(m == 1 ? "minute" : "minutes")" }
        if s < 86400 { let h = s / 3600; return "\(h) \(h == 1 ? "hour" : "hours")" }
        let d = s / 86400
        return "\(d) \(d == 1 ? "day" : "days")"
    }

    static func accessibilityLabel(_ item: WaitingItem, now: Date) -> String {
        var parts = [item.name]
        if let state = agentState(item) { parts.append(state.label) }
        parts.append(item.approval != nil ? "approval" : kindWord(item.kind))
        if let since = item.since { parts.append("waiting \(spokenAge(since.date, now: now))") }
        parts.append(item.headline)
        return parts.joined(separator: ", ")
    }
}
