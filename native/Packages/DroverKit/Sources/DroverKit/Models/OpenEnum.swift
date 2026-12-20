import Foundation

// String-backed "open" enums: known values are static members, unknown values decode without
// failing (the server adds kinds over time; clients must not break on them).

public struct Engine: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    public static let claude = Engine("claude")
    public static let codex = Engine("codex")
    public static let headless = Engine("headless")
    public static let openclaw = Engine("openclaw")
    /// A Hermes Agent session (Nous Research), read and answered through its gateway.
    public static let hermes = Engine("hermes")
    /// An Antigravity CLI session (Google), read from agy's state and typed into at its tmux pane.
    public static let antigravity = Engine("antigravity")
    public static let shell = Engine("shell")
    /// A Grok bot (`grok:<name>`), reached through the bot gateway.
    public static let grok = Engine("grok")
    /// A Cursor agent session.
    public static let cursor = Engine("cursor")

    /// The engine's name as people write it ("Claude", "OpenClaw"); an unknown engine is its raw value, capitalized.
    public var displayLabel: String {
        switch rawValue {
        case "claude": "Claude"
        case "codex": "Codex"
        case "headless": "Headless"
        case "openclaw": "OpenClaw"
        case "hermes": "Hermes"
        case "antigravity": "Antigravity"
        case "shell": "Shell"
        case "grok": "Grok"
        case "cursor": "Cursor"
        default: rawValue.isEmpty ? "Agent" : rawValue.prefix(1).uppercased() + rawValue.dropFirst()
        }
    }
}

/// Why a session waits (`native.summary` `waiting[].kind`).
public struct AskKind: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    /// A dialog or held peer message is on screen: pick an option.
    public static let decision = AskKind("decision")
    /// The agent asked a question (AskUserQuestion, or its last reply ends with one).
    public static let question = AskKind("question")
    /// The agent finished; nothing is pending.
    public static let finished = AskKind("finished")
}

/// `native.notifications` item `kind`.
public struct NotificationKind: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    public static let decision = NotificationKind("decision")
    public static let question = NotificationKind("question")
    public static let finished = NotificationKind("finished")
    public static let error = NotificationKind("error")
    public static let mr = NotificationKind("mr")
    public static let launch = NotificationKind("launch")
    public static let manager = NotificationKind("manager")
    /// A machine short of memory, disk or CPU.
    public static let resource = NotificationKind("resource")

    /// Decision and question items want an answer from the owner.
    public var needsYou: Bool { self == .decision || self == .question }
}

/// The web UI's alert category (drives per-category sound settings).
public struct NotificationCategory: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    public static let needsYou = NotificationCategory("needs-you")
    public static let finished = NotificationCategory("finished")
    public static let error = NotificationCategory("error")
    /// A machine short of memory, disk or CPU.
    public static let resource = NotificationCategory("resource")
    public static let held = NotificationCategory("held")
    public static let mr = NotificationCategory("mr")
    public static let launch = NotificationCategory("launch")
    public static let manager = NotificationCategory("manager")
    public static let all: [NotificationCategory] = [.needsYou, .finished, .error, .resource, .held, .mr, .launch, .manager]
}

/// Transcript turn role.
public struct TurnRole: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    public static let user = TurnRole("user")
    public static let assistant = TurnRole("assistant")
    public static let toolResult = TurnRole("tool_result")
    public static let tool = TurnRole("tool")
    public static let thinking = TurnRole("thinking")
    public static let title = TurnRole("title")
    public static let queue = TurnRole("queue")
    public static let result = TurnRole("result")
    public static let system = TurnRole("system")
}

/// How a waiting item is answered (`answer` on summary waiting items, board strips and notification items).
public struct AnswerMode: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    /// Press one of `keys` with `sessions.answer` (pass `hash` as `expect`).
    public static let keys = AnswerMode("keys")
    /// The session asked a question: answer with a message.
    public static let reply = AnswerMode("reply")
    /// A Grok bot's approval request: `POST /api/approvals/answer` by its id.
    public static let approval = AnswerMode("approval")
    /// A request the daemon holds (`activity.request`): `sessions.answer { request, decision | answers }` by its id.
    public static let request = AnswerMode("request")
}

/// What a Grok bot's approval request asks for (`approval.kind`).
public struct ApprovalKind: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    public static let purchase = ApprovalKind("purchase")
    public static let action = ApprovalKind("action")
    /// A post to one of the owner's channels; always has details, never answered in one tap.
    public static let post = ApprovalKind("post")
    public static let other = ApprovalKind("other")

    /// The card heading: what the bot asks for.
    public var heading: String {
        switch rawValue {
        case "purchase": "Asks to buy"
        case "post": "Asks to post"
        default: "Asks for your approval"
        }
    }
}
