import Foundation

/// A dialog a waiting session shows (`dialog` on summary waiting items, board strips and notification items).
public struct DialogInfo: Sendable, Hashable, Codable {
    public var question: String?
    /// Empty for a question answered with a message (`answer: "reply"`).
    public var options: [DialogOption]
    public init(question: String?, options: [DialogOption] = []) { self.question = question; self.options = options }

    private enum CodingKeys: String, CodingKey { case question, options }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        question = try c.decodeIfPresent(String.self, forKey: .question)
        options = try c.decodeIfPresent([DialogOption].self, forKey: .options) ?? []
    }
}

public struct DialogOption: Sendable, Hashable, Codable, Identifiable {
    public var n: Int
    public var label: String
    /// The option the cursor is on (Enter picks it).
    public var selected: Bool?
    public var id: Int { n }
    public init(n: Int, label: String, selected: Bool? = nil) { self.n = n; self.label = label; self.selected = selected }
}

/// `sessions.answer` (and `tmux.answer`) result. `ok: false, refused: true` is a normal answer: show `reason` and
/// read the session again (the screen changed, the dialog went away, the key does not fit).
public struct AnswerResult: Sendable, Hashable, Codable {
    public var ok: Bool
    public var refused: Bool?
    public var reason: String?
    public var key: String?
    /// The screen hash after the read; pass it as `expect` on a retry.
    public var hash: String?
    public var screen: PaneCapture.Screen?
    public var dialog: DialogInfo?
    /// The tmux window the daemon answered in (absent for a Hermes gateway answer).
    public var target: String?
    /// The pane's last lines when the screen changed.
    public var preview: String?
    /// An answer by request id: `hook` (its hook took it) or `keys` (typed into its dialog).
    public var via: String?
    /// An answer by request id: the request it answered (or refused).
    public var request: String?

    public init(ok: Bool, refused: Bool? = nil, reason: String? = nil, key: String? = nil, hash: String? = nil, screen: PaneCapture.Screen? = nil, dialog: DialogInfo? = nil, target: String? = nil, preview: String? = nil) {
        self.ok = ok; self.refused = refused; self.reason = reason; self.key = key; self.hash = hash; self.screen = screen; self.dialog = dialog; self.target = target; self.preview = preview
    }

    private enum CodingKeys: String, CodingKey { case ok, refused, reason, key, hash, screen, dialog, target, preview, via, request }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        refused = try c.decodeIfPresent(Bool.self, forKey: .refused)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? (refused != true)
        reason = try c.decodeIfPresent(String.self, forKey: .reason)
        key = try c.decodeIfPresent(String.self, forKey: .key)
        hash = try c.decodeIfPresent(String.self, forKey: .hash)
        screen = try? c.decodeIfPresent(PaneCapture.Screen.self, forKey: .screen)
        dialog = try? c.decodeIfPresent(DialogInfo.self, forKey: .dialog)
        target = try c.decodeIfPresent(String.self, forKey: .target)
        preview = try c.decodeIfPresent(String.self, forKey: .preview)
        via = try? c.decodeIfPresent(String.self, forKey: .via)
        request = try? c.decodeIfPresent(String.self, forKey: .request)
    }

    public var wasRefused: Bool { !ok || refused == true }
}

/// Which path answers a waiting session's dialog. CONTRACT.md: `sessions.answer` resolves the session itself (a Hermes
/// gateway prompt, an Antigravity pane verified by pid, a Claude window), so clients use it whenever the dialog is one the
/// session reports (`reported`), the engine is one the daemon resolves, or there is no tmux window to aim at.
public enum AnswerRouting {
    /// Engines whose dialogs `sessions.answer` resolves by session id.
    public static let sessionAnswerEngines: Set<Engine> = [.claude, .hermes, .antigravity]

    /// True: answer with `sessions.answer {id}`. False: `tmux.answer {target}` on the session's window is fine.
    public static func usesSessionsAnswer(engine: Engine, reported: Bool, tmux: String?) -> Bool {
        reported || sessionAnswerEngines.contains(engine) || (tmux?.isEmpty ?? true)
    }

    /// A reported dialog is not drawn in the pane: never read the pane for it and never fall back to `tmux.answer`.
    public static func allowsTmuxFallback(reported: Bool) -> Bool { !reported }
}

/// `statusReconciled` on a session or strip: the daemon corrected a stale status (a Claude session stuck busy with an
/// idle screen is listed idle) and says from what and why.
public struct StatusReconciled: Sendable, Hashable, Codable {
    public var from: String?
    public var why: String?
    public init(from: String?, why: String?) { self.from = from; self.why = why }

    /// "Was busy: <why>" for a help text or a secondary line.
    public var note: String {
        let was = from.map { "Was \($0)" } ?? "Status corrected"
        guard let why, !why.isEmpty else { return was }
        return "\(was): \(why)"
    }
}

/// `elsewhere` on a "session not found" error: where the board last saw a live session of that id or name.
public struct ElsewhereSession: Sendable, Hashable, Codable {
    /// The host's display name.
    public var host: String
    /// The value to pass back as `host` (`local` for the daemon's own machine).
    public var route: String?
    public var id: String
    public var name: String?
    public var engine: Engine?
    public var status: String?
    public var seenAgoS: Int?

    public init(host: String, route: String? = nil, id: String, name: String? = nil, engine: Engine? = nil, status: String? = nil, seenAgoS: Int? = nil) {
        self.host = host; self.route = route; self.id = id; self.name = name; self.engine = engine; self.status = status; self.seenAgoS = seenAgoS
    }

    /// "demo-build is live on demo-box: resend with host demo-box".
    public var hint: String {
        let who = name.flatMap { $0.isEmpty ? nil : $0 } ?? String(id.prefix(8))
        let target = route ?? host
        return "\(who) is live on \(host): resend with host \(target)"
    }
}
