import Foundation

/// `native.summary`: compact, widget-sized board state. Also the App Group cache file format
/// (`<container>/summary.json` holds this object bare, no envelope).
public struct NativeSummary: Sendable, Hashable, Codable {
    public var generatedAt: DroverTimestamp
    public var hosts: [HostCount]
    public var waiting: [WaitingItem]
    public var working: [WorkingItem]
    public var totals: Totals
    public var manager: ManagerState
    /// The daemon's configured owner (`DROVER_OWNER`); older daemons send none.
    public var owner: String?
    /// Agent sessions that stopped recently (only when asked for with `stoppedWithin`), newest first.
    public var stopped: [StoppedItem]?
    /// The fleet's stalls (only when asked for with `stalled: true`), oldest first.
    public var stalled: [StalledItem]?

    public init(generatedAt: DroverTimestamp, hosts: [HostCount], waiting: [WaitingItem], working: [WorkingItem], totals: Totals, manager: ManagerState, owner: String? = nil, stopped: [StoppedItem]? = nil, stalled: [StalledItem]? = nil) {
        self.generatedAt = generatedAt; self.hosts = hosts; self.waiting = waiting; self.working = working; self.totals = totals; self.manager = manager
        self.owner = owner; self.stopped = stopped; self.stalled = stalled
    }

    public struct HostCount: Sendable, Hashable, Codable, Identifiable {
        public var name: String
        public var up: Bool
        public var waiting: Int
        public var working: Int
        public var idle: Int
        public var id: String { name }
        public init(name: String, up: Bool, waiting: Int, working: Int, idle: Int) {
            self.name = name; self.up = up; self.waiting = waiting; self.working = working; self.idle = idle
        }
    }

    public struct WaitingItem: Sendable, Hashable, Codable, Identifiable {
        public var id: String
        public var name: String
        /// Pass back as the `host` arg of other ops; `local` is the daemon's own machine.
        public var host: String
        public var engine: Engine
        public var since: DroverTimestamp?
        public var kind: AskKind
        /// At most 140 chars, no secrets.
        public var headline: String
        /// How to answer it: `keys` (sessions.answer), `reply` (a message), `approval` (a Grok bot's request).
        public var answer: AnswerMode?
        public var dialog: DialogInfo?
        /// The screen hash the dialog was read on: pass it as `expect` to `sessions.answer`.
        public var hash: String?
        /// The keys the dialog takes, in display order.
        public var keys: [String]?
        /// The session reports this dialog itself (a Hermes prompt its gateway holds): never read the pane for it and
        /// never fall back to `tmux.answer`.
        public var reported: Bool?
        public var approval: ApprovalRequest?
        /// More requests from the same bot wait behind this one.
        public var moreApprovals: Int?

        public init(id: String, name: String, host: String, engine: Engine, since: DroverTimestamp?, kind: AskKind, headline: String, answer: AnswerMode? = nil, dialog: DialogInfo? = nil, hash: String? = nil, keys: [String]? = nil, reported: Bool? = nil, approval: ApprovalRequest? = nil, moreApprovals: Int? = nil) {
            self.id = id; self.name = name; self.host = host; self.engine = engine; self.since = since; self.kind = kind; self.headline = headline
            self.answer = answer; self.dialog = dialog; self.hash = hash; self.keys = keys; self.reported = reported; self.approval = approval; self.moreApprovals = moreApprovals
        }

        private enum CodingKeys: String, CodingKey { case id, name, host, engine, since, kind, headline, answer, dialog, hash, keys, reported, approval, moreApprovals }
        /// Lenient on the newer fields: a malformed dialog or approval drops that field, never the whole summary.
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            name = try c.decode(String.self, forKey: .name)
            host = try c.decode(String.self, forKey: .host)
            engine = try c.decode(Engine.self, forKey: .engine)
            since = try c.decodeIfPresent(DroverTimestamp.self, forKey: .since)
            kind = try c.decode(AskKind.self, forKey: .kind)
            headline = try c.decode(String.self, forKey: .headline)
            answer = try? c.decodeIfPresent(AnswerMode.self, forKey: .answer)
            dialog = try? c.decodeIfPresent(DialogInfo.self, forKey: .dialog)
            hash = try? c.decodeIfPresent(String.self, forKey: .hash)
            keys = try? c.decodeIfPresent([String].self, forKey: .keys)
            reported = try? c.decodeIfPresent(Bool.self, forKey: .reported)
            approval = try? c.decodeIfPresent(ApprovalRequest.self, forKey: .approval)
            moreApprovals = try? c.decodeIfPresent(Int.self, forKey: .moreApprovals)
        }

        public var isReported: Bool { reported ?? false }
        /// Two hosts can hold the same session id: key rows by both.
        public var hostKey: String { "\(host)|\(id)" }
    }

    public struct WorkingItem: Sendable, Hashable, Codable, Identifiable {
        public var id: String
        public var name: String
        public var host: String
        public var engine: Engine
        public var headline: String
        public init(id: String, name: String, host: String, engine: Engine, headline: String) {
            self.id = id; self.name = name; self.host = host; self.engine = engine; self.headline = headline
        }
        public var hostKey: String { "\(host)|\(id)" }
    }

    public struct StoppedItem: Sendable, Hashable, Codable {
        public var id: String
        public var name: String
        public var host: String
        public var engine: Engine
        public var stoppedAt: DroverTimestamp?
    }

    public struct StalledItem: Sendable, Hashable, Codable {
        /// What stalled (`unfinished`, `silent`, ...).
        public var kind: String?
        public var id: String?
        public var name: String?
        public var host: String
        public var engine: Engine?
        public var since: DroverTimestamp?
        public var minutes: Double?
        public var headline: String?
        /// An unfinished launch that ended.
        public var ended: Bool?
    }

    public struct Totals: Sendable, Hashable, Codable {
        public var waiting: Int
        public var working: Int
        public var idle: Int
        public var hosts: Int
        public init(waiting: Int, working: Int, idle: Int, hosts: Int) {
            self.waiting = waiting; self.working = working; self.idle = idle; self.hosts = hosts
        }
    }

    public struct ManagerState: Sendable, Hashable, Codable {
        public var up: Bool
        public var lastNoteAt: DroverTimestamp?
        /// `native.board` only: where the manager runs and its status.
        public var host: String?
        public var status: String?
        public init(up: Bool, lastNoteAt: DroverTimestamp?, host: String? = nil, status: String? = nil) {
            self.up = up; self.lastNoteAt = lastNoteAt; self.host = host; self.status = status
        }
    }
}
