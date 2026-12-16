import Foundation

// Contract additions 2026-12 (feat/latency-cohesion) §5 and §6: sweeps you can watch, and the session the owner is looking
// at, shared between surfaces. Both are new ops and events: an older daemon answers "unknown op", which clients treat as
// "no focus" and "no sweep id", never as a failure.

/// Who set a focus. Open: a surface this build does not know decodes as itself.
public struct FocusSource: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    public static let web = FocusSource("web")
    public static let tui = FocusSource("tui")
    public static let mac = FocusSource("mac")
    public static let menubar = FocusSource("menubar")
    public static let chrome = FocusSource("chrome")
    public static let safari = FocusSource("safari")
    public static let deck = FocusSource("deck")
    public static let ios = FocusSource("ios")

    /// "the web UI", "the Mac app", ... for "Opened in <source>: <name>".
    public var displayName: String {
        switch rawValue {
        case "web": "the web UI"
        case "tui": "the terminal UI"
        case "mac": "the Mac app"
        case "menubar": "the menu bar"
        case "chrome": "Chrome"
        case "safari": "Safari"
        case "deck": "Drover Deck"
        case "ios": "the iPhone app"
        default: rawValue
        }
    }
}

/// The session the owner last opened (`focus.get`, `focus.set`, SSE `focus`).
public struct Focus: Sendable, Hashable, Codable {
    public var id: String
    public var host: String?
    public var name: String?
    public var source: FocusSource
    public var at: DroverTimestamp?

    public init(id: String, host: String? = nil, name: String? = nil, source: FocusSource, at: DroverTimestamp? = nil) {
        self.id = id; self.host = host; self.name = name; self.source = source; self.at = at
    }

    private enum CodingKeys: String, CodingKey { case id, host, name, source, at }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        host = try? c.decodeIfPresent(String.self, forKey: .host)
        name = try? c.decodeIfPresent(String.self, forKey: .name)
        source = (try? c.decodeIfPresent(FocusSource.self, forKey: .source)) ?? FocusSource("unknown")
        at = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .at)
    }

    /// A focus event from this client's own surface: ignored (it is the echo of what this surface just did).
    public func isFrom(_ own: FocusSource) -> Bool { source == own }

    /// The host to pass to other ops (`local` when none).
    public var opHost: String { (host?.isEmpty == false ? host : nil) ?? "local" }

    /// "Opened in the web UI: demo-build".
    public var affordance: String { "Opened in \(source.displayName): \(name ?? id)" }

    /// Does this focus name the session `id` on `host`? A missing host on either side matches `local`.
    public func names(id other: String, host otherHost: String?) -> Bool {
        guard id == other else { return false }
        let a = opHost, b = (otherHost?.isEmpty == false ? otherHost : nil) ?? "local"
        return a == b
    }
}

/// `focus.get` result. Not named FocusState: SwiftUI has a property wrapper of that name, and a second public
/// type made `@FocusState` ambiguous in every app file that imports DroverKit.
public struct FocusEnvelope: Sendable, Hashable, Codable {
    public var focus: Focus?
    public init(focus: Focus? = nil) { self.focus = focus }
    private enum CodingKeys: String, CodingKey { case focus }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        focus = try? c.decodeIfPresent(Focus.self, forKey: .focus)
    }
}

/// `focus.set` result.
public struct FocusSetResult: Sendable, Hashable, Codable {
    public var ok: Bool?
    public var focus: Focus?
    public init(ok: Bool? = nil, focus: Focus? = nil) { self.ok = ok; self.focus = focus }
    private enum CodingKeys: String, CodingKey { case ok, focus }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try? c.decodeIfPresent(Bool.self, forKey: .ok)
        focus = try? c.decodeIfPresent(Focus.self, forKey: .focus)
    }
}

/// `openclaw.sweep` result: the daemon now names the sweep, so the owner can watch it.
public struct SweepResult: Sendable, Hashable, Codable {
    public var ok: Bool?
    /// What was queued ("sweep now").
    public var queued: String?
    public var sweepId: String?
    public var requestedAt: DroverTimestamp?
    public var host: String?

    public init(ok: Bool? = nil, queued: String? = nil, sweepId: String? = nil, requestedAt: DroverTimestamp? = nil, host: String? = nil) {
        self.ok = ok; self.queued = queued; self.sweepId = sweepId; self.requestedAt = requestedAt; self.host = host
    }

    private enum CodingKeys: String, CodingKey { case ok, queued, sweepId, requestedAt, host }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try? c.decodeIfPresent(Bool.self, forKey: .ok)
        queued = try? c.decodeIfPresent(String.self, forKey: .queued)
        sweepId = try? c.decodeIfPresent(String.self, forKey: .sweepId)
        requestedAt = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .requestedAt)
        host = try? c.decodeIfPresent(String.self, forKey: .host)
    }

    /// The wording of a freshly queued sweep: "Sweep requested", never "is sweeping" (nothing accepted it yet).
    public var requestedNote: String { SweepPhase.requested.wording(error: nil) }
}

/// Where a sweep stands (`manager` event `{type: "sweep", phase}`). Open: unknown phases decode as themselves.
public struct SweepPhase: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    public static let requested = SweepPhase("requested")
    /// The manager's gateway took the event. A finished sweep shows up as the manager's own notes.
    public static let accepted = SweepPhase("accepted")
    public static let failed = SweepPhase("failed")

    public var isFailure: Bool { self == .failed }
    public var isSettled: Bool { self == .accepted || self == .failed }

    /// "Sweep requested", "Sweep accepted by the manager", "Sweep failed: <why>".
    public func wording(error: String?) -> String {
        switch rawValue {
        case "requested": return "Sweep requested"
        case "accepted": return "Sweep accepted by the manager"
        case "failed":
            let why = error?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return why.isEmpty ? "Sweep failed" : "Sweep failed: \(why)"
        default: return "Sweep: \(rawValue)"
        }
    }
}

/// A `manager` SSE event of type `sweep`.
public struct SweepEvent: Sendable, Hashable, Decodable {
    public var phase: SweepPhase
    public var sweepId: String?
    public var host: String?
    public var at: DroverTimestamp?
    public var error: String?

    public init(phase: SweepPhase, sweepId: String? = nil, host: String? = nil, at: DroverTimestamp? = nil, error: String? = nil) {
        self.phase = phase; self.sweepId = sweepId; self.host = host; self.at = at; self.error = error
    }

    private enum CodingKeys: String, CodingKey { case type, phase, sweepId, host, at, error }

    /// Fails for any `manager` event that is not a sweep (a reply stream's events have no `type: "sweep"`).
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard (try? c.decodeIfPresent(String.self, forKey: .type)) == "sweep" else {
            throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "not a sweep event")
        }
        phase = (try? c.decodeIfPresent(SweepPhase.self, forKey: .phase)) ?? .requested
        sweepId = try? c.decodeIfPresent(String.self, forKey: .sweepId)
        host = try? c.decodeIfPresent(String.self, forKey: .host)
        at = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .at)
        error = try? c.decodeIfPresent(String.self, forKey: .error)
    }

    public var wording: String { phase.wording(error: error) }
}
