import Foundation

/// `sessions.list`.
public struct SessionList: Sendable, Hashable, Codable {
    public var host: String?
    public var codexError: String?
    public var sessions: [SessionInfo]
    public init(host: String?, codexError: String? = nil, sessions: [SessionInfo]) { self.host = host; self.codexError = codexError; self.sessions = sessions }
}

/// One Claude session, Codex thread, headless agent or the OpenClaw manager. Shapes differ per engine;
/// every field but `id` and `engine` is optional.
public struct SessionInfo: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var engine: Engine
    /// `interactive`, `headless`, ... (engine specific).
    public var kind: String?
    public var name: String?
    /// `idle`, `busy`, `blocked`, `active`, `notLoaded`, `exited`, `transcript`, ...
    public var status: String?
    public var live: Bool?
    public var cwd: String?
    /// Claude registry form `session:@window.%pane`.
    public var tmux: String?
    public var model: String?
    public var startedAt: DroverTimestamp?
    public var createdAt: DroverTimestamp?
    public var updatedAt: DroverTimestamp?
    public var statusUpdatedAt: DroverTimestamp?
    /// The status could not be checked against the screen (a busy screen, a dialog, or no pane to read).
    public var statusStale: Bool?
    /// The daemon corrected the registry's status (busy for an hour with an idle screen is listed idle).
    public var statusReconciled: StatusReconciled?
    /// A Grok bot's replies the owner has not read.
    public var unread: Int?

    public init(id: String, engine: Engine, kind: String? = nil, name: String? = nil, status: String? = nil, live: Bool? = nil, cwd: String? = nil, tmux: String? = nil, model: String? = nil, startedAt: DroverTimestamp? = nil, createdAt: DroverTimestamp? = nil, updatedAt: DroverTimestamp? = nil, statusUpdatedAt: DroverTimestamp? = nil, statusStale: Bool? = nil, statusReconciled: StatusReconciled? = nil, unread: Int? = nil) {
        self.id = id; self.engine = engine; self.kind = kind; self.name = name; self.status = status; self.live = live; self.cwd = cwd; self.tmux = tmux; self.model = model
        self.startedAt = startedAt; self.createdAt = createdAt; self.updatedAt = updatedAt; self.statusUpdatedAt = statusUpdatedAt
        self.statusStale = statusStale; self.statusReconciled = statusReconciled; self.unread = unread
    }

    private enum CodingKeys: String, CodingKey {
        case id, engine, kind, name, status, live, cwd, tmux, model, startedAt, createdAt, updatedAt, statusUpdatedAt, statusStale, statusReconciled, unread
    }
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        engine = try c.decode(Engine.self, forKey: .engine)
        kind = try c.decodeIfPresent(String.self, forKey: .kind)
        name = try c.decodeIfPresent(String.self, forKey: .name)
        status = try c.decodeIfPresent(String.self, forKey: .status)
        live = try c.decodeIfPresent(Bool.self, forKey: .live)
        cwd = try c.decodeIfPresent(String.self, forKey: .cwd)
        tmux = try c.decodeIfPresent(String.self, forKey: .tmux)
        model = try c.decodeIfPresent(String.self, forKey: .model)
        startedAt = try c.decodeIfPresent(DroverTimestamp.self, forKey: .startedAt)
        createdAt = try c.decodeIfPresent(DroverTimestamp.self, forKey: .createdAt)
        updatedAt = try c.decodeIfPresent(DroverTimestamp.self, forKey: .updatedAt)
        statusUpdatedAt = try c.decodeIfPresent(DroverTimestamp.self, forKey: .statusUpdatedAt)
        statusStale = try? c.decodeIfPresent(Bool.self, forKey: .statusStale)
        statusReconciled = try? c.decodeIfPresent(StatusReconciled.self, forKey: .statusReconciled)
        unread = try? c.decodeIfPresent(Int.self, forKey: .unread)
    }

    public var isStatusStale: Bool { statusStale ?? false }

    public var isLive: Bool { live ?? false }
    public var displayName: String { name?.isEmpty == false ? name! : String(id.prefix(8)) }
    /// The tmux window target (`session:@window`) for `tmux.capture` / `tmux.send`, from the registry form.
    public var tmuxWindow: String? {
        guard let t = tmux else { return nil }
        if let dot = t.range(of: ".%") { return String(t[..<dot.lowerBound]) }
        return t
    }
}

/// `sessions.transcript`.
public struct Transcript: Sendable, Hashable, Codable {
    public var engine: Engine?
    /// Byte offset: pass back as `since` for incremental reads.
    public var offset: Int?
    public var exists: Bool?
    public var turns: [Turn]
    public var summary: Summary?

    public init(engine: Engine? = nil, offset: Int? = nil, exists: Bool? = nil, turns: [Turn], summary: Summary? = nil) {
        self.engine = engine; self.offset = offset; self.exists = exists; self.turns = turns; self.summary = summary
    }

