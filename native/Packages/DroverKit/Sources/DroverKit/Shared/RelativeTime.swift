import Foundation

/// Relative time and elapsed time as every surface words them. Pure and locale-free (no `RelativeDateTimeFormatter`),
/// so the Mac app, the menu bar, iOS and the tests all say the same thing: "now", "30 s ago", "2 min ago", "3 h ago",
/// "2 d ago".
public enum RelativeTime {
    /// `ago` says "now" under this many seconds.
    public static let nowWindow: TimeInterval = 10

    /// "now" (under 10 s), "42 s ago", "5 min ago", "3 h ago", "2 d ago". A date in the future (a clock that differs
    /// a little from the daemon's) reads as "now".
    public static func ago(_ date: Date, now: Date = Date()) -> String {
        let s = now.timeIntervalSince(date)
        if s < nowWindow { return "now" }
        if s < 60 { return "\(Int(s)) s ago" }
        let m = Int((s / 60).rounded())
        if s < 3600 { return "\(m) min ago" }
        let h = Int((s / 3600).rounded())
        if s < 86_400 { return "\(h) h ago" }
        return "\(Int((s / 86_400).rounded())) d ago"
    }

    /// "Updated 2 min ago", "Updated now".
    public static func updated(_ date: Date, now: Date = Date()) -> String {
        let a = ago(date, now: now)
        return a == "now" ? "Updated now" : "Updated \(a)"
    }

    /// "now", "4m", "3h", "2d" (no "ago": a narrow column).
    public static func compact(_ date: Date, now: Date = Date()) -> String {
        let s = max(0, Int(now.timeIntervalSince(date).rounded()))
        if s < 45 { return "now" }
        if s < 3600 { return "\(Int((Double(s) / 60).rounded()))m" }
        if s < 86_400 { return "\(Int((Double(s) / 3600).rounded()))h" }
        return "\(Int((Double(s) / 86_400).rounded()))d"
    }

    /// The age of a span, no "ago": "42 s", "5 min", "1 h 5 min". For a running timer ("thinking… 12 s").
    public static func elapsed(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds))
        if s < 60 { return "\(s) s" }
        if s < 3600 { return s % 60 == 0 || s >= 600 ? "\(s / 60) min" : "\(s / 60) min \(s % 60) s" }
        let h = s / 3600, m = (s % 3600) / 60
        return m == 0 ? "\(h) h" : "\(h) h \(m) min"
    }
}
