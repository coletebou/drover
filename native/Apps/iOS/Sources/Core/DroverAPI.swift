import DroverKit
import Foundation

/// Everything the iOS app asks of Drover. `HTTPDroverAPI` is the live implementation, `MockDroverAPI` serves
/// previews and logic tests. Views never build URLs themselves. The prompt spool's calls are `PromptsAPI`
/// (Prompts/PromptsAPI.swift, DroverKit's models).
protocol DroverAPI: PromptsAPI {
    func summary() async throws -> NativeSummary
    /// Items newer than `cursor`, oldest first. `wait` (seconds, max 25) long-polls on the daemon.
    func notifications(since cursor: String?, wait: Int?) async throws -> NotificationFeed
    func sessions(host: String?) async throws -> [SessionInfo]
    func transcript(_ ref: SessionRef, since: Int?, limit: Int) async throws -> TranscriptPage
    func lastReply(_ ref: SessionRef) async throws -> LastReply
    func message(_ ref: SessionRef, text: String) async throws -> MessageResult
    func capture(host: String?, target: String, lines: Int) async throws -> ScreenCapture
    func sendKeys(host: String?, target: String, keys: [PaneKey]) async throws -> PaneSendResult
    /// Presses one `key` on the dialog a session shows (`sessions.answer`, main token). `id` is the session id; `expect`
    /// is the `hash` of the dialog the owner saw, so a screen that changed meanwhile is refused (`refused`, `reason`),
    /// which is a normal answer. Never answer a dialog with `message`: that types into the inbox.
    func answer(id: String, host: String?, key: String, expect: String?) async throws -> SessionAnswerResult
    /// A request a session's hook holds, answered by its id (`agents.answer {id, request, decision | key}`): `allow` and
    /// `deny` are decisions, a digit is that option of a question. A refusal is a result, not an error.
    func answerRequest(id: String, host: String?, request: String, choice: String) async throws -> SessionAnswerResult
    func sendToPane(host: String?, target: String, text: String, enter: Bool) async throws -> PaneSendResult
    /// One send for every agent (`agents.send`, CONTRACT.md "Agents"): its inbox when it has one, else its terminal; a
    /// slash command is typed into the terminal. A dialog on its screen refuses (`isBlockedRefusal`, with what it asks);
    /// `queue` delivers through the inbox anyway, `force` types anyway (`via: "pane"` makes it the terminal). `pane` is
    /// the agent's tmux window, for an older daemon without `agents.*`, which is sent to the old way (`legacySend`).
    func sendToAgent(_ ref: SessionRef, text: String, queue: Bool, force: Bool, via: String?, pane: String?) async throws -> AgentSendResult
    /// `agents.seen`: the owner opened this agent, so a finished turn stops showing as done. Best effort.
    func markSeen(_ ref: SessionRef) async
    /// Writes `data` into the session's upload inbox on its host and returns the absolute path.
    func upload(_ ref: SessionRef, name: String, mime: String, data: Data) async throws -> UploadResult
    func managerStatus(host: String?) async throws -> JSONValue
    func managerFeed(host: String?, limit: Int) async throws -> JSONValue
    func managerSweep(host: String?) async throws -> JSONValue
    /// Answers a Grok bot's approval request with option `choice` (its `n`): `POST /api/approvals/answer`, main token.
    /// `via` names this client (`ios`, `ios-notification`). A request no longer pending (409) is a result, not an error.
    func answerApproval(id: String, choice: Int, via: String) async throws -> ApprovalAnswerResult
    /// The full request (`GET /api/approvals?id=`, main token): its words whole, its status and answer. nil when this
    /// daemon keeps no such request. What a shortened card answers from.
    func approval(id: String) async throws -> ApprovalRequest?
    /// Live server events (SSE). The stream ends on disconnect; callers reconnect with backoff.
    func events() -> AsyncThrowingStream<ServerEvent, Error>
}

extension DroverAPI {
    /// A service that answers no requests (an unconfigured app, a test double): it says so.
    func answerRequest(id: String, host: String?, request: String, choice: String) async throws -> SessionAnswerResult {
        throw DroverError.notConfigured
    }
    func sendToAgent(_ ref: SessionRef, text: String, queue: Bool, force: Bool, via: String?, pane: String?) async throws -> AgentSendResult {
        try await legacySend(ref, text: text, force: force, via: via, pane: pane)
    }