    public struct Summary: Sendable, Hashable, Codable {
        public var title: String?
        public var firstPrompt: String?
        public var lastReply: String?
        public var lastTs: DroverTimestamp?
    }

    public struct Turn: Sendable, Hashable, Codable {
        public var role: TurnRole
        public var ts: DroverTimestamp?
        public var uuid: String?
        public var text: String?
        public var tools: [ToolUse]?
        public var model: String?
        /// Number of tool results folded into a `tool_result` turn.
        public var count: Int?
        /// A meta (system-injected) user turn.
        public var meta: Bool?
        /// The turn's own id (manager and Grok bot turns): dedupe by it.
        public var id: String?
        /// A `tool_result` turn's results.
        public var results: [ToolResult]?
        /// How a user turn arrived: `drover` (an inbox message), `peer`, `queued` (typed while a turn ran),
        /// `coordinator`, ... Tolerate others.
        public var via: String?
        /// Who typed a relayed user turn (`owner`, a client name, `coordinator`).
        public var actor: String?
        /// The peer session that sent it (`via: "peer"`).
        public var from: String?
        /// The user turn reached the session while a turn ran: show it as sent mid-turn, never hide it.
        public var queued: Bool?
        /// A manager reply still in flight (the last turn).
        public var pending: Bool?
        /// The user turn a manager reply answers.
        public var inReplyTo: String?

        public init(role: TurnRole, ts: DroverTimestamp? = nil, uuid: String? = nil, text: String? = nil, tools: [ToolUse]? = nil, model: String? = nil, count: Int? = nil, meta: Bool? = nil, id: String? = nil, results: [ToolResult]? = nil, via: String? = nil, actor: String? = nil, from: String? = nil, queued: Bool? = nil, pending: Bool? = nil, inReplyTo: String? = nil) {
            self.role = role; self.ts = ts; self.uuid = uuid; self.text = text; self.tools = tools; self.model = model; self.count = count; self.meta = meta
            self.id = id; self.results = results; self.via = via; self.actor = actor; self.from = from; self.queued = queued; self.pending = pending; self.inReplyTo = inReplyTo
        }

        private enum CodingKeys: String, CodingKey { case role, ts, uuid, text, tools, model, count, meta, id, results, via, actor, from, queued, pending, inReplyTo }
        /// `id` is a string or a number (an Antigravity turn's step index): kept as a string.
        public init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            role = try c.decode(TurnRole.self, forKey: .role)
            ts = try c.decodeIfPresent(DroverTimestamp.self, forKey: .ts)
            uuid = try c.decodeIfPresent(String.self, forKey: .uuid)
            text = try c.decodeIfPresent(String.self, forKey: .text)
            tools = try c.decodeIfPresent([ToolUse].self, forKey: .tools)
            model = try c.decodeIfPresent(String.self, forKey: .model)
            count = try c.decodeIfPresent(Int.self, forKey: .count)
            meta = try c.decodeIfPresent(Bool.self, forKey: .meta)
            id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? (try? c.decodeIfPresent(Int.self, forKey: .id)).map { String($0) }
            results = try c.decodeIfPresent([ToolResult].self, forKey: .results)
            via = try c.decodeIfPresent(String.self, forKey: .via)
            actor = try c.decodeIfPresent(String.self, forKey: .actor)
            from = try c.decodeIfPresent(String.self, forKey: .from)
            queued = try c.decodeIfPresent(Bool.self, forKey: .queued)
            pending = try c.decodeIfPresent(Bool.self, forKey: .pending)
            inReplyTo = try c.decodeIfPresent(String.self, forKey: .inReplyTo)
        }

        /// A turn worth a row: text, tool calls or tool results (a tool-only or `tool_result` turn still shows).
        public var isVisible: Bool {
            if meta == true { return false }
            if let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
            if let tools, !tools.isEmpty { return true }
            if let results, !results.isEmpty { return true }
            return role == .toolResult && (count ?? 0) > 0
        }
    }

    public struct ToolUse: Sendable, Hashable, Codable {
        public var name: String
        public var id: String?
        public var input: JSONValue?
        /// The daemon's one-line summary of the call.
        public var summary: String?
        public var description: String?
        public init(name: String, id: String? = nil, input: JSONValue? = nil, summary: String? = nil, description: String? = nil) {
            self.name = name; self.id = id; self.input = input; self.summary = summary; self.description = description
        }
    }

    public struct ToolResult: Sendable, Hashable, Codable {
        public var toolUseId: String?
        public var isError: Bool?
        public var text: String?
        /// The result's full length (`text` may be cut).
        public var chars: Int?
        public init(toolUseId: String? = nil, isError: Bool? = nil, text: String? = nil, chars: Int? = nil) {
            self.toolUseId = toolUseId; self.isError = isError; self.text = text; self.chars = chars
        }
    }
}

