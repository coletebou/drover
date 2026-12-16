import Foundation

/// One identity per session, everywhere (CONTRACT additions section 7). Primary text is the session's title; secondary
/// is `folder · host` (plus the tmux window where there is room). A prompt row: primary is `sessionTitle ?? label`,
/// secondary `folder · host`. Without `identity` (an older daemon) a surface shows what it showed before: the name, and
/// the working directory's last component with the host. Pure; the board rows, the session header, the menu bar rows and
/// the Prompts rows all call this.
public struct SessionLabel: Sendable, Equatable {
    public var primary: String
    /// May be empty.
    public var secondary: String

    public init(primary: String, secondary: String) { self.primary = primary; self.secondary = secondary }

    /// A board row, a waiting row, the session header.
    /// - Parameters:
    ///   - name: the strip's `name` (what shows when there is no identity title).
    ///   - includeWindow: append the tmux window to the secondary line (where there is room).
    public static func session(name: String?, identity: SessionIdentity?, host: String?, cwd: String? = nil, window: String? = nil,
                               includeWindow: Bool = false) -> SessionLabel {
        let primary = firstNonEmpty(identity?.title, name) ?? "Session"
        return SessionLabel(primary: primary, secondary: secondaryLine(identity: identity, host: host, cwd: cwd, window: window, includeWindow: includeWindow))
    }

    /// A Prompts row: `sessionTitle ?? identity.title ?? label`, then `folder · host`.
    public static func prompt(sessionTitle: String?, label: String?, identity: SessionIdentity?, host: String?, cwd: String?) -> SessionLabel {
        let primary = firstNonEmpty(sessionTitle, identity?.title, label) ?? ""
        return SessionLabel(primary: primary, secondary: secondaryLine(identity: identity, host: host, cwd: cwd, window: nil, includeWindow: false))
    }

    /// `folder · host` (folder from the identity, else the working directory's last component), then `· window`.
    public static func secondaryLine(identity: SessionIdentity?, host: String?, cwd: String?, window: String? = nil, includeWindow: Bool = false) -> String {
        var parts: [String] = []
        if let f = firstNonEmpty(identity?.folder, folder(ofCwd: cwd)) { parts.append(f) }
        if let h = firstNonEmpty(identity?.host, host) { parts.append(h) }
        if includeWindow, let w = firstNonEmpty(identity?.window, window) { parts.append(w) }
        return parts.joined(separator: " · ")
    }

    /// The last path component of a working directory: "~/code/demo/" is "demo"; "/" and "~" have none.
    public static func folder(ofCwd cwd: String?) -> String? {
        guard let cwd else { return nil }
        let parts = cwd.split(separator: "/", omittingEmptySubsequences: true)
        guard let last = parts.last, last != "~", last != "." else { return nil }
        return String(last)
    }

    private static func firstNonEmpty(_ values: String?...) -> String? {
        for v in values {
            if let t = v?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty { return t }
        }
        return nil
    }
}
