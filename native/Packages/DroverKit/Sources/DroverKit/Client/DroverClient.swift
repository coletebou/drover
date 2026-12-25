import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// HTTP client for Drover's `/api/op/<op>` surface. The token goes in the Authorization header only.
public struct DroverClient: Sendable {
    public let baseURL: URL
    public let scope: TokenScope
    private let tokens: any TokenStore
    let session: URLSession   // internal: EventStream(client:) streams through the same session (mocks included)
    private let actor: String

    /// `actor` is who the truth file records for writes. The default, `owner`, is the generic actor of the owner's
    /// own clients: the daemon records it as its configured owner (`DROVER_OWNER`).
    public init(baseURL: URL, tokens: any TokenStore, scope: TokenScope = .main,
                session: URLSession = .shared, actor: String = "owner") {
        self.baseURL = baseURL
        self.tokens = tokens
        self.scope = scope
        self.session = session
        self.actor = actor
    }

    /// Same daemon and store, other scope (a widget client from an app client).
    public func scoped(_ scope: TokenScope) -> DroverClient {
        DroverClient(baseURL: baseURL, tokens: tokens, scope: scope, session: session, actor: actor)
    }

    // MARK: generic

    public func call<T: Decodable & Sendable>(_ op: String, _ args: [String: JSONValue] = [:], as type: T.Type) async throws -> T {
        try await call(op, args, timeout: Self.timeout(args), as: type)
    }

    /// `call` with its own timeout (seconds) for a slow op.
    public func call<T: Decodable & Sendable>(_ op: String, _ args: [String: JSONValue], timeout: TimeInterval, as type: T.Type) async throws -> T {
        var request = try await authorized(opURL(op), timeout: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        do {
            request.httpBody = try JSONEncoder().encode(args)
        } catch {
            throw DroverError.decoding("\(op): cannot encode arguments")
        }
        return try await perform(request, op: op, as: type)
    }

    public func get<T: Decodable & Sendable>(_ op: String, _ query: [String: String] = [:], as type: T.Type) async throws -> T {
        var url = try opURL(op)
        if !query.isEmpty, var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            comps.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
            if let u = comps.url { url = u }
        }
        var request = try await authorized(url, timeout: 30)
        request.httpMethod = "GET"
        return try await perform(request, op: op, as: type)
    }