    func markSeen(_ ref: SessionRef) async {}

    /// How a send went before `agents.send`: typed into the pane when the terminal was asked for, else the session's inbox
    /// (`sessions.message`). A refused paste is a refusal, not an error.
    func legacySend(_ ref: SessionRef, text: String, force: Bool, via: String?, pane: String?) async throws -> AgentSendResult {
        if let pane, via == "pane" || force {
            let r = try await sendToPane(host: ref.hostArg, target: pane, text: text, enter: true)
            if r.ok == false && r.refused != true { throw DroverError.server(r.error ?? r.reason ?? "The pane did not accept the text.") }
            return AgentSend.fromPane(refused: r.refused == true, reason: r.reason)
        }
        let r = try await message(ref, text: text)
        if r.ok == false { throw DroverError.server(r.error ?? "The session did not accept the message.") }
        var out = AgentSend.fromMessage(queuedBehindTurn: r.queuedBehindTurn == true, warning: r.warning)
        out.note = r.reply
        return out
    }
}

/// A session the daemon could not find on the host asked, but its board last saw elsewhere: `elsewhere` on an op's error
/// body (`{host, route, id, name?, engine?, status?, seenAgoS?}`).
struct ElsewhereHint: Codable, Sendable, Hashable {
    var host: String?
    /// The `host` to resend with.
    var route: String?
    var id: String?
    var name: String?
    var engine: String?
    var status: String?
    var seenAgoS: Double?

    init(host: String? = nil, route: String? = nil, id: String? = nil, name: String? = nil, engine: String? = nil,
         status: String? = nil, seenAgoS: Double? = nil) {
        self.host = host; self.route = route; self.id = id; self.name = name; self.engine = engine
        self.status = status; self.seenAgoS = seenAgoS
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        host = c.lenient(String.self, forKey: .host)
        route = c.lenient(String.self, forKey: .route)
        id = c.lenient(LooseString.self, forKey: .id)?.value
        name = c.lenient(String.self, forKey: .name)
        engine = c.lenient(String.self, forKey: .engine)
        status = c.lenient(String.self, forKey: .status)
        seenAgoS = c.lenient(Double.self, forKey: .seenAgoS)
    }

    /// `Seen on demo-box as "demo-build" (claude, idle) 12 s ago: resend with host "demo-box".` The daemon's own
    /// message says the same in its words; this one is built from the structured fields, so it survives a message that
    /// was shortened on the way.
    var sentence: String? {
        let where_ = [route, host].compactMap { $0 }.first { !$0.isEmpty }
        guard let where_ else { return nil }
        var s = "Seen on \(where_)"
        if let name, !name.isEmpty { s += " as \"\(name)\"" }
        let facts = [engine, status].compactMap { $0 }.filter { !$0.isEmpty }
        if !facts.isEmpty { s += " (\(facts.joined(separator: ", ")))" }
        if let a = seenAgoS, a >= 0 { s += a < 90 ? " \(Int(a.rounded())) s ago" : " \(Int((a / 60).rounded())) min ago" }
        if let route, !route.isEmpty { s += ": resend with host \"\(route)\"" }
        return s + "."
    }

    /// An error message with the hints added in full: the daemon's words first, then each hint it does not already
    /// name. Never shortened.
    static func message(_ error: String, elsewhere hints: [ElsewhereHint]?) -> String {
        var out = error
        for h in hints ?? [] {
            guard let sentence = h.sentence else { continue }
            // The daemon's message already names this route and session when it was not shortened.
            let named = [h.route, h.id].compactMap { $0 }.filter { !$0.isEmpty }
            if !named.isEmpty, named.allSatisfy({ error.contains($0) }) { continue }
            out += (out.hasSuffix(".") ? " " : ". ") + sentence
        }
        return out
    }
}

