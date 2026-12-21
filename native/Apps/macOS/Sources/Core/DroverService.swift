import DroverKit
import Foundation

/// Everything the macOS app asks of Drover. Views and AppModel depend on this protocol only.
/// `LiveDroverService` talks to the daemon; `MockDroverService` serves synthetic data for previews and the harness.
/// When DroverKit merges, only LiveDroverService changes (it becomes an adapter over DroverClient/EventStream).
protocol DroverService: Sendable {
    /// Board data: hosts plus every live session, already sorted into lanes (`native.board`, or the fleet fallback).
    func board() async throws -> BoardSnapshot
    /// Transcript turns. Pass the previous page's `offset` as `since` for incremental reads; `limit` turns at most
    /// (nil: the service's default page).
    func transcript(of session: SessionItem, since: Int?, limit: Int?) async throws -> TranscriptPage
    /// Last `lines` lines of a tmux pane, with the server's screen classification.
    func capture(target: String, host: String, lines: Int) async throws -> ScreenCapture
    /// Deliver a message into the session (inbox socket / Codex thread), as if typed.
    func sendMessage(to session: SessionItem, text: String) async throws -> MessageResult
    /// One send for every agent (`agents.send`): its inbox when it has one, else its terminal; a slash command is typed
    /// into the terminal. A dialog on its screen refuses (`isBlockedRefusal`, with what it asks); `queue` delivers
    /// through the inbox anyway, `force` types anyway. `via` (`inbox` | `pane`) is only for the "anyway" resends. On a
    /// daemon without `agents.*` it sends the old way (`legacySend`).
    func sendToAgent(_ session: SessionItem, text: String, queue: Bool, force: Bool, via: String?) async throws -> AgentSendResult
    /// `agents.seen`: the owner opened this agent (a finished turn stops showing as done). Best effort, errors ignored.
    func markSeen(_ session: SessionItem) async
    /// Paste text into the session's pane. `force` overrides the dialog guard.
    func sendToPane(target: String, host: String, text: String, enter: Bool, force: Bool) async throws -> PaneSendResult
    /// Press raw keys in a pane (`tmux.keys`; no dialog guard, so not for answering dialogs).
    func sendKeys(target: String, host: String, keys: [PaneKey]) async throws
    /// Press one key on the dialog a session shows, only if the screen still hashes to `expect`
    /// (`sessions.answer`, falling back to `tmux.answer` on the window `target` for daemons that predate it, unless
    /// `allowTmuxFallback` is false: a dialog the session reports itself is not on any pane).
    func answer(id: String, host: String, target: String?, key: String, expect: String?, allowTmuxFallback: Bool) async throws -> AnswerResult
    /// Answer a request a session's hook holds by its id (`agents.answer { id, request, decision | answers, message? }`,
    /// `sessions.answer` on a daemon from before it): no key is pressed, the dialog closes by itself. A refusal
    /// (answered in the pane, gone, held by the owner's delegate) is a result with its reason.
    func answerRequest(id: String, host: String, request: AgentRequest, choice: RequestChoice) async throws -> AnswerResult
    /// Answer a Grok bot's approval request with option `choice` (its `n`): `POST /api/approvals/answer {id, choice,
    /// via: "mac"}`. Not an op. A request no longer pending (409) is a result, not an error.
    func answerApproval(id: String, choice: Int) async throws -> ApprovalAnswerResult
    /// The whole request (`GET /api/approvals?id=`): its words unshortened, its status and answer. nil when this daemon
    /// keeps no such request. What a card whose words may be shortened answers from.
    func approval(id: String) async throws -> ApprovalInfo?
    /// Ask the daemon to follow (or stop following) a Claude transcript, so `turn` events carry its new turns.
    func follow(id: String, host: String, on: Bool) async
    /// The manager conversation `thread` (`sessions.transcript {id: "manager", thread}`).
    func managerTranscript(thread: String, host: String?) async throws -> TranscriptPage
    /// Message the manager. Returns at once (`wait: false`) on daemons that stream; older ones answer inline.
    func messageManager(text: String, thread: String, host: String?) async throws -> MessageResult
    /// The manager's conversations, newest first (`openclaw.threads`). Throws `unsupported` on older daemons.
    func managerThreads(host: String?) async throws -> [ManagerThread]
    /// `openclaw.sweep` on the manager's host: the manager looks at the fleet now. Returns "Sweep requested": the words
    /// of the request only. The manager's own `sweep` events say when it accepted or failed (`ServerEvent.sweep`).
    func sweep(host: String?) async throws -> String
    /// `focus.set`: tell the other surfaces which session the owner opened here (CONTRACT: source `mac`). Best effort: a
    /// daemon without the op, or any failure, is silent.
    func setFocus(id: String, host: String, name: String?) async
    /// True when the daemon exposes `uploads.put` (checked via GET /api/ops, cached).
    func supportsUploads() async -> Bool
    /// Store a file in the session's upload inbox on its host; returns the absolute path on that host.
    func upload(for session: SessionItem, fileName: String, mime: String, data: Data) async throws -> String
    /// Live events. The stream reconnects with backoff on its own and reports state via `onState`.
    /// It finishes only when the consuming task is cancelled.
    func events(onState: @escaping @Sendable (ConnectionState) -> Void) -> AsyncStream<ServerEvent>
    /// `native.notifications` long poll (CONTRACT.md): items newer than `since` (opaque cursor), oldest first,
    /// held open up to `wait` seconds (max 25). Muted alerts are already removed by the daemon.
    /// Throws `DroverError.unsupported` when the daemon predates the op (fall back to SSE `.alerts`).
    func notifications(since cursor: String?, wait: Int) async throws -> NotificationPage
    /// Cheap authenticated call for Settings > Test connection. Returns the daemon's host name.
    func ping() async throws -> String
    /// `prompts.list` (DroverKit models): every prompt typed into Claude Code or Codex, fleet-wide, newest first.
    func prompts(_ query: PromptsQuery) async throws -> PromptsList
    /// `prompts.status` on the daemon's own machine: the spool and its sinks.
    func promptsStatus() async throws -> PromptsStatus
    /// `prompts.sync` (a write): scan now, then push every sink.
    func syncPrompts() async throws -> PromptsSyncResult
    /// `prompts.mark` (a write): mark prompts mine or not, fleet-wide; `mine: nil` clears the mark.
    func markPrompts(ids: [String], mine: Bool?) async throws -> PromptsMarkResult
}

