import Foundation

/// The lane a board strip sits in.
public struct BoardLane: RawRepresentable, Sendable, Hashable, Codable, CustomStringConvertible {
    public var rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }
    public init(_ raw: String) { self.rawValue = raw }
    public init(from decoder: any Decoder) throws { rawValue = try decoder.singleValueContainer().decode(String.self) }
    public func encode(to encoder: any Encoder) throws { var c = encoder.singleValueContainer(); try c.encode(rawValue) }
    public var description: String { rawValue }

    public static let wait = BoardLane("wait")
    public static let work = BoardLane("work")
    public static let idle = BoardLane("idle")
}

/// `native.board` (main token): every live agent as a strip, in board order, with what answering it needs.
public struct NativeBoard: Sendable, Hashable, Codable {
    public var generatedAt: DroverTimestamp
    public var hosts: [Host]
    public var strips: [Strip]
    public var totals: NativeSummary.Totals
    public var manager: NativeSummary.ManagerState
    public var owner: String?

    public init(generatedAt: DroverTimestamp, hosts: [Host], strips: [Strip], totals: NativeSummary.Totals, manager: NativeSummary.ManagerState, owner: String? = nil) {
        self.generatedAt = generatedAt; self.hosts = hosts; self.strips = strips; self.totals = totals; self.manager = manager; self.owner = owner
    }

    public struct Host: Sendable, Hashable, Codable, Identifiable {
        public var name: String
        public var up: Bool
        public var waiting: Int
        public var working: Int
        public var idle: Int
        public var error: String?
        /// The host's rows come from a cache or a fallback.
        public var stale: Bool?
        public var id: String { name }
    }

    public struct Ask: Sendable, Hashable, Codable {
        public var kind: String?
        public var label: String?
        public var text: String?
        public var options: [DialogOption]?
    }

    public struct Finished: Sendable, Hashable, Codable {
        public var text: String?
        public var ts: DroverTimestamp?
    }

    public struct Strip: Sendable, Hashable, Codable, Identifiable {
        /// `<host>|<id>`: unique across hosts. Use it (not `id`) as the row identity.
        public var key: String
        public var id: String
        public var sessionId: String?
        public var name: String
        public var host: String
        public var engine: Engine
        public var lane: BoardLane
        public var status: String?
        public var kind: String?
        public var headline: String
        public var screen: String?
        public var tmux: String?
        public var windowName: String?
        public var cwd: String?
        public var since: DroverTimestamp?
        public var tail: [String]?
        public var ask: Ask?
        public var held: Bool?
        public var heldFrom: String?
        public var finished: Finished?
        public var entrypoint: String?
        public var faded: Bool?
        public var reported: Bool?
        /// A Grok bot's replies the owner has not read.
        public var unread: Int?
        /// The status could not be checked against the screen (busy, a dialog, or no pane).
        public var statusStale: Bool?
        public var statusReconciled: StatusReconciled?
        public var answer: AnswerMode?
        public var dialog: DialogInfo?
        public var hash: String?
        public var keys: [String]?
        public var approval: ApprovalRequest?
        public var moreApprovals: Int?

        public init(key: String? = nil, id: String, name: String, host: String, engine: Engine, lane: BoardLane, status: String? = nil, headline: String = "", tmux: String? = nil, reported: Bool? = nil, answer: AnswerMode? = nil, dialog: DialogInfo? = nil, hash: String? = nil, keys: [String]? = nil) {
            self.key = key ?? "\(host)|\(id)"; self.id = id; self.name = name; self.host = host; self.engine = engine; self.lane = lane; self.status = status
            self.headline = headline; self.tmux = tmux; self.reported = reported; self.answer = answer; self.dialog = dialog; self.hash = hash; self.keys = keys
        }

        private enum CodingKeys: String, CodingKey {
            case key, id, sessionId, name, host, engine, lane, status, kind, headline, screen, tmux, windowName, cwd, since, tail, ask, held, heldFrom, finished
            case entrypoint, faded, reported, unread, statusStale, statusReconciled, answer, dialog, hash, keys, approval, moreApprovals
        }

        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            host = try c.decodeIfPresent(String.self, forKey: .host) ?? "local"
            key = try c.decodeIfPresent(String.self, forKey: .key) ?? "\(host)|\(id)"
            sessionId = try c.decodeIfPresent(String.self, forKey: .sessionId)
            name = try c.decodeIfPresent(String.self, forKey: .name) ?? String(id.prefix(8))
            engine = try c.decodeIfPresent(Engine.self, forKey: .engine) ?? .claude
            lane = try c.decodeIfPresent(BoardLane.self, forKey: .lane) ?? .idle
            status = try c.decodeIfPresent(String.self, forKey: .status)
            kind = try c.decodeIfPresent(String.self, forKey: .kind)
            headline = try c.decodeIfPresent(String.self, forKey: .headline) ?? ""
            screen = try c.decodeIfPresent(String.self, forKey: .screen)
            tmux = try c.decodeIfPresent(String.self, forKey: .tmux)
            windowName = try c.decodeIfPresent(String.self, forKey: .windowName)
            cwd = try c.decodeIfPresent(String.self, forKey: .cwd)
            since = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .since)
            tail = try? c.decodeIfPresent([String].self, forKey: .tail)
            ask = try? c.decodeIfPresent(Ask.self, forKey: .ask)
            held = try c.decodeIfPresent(Bool.self, forKey: .held)
            heldFrom = try c.decodeIfPresent(String.self, forKey: .heldFrom)
            finished = try? c.decodeIfPresent(Finished.self, forKey: .finished)
            entrypoint = try c.decodeIfPresent(String.self, forKey: .entrypoint)
            faded = try c.decodeIfPresent(Bool.self, forKey: .faded)
            reported = try c.decodeIfPresent(Bool.self, forKey: .reported)
            unread = try? c.decodeIfPresent(Int.self, forKey: .unread)
            statusStale = try c.decodeIfPresent(Bool.self, forKey: .statusStale)
            statusReconciled = try? c.decodeIfPresent(StatusReconciled.self, forKey: .statusReconciled)
            answer = try c.decodeIfPresent(AnswerMode.self, forKey: .answer)
            dialog = try? c.decodeIfPresent(DialogInfo.self, forKey: .dialog)
            hash = try c.decodeIfPresent(String.self, forKey: .hash)
            keys = try? c.decodeIfPresent([String].self, forKey: .keys)
            approval = try? c.decodeIfPresent(ApprovalRequest.self, forKey: .approval)
            moreApprovals = try? c.decodeIfPresent(Int.self, forKey: .moreApprovals)
        }

        public var isReported: Bool { reported ?? false }
        /// The path an answer to this strip's dialog takes (see `AnswerRouting`).
        public var usesSessionsAnswer: Bool { AnswerRouting.usesSessionsAnswer(engine: engine, reported: isReported, tmux: tmux) }
        /// A reported dialog is not in the pane: never read the pane for it.
        public var readsScreen: Bool { !isReported && tmux != nil }
    }
}
