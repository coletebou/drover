import DroverKit
import Foundation

/// Synthetic data for previews, the harness and `--mock` launches. Names are invented (CONTRACT.md: no company data).
final class MockDroverService: DroverService, @unchecked Sendable {
    private let lock = NSLock()
    private var sent: [String] = []
    private var listeners: [UUID: AsyncStream<ServerEvent>.Continuation] = [:]
    private var managerTurns: [TranscriptTurn] = MockDroverService.managerHistory
    /// Panes whose dialog was answered: they read idle until the mock is made again.
    private var answeredTargets = Set<String>()
    var uploadsSupported = true
    /// Seconds between streamed manager deltas (the harness sets 0).
    var streamStep: Double = 0.25
    /// Seconds a manager transcript read takes (the harness: an answer that lands after a server switch).
    var managerReadDelay: Double = 0
    /// When set, only that host runs a manager: a read of any other (nil: the front daemon) is "session not found".
    var managerOnlyAt: String?
    /// Refuse every message to the manager with this server error (the harness: the manager's host is unreachable).
    var messageError: String?
    /// The host each manager transcript read asked (nil: the front daemon).
    var managerReadHosts: [String?] { lock.withLock { managerReads } }
    private var managerReads: [String?] = []

    static let buildDialog = DialogInfo(question: "Do you want to proceed?", options: [
        DialogOption(n: 1, label: "Yes", selected: true),
        DialogOption(n: 2, label: "Yes, and don't ask again for npm test commands"),
        DialogOption(n: 3, label: "No, and tell Claude what to do differently"),
    ])
    static let buildHash = "5f1d0c9a7e2b4d63"

    static let sessions: [SessionItem] = [
        SessionItem(id: "11111111-demo-build", name: "demo-build", host: "studio", engine: "claude", status: "blocked",
                    cwd: "~/code/demo", tmuxTarget: "work:1", live: true, updatedAt: Date(timeIntervalSinceNow: -90),
                    lane: .waiting, waitKind: .decision, headline: "Bash(npm test) wants to run",
                    screen: .dialog, dialog: buildDialog, hash: buildHash, keys: ["1", "2", "3", "Enter", "Escape"],
                    answerMode: .keys, askLabel: "needs a decision", askText: "Do you want to proceed?",
                    tail: ["Bash(npm test)", "Do you want to proceed?"]),
        SessionItem(id: "22222222-demo-review", name: "demo-review", host: "studio", engine: "codex", status: "idle",
                    cwd: "~/code/demo", tmuxTarget: "work:2", live: true, updatedAt: Date(timeIntervalSinceNow: -300),
                    lane: .waiting, waitKind: .question, headline: "Should the parser accept trailing commas?",
                    answerMode: .reply, askLabel: "asked a question", askText: "Should the parser accept trailing commas?"),
        SessionItem(id: "33333333-demo-docs", name: "demo-docs", host: "studio", engine: "claude", status: "busy",
                    cwd: "~/code/docs", tmuxTarget: "work:3", live: true, updatedAt: Date(timeIntervalSinceNow: -20),
                    lane: .working, waitKind: nil, headline: "Rewriting the setup guide", screen: .busy),
        SessionItem(id: "44444444-demo-lint", name: "demo-lint", host: "devbox", engine: "headless", status: "busy",
                    cwd: "~/src/lint", tmuxTarget: nil, live: true, updatedAt: Date(timeIntervalSinceNow: -40),
                    lane: .working, waitKind: nil, headline: nil),
        SessionItem(id: "manager", name: "manager", host: "devbox", engine: "openclaw", status: "idle",
                    cwd: nil, tmuxTarget: nil, live: true, updatedAt: Date(timeIntervalSinceNow: -900),
                    lane: .idle, waitKind: nil, headline: nil),
        SessionItem(id: "55555555-demo-notes", name: "demo-notes", host: "devbox", engine: "claude", status: "idle",
                    cwd: "~/notes", tmuxTarget: "notes:0", live: true, updatedAt: Date(timeIntervalSinceNow: -3600),
                    lane: .idle, waitKind: nil, headline: nil, screen: .idle,
                    finished: FinishedNote(text: "Notes reorganised into three folders.", at: Date(timeIntervalSinceNow: -3500))),
    ]