/// Defaults for services that have no manager or dialogs (test doubles).
extension DroverService {
    func transcript(of session: SessionItem, since: Int?) async throws -> TranscriptPage {
        try await transcript(of: session, since: since, limit: nil)
    }
    func answer(id: String, host: String, target: String?, key: String, expect: String?, allowTmuxFallback: Bool) async throws -> AnswerResult {
        throw DroverError.unsupported("Answering dialogs")
    }
    /// A dialog drawn in a pane: the `tmux.answer` fallback is allowed.
    func answer(id: String, host: String, target: String?, key: String, expect: String?) async throws -> AnswerResult {
        try await answer(id: id, host: host, target: target, key: key, expect: expect, allowTmuxFallback: true)
    }
    func answerApproval(id: String, choice: Int) async throws -> ApprovalAnswerResult {
        throw DroverError.unsupported("Answering approval requests")
    }
    func answerRequest(id: String, host: String, request: AgentRequest, choice: RequestChoice) async throws -> AnswerResult {
        throw DroverError.unsupported("Answering requests")
    }
    func approval(id: String) async throws -> ApprovalInfo? { throw DroverError.unsupported("Approval requests") }
    func follow(id: String, host: String, on: Bool) async {}
    func managerTranscript(thread: String, host: String?) async throws -> TranscriptPage { TranscriptPage(turns: [], offset: nil, incremental: false) }
    func messageManager(text: String, thread: String, host: String?) async throws -> MessageResult {
        throw DroverError.unsupported("The manager")
    }
    func managerThreads(host: String?) async throws -> [ManagerThread] { throw DroverError.unsupported("openclaw.threads") }
    func sweep(host: String?) async throws -> String { throw DroverError.unsupported("openclaw.sweep") }
    func setFocus(id: String, host: String, name: String?) async {}
    func sendToAgent(_ session: SessionItem, text: String, queue: Bool, force: Bool, via: String?) async throws -> AgentSendResult {
        try await legacySend(to: session, text: text, force: force, via: via)
    }
    func markSeen(_ session: SessionItem) async {}

    /// How a send went before `agents.send` (a daemon that predates it): an agent seen only as a window, or a send asked
    /// for its terminal, is typed into its pane; anything else goes to the session's inbox (`sessions.message`).
    func legacySend(to s: SessionItem, text: String, force: Bool, via: String?) async throws -> AgentSendResult {
        if let pane = s.tmuxTarget, !s.isManager, s.windowOnly || via == "pane" || force {
            let r = try await sendToPane(target: pane, host: s.host, text: text, enter: true, force: force)
            return AgentSend.fromPane(refused: r.refused, reason: r.reason)
        }
        if s.windowOnly { throw DroverError.server("This agent has no session inbox and no tmux pane.") }
        let r = try await sendMessage(to: s, text: text)
        var out = AgentSend.fromMessage(queuedBehindTurn: r.queuedBehindTurn, warning: r.warning)
        out.note = r.reply
        return out
    }
    func prompts(_ query: PromptsQuery) async throws -> PromptsList { throw DroverError.unsupported("prompts.list") }
    func promptsStatus() async throws -> PromptsStatus { throw DroverError.unsupported("prompts.status") }
    func syncPrompts() async throws -> PromptsSyncResult { throw DroverError.unsupported("prompts.sync") }
    func markPrompts(ids: [String], mine: Bool?) async throws -> PromptsMarkResult { throw DroverError.unsupported("prompts.mark") }
}

enum DroverError: LocalizedError, Equatable {
    case notConfigured
    case unauthorized
    case http(Int, String?)
    case server(String)
    case decoding(String)
    case unsupported(String)

    var errorDescription: String? {
        switch self {
        case .notConfigured: "Set the server URL and token in Settings."
        case .unauthorized: "The daemon rejected the token."
        case .http(let code, let msg): "HTTP \(code)" + (msg.map { ": \($0)" } ?? "")
        case .server(let msg): msg
        case .decoding(let msg): "Unexpected response: \(msg)"
        case .unsupported(let what): "\(what) is not available on this daemon."
        }
    }

    /// The daemon predates an op ("unknown op native.board").
    var isUnknownOp: Bool {
        if case .server(let m) = self { return m.localizedCaseInsensitiveContains("unknown op") }
        return false
    }
}