/// What `sessions.answer` answered: `{ok, key, screen{state}, hash, dialog, target}`, or a refusal
/// `{ok: false, refused: true, reason, screen, hash}` (the screen changed, or nothing is waiting).
struct SessionAnswerResult: Decodable, Sendable, Hashable {
    var ok: Bool?
    var refused: Bool?
    var reason: String?
    var error: String?
    var key: String?
    /// The state of the screen after the key (`dialog` when another dialog follows), the new hash and dialog.
    var screenState: String?
    var hash: String?
    var dialog: SessionDialog?

    enum CodingKeys: String, CodingKey { case ok, refused, reason, error, key, screen, hash, dialog }

    init(ok: Bool? = true, refused: Bool? = nil, reason: String? = nil, error: String? = nil, key: String? = nil,
         screenState: String? = nil, hash: String? = nil, dialog: SessionDialog? = nil) {
        self.ok = ok; self.refused = refused; self.reason = reason; self.error = error; self.key = key
        self.screenState = screenState; self.hash = hash; self.dialog = dialog
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = c.lenient(Bool.self, forKey: .ok)
        refused = c.lenient(Bool.self, forKey: .refused)
        reason = c.lenient(String.self, forKey: .reason)
        error = c.lenient(String.self, forKey: .error)
        key = c.lenient(String.self, forKey: .key)
        screenState = c.lenient(JSONValue.self, forKey: .screen)?["state"]?.string
        hash = c.lenient(String.self, forKey: .hash)
        dialog = c.lenient(SessionDialog.self, forKey: .dialog)
    }
}

enum DroverError: LocalizedError, Equatable, Sendable {
    case notConfigured
    case unauthorized
    /// The token is the read-only widget token and the op needs the main token.
    case forbidden
    case server(String)
    case http(Int)
    case decoding(String)
    case transport(String)

    var errorDescription: String? {
        switch self {
        case .notConfigured: "Set the server address and token in Settings."
        case .unauthorized: "The server rejected the token. Check it in Settings."
        case .forbidden: "This token is read-only. Add the main token in Settings to do this."
        case .server(let m): m
        case .http(let code): "The server answered HTTP \(code)."
        case .decoding(let m): "Unexpected server response (\(m))."
        case .transport(let m): m
        }
    }
}

/// Talks to the daemon: `POST /api/op/<op>` with a JSON body, `GET /api/stream` for SSE.
struct HTTPDroverAPI: DroverAPI {
    let baseURL: URL
    /// Read on every request so a token change in Settings applies without rebuilding the client.
    let token: @Sendable () -> String?
    var session: URLSession = .shared

    init(baseURL: URL, token: @escaping @Sendable () -> String?, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.token = token
        self.session = session
    }

    // MARK: generic op call

    private struct Envelope<R: Decodable>: Decodable {
        var ok: Bool?
        var result: R?
        var error: String?
        var elsewhere: [ElsewhereHint]?