    /// Authorized GET /api/stream request for EventStream. The server pings every 20 s. `topics` asks for only those
    /// events (`board`, `summary`, `turn`, `manager`, ...); nil streams every event.
    public func streamRequest(topics: [String]? = nil) async throws -> URLRequest {
        var url = baseURL.appending(path: "api/stream")
        if let topics, !topics.isEmpty, var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            comps.queryItems = [URLQueryItem(name: "topics", value: topics.joined(separator: ","))]
            if let u = comps.url { url = u }
        }
        var request = try await authorized(url, timeout: 90)
        request.httpMethod = "GET"
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        return request
    }

    // MARK: typed ops

    public func summary() async throws -> NativeSummary {
        try await call("native.summary", as: NativeSummary.self)
    }

    public func notifications(since cursor: String?, limit: Int? = nil, wait: Int? = nil) async throws -> NativeNotifications {
        var args: [String: JSONValue] = [:]
        if let cursor { args["since"] = .string(cursor) }
        if let limit { args["limit"] = .number(Double(limit)) }
        if let wait { args["wait"] = .number(Double(wait)) }
        return try await call("native.notifications", args, as: NativeNotifications.self)
    }

    /// `native.board` (main token): every live agent as a strip, with what answering it needs.
    public func board() async throws -> NativeBoard {
        try requireMain("native.board")
        return try await call("native.board", as: NativeBoard.self)
    }

    public func hosts() async throws -> [HostEntry] {
        try await call("host.list", as: [HostEntry].self)
    }

    public func sessions(host: String? = nil) async throws -> SessionList {
        var args: [String: JSONValue] = ["includeRecent": .bool(false)]
        Self.put(&args, host: host)
        return try await call("sessions.list", args, as: SessionList.self)
    }

    /// `seenBy` (the client's own actor, e.g. `mac`) when a Grok bot's thread is on screen: its replies count as read.
    public func transcript(id: String, host: String? = nil, since: Int? = nil, limit: Int? = nil, seenBy: String? = nil) async throws -> Transcript {
        var args: [String: JSONValue] = ["id": .string(id)]
        Self.put(&args, host: host)
        if let since { args["since"] = .number(Double(since)) }
        if let limit { args["limit"] = .number(Double(limit)) }
        if let seenBy, !seenBy.isEmpty { args["seenBy"] = .string(seenBy) }
        return try await call("sessions.transcript", args, as: Transcript.self)
    }

    public func lastReply(id: String, host: String? = nil) async throws -> JSONValue {
        var args: [String: JSONValue] = ["id": .string(id)]
        Self.put(&args, host: host)
        return try await call("sessions.lastReply", args, as: JSONValue.self)
    }

    public func sendMessage(id: String, text: String, host: String? = nil) async throws -> MessageDelivery {
        var args: [String: JSONValue] = ["id": .string(id), "text": .string(text), "actor": .string(actor)]
        Self.put(&args, host: host)
        return try await call("sessions.message", args, as: MessageDelivery.self)
    }

    /// `agents.send`: a message to an agent by the best channel (its inbox, else its terminal; a slash command is typed
    /// into the terminal). A refusal is a result (`refused`, and `blocked` with the ask when a dialog is up), not an
    /// error. An older daemon has no `agents.*` ops: then the message goes the old way, typed into `legacyPane` when it
    /// is given (an agent seen only as a window), else `sessions.message` with `id`.
    public func sendToAgent(id: String, text: String, host: String? = nil, queue: Bool = false, force: Bool = false,
                            via: String? = nil, key: String? = nil, legacyPane: String? = nil) async throws -> AgentSendResult {
        try requireMain("agents.send")
        var args = AgentSend.args(id: id, text: text, host: nil, queue: queue, force: force, via: via, key: key, actor: actor)
        Self.put(&args, host: host)
        do {
            return try await call("agents.send", args, timeout: 60, as: AgentSendResult.self)
        } catch let e as DroverError where e.isUnknownAgentsOp {
            if let legacyPane {
                let r = try await sendToPane(target: legacyPane, text: text, host: host, enter: true, force: force)
                return AgentSend.fromPane(refused: r.refused == true, reason: r.reason)
            }
            let r = try await sendMessage(id: id, text: text, host: host)
            if !r.ok { throw DroverError.server(status: 200, message: r.error ?? "not delivered") }
            return AgentSend.fromMessage(queuedBehindTurn: r.queuedBehindTurn == true || r.queued == true, warning: r.warning)
        }
    }

    /// `agents.seen`: the owner opened this agent, so a finished turn stops showing as done. Best effort: an older
    /// daemon (no such op) and any failure are ignored.
    public func markSeen(id: String, host: String? = nil) async {
        var args = AgentSend.seenArgs(id: id, host: nil)
        Self.put(&args, host: host)
        _ = try? await call("agents.seen", args, as: JSONValue.self)
    }

    public func capture(target: String, host: String? = nil, lines: Int? = nil) async throws -> PaneCapture {
        var args: [String: JSONValue] = ["target": .string(target)]
        Self.put(&args, host: host)
        if let lines { args["lines"] = .number(Double(lines)) }
        return try await call("tmux.capture", args, as: PaneCapture.self)
    }

    public func sendToPane(target: String, text: String, host: String? = nil, enter: Bool = true, force: Bool = false) async throws -> PaneSendResult {
        var args: [String: JSONValue] = [
            "target": .string(target), "text": .string(text),
            "enter": .bool(enter), "force": .bool(force), "actor": .string(actor),
        ]
        Self.put(&args, host: host)
        return try await call("tmux.send", args, as: PaneSendResult.self)
    }

    public func sendKeys(target: String, keys: [String], host: String? = nil) async throws -> PaneSendResult {
        var args: [String: JSONValue] = ["target": .string(target), "keys": .array(keys.map { .string($0) })]
        Self.put(&args, host: host)
        return try await call("tmux.keys", args, as: PaneSendResult.self)
    }

    public func answer(target: String, key: String, expect: String? = nil, host: String? = nil) async throws -> PaneSendResult {
        var args: [String: JSONValue] = ["target": .string(target), "key": .string(key), "actor": .string(actor)]
        Self.put(&args, host: host)
        if let expect { args["expect"] = .string(expect) }
        return try await call("tmux.answer", args, as: PaneSendResult.self)
    }

    /// `sessions.answer`: one key on the dialog a session shows, resolved by session id (a Hermes gateway prompt, an
    /// Antigravity pane verified by pid, a Claude window). Pass the `hash` you showed as `expect`. A refusal comes back
    /// as `ok: false, refused: true` with a reason: show it and read the session again. Never answer with
    /// `sendMessage`: that types into the inbox.
    public func answer(id: String, key: String, expect: String? = nil, host: String? = nil) async throws -> AnswerResult {
        try requireMain("sessions.answer")
        var args: [String: JSONValue] = ["id": .string(id), "key": .string(key), "actor": .string(actor)]
        Self.put(&args, host: host)
        if let expect, !expect.isEmpty { args["expect"] = .string(expect) }
        return try await call("sessions.answer", args, as: AnswerResult.self)
    }

    /// `agents.answer` by request id: one choice on a request its hook holds (a strip's or an agent's `request`): Allow,
    /// Deny (with an optional message), an option, or the owner's own words. `id` is the agent (its session id). The
    /// dialog closes by itself. A refusal (`ok: false, refused: true` with a reason: answered in the pane, gone, held by
    /// the owner's delegate) is a normal answer: show it and read the board again. An older daemon without
    /// `agents.answer` gets `sessions.answer` with the same fields.
    public func answer(id: String, request: AgentRequest, choice: RequestChoice, host: String? = nil) async throws -> AnswerResult {
        try requireMain("agents.answer")
        var args = try RequestAnswer.args(id: id, request: request, choice: choice, host: nil, actor: actor)
        Self.put(&args, host: host)
        do {
            return try await call("agents.answer", args, as: AnswerResult.self)
        } catch let e as DroverError where e.isUnknownAgentsOp {
            return try await call("sessions.answer", args, as: AnswerResult.self)
        }
    }

    public func fleetSummary() async throws -> JSONValue {
        try await call("fleet.summary", as: JSONValue.self)
    }

    // MARK: prompts (the spool: every prompt typed into Claude Code or Codex, fleet-wide)

    /// `prompts.list`: newest first, merged by id across hosts. Page with `query.after(page.prompts.last)` while
    /// `more`. Main token only (the widget token is read-only and the daemon refuses it).
    public func prompts(_ query: PromptsQuery = PromptsQuery()) async throws -> PromptsList {
        try requireMain("prompts.list")
        return try await call("prompts.list", query.arguments, as: PromptsList.self)
    }

    /// `prompts.mark` (a write): mark prompts mine or not, fleet-wide; `mine: nil` clears the mark, back to the
    /// via default. Never sent with the widget token.
    public func markPrompts(ids: [String], mine: Bool?) async throws -> PromptsMarkResult {
        try requireMain("prompts.mark")
        var args: [String: JSONValue] = ["ids": .array(ids.map { .string($0) }), "actor": .string(actor)]
        args["mine"] = mine.map { .bool($0) } ?? .null
        return try await call("prompts.mark", args, as: PromptsMarkResult.self)
    }

    /// `prompts.status`: the spool and its sinks on one machine (nil: the daemon's own).
    public func promptsStatus(host: String? = nil) async throws -> PromptsStatus {
        try requireMain("prompts.status")
        var args: [String: JSONValue] = [:]
        Self.put(&args, host: host)
        return try await call("prompts.status", args, as: PromptsStatus.self)
    }

    /// `prompts.sync` (a write): scan the transcripts now, then push every sink (or the ones named). Never sent with
    /// the widget token: a widget-scoped client throws `.forbidden` before anything leaves.
    public func syncPrompts(sinks: [String]? = nil, host: String? = nil) async throws -> PromptsSyncResult {
        try requireMain("prompts.sync")
        var args: [String: JSONValue] = ["actor": .string(actor)]
        Self.put(&args, host: host)
        if let sinks, !sinks.isEmpty { args["sinks"] = .array(sinks.map { .string($0) }) }
        // A sync pushes git sinks over the network: give it the daemon's own per-host budget, not the 30 s default.
        return try await call("prompts.sync", args, timeout: 150, as: PromptsSyncResult.self)
    }

    // MARK: manager sweep and focus (CONTRACT additions 2026-12)

    /// `openclaw.sweep` (a write): the manager looks at the fleet now. Pass the manager's `host` when it is known (a
    /// daemon without a manager of its own routes to the remembered one). The answer names the sweep (`sweepId`); its
    /// progress arrives as `manager` events (`SweepEvent`). An older daemon answers `{queued}` only.
    public func sweepManager(host: String? = nil) async throws -> SweepResult {
        try requireMain("openclaw.sweep")
        var args: [String: JSONValue] = ["actor": .string(actor)]
        Self.put(&args, host: host)
        return try await call("openclaw.sweep", args, timeout: 120, as: SweepResult.self)
    }

    /// `focus.set` (a write): the owner opened a session on this surface (`source`: `mac`, `menubar`, `ios`, ...). A daemon
    /// that predates it answers "unknown op": callers treat that as "no shared focus", never as a failure.
    @discardableResult
    public func setFocus(id: String, host: String?, source: FocusSource, name: String? = nil) async throws -> FocusSetResult {
        try requireMain("focus.set")
        var args: [String: JSONValue] = ["id": .string(id), "source": .string(source.rawValue)]
        args["host"] = .string((host?.isEmpty == false ? host : nil) ?? "local")
        if let name, !name.isEmpty { args["name"] = .string(name) }
        return try await call("focus.set", args, as: FocusSetResult.self)
    }

    /// `focus.get`: the session the owner last opened on any surface, or nil.
    public func focus() async throws -> Focus? {
        try requireMain("focus.get")
        return try await call("focus.get", as: FocusEnvelope.self).focus
    }

    // MARK: features (the truth file's features)

    /// `features.list`: features that match, newest update first, without the rest of the state.
    public func features(_ query: FeatureQuery = FeatureQuery(), host: String? = nil) async throws -> FeatureList {
        try requireMain("features.list")
        var args = query.arguments
        Self.put(&args, host: host)
        return try await call("features.list", args, as: FeatureList.self)
    }

    /// `features.get`: one feature by fid or a unique start of one.
    public func feature(fid: String, host: String? = nil) async throws -> Feature {
        try requireMain("features.get")
        var args: [String: JSONValue] = ["fid": .string(fid)]
        Self.put(&args, host: host)
        return try await call("features.get", args, as: Feature.self)
    }

    /// `features.upsert` (a write): create (no fid) or update; `appendNotes` and `addLinks` need no read first.
    public func upsertFeature(_ change: FeatureUpsert, host: String? = nil) async throws -> Feature {
        try requireMain("features.upsert")
        var args = change.arguments(actor: actor)
        Self.put(&args, host: host)
        return try await call("features.upsert", args, as: Feature.self)
    }

    // MARK: Grok bot approvals (off the op table: main token, /api/approvals)

    /// How long an approval answer may take: a `post` runs its action (a webhook gets 15 s, a command 30 s) before the
    /// daemon answers, so the request outlives the default op timeout.
    public static let approvalAnswerTimeout: TimeInterval = 75

    /// `GET /api/approvals?id=` (or by status): the whole request(s), with `outcome` once decided.
    public func approvals(id: String? = nil, status: String? = nil) async throws -> ApprovalList {
        try requireMain("approvals")
        var url = baseURL.appending(path: "api/approvals")
        var items: [URLQueryItem] = []
        if let id, !id.isEmpty { items.append(URLQueryItem(name: "id", value: id)) }
        if let status, !status.isEmpty { items.append(URLQueryItem(name: "status", value: status)) }
        if !items.isEmpty, var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            comps.queryItems = items
            if let u = comps.url { url = u }
        }
        var request = try await authorized(url, timeout: 30)
        request.httpMethod = "GET"
        return try await perform(request, op: "approvals", as: ApprovalList.self)
    }

    /// `POST /api/approvals/answer {id, choice, via}`. 409 (answered elsewhere, withdrawn or expired), 404 and 400
    /// throw `.server` with the daemon's words. A `post`'s answer carries `outcome`: say "posted" only when it is ok.
    public func answerApproval(id: String, choice: Int, via: String) async throws -> ApprovalAnswerResult {
        try requireMain("approvals.answer")
        var request = try await authorized(baseURL.appending(path: "api/approvals/answer"), timeout: Self.approvalAnswerTimeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let body: [String: JSONValue] = ["id": .string(id), "choice": .number(Double(choice)), "via": .string(via)]
        request.httpBody = try? JSONEncoder().encode(body)
        return try await perform(request, op: "approvals.answer", as: ApprovalAnswerResult.self)
    }

    /// The prompts ops need the main token; refuse here rather than send the widget token for them.
    private func requireMain(_ op: String) throws {
        guard scope == .main else { throw DroverError.forbidden("\(op) needs the main token") }
    }

    // MARK: internals

    private static func put(_ args: inout [String: JSONValue], host: String?) {
        if let host, !host.isEmpty { args["host"] = .string(host) }
    }

    private static func timeout(_ args: [String: JSONValue]) -> TimeInterval {
        30 + (args["wait"]?.doubleValue ?? 0)
    }

    private func opURL(_ op: String) throws -> URL {
        baseURL.appending(path: "api/op/\(op)")
    }

    private func authorized(_ url: URL, timeout: TimeInterval) async throws -> URLRequest {
        let token: String?
        do {
            token = try await tokens.token(for: scope)
        } catch is CancellationError {
            throw DroverError.cancelled
        } catch {
            throw DroverError.notConfigured
        }
        guard let token, !token.isEmpty else { throw DroverError.notConfigured }
        var request = URLRequest(url: url)
        request.timeoutInterval = timeout
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        return request
    }

    private struct ErrorProbe: Decodable {
        var ok: Bool?
        var error: String?
        var elsewhere: [ElsewhereSession]?

        private enum CodingKeys: String, CodingKey { case ok, error, elsewhere }
        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            ok = try? c.decodeIfPresent(Bool.self, forKey: .ok)
            error = try? c.decodeIfPresent(String.self, forKey: .error)
            elsewhere = try? c.decodeIfPresent([ElsewhereSession].self, forKey: .elsewhere)
        }
    }

    private func perform<T: Decodable & Sendable>(_ request: URLRequest, op: String, as type: T.Type) async throws -> T {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch is CancellationError {
            throw DroverError.cancelled
        } catch let e as URLError where e.code == .cancelled {
            throw DroverError.cancelled
        } catch {
            throw DroverError.transport(error.localizedDescription)
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let probe = try? JSONDecoder().decode(ErrorProbe.self, from: data)
        switch status {
        case 200..<300: break
        case 401: throw DroverError.unauthorized
        case 403: throw DroverError.forbidden(probe?.error)
        default: throw DroverError.server(status: status, message: probe?.error, elsewhere: probe?.elsewhere)
        }
        if let probe, probe.ok == false {
            throw DroverError.server(status: status, message: probe.error, elsewhere: probe.elsewhere)
        }
        do {
            let envelope = try JSONDecoder().decode(OpEnvelope<T>.self, from: data)
            guard let result = envelope.result else { throw DroverError.decoding("\(op): empty result") }
            return result
        } catch let e as DroverError {
            throw e
        } catch let e as DecodingError {
            throw DroverError.decoding("\(op): \(Self.describe(e))")
        } catch {
            throw DroverError.decoding("\(op): \(error.localizedDescription)")
        }
    }

    private static func describe(_ error: DecodingError) -> String {
        func path(_ c: DecodingError.Context) -> String {
            c.codingPath.map { $0.intValue.map(String.init) ?? $0.stringValue }.joined(separator: ".")
        }
        switch error {
        case .keyNotFound(let key, let c):
            let p = path(c)
            return "missing \(p.isEmpty ? "" : p + ".")\(key.stringValue)"
        case .typeMismatch(_, let c): return "wrong type at \(path(c)): \(c.debugDescription)"
        case .valueNotFound(_, let c): return "null at \(path(c))"
        case .dataCorrupted(let c): return "bad data at \(path(c)): \(c.debugDescription)"
        @unknown default: return "decoding failed"
        }
    }
}