    static let snapshot = BoardSnapshot(
        generatedAt: Date(),
        hosts: [HostItem(name: "studio", up: true, waiting: 2, working: 1, idle: 0),
                HostItem(name: "devbox", up: true, waiting: 0, working: 1, idle: 2),
                HostItem(name: "spare", up: false, waiting: 0, working: 0, idle: 0, error: "ssh timed out")],
        sessions: sessions, usedNativeSummary: true,
        manager: ManagerInfo(up: true, host: "devbox", lastNoteAt: Date(timeIntervalSinceNow: -600)), source: .mock)

    var messagesSent: [String] { lock.withLock { sent } }
    /// What `board()` answers (snapshots of the request card use `oneSessionSnapshot`).
    var boardSnapshot = MockDroverService.snapshot

    func board() async throws -> BoardSnapshot { boardSnapshot }

    /// A session's synthetic transcript: a request, a run of tool calls with results, Markdown text, a question.
    static func transcript(t0: Date = Date(timeIntervalSinceNow: -600)) -> [TranscriptTurn] {
        func at(_ s: Double) -> Date { t0.addingTimeInterval(s) }
        return [
            TranscriptTurn(id: "t1", role: .user, text: "Run the tests and fix whatever fails.", ts: at(0), tools: [], meta: false),
            TranscriptTurn(id: "t1m", role: .user, text: "<system-reminder>harness note</system-reminder>", ts: at(1), tools: [], meta: true),
            TranscriptTurn(id: "t2", role: .thinking, text: "", ts: at(5), tools: [], meta: false),
            TranscriptTurn(id: "t3", role: .assistant, text: "", ts: at(8),
                           tools: [ToolCall(id: "tu1", name: "Bash", summary: "npm test", input: #"{"command":"npm test"}"#)], meta: false),
            TranscriptTurn(id: "t4", role: .toolResult, text: "", ts: at(20), tools: [], meta: false,
                           results: [ToolResult(toolUseId: "tu1", isError: true, text: "FAIL parser_tests\n  ✕ accepts trailing commas (4 ms)\n  ✕ keeps order (2 ms)\n\nTests: 2 failed, 48 passed, 50 total\nTime: 1.92 s")]),
            TranscriptTurn(id: "t5", role: .assistant, text: "", ts: at(22),
                           tools: [ToolCall(id: "tu2", name: "Read", summary: "~/code/demo/src/parser.ts", input: nil)], meta: false),
            TranscriptTurn(id: "t6", role: .toolResult, text: "", ts: at(23), tools: [], meta: false,
                           results: [ToolResult(toolUseId: "tu2", isError: false, text: "export function parse(src: string) {\n  const tokens = lex(src)\n  return list(tokens)\n}")]),
            TranscriptTurn(id: "t7", role: .assistant, text: "", ts: at(25),
                           tools: [ToolCall(id: "tu3", name: "Grep", summary: "\"trailing\" in ~/code/demo/src", input: nil)], meta: false),
            TranscriptTurn(id: "t8", role: .toolResult, text: "", ts: at(26), tools: [], meta: false,
                           results: [ToolResult(toolUseId: "tu3", isError: false, text: "src/lexer.ts:41: // trailing commas are not allowed yet")]),
            TranscriptTurn(id: "t9", role: .assistant, text: """
            Both failures come from **trailing commas**. The lexer rejects them on purpose:

            - `parser_tests` expects `[1, 2,]` to parse
            - the lexer stops at the `,` before `]`

            ```ts
            // src/lexer.ts
            if (next === ']') throw new Error('trailing comma')
            ```

            See [the grammar notes](https://example.com/grammar) for why.
            """, ts: at(40), tools: [], meta: false),
            TranscriptTurn(id: "t10", role: .assistant, text: "   \n", ts: at(41), tools: [], meta: false),
            TranscriptTurn(id: "t11", role: .assistant, text: "Should the parser accept trailing commas?", ts: at(60), tools: [], meta: false),
        ]
    }

    static let managerHistory: [TranscriptTurn] = [
        TranscriptTurn(id: "m1", role: .user, text: "Who is waiting on me?", ts: Date(timeIntervalSinceNow: -700), tools: [], meta: false, thread: "main"),
        TranscriptTurn(id: "m2", role: .assistant, text: "Two sessions wait on you:\n\n1. **demo-build** wants to run `npm test`.\n2. **demo-review** asks whether the parser should accept trailing commas.", ts: Date(timeIntervalSinceNow: -690), tools: [], meta: false, inReplyTo: "m1", thread: "main"),
    ]

    func transcript(of session: SessionItem, since: Int?, limit: Int?) async throws -> TranscriptPage {
        if session.isManager { return try await managerTranscript(thread: "main", host: session.host) }
        if since != nil { return TranscriptPage(turns: [], offset: since) }
        return TranscriptPage(turns: Self.transcript(), offset: 4096)
    }

    func capture(target: String, host: String, lines: Int) async throws -> ScreenCapture {
        if lock.withLock({ answeredTargets.contains(target) }) {
            return ScreenCapture(target: target, text: "● Bash(npm test)\n  ⎿  2 passed\n\n> \n? for shortcuts", state: .idle,
                                 reason: "claude prompt footer visible")
        }
        if target == "work:1" {
            return ScreenCapture(target: target, text: """
            ● Bash(npm test)
              ⎿  Running…

            ╭──────────────────────────────────────────────────────────────╮
            │ Bash command                                                 │
            │                                                              │
            │   npm test                                                   │
            │   Run the test suite                                         │
            │                                                              │
            │ Do you want to proceed?                                      │
            │ ❯ 1. Yes                                                     │
            │   2. Yes, and don't ask again for npm test commands          │
            │   3. No, and tell Claude what to do differently (esc)        │
            ╰──────────────────────────────────────────────────────────────╯
            """, state: .dialog, reason: "a selector or permission prompt is on screen")
        }
        let long = (1...60).map { "  \($0)  " + String(repeating: "wide output column ", count: 8) }.joined(separator: "\n")
        return ScreenCapture(target: target, text: "● Updating the setup guide\n\(long)\n\n✻ Writing… (esc to interrupt)", state: .busy,
                             reason: "agent is working (esc to interrupt visible)")
    }

    func sendMessage(to session: SessionItem, text: String) async throws -> MessageResult {
        if session.isManager { return try await messageManager(text: text, thread: "main", host: session.host) }
        lock.withLock { sent.append("message \(session.id): \(text)") }
        return MessageResult(queuedBehindTurn: session.lane == .working, reply: nil)
    }

    /// One composer: a session that waits on a request refuses a send unless forced (CONTRACT "One session").
    func sendMessage(to session: SessionItem, text: String, force: Bool) async throws -> MessageResult {
        if session.isManager { return try await messageManager(text: text, thread: "main", host: session.host) }
        lock.withLock { sent.append("message \(session.messageId)\(force ? " force" : ""): \(text)") }
        if !force, let request = session.activity?.request, request.isCard {
            return MessageResult(queuedBehindTurn: false, reply: nil,
                                 delivery: MessageDelivery(ok: false, refused: "request", reason: "\(session.name) is waiting on a request: answer it first", request: request))
        }
        let via = text.hasPrefix("/") || session.windowOnly ? "typed" : "inbox"
        let busy = session.isWorking && via == "inbox"
        return MessageResult(queuedBehindTurn: busy, reply: nil,
                             delivery: MessageDelivery(ok: true, via: via, queuedBehindTurn: busy))
    }

    func answerRequest(_ answer: RequestAnswer) async throws -> AnswerResult {
        let what = answer.decision ?? answer.answers.map { a in a.keys.sorted().map { k in "\(k)=\(a[k]!)" }.joined(separator: ",") } ?? "-"
        lock.withLock { sent.append("request \(answer.id ?? "-") \(answer.request) \(what)\(answer.message.map { " (\($0))" } ?? "")") }
        if answer.request == Self.goneRequestId {
            return AnswerResult(ok: false, refused: true, reason: "that request was already answered in the pane", hash: nil)
        }
        return AnswerResult(ok: true, refused: false, reason: nil, hash: nil, via: "hook")
    }

    func interrupt(_ session: SessionItem) async throws -> String {
        lock.withLock { sent.append("interrupt \(session.messageId)") }
        return "keys"
    }

    // MARK: one session (requests the daemon holds, live activity)

    /// A request id the mock says was already answered in the pane.
    static let goneRequestId = "rq_demo_gone"
    static let approvalRequest = SessionRequest(
        id: "rq_demo_0001", kind: .approval, tool: "Bash", title: "Bash command", summary: "rm -rf dist && npm run build",
        detail: "rm -rf dist && npm run build\n# clean the demo build output, then build it again",
        choices: [.init(id: "allow", label: "Allow"), .init(id: "deny", label: "Deny")],
        askedAt: DroverTimestamp(Date(timeIntervalSinceNow: -45)), via: "hook", answer: "hook", hash: "rq_demo_0001", keys: ["1", "2", "Enter", "Escape"],
        dialog: DroverKit.DialogInfo(question: "Bash command: rm -rf dist && npm run build", options: [.init(n: 1, label: "Allow"), .init(n: 2, label: "Deny")]))
    static let questionRequest = SessionRequest(
        id: "rq_demo_0002", kind: .question, tool: "AskUserQuestion", title: "Question", summary: "Which color should the demo badge be?",
        questions: [.init(question: "Which color should the demo badge be?", header: "Color", multiSelect: false,
                          options: [.init(label: "Amber", description: "Matches the attention colour"),
                                    .init(label: "Steel", description: "Matches the working colour")])],
        askedAt: DroverTimestamp(Date(timeIntervalSinceNow: -30)), via: "hook", answer: "hook", hash: "rq_demo_0002")
    /// A Claude session waiting on a tool approval its hook holds.
    static let requestSession = SessionItem(
        id: "66666666-demo-clean", name: "demo-clean", host: "studio", engine: "claude", status: "waiting", cwd: "~/code/demo",
        tmuxTarget: "work:6", live: true, updatedAt: Date(timeIntervalSinceNow: -45), lane: .waiting, waitKind: .decision,
        headline: "asks to run Bash: rm -rf dist && npm run build",
        dialog: DialogInfo(question: "Bash command: rm -rf dist && npm run build", options: [DialogOption(n: 1, label: "Allow"), DialogOption(n: 2, label: "Deny")]),
        hash: "rq_demo_0001", keys: ["1", "2", "Enter", "Escape"], answerMode: .keys,
        reported: true, activity: SessionActivity(state: .needsYou, since: DroverTimestamp(Date(timeIntervalSinceNow: -45)), source: .hook,
                                  request: approvalRequest, hooks: true))
    /// A Claude session asking a question (AskUserQuestion) through its hook.
    static let questionSession = SessionItem(
        id: "77777777-demo-badge", name: "demo-badge", host: "devbox", engine: "claude", status: "waiting", cwd: "~/code/badge",
        tmuxTarget: "badge:0", live: true, updatedAt: Date(timeIntervalSinceNow: -30), lane: .waiting, waitKind: .question,
        headline: "asks: Which color should the demo badge be?",
        dialog: DialogInfo(question: "Which color should the demo badge be?", options: [DialogOption(n: 1, label: "Amber"), DialogOption(n: 2, label: "Steel")]),
        hash: "rq_demo_0002", keys: ["1", "2", "Escape"], answerMode: .keys,
        reported: true, activity: SessionActivity(state: .needsYou, since: DroverTimestamp(Date(timeIntervalSinceNow: -30)), source: .hook,
                                  request: questionRequest, hooks: true))
    /// A Claude session in a turn, with a tool in flight.
    static let workingSession = SessionItem(
        id: "88888888-demo-tests", name: "demo-tests", host: "studio", engine: "claude", status: "busy", cwd: "~/code/demo",
        tmuxTarget: "work:8", live: true, updatedAt: Date(timeIntervalSinceNow: -72), lane: .working, waitKind: nil,
        headline: "Running the demo tests", screen: .busy,
        activity: SessionActivity(state: .working, since: DroverTimestamp(Date(timeIntervalSinceNow: -72)), source: .hook,
                                  turn: .init(startedAt: DroverTimestamp(Date(timeIntervalSinceNow: -72))),
                                  tool: .init(name: "Bash", summary: "npm test"), hooks: true))
    /// The mock board plus the one-session rows (previews and snapshots of the request card).
    static let oneSessionSnapshot = BoardSnapshot(
        generatedAt: Date(), hosts: snapshot.hosts,
        sessions: [requestSession, questionSession] + sessions + [workingSession], usedNativeSummary: true,
        manager: snapshot.manager, source: .mock)

    func sendToPane(target: String, host: String, text: String, enter: Bool, force: Bool) async throws -> PaneSendResult {
        lock.withLock { sent.append("pane \(target): \(text)") }
        return PaneSendResult(refused: !force && target == "work:1", reason: "a selector or permission prompt is on screen")
    }

    func sendKeys(target: String, host: String, keys: [PaneKey]) async throws {
        lock.withLock { sent.append("keys \(target): \(keys.map(\.rawValue).joined(separator: " "))") }
    }

    /// The dialog a refusal brings when the screen moved on (`expect: "moved"`): the next question.
    static let nextQuestion = DialogInfo(question: "Which fixtures?", options: [DialogOption(n: 1, label: "All", selected: true), DialogOption(n: 2, label: "New ones")])

    func answer(id: String, host: String, target: String?, key: String, expect: String?, allowTmuxFallback: Bool) async throws -> AnswerResult {
        lock.withLock { sent.append("answer \(id) \(key) expect \(expect ?? "-")" + (allowTmuxFallback ? "" : " no-tmux")) }
        if expect == "moved" {
            return AnswerResult(ok: false, refused: true, reason: "the screen changed since you read it; read it again",
                                hash: "next-hash", dialog: Self.nextQuestion)
        }
        if let expect, expect != Self.buildHash {
            return AnswerResult(ok: false, refused: true, reason: "the screen changed since you read it; read it again", hash: Self.buildHash)
        }
        if let target { lock.withLock { _ = answeredTargets.insert(target) } }
        return AnswerResult(ok: true, refused: false, reason: nil, hash: Self.buildHash)
    }

    /// A Grok bot's approval request, as a board strip carries it (not on the mock board: its counts stay as they are).
    static let approval = ApprovalInfo(
        id: "ap_00000000demo", bot: "grok:demo-alpha", kind: "purchase",
        question: "Buy the demo plan, 1 month, $9.99 on the demo store?",
        options: [ApprovalOption(n: 1, label: "Buy it"), ApprovalOption(n: 2, label: "Not now")],
        details: "You asked for it this morning. Paid with the card on file.",
        createdAt: Date(timeIntervalSinceNow: -120), expiresAt: Date(timeIntervalSinceNow: 5 * 3600))
    static let approvalSession = SessionItem(
        id: "grok:demo-alpha", name: "Demo-alpha", host: "local", engine: "grok", status: "waiting", cwd: nil, tmuxTarget: nil,
        live: true, updatedAt: Date(timeIntervalSinceNow: -120), lane: .waiting, waitKind: .decision,
        headline: approval.question, answerMode: .approval, askLabel: "asks for your approval", askText: approval.question,
        approval: approval, moreApprovals: 1)

    /// The mock request in full, as `GET /api/approvals?id=` gives it; other ids are not kept here.
    func approval(id: String) async throws -> ApprovalInfo? {
        lock.withLock { sent.append("review \(id)") }
        guard id == Self.approval.id else { return nil }
        var full = Self.approval
        full.details = (full.details ?? "") + " The plan includes the demo add-ons; it can be cancelled from the demo account page."
        full.complete = true
        full.status = "pending"
        return full
    }

    /// The mock request is decided with the option pressed; any other id was answered elsewhere (409).
    func answerApproval(id: String, choice: Int) async throws -> ApprovalAnswerResult {
        lock.withLock { sent.append("approve \(id) \(choice)") }
        guard id == Self.approval.id, let option = Self.approval.options.first(where: { $0.n == choice }) else {
            return .closed(message: "approval \(id) was answered already: Not now (web)")
        }
        return .decided(label: option.label, delivered: true, queued: false, error: nil)
    }

    func managerTranscript(thread: String, host: String?) async throws -> TranscriptPage {
        lock.withLock { managerReads.append(host) }
        if managerReadDelay > 0 { try? await Task.sleep(for: .seconds(managerReadDelay)) }
        if let only = managerOnlyAt, host != only { throw DroverError.server("session not found") }
        let turns = lock.withLock { managerTurns.filter { ($0.thread ?? "main") == thread } }
        return TranscriptPage(turns: turns, offset: turns.count, incremental: false)
    }

    /// Answers like a streaming daemon: `pending` at once, then `manager` start / delta / done and the final `turn`.
    func messageManager(text: String, thread: String, host: String?) async throws -> MessageResult {
        if let e = messageError { throw DroverError.server(e) }
        let event = "e-\(UUID().uuidString.prefix(8))", turnId = "r-\(UUID().uuidString.prefix(8))"
        let user = TranscriptTurn(id: event, role: .user, text: text, ts: Date(), tools: [], meta: false, thread: thread)
        lock.withLock {
            sent.append("manager[\(thread)]: \(text)")
            managerTurns.append(user)
        }
        let reply = "Here is what I see on the demo fleet:\n\n- **demo-build** waits on a permission prompt\n- **demo-docs** is rewriting the setup guide\n\nNothing else needs you."
        let step = streamStep
        Task {
            self.emit(.turn(TurnEvent(sessionId: "manager", host: host, thread: thread, turn: user)))
            self.emit(.manager(ManagerStreamEvent(host: host, thread: thread, turnId: turnId, inReplyTo: event, phase: .start)))
            var sofar = ""
            for word in reply.split(separator: " ", omittingEmptySubsequences: false) {
                if step > 0 { try? await Task.sleep(for: .seconds(step / 4)) }
                let delta = (sofar.isEmpty ? "" : " ") + word
                sofar += delta
                self.emit(.manager(ManagerStreamEvent(host: host, thread: thread, turnId: turnId, inReplyTo: event, phase: .delta, delta: delta, text: sofar)))
            }
            self.emit(.manager(ManagerStreamEvent(host: host, thread: thread, turnId: turnId, inReplyTo: event, phase: .done, text: reply)))
            let final = TranscriptTurn(id: turnId, role: .assistant, text: reply, ts: Date(), tools: [], meta: false, inReplyTo: event, thread: thread)
            self.lock.withLock { self.managerTurns.append(final) }
            self.emit(.turn(TurnEvent(sessionId: "manager", host: host, thread: thread, turn: final)))
        }
        return MessageResult(queuedBehindTurn: false, reply: nil, pending: true, event: event, turnId: turnId, thread: thread)
    }

    func managerThreads(host: String?) async throws -> [ManagerThread] {
        [ManagerThread(thread: "main", turns: 4, lastAt: Date(timeIntervalSinceNow: -690), lastText: "Two sessions wait on you"),
         ManagerThread(thread: "release", turns: 2, lastAt: Date(timeIntervalSinceNow: -86_400), lastText: "The release branch is green")]
    }

    func sweep(host: String?) async throws -> String {
        lock.withLock { sent.append("sweep") }
        return "Sweep requested"
    }

    func setFocus(id: String, host: String, name: String?) async {
        lock.withLock { sent.append("focus \(host)|\(id)") }
    }

    func supportsUploads() async -> Bool { uploadsSupported }

    func upload(for session: SessionItem, fileName: String, mime: String, data: Data) async throws -> String {
        "/tmp/drover-uploads/\(session.id)/\(fileName)"
    }

    /// Push an event to every stream (the harness plays the daemon).
    func emit(_ e: ServerEvent) {
        let all = lock.withLock { Array(listeners.values) }
        for c in all { c.yield(e) }
    }

    /// How many times a stream was opened (a wake or network change opens a new one).
    var streamsOpened: Int { lock.withLock { opened } }
    private var opened = 0

    func events(onState: @escaping @Sendable (ConnectionState) -> Void) -> AsyncStream<ServerEvent> {
        lock.withLock { opened += 1 }
        onState(.live)
        let id = UUID()
        return AsyncStream { c in
            self.lock.withLock { self.listeners[id] = c }
            c.onTermination = { _ in self.lock.withLock { _ = self.listeners.removeValue(forKey: id) } }
        }
    }

    func notifications(since cursor: String?, wait: Int) async throws -> NotificationPage {
        if cursor != nil { try await Task.sleep(for: .seconds(max(wait, 1))); return NotificationPage(cursor: cursor, items: []) }
        return NotificationPage(cursor: "c1", items: [
            NotifyItem(id: "n1", at: Date(timeIntervalSinceNow: -60), category: .needsYou, kind: "decision",
                       title: "demo-build needs a decision", body: "Allow running the test suite?",
                       sessionId: "11111111-demo-build", host: "studio", tmuxTarget: "work:1",
                       dialog: Self.buildDialog, hash: Self.buildHash, keys: ["1", "2", "3", "Enter", "Escape"], answerMode: .keys),
        ])
    }

    func ping() async throws -> String { "studio" }

    // MARK: prompts (DroverKit's synthetic fixtures, filtered here the way the daemon filters)

    private var promptQueries: [PromptsQuery] = []
    /// Every prompts.list query this mock answered (the harness checks search, scope and paging).
    var promptsAsked: [PromptsQuery] { lock.withLock { promptQueries } }
    /// Seconds a prompts.list read takes (the harness: an older answer landing after a newer one).
    var promptsDelay: Double = 0
    /// Answer prompts.* as a daemon from before the spool does ("unknown op").
    var promptsUnknown = false
    private var syncs = 0
    /// How many prompts.sync calls this mock answered.
    var promptSyncs: Int { lock.withLock { syncs } }

    static let promptFixture: PromptsList = {
        guard let data = Fixtures.data("prompts.list.json"),
              let list = try? JSONDecoder().decode(OpEnvelope<PromptsList>.self, from: data).result else { return PromptsList(prompts: []) }
        return list
    }()

    /// Marks applied by this mock's markPrompts, id -> mine (nil entries are never stored; a clear removes the id).
    private var marks: [String: Bool] = [:]
    /// Who marked each id, for the actor the harness can check.
    private var markActors: [String: String] = [:]

    func prompts(_ query: PromptsQuery) async throws -> PromptsList {
        lock.withLock { promptQueries.append(query) }
        if promptsUnknown { throw DroverError.server("unknown op prompts.list") }
        if promptsDelay > 0 { try? await Task.sleep(for: .seconds(promptsDelay)) }
        let words = (query.q ?? "").lowercased().split(separator: " ").map(String.init)
        let marked = lock.withLock { marks }
        let markedBy = lock.withLock { markActors }
        let withMarks = Self.promptFixture.prompts.map { p -> PromptRecord in
            guard let m = marked[p.id] else { return p }
            var r = p; r.mine = m; r.marked = true; r.actor = markedBy[p.id]; return r
        }
        var all = withMarks.filter { p in
            Self.matches(p, scope: query.scope)
                && (query.host.map { $0 == p.host } ?? true)
                && words.allSatisfy { p.text.lowercased().contains($0) }
        }
        if let before = query.before, let i = all.firstIndex(where: { $0.id == before }) { all = Array(all[(i + 1)...]) }
        let limit = query.limit ?? PromptsQuery.pageSize
        return PromptsList(ms: 1, prompts: Array(all.prefix(limit)), more: all.count > limit, perHost: Self.promptFixture.perHost,
                           coverage: Self.promptFixture.coverage)
    }

    /// The daemon's `who` filter: mine is `record.mine` (via default, or a mark); the others are via groups.
    private static func matches(_ p: PromptRecord, scope: PromptsQuery.Scope) -> Bool {
        let isMine = p.mine ?? p.via.map { PromptVia.mine.contains($0) } ?? false
        switch scope {
        case .mine: return isMine
        case .notMine: return !isMine
        case .manager: return p.via == .manager
        case .agents: return p.via == .peer || p.via == .agent
        case .programs: return p.via == .headless || p.via == .sdk
        case .all: return true
        }
    }

    func promptsStatus() async throws -> PromptsStatus {
        guard let data = Fixtures.data("prompts.status.json"), let s = try? JSONDecoder().decode(OpEnvelope<PromptsStatus>.self, from: data).result
        else { throw DroverError.decoding("prompts.status fixture") }
        return s
    }

    func syncPrompts() async throws -> PromptsSyncResult {
        lock.withLock { syncs += 1 }
        guard let data = Fixtures.data("prompts.sync.json"), let r = try? JSONDecoder().decode(OpEnvelope<PromptsSyncResult>.self, from: data).result
        else { throw DroverError.decoding("prompts.sync fixture") }
        return r
    }

    private var markCalls: [(ids: [String], mine: Bool?)] = []
    /// Every prompts.mark call this mock answered (ids, mine).
    var marksAsked: [(ids: [String], mine: Bool?)] { lock.withLock { markCalls } }

    func markPrompts(ids: [String], mine: Bool?) async throws -> PromptsMarkResult {
        lock.withLock {
            markCalls.append((ids, mine))
            for id in ids {
                if let mine { marks[id] = mine; markActors[id] = "owner" }
                else { marks.removeValue(forKey: id); markActors.removeValue(forKey: id) }
            }
        }
        return PromptsMarkResult(ok: true, ids: ids, mine: mine, event: "ev-mark-\(ids.joined(separator: "-"))")
    }
}
