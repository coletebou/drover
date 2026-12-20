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
    /// The daemon's one "needs you" number (the waiting lane plus stalled work). Absent on an older daemon: use
    /// `totals.waiting` then (`attentionCount`).
    public var attention: Attention?

    public init(generatedAt: DroverTimestamp, hosts: [HostCount], waiting: [WaitingItem], working: [WorkingItem], totals: Totals, manager: ManagerState, owner: String? = nil, stopped: [StoppedItem]? = nil, stalled: [StalledItem]? = nil, attention: Attention? = nil) {
        self.generatedAt = generatedAt; self.hosts = hosts; self.waiting = waiting; self.working = working; self.totals = totals; self.manager = manager
        self.owner = owner; self.stopped = stopped; self.stalled = stalled; self.attention = attention
    }

    private enum CodingKeys: String, CodingKey { case generatedAt, hosts, waiting, working, totals, manager, owner, stopped, stalled, attention }

    /// Strict on the board itself, lenient on the newer fields: a malformed `attention` reads as absent.
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        generatedAt = try c.decode(DroverTimestamp.self, forKey: .generatedAt)
        hosts = try c.decode([HostCount].self, forKey: .hosts)
        waiting = try c.decode([WaitingItem].self, forKey: .waiting)
        working = try c.decode([WorkingItem].self, forKey: .working)
        totals = try c.decode(Totals.self, forKey: .totals)
        manager = try c.decode(ManagerState.self, forKey: .manager)
        owner = try c.decodeIfPresent(String.self, forKey: .owner)
        stopped = try c.decodeIfPresent([StoppedItem].self, forKey: .stopped)
        stalled = try c.decodeIfPresent([StalledItem].self, forKey: .stalled)
        attention = try? c.decodeIfPresent(Attention.self, forKey: .attention)
    }

    /// What a badge or header says: `attention.count`, else the waiting lane.
    public var attentionCount: Int { AttentionBadge.count(attention, fallbackWaiting: totals.waiting) }

    public struct HostCount: Sendable, Hashable, Codable, Identifiable {
        public var name: String
        public var up: Bool
        public var waiting: Int
        public var working: Int
        public var idle: Int
        /// These counts and rows are the host's last good read, not a current one (the host did not answer now).
        public var stale: Bool?
        /// When this host's data was read (always present on a daemon that sends `stale`).
        public var asOf: DroverTimestamp?
        /// Why the host did not answer ("box-a: sessions.list timed out").
        public var error: String?
        public var id: String { name }
        public init(name: String, up: Bool, waiting: Int, working: Int, idle: Int, stale: Bool? = nil, asOf: DroverTimestamp? = nil, error: String? = nil) {
            self.name = name; self.up = up; self.waiting = waiting; self.working = working; self.idle = idle
            self.stale = stale; self.asOf = asOf; self.error = error
        }

        private enum CodingKeys: String, CodingKey { case name, up, waiting, working, idle, stale, asOf, error }
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            name = try c.decode(String.self, forKey: .name)
            up = try c.decode(Bool.self, forKey: .up)
            waiting = try c.decode(Int.self, forKey: .waiting)
            working = try c.decode(Int.self, forKey: .working)
            idle = try c.decode(Int.self, forKey: .idle)
            stale = try? c.decodeIfPresent(Bool.self, forKey: .stale)
            asOf = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .asOf)
            error = try? c.decodeIfPresent(String.self, forKey: .error)
        }

        public var isStale: Bool { stale == true }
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
        /// Title, folder, host (and window): what a person calls this session. Absent on an older daemon.
        public var identity: SessionIdentity?
        /// The request it waits on, widget-sized: `{ id, kind, tool, summary }` (no detail, no questions). Answer it by
        /// id with the main token (`sessions.answer { request, decision }`); a question opens the app.
        public var request: SessionRequest?

        public init(id: String, name: String, host: String, engine: Engine, since: DroverTimestamp?, kind: AskKind, headline: String, answer: AnswerMode? = nil, dialog: DialogInfo? = nil, hash: String? = nil, keys: [String]? = nil, reported: Bool? = nil, approval: ApprovalRequest? = nil, moreApprovals: Int? = nil, identity: SessionIdentity? = nil, request: SessionRequest? = nil) {
            self.id = id; self.name = name; self.host = host; self.engine = engine; self.since = since; self.kind = kind; self.headline = headline
            self.answer = answer; self.dialog = dialog; self.hash = hash; self.keys = keys; self.reported = reported; self.approval = approval; self.moreApprovals = moreApprovals
            self.identity = identity; self.request = request
        }

        private enum CodingKeys: String, CodingKey { case id, name, host, engine, since, kind, headline, answer, dialog, hash, keys, reported, approval, moreApprovals, identity, request }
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
            identity = try? c.decodeIfPresent(SessionIdentity.self, forKey: .identity)
            request = try? c.decodeIfPresent(SessionRequest.self, forKey: .request)
        }

        public var isReported: Bool { reported ?? false }
        /// The request card for this item (widget-sized: an approval's allow/deny; a question has no options here).
        public var requestCard: RequestCard? { ActivityModel.requestModel(ActivityRow(self)) }
        /// Two hosts can hold the same session id: key rows by both.
        public var hostKey: String { "\(host)|\(id)" }
    }

    public struct WorkingItem: Sendable, Hashable, Codable, Identifiable {
        public var id: String
        public var name: String
        public var host: String
        public var engine: Engine
        public var headline: String
        public var identity: SessionIdentity?
        public init(id: String, name: String, host: String, engine: Engine, headline: String, identity: SessionIdentity? = nil) {
            self.id = id; self.name = name; self.host = host; self.engine = engine; self.headline = headline; self.identity = identity
        }
        private enum CodingKeys: String, CodingKey { case id, name, host, engine, headline, identity }
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            name = try c.decode(String.self, forKey: .name)
            host = try c.decode(String.self, forKey: .host)
            engine = try c.decode(Engine.self, forKey: .engine)
            headline = try c.decode(String.self, forKey: .headline)
            identity = try? c.decodeIfPresent(SessionIdentity.self, forKey: .identity)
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
        /// `false`: the manager's host did not answer the last read, so `up` and `host` are last known. Absent on an
        /// older daemon (read as reachable).
        public var reachable: Bool?
        /// When a live manager session was last seen on its host.
        public var lastSeenAt: DroverTimestamp?
        public init(up: Bool, lastNoteAt: DroverTimestamp?, host: String? = nil, status: String? = nil, reachable: Bool? = nil, lastSeenAt: DroverTimestamp? = nil) {
            self.up = up; self.lastNoteAt = lastNoteAt; self.host = host; self.status = status
            self.reachable = reachable; self.lastSeenAt = lastSeenAt
        }

        private enum CodingKeys: String, CodingKey { case up, lastNoteAt, host, status, reachable, lastSeenAt }
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            up = try c.decode(Bool.self, forKey: .up)
            lastNoteAt = try c.decodeIfPresent(DroverTimestamp.self, forKey: .lastNoteAt)
            host = try c.decodeIfPresent(String.self, forKey: .host)
            status = try c.decodeIfPresent(String.self, forKey: .status)
            reachable = try? c.decodeIfPresent(Bool.self, forKey: .reachable)
            lastSeenAt = try? c.decodeIfPresent(DroverTimestamp.self, forKey: .lastSeenAt)
        }

        /// Up, host unreachable (retrying), or down: the three states every surface shows.
        public var presence: ManagerPresence { ManagerPresence(up: up, reachable: reachable) }
    }
}