/// `sessions.message` result.
public struct MessageDelivery: Sendable, Hashable, Codable {
    public var ok: Bool
    public var via: String?
    public var queuedBehindTurn: Bool?
    /// Truth-file event id of the recorded message.
    public var event: String?
    public var error: String?
    public var reply: String?
    public var session: SessionRef?
    /// Delivered, but not as the sender likely meant: a slash command sent through a Claude inbox arrives as plain
    /// text. Show it; offer to type the text into the pane (`tmux.send`) when the session has one.
    public var warning: String?
    /// Waiting in an offline mailbox (the session is not running).
    public var queued: Bool?
    /// The manager (`wait: false`): the reply streams; this is its turn id.
    public var pending: Bool?
    public var turnId: String?
    /// A handoff chain's newer generation got it instead (`resolvedFrom` -> `resolvedTo`, `resolvedWhy`).
    public var resolvedFrom: String?
    public var resolvedTo: JSONValue?
    public var resolvedWhy: String?

    public init(ok: Bool, via: String? = nil, queuedBehindTurn: Bool? = nil, event: String? = nil, error: String? = nil, reply: String? = nil, session: SessionRef? = nil, warning: String? = nil, queued: Bool? = nil, pending: Bool? = nil, turnId: String? = nil, resolvedFrom: String? = nil, resolvedTo: JSONValue? = nil, resolvedWhy: String? = nil) {
        self.ok = ok; self.via = via; self.queuedBehindTurn = queuedBehindTurn; self.event = event; self.error = error; self.reply = reply; self.session = session
        self.warning = warning; self.queued = queued; self.pending = pending; self.turnId = turnId; self.resolvedFrom = resolvedFrom; self.resolvedTo = resolvedTo; self.resolvedWhy = resolvedWhy
    }

    private enum CodingKeys: String, CodingKey { case ok, via, queuedBehindTurn, event, error, reply, session, warning, queued, pending, turnId, resolvedFrom, resolvedTo, resolvedWhy }
    /// `ok` may be missing (the manager's `{pending, event, turnId}`): then it is "no error".
    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        error = try c.decodeIfPresent(String.self, forKey: .error)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? (error == nil)
        via = try c.decodeIfPresent(String.self, forKey: .via)
        queuedBehindTurn = try c.decodeIfPresent(Bool.self, forKey: .queuedBehindTurn)
        event = try c.decodeIfPresent(String.self, forKey: .event)
        reply = try c.decodeIfPresent(String.self, forKey: .reply)
        session = try? c.decodeIfPresent(SessionRef.self, forKey: .session)
        warning = try c.decodeIfPresent(String.self, forKey: .warning)
        queued = try c.decodeIfPresent(Bool.self, forKey: .queued)
        pending = try c.decodeIfPresent(Bool.self, forKey: .pending)
        turnId = try c.decodeIfPresent(String.self, forKey: .turnId)
        // The daemon sends `{given, id, name, gen, state}`: `given` is the id or name the message was addressed to.
        let from = try? c.decodeIfPresent(JSONValue.self, forKey: .resolvedFrom)
        resolvedFrom = from?.stringValue ?? from?["given"]?.stringValue
        resolvedTo = try c.decodeIfPresent(JSONValue.self, forKey: .resolvedTo)
        resolvedWhy = try c.decodeIfPresent(String.self, forKey: .resolvedWhy)
    }

    public struct SessionRef: Sendable, Hashable, Codable {
        public var id: String?
        public var name: String?
        public var status: String?
        public init(id: String? = nil, name: String? = nil, status: String? = nil) { self.id = id; self.name = name; self.status = status }
    }
}

/// `tmux.capture` result.
public struct PaneCapture: Sendable, Hashable, Codable {
    public var target: String
    public var text: String
    public var screen: Screen?

    public struct Screen: Sendable, Hashable, Codable {
        /// `idle`, `busy`, `dialog`, `unknown`, ...
        public var state: String
        public var reason: String?
    }
}

/// `tmux.send` / `tmux.keys` result. `refused` means a dialog is on screen (read the pane first).
public struct PaneSendResult: Sendable, Hashable, Codable {
    public var ok: Bool
    public var refused: Bool?
    public var reason: String?
    public var target: String?
    /// Last lines of the pane when refused.
    public var preview: String?
    /// Screen hash (`tmux.answer` passes it back as `expect`).
    public var hash: String?
    public var screen: PaneCapture.Screen?
}

/// `host.list` entry.
public struct HostEntry: Sendable, Hashable, Codable, Identifiable {
    public var name: String
    public var display: String?
    public var source: String?
    public var inSshConfig: Bool?
    public var id: String { name }
}