        enum CodingKeys: String, CodingKey { case ok, result, error, elsewhere }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            ok = c.lenient(Bool.self, forKey: .ok)
            // A failure's `result`, if any, is not the shape the caller asked for: read it only when the op worked.
            result = ok == false ? (try? c.decodeIfPresent(R.self, forKey: .result)) ?? nil : try c.decodeIfPresent(R.self, forKey: .result)
            error = c.lenient(String.self, forKey: .error)
            elsewhere = c.lenient([Lossy<ElsewhereHint>].self, forKey: .elsewhere)?.compactMap(\.value)
        }
    }

    // Not private: PromptsAPI.swift's HTTPDroverAPI extension (prompts.mark) decodes it from its own request too.
    // `elsewhere` (an op that did not find its session on the host asked) is folded into `message`, whole.
    struct ErrorEnvelope: Decodable {
        var error: String?
        var elsewhere: [ElsewhereHint]?

        enum CodingKeys: String, CodingKey { case error, elsewhere }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            error = c.lenient(String.self, forKey: .error)
            elsewhere = c.lenient([Lossy<ElsewhereHint>].self, forKey: .elsewhere)?.compactMap(\.value)
        }

        /// The error with every `elsewhere` hint added in full; nil when the body carried no error.
        var message: String? { error.map { ElsewhereHint.message($0, elsewhere: elsewhere) } }
    }

    /// A failed request: cancellation passes through untouched (a screen that went away, a task that was cancelled:
    /// not a server problem, and callers check for it), everything else is a transport error.
    static func transportError(_ error: Error) -> Error {
        isCancellation(error) ? error : DroverError.transport(error.localizedDescription)
    }

    /// True for `CancellationError` and for the `URLError.cancelled` URLSession throws when its task is cancelled.
    static func isCancellation(_ error: Error) -> Bool {
        error is CancellationError || (error as? URLError)?.code == .cancelled
    }

    func op<R: Decodable & Sendable>(_ name: String, _ args: [String: JSONValue] = [:], as _: R.Type = R.self,
                                     timeout: TimeInterval = 30) async throws -> R {
        guard let token = token(), !token.isEmpty else { throw DroverError.notConfigured }
        var req = URLRequest(url: baseURL.appending(path: "api/op/\(name)"))
        req.httpMethod = "POST"
        req.timeoutInterval = timeout
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONEncoder().encode(args.filter { $0.value != .null })

        let data: Data
        let response: URLResponse
        do { (data, response) = try await session.data(for: req) }
        catch { throw Self.transportError(error) }

        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 { throw DroverError.unauthorized }
        if code == 403 { throw DroverError.forbidden }
        guard (200..<300).contains(code) else {
            if let msg = try? JSONDecoder().decode(ErrorEnvelope.self, from: data).message { throw DroverError.server(msg) }
            throw DroverError.http(code)
        }
        return try Self.decodeResult(data, op: name)
    }

    /// Unwraps a `{ ok, result, error }` envelope (also used by the fixture tests).
    static func decodeResult<R: Decodable>(_ data: Data, op name: String, as _: R.Type = R.self) throws -> R {
        let env: Envelope<R>
        do { env = try JSONDecoder().decode(Envelope<R>.self, from: data) }
        catch { throw DroverError.decoding("\(name): \(error)") }
        if env.ok == false { throw DroverError.server(ElsewhereHint.message(env.error ?? "\(name) failed", elsewhere: env.elsewhere)) }
        guard let result = env.result else { throw DroverError.decoding("\(name): no result") }
        return result
    }

    private static func hostArgs(_ host: String?) -> [String: JSONValue] {
        guard let h = host, !h.isEmpty, h != localHostName else { return [:] }
        return ["host": .string(h)]
    }

    private static func merge(_ a: [String: JSONValue], _ b: [String: JSONValue]) -> [String: JSONValue] {
        a.merging(b) { _, new in new }
    }

    // MARK: ops

    func summary() async throws -> NativeSummary { try await op("native.summary") }

    func notifications(since cursor: String?, wait: Int?) async throws -> NotificationFeed {
        var args: [String: JSONValue] = ["limit": .number(50)]
        if let cursor { args["since"] = .string(cursor) }
        if let wait { args["wait"] = .number(Double(min(max(wait, 0), 25))) }
        return try await op("native.notifications", args, timeout: TimeInterval((wait ?? 0) + 30))
    }

    func sessions(host: String?) async throws -> [SessionInfo] {
        let list: SessionList = try await op("sessions.list",
                                             Self.merge(Self.hostArgs(host), ["includeRecent": .bool(false)]))
        let tag = host ?? localHostName
        return list.sessions.map { var s = $0; s.host = tag; return s }
    }

    func transcript(_ ref: SessionRef, since: Int?, limit: Int) async throws -> TranscriptPage {
        try await op("sessions.transcript", Self.transcriptArgs(ref, since: since, limit: limit))
    }

    /// What `sessions.transcript` gets. A Grok bot's thread names this client as its reader (`seenBy`), so the bot's
    /// replies on screen here count as read (web/README.md "Read receipts"); only the detail screen reads transcripts.
    static func transcriptArgs(_ ref: SessionRef, since: Int?, limit: Int) -> [String: JSONValue] {
        var args = merge(hostArgs(ref.hostArg), ["id": .string(ref.id), "limit": .number(Double(limit))])
        if let since { args["since"] = .number(Double(since)) }
        if ref.id.hasPrefix("grok:") { args["seenBy"] = .string(DroverIDs.actor) }
        return args
    }

    func lastReply(_ ref: SessionRef) async throws -> LastReply {
        try await op("sessions.lastReply", Self.merge(Self.hostArgs(ref.hostArg), ["id": .string(ref.id)]))
    }

    func message(_ ref: SessionRef, text: String) async throws -> MessageResult {
        // The manager answers inline and can take minutes; ordinary sessions return on delivery.
        try await op("sessions.message",
                     Self.merge(Self.hostArgs(ref.hostArg),
                                ["id": .string(ref.id), "text": .string(text), "actor": .string(DroverIDs.actor)]),
                     timeout: ref.id == SessionRef.manager.id ? 900 : 60)
    }

    func capture(host: String?, target: String, lines: Int) async throws -> ScreenCapture {
        try await op("tmux.capture",
                     Self.merge(Self.hostArgs(host), ["target": .string(target), "lines": .number(Double(lines))]))
    }

    func sendKeys(host: String?, target: String, keys: [PaneKey]) async throws -> PaneSendResult {
        try await op("tmux.keys",
                     Self.merge(Self.hostArgs(host),
                                ["target": .string(target), "keys": .array(keys.map { .string($0.rawValue) })]))
    }

    /// What `sessions.answer` is sent: the session id, `host` when it is not local, the key, and `expect` (the dialog's
    /// hash) when the owner saw one. An empty `expect` is left out, not sent as a wildcard.
    static func answerArgs(id: String, host: String?, key: String, expect: String?) -> [String: JSONValue] {
        var args = merge(hostArgs(host), ["id": .string(id), "key": .string(key)])
        if let expect, !expect.isEmpty { args["expect"] = .string(expect) }
        return args
    }

    func answer(id: String, host: String?, key: String, expect: String?) async throws -> SessionAnswerResult {
        try await op("sessions.answer", Self.answerArgs(id: id, host: host, key: key, expect: expect))
    }

    /// What `agents.answer` is sent for a request: the session id, `host` when it is not local, the request id, and
    /// `decision` (allow, deny) or the option's `key`, with the app's actor.
    static func answerRequestArgs(id: String, host: String?, request: String, choice: String) -> [String: JSONValue] {
        var args = merge(hostArgs(host), ["id": .string(id), "request": .string(request), "actor": .string(DroverIDs.actor)])
        if choice == "allow" || choice == "deny" { args["decision"] = .string(choice) } else { args["key"] = .string(choice) }
        return args
    }

    /// `agents.answer` by request id; a daemon from before it gets `sessions.answer` with the same fields.
    func answerRequest(id: String, host: String?, request: String, choice: String) async throws -> SessionAnswerResult {
        let args = Self.answerRequestArgs(id: id, host: host, request: request, choice: choice)
        do { return try await op("agents.answer", args) }
        catch DroverError.server(let m) where m.hasPrefix("unknown op agents.") { return try await op("sessions.answer", args) }
    }

    func sendToPane(host: String?, target: String, text: String, enter: Bool) async throws -> PaneSendResult {
        try await op("tmux.send",
                     Self.merge(Self.hostArgs(host),
                                ["target": .string(target), "text": .string(text), "enter": .bool(enter),
                                 "actor": .string(DroverIDs.actor)]))
    }

    /// `agents.send`; the manager keeps its own path (`sessions.message`, which can answer inline), and a daemon that
    /// answers `unknown op agents.send` is sent to the old way.
    func sendToAgent(_ ref: SessionRef, text: String, queue: Bool, force: Bool, via: String?, pane: String?) async throws -> AgentSendResult {
        if ref.id == SessionRef.manager.id { return try await legacySend(ref, text: text, force: force, via: via, pane: pane) }
        do {
            return try await op("agents.send", Self.agentSendArgs(ref, text: text, queue: queue, force: force, via: via),
                                as: AgentSendResult.self, timeout: 60)
        } catch DroverError.server(let m) where AgentSend.isUnknownOp(m) {
            return try await legacySend(ref, text: text, force: force, via: via, pane: pane)
        }
    }

    /// What `agents.send` is sent (DroverKit's `AgentSend.args`, in this app's JSON type): `queue`, `force` and `via` only
    /// when asked, `host` only when it is not local.
    static func agentSendArgs(_ ref: SessionRef, text: String, queue: Bool, force: Bool, via: String?) -> [String: JSONValue] {
        var args = merge(hostArgs(ref.hostArg), ["id": .string(ref.id), "text": .string(text), "actor": .string(DroverIDs.actor)])
        if queue { args["queue"] = .bool(true) }
        if force { args["force"] = .bool(true) }
        if let via, via == "inbox" || via == "pane" { args["via"] = .string(via) }
        return args
    }

    func markSeen(_ ref: SessionRef) async {
        guard ref.id != SessionRef.manager.id else { return }
        _ = try? await op("agents.seen", Self.merge(Self.hostArgs(ref.hostArg), ["id": .string(ref.id)]), as: JSONValue.self, timeout: 15)
    }

    func upload(_ ref: SessionRef, name: String, mime: String, data: Data) async throws -> UploadResult {
        try await op("uploads.put",
                     Self.merge(Self.hostArgs(ref.hostArg),
                                ["session": .string(ref.id), "name": .string(name), "mime": .string(mime),
                                 "data": .string(data.base64EncodedString()), "actor": .string(DroverIDs.actor)]),
                     timeout: 120)
    }

    func managerStatus(host: String?) async throws -> JSONValue { try await op("openclaw.status", Self.hostArgs(host)) }

    func managerFeed(host: String?, limit: Int) async throws -> JSONValue {
        try await op("openclaw.feed", Self.merge(Self.hostArgs(host), ["limit": .number(Double(limit))]))
    }

    func managerSweep(host: String?) async throws -> JSONValue {
        try await op("openclaw.sweep", Self.merge(Self.hostArgs(host), ["actor": .string(DroverIDs.actor)]))
    }

    // MARK: approvals

    func answerApproval(id: String, choice: Int, via: String) async throws -> ApprovalAnswerResult {
        guard let token = token(), !token.isEmpty else { throw DroverError.notConfigured }
        let req = try Self.approvalAnswerRequest(baseURL: baseURL, token: token, id: id, choice: choice, via: via)
        let data: Data
        let response: URLResponse
        do { (data, response) = try await session.data(for: req) }
        catch { throw Self.transportError(error) }
        return try Self.approvalAnswerResult(data, status: (response as? HTTPURLResponse)?.statusCode ?? 0)
    }

    func approval(id: String) async throws -> ApprovalRequest? {
        guard let token = token(), !token.isEmpty else { throw DroverError.notConfigured }
        let req = Self.approvalLookupRequest(baseURL: baseURL, token: token, id: id)
        let data: Data
        let response: URLResponse
        do { (data, response) = try await session.data(for: req) }
        catch { throw Self.transportError(error) }
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 { throw DroverError.unauthorized }
        if code == 403 { throw DroverError.forbidden }
        guard (200..<300).contains(code) else {
            if let msg = try? JSONDecoder().decode(ErrorEnvelope.self, from: data).message { throw DroverError.server(msg) }
            throw DroverError.http(code)
        }
        let lookup: ApprovalLookup = try Self.decodeResult(data, op: "approvals")
        return lookup.items.first { $0.id == id }
    }

    /// `GET /api/approvals?id=<id>` with the bearer token: one request, as its owner sees it.
    static func approvalLookupRequest(baseURL: URL, token: String, id: String) -> URLRequest {
        var url = baseURL.appending(path: "api/approvals")
        url.append(queryItems: [URLQueryItem(name: "id", value: id)])
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 30
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return req
    }

    private struct ApprovalAnswerBody: Encodable { var id: String; var choice: Int; var via: String }

    /// `POST /api/approvals/answer {id, choice, via}` with the bearer token. Not an op: no `/api/op/` path.
    static func approvalAnswerRequest(baseURL: URL, token: String, id: String, choice: Int, via: String) throws -> URLRequest {
        var req = URLRequest(url: baseURL.appending(path: "api/approvals/answer"))
        req.httpMethod = "POST"
        // A `post` request answers once Drover has tried to send the post, which can take a while.
        req.timeoutInterval = ApprovalFormat.answerTimeout
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.httpBody = try JSONEncoder().encode(ApprovalAnswerBody(id: id, choice: choice, via: via))
        return req
    }

    /// 200 `{ok, result}` is decided; 409 `{ok: false, error, approval}` (answered already, withdrawn, expired) is
    /// closed; 401 and 403 (the widget token) map as for ops; 400 and 404 throw the daemon's own words.
    static func approvalAnswerResult(_ data: Data, status code: Int) throws -> ApprovalAnswerResult {
        if code == 401 { throw DroverError.unauthorized }
        if code == 403 { throw DroverError.forbidden }
        let message = (try? JSONDecoder().decode(ErrorEnvelope.self, from: data))?.message
        if code == 409 { return .closed(message: message ?? "This request is no longer waiting for an answer.") }
        guard (200..<300).contains(code) else {
            if let message { throw DroverError.server(message) }
            throw DroverError.http(code)
        }
        let r: ApprovalAnswerPayload = try decodeResult(data, op: "approvals.answer")
        return .decided(label: r.decision?.label ?? "", delivery: r.delivery ?? ApprovalDelivery(), outcome: r.outcome)
    }

    // MARK: SSE

    func events() -> AsyncThrowingStream<ServerEvent, Error> {
        let base = baseURL, token = token, session = session
        return AsyncThrowingStream { continuation in
            let task = Task {
                guard let t = token(), !t.isEmpty else { continuation.finish(throwing: DroverError.notConfigured); return }
                var req = URLRequest(url: base.appending(path: "api/stream"))
                req.setValue("Bearer \(t)", forHTTPHeaderField: "Authorization")
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                req.timeoutInterval = 3600
                do {
                    let (bytes, response) = try await session.bytes(for: req)
                    let code = (response as? HTTPURLResponse)?.statusCode ?? 0
                    if code == 401 { throw DroverError.unauthorized }
                    if code == 403 { throw DroverError.forbidden }
                    guard (200..<300).contains(code) else { throw DroverError.http(code) }
                    // Split lines by hand: `bytes.lines` skips empty lines, and SSE dispatches on them.
                    var parser = SSEParser()
                    var line = SSELineBuffer()
                    for try await byte in bytes {
                        guard let l = line.feed(byte) else { continue }
                        if let ev = parser.feed(l) { continuation.yield(ev) }
                    }
                    if let ev = parser.flush() { continuation.yield(ev) }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

/// Line-oriented Server-Sent Events parser: `event:`, `data:` (multi-line joined with "\n"), `:` comments,
/// dispatch on a blank line. A new `event:` while data is pending also dispatches, to survive a lost blank line.
struct SSEParser: Sendable {
    private var name: String?
    private var data: [String] = []

    mutating func feed(_ rawLine: String) -> ServerEvent? {
        let line = rawLine.hasSuffix("\r") ? String(rawLine.dropLast()) : rawLine
        if line.isEmpty { return flush() }
        if line.hasPrefix(":") { return nil }
        let (field, value) = Self.split(line)
        switch field {
        case "event":
            let pending = data.isEmpty ? nil : flush()
            name = value
            return pending
        case "data":
            data.append(value)
            return nil
        default:
            return nil
        }
    }

    /// Dispatches the pending event. Per the SSE spec, an event without data is dropped.
    mutating func flush() -> ServerEvent? {
        defer { name = nil; data = [] }
        guard !data.isEmpty else { return nil }
        return ServerEvent(name: name ?? "message", data: data.joined(separator: "\n"))
    }

    private static func split(_ line: String) -> (String, String) {
        guard let i = line.firstIndex(of: ":") else { return (line, "") }
        var v = line[line.index(after: i)...]
        if v.first == " " { v = v.dropFirst() }
        return (String(line[..<i]), String(v))
    }
}

/// Collects bytes into UTF-8 lines, keeping empty lines (LF or CRLF terminated). Caps a line at 1 MB.
struct SSELineBuffer: Sendable {
    private var bytes: [UInt8] = []

    mutating func feed(_ byte: UInt8) -> String? {
        if byte == 0x0A {
            defer { bytes.removeAll(keepingCapacity: true) }
            if bytes.last == 0x0D { bytes.removeLast() }
            return String(decoding: bytes, as: UTF8.self)
        }
        if bytes.count < 1 << 20 { bytes.append(byte) }
        return nil
    }
}
