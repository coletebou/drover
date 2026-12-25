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
    /// The daemon's one "needs you" number; absent on an older daemon (`attentionCount` falls back to `totals.waiting`).
    public var attention: Attention?

    public init(generatedAt: DroverTimestamp, hosts: [Host], strips: [Strip], totals: NativeSummary.Totals, manager: NativeSummary.ManagerState, owner: String? = nil, attention: Attention? = nil) {
        self.generatedAt = generatedAt; self.hosts = hosts; self.strips = strips; self.totals = totals; self.manager = manager; self.owner = owner
        self.attention = attention
    }

    private enum CodingKeys: String, CodingKey { case generatedAt, hosts, strips, totals, manager, owner, attention }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = try c.decode(DroverTimestamp.self, forKey: .generatedAt)
        hosts = try c.decode([Host].self, forKey: .hosts)
        strips = try c.decode([Strip].self, forKey: .strips)
        totals = try c.decode(NativeSummary.Totals.self, forKey: .totals)
        manager = try c.decode(NativeSummary.ManagerState.self, forKey: .manager)
        owner = try c.decodeIfPresent(String.self, forKey: .owner)
        attention = try? c.decodeIfPresent(Attention.self, forKey: .attention)
    }

    /// What a badge or header says: `attention.count`, else the waiting lane.
    public var attentionCount: Int { AttentionBadge.count(attention, fallbackWaiting: totals.waiting) }

    public struct Host: Sendable, Hashable, Codable, Identifiable {
        public var name: String
        public var up: Bool
        public var waiting: Int
        public var working: Int
        public var idle: Int
        public var error: String?
        /// The host's rows come from a cache or a fallback (its last good read): they stay, marked old.
        public var stale: Bool?
        /// When this host's data was read (always present on a daemon that sends `stale`).
        public var asOf: DroverTimestamp?
        public var id: String { name }

        public init(name: String, up: Bool, waiting: Int = 0, working: Int = 0, idle: Int = 0, error: String? = nil, stale: Bool? = nil, asOf: DroverTimestamp? = nil) {
            self.name = name; self.up = up; self.waiting = waiting; self.working = working; self.idle = idle
            self.error = error; self.stale = stale; self.asOf = asOf
        }

        private enum CodingKeys: String, CodingKey { case name, up, waiting, working, idle, error, stale, asOf }
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            name = try c.decode(String.self, forKey: .name)
            up = try c.decode(Bool.self, forKey: .up)
            waiting = try c.decode(Int.self, forKey: .waiting)
            working = try c.decode(Int.self, forKey: .working)
            idle = try c.decode(Int.self, forKey: .idle)
            error = try? c.decodeIfPresent(String.self, forKey: .error)
            stale = try? c.decodeIfPresent(Bool.self, forKey: .stale)
            asOf = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .asOf)
        }

        public var isStale: Bool { stale == true }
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
        /// This strip is from a host that did not answer now: its last good read, shown dimmed.
        public var stale: Bool?
        /// Title, folder, host and window: what a person calls this session. Absent on an older daemon.
        public var identity: SessionIdentity?
        /// The agent's one state word as sent (`blocked`, `error`, `done`, `working`, `idle`, `unknown`, `ended`); nil
        /// from an older daemon, or a word this client does not know. Read `agentState`, which falls back to `lane`.
        public var state: AgentState?
        /// Who decided the state: `report` (its own hooks), `engine`, `transcript` or `screen` (its pane, the fallback).
        public var stateSource: String?
        /// Why, in a few words ("it asked a question nobody answered").
        public var stateWhy: String?
        /// The screen confirmed a block that something else reported.
        public var verified: Bool?
        /// How a message reaches it: a subset of `inbox` and `pane`. An implementation detail: clients send with
        /// `agents.send` and never ask the owner to pick.
        public var channels: [String]?
        /// The agent's own tmux pane id (`%12`), also inside a split window.
        public var pane: String?
        /// The folder it works in.
        public var project: String?
        /// A request its hook holds, whole: draw a request card (Allow / Deny, or the question's options) answered by
        /// its id (`DroverClient.answer(id:request:choice:)`), in place of the keys. Absent on an older daemon.
        public var request: AgentRequest?

        public init(key: String? = nil, id: String, name: String, host: String, engine: Engine, lane: BoardLane, status: String? = nil, headline: String = "", tmux: String? = nil, reported: Bool? = nil, answer: AnswerMode? = nil, dialog: DialogInfo? = nil, hash: String? = nil, keys: [String]? = nil) {
            self.key = key ?? "\(host)|\(id)"; self.id = id; self.name = name; self.host = host; self.engine = engine; self.lane = lane; self.status = status
            self.headline = headline; self.tmux = tmux; self.reported = reported; self.answer = answer; self.dialog = dialog; self.hash = hash; self.keys = keys
        }

        private enum CodingKeys: String, CodingKey {
            case key, id, sessionId, name, host, engine, lane, status, kind, headline, screen, tmux, windowName, cwd, since, tail, ask, held, heldFrom, finished
            case entrypoint, faded, reported, unread, statusStale, statusReconciled, answer, dialog, hash, keys, approval, moreApprovals
            case stale, identity, state, stateSource, stateWhy, verified, channels, pane, project, request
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
            stale = try? c.decodeIfPresent(Bool.self, forKey: .stale)
            identity = try? c.decodeIfPresent(SessionIdentity.self, forKey: .identity)
            // The agent fields are newer: absent on an older daemon, and never fatal to the strip.
            state = AgentState(wire: try? c.decodeIfPresent(String.self, forKey: .state))
            stateSource = try? c.decodeIfPresent(String.self, forKey: .stateSource)
            stateWhy = try? c.decodeIfPresent(String.self, forKey: .stateWhy)
            verified = try? c.decodeIfPresent(Bool.self, forKey: .verified)
            channels = try? c.decodeIfPresent([String].self, forKey: .channels)
            pane = try? c.decodeIfPresent(String.self, forKey: .pane)
            project = try? c.decodeIfPresent(String.self, forKey: .project)
            request = try? c.decodeIfPresent(AgentRequest.self, forKey: .request)
        }

        /// The state to draw: the daemon's word, else what the lane says (wait blocked, work working, else idle).
        public var agentState: AgentState { state ?? AgentState(lane: lane.rawValue) }

        public var isReported: Bool { reported ?? false }
        /// The path an answer to this strip's dialog takes (see `AnswerRouting`).
        public var usesSessionsAnswer: Bool { AnswerRouting.usesSessionsAnswer(engine: engine, reported: isReported, tmux: tmux) }
        /// A reported dialog is not in the pane: never read the pane for it.
        public var readsScreen: Bool { !isReported && tmux != nil }
    }
}
