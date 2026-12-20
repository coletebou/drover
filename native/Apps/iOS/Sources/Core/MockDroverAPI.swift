import DroverKit
import Foundation

/// The one-session calls a mock received (the logic tests read them).
final class MockCallLog: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String] = []
    func add(_ s: String) { lock.withLock { items.append(s) } }
    var calls: [String] { lock.withLock { items } }
}

/// Synthetic data for previews and tests. Invented names only (CONTRACT.md: no company data).
struct MockDroverAPI: DroverAPI {
    var delay: Duration = .milliseconds(150)
    /// What `summary()` answers; a test that needs another board sets it.
    var summaryResult: NativeSummary = Self.summaryFixture
    /// What `sessions(host:)` answers (filtered by host).
    var sessionsResult: [SessionInfo] = Self.sessionsFixture
    let log = MockCallLog()

    // MARK: one session (requests the daemon holds, live activity)

    static let approvalRequestFixture = SessionRequest(
        id: "rq_demo_0001", kind: .approval, tool: "Bash", title: "Bash command", summary: "rm -rf dist && npm run build",
        detail: "rm -rf dist && npm run build\n# clean the demo build output, then build it again",
        choices: [.init(id: "allow", label: "Allow"), .init(id: "deny", label: "Deny")],
        askedAt: DroverTimestamp(now.addingTimeInterval(-45)), via: "hook", answer: "hook", hash: "rq_demo_0001", keys: ["1", "2", "Enter", "Escape"])
    static let questionRequestFixture = SessionRequest(
        id: "rq_demo_0002", kind: .question, tool: "AskUserQuestion", title: "Question", summary: "Which color should the demo badge be?",
        questions: [.init(question: "Which color should the demo badge be?", header: "Color", multiSelect: false,
                          options: [.init(label: "Amber", description: "Matches the attention colour"),
                                    .init(label: "Steel", description: "Matches the working colour")])],
        askedAt: DroverTimestamp(now.addingTimeInterval(-30)), via: "hook", answer: "hook", hash: "rq_demo_0002")
    /// A session waiting on an approval its hook holds, one asking a question, and one in a turn.
    static let oneSessionFixtures: [SessionInfo] = [
        .init(id: "11111111-aaaa-4bbb-8ccc-000000000011", engine: .claude, name: "demo-clean", status: "waiting",
              cwd: "~/code/demo", tmux: "demo:@11.%11", live: true, host: "local",
              activity: SessionActivity(state: .needsYou, since: DroverTimestamp(now.addingTimeInterval(-45)), source: .hook,
                                        request: approvalRequestFixture, hooks: true)),
        .init(id: "11111111-aaaa-4bbb-8ccc-000000000012", engine: .claude, name: "demo-badge", status: "waiting",
              cwd: "~/code/badge", tmux: "demo:@12.%12", live: true, host: "demo-box",
              activity: SessionActivity(state: .needsYou, since: DroverTimestamp(now.addingTimeInterval(-30)), source: .hook,
                                        request: questionRequestFixture, hooks: true)),
        .init(id: "11111111-aaaa-4bbb-8ccc-000000000013", engine: .claude, name: "demo-tests", status: "busy",
              cwd: "~/code/demo", tmux: "demo:@13.%13", live: true, host: "local",
              activity: SessionActivity(state: .working, since: DroverTimestamp(now.addingTimeInterval(-72)), source: .hook,
                                        turn: .init(startedAt: DroverTimestamp(now.addingTimeInterval(-72))),
                                        tool: .init(name: "Bash", summary: "npm test"), hooks: true)),
    ]

    /// One composer: a session that waits on a request refuses a send unless forced.
    func message(_ ref: SessionRef, text: String, force: Bool) async throws -> MessageResult {
        log.add("message \(ref.id)\(force ? " force" : ""): \(text)")
        if ref.id == SessionRef.manager.id { return try await message(ref, text: text) }
        let s = sessionsResult.first { $0.id == ref.id }
        if !force, let request = s?.activity?.request, request.isCard {
            return MessageResult(ok: false, outcome: MessageDelivery(ok: false, refused: "request", reason: "\(s?.title ?? ref.id) is waiting on a request: answer it first", request: request))
        }
        let via = text.hasPrefix("/") ? "typed" : "inbox"
        let busy = s?.isWorking == true && via == "inbox"
        return MessageResult(ok: true, queuedBehindTurn: busy, outcome: MessageDelivery(ok: true, via: via, queuedBehindTurn: busy))
    }

    func answerRequest(_ answer: RequestAnswer) async throws -> SessionAnswerResult {
        log.add("request \(answer.id ?? "-") \(answer.request) \(answer.decision ?? answer.answers.map { a in a.keys.sorted().map { "\($0)" }.joined(separator: ",") } ?? "-")")
        if answer.request == "rq_demo_gone" { return SessionAnswerResult(ok: false, refused: true, reason: "that request was already answered in the pane") }
        return SessionAnswerResult(ok: true, via: "hook")
    }

    func interrupt(_ ref: SessionRef, tmux: String?) async throws -> String {
        log.add("interrupt \(ref.id)")
        return "keys"
    }

    /// Launch time: fixture times are relative to it, so ages read like a live fleet ("4 min. ago").
    static let now = Date()

    /// A Grok bot's approval request, answered by its id (CONTRACT.md "Grok bot approvals").
    static let approvalFixture = ApprovalRequest(
        id: "ap_00000000demo", bot: "grok:demo-alpha", kind: "purchase",
        question: "Buy the demo plan, 1 month, $9.99 on the demo store?",
        options: [.init(n: 1, label: "Buy it"), .init(n: 2, label: "Not now")],
        details: "You asked for it this morning.\nPaid with the card on file; renews monthly unless cancelled.",
        createdAt: LooseDate(now.addingTimeInterval(-120)), expiresAt: LooseDate(now.addingTimeInterval(5 * 3600)),
        complete: false)

    static let summaryFixture = NativeSummary(
        generatedAt: LooseDate(now),
        hosts: [
            .init(name: "local", up: true, waiting: 2, working: 1, idle: 2),
            .init(name: "demo-box", up: true, waiting: 1, working: 0, idle: 1),
            .init(name: "demo-spare", up: false, waiting: 0, working: 0, idle: 0),
        ],
        waiting: [
            .init(id: "grok:demo-alpha", name: "Demo-alpha", host: "local", engine: .grok,
                  since: LooseDate(now.addingTimeInterval(-120)), kind: "decision",
                  headline: approvalFixture.question, answer: "approval", approval: approvalFixture, moreApprovals: 1),
            .init(id: "11111111-aaaa-4bbb-8ccc-000000000001", name: "demo-build", host: "local", engine: .claude,
                  since: LooseDate(now.addingTimeInterval(-240)), kind: "decision",
                  headline: "Allow running the test suite with network access?", answer: "keys",
                  dialog: dialogFixture, hash: "h-demo-claude-01", keys: ["1", "2", "3"]),
            .init(id: "thread-demo-review", name: "demo-review", host: "demo-box", engine: .codex,
                  since: LooseDate(now.addingTimeInterval(-900)), kind: "question",
                  headline: "Should I also update the changelog?"),
        ],
        working: [
            .init(id: "11111111-aaaa-4bbb-8ccc-000000000002", name: "demo-docs", host: "local", engine: .claude,
                  headline: "Rewriting the setup guide"),
        ],
        totals: .init(waiting: 3, working: 1, idle: 3, hosts: 3),
        manager: .init(up: true, lastNoteAt: LooseDate(now.addingTimeInterval(-1800)))
    )

    /// The dialog on demo-build's screen, as `native.summary` carries it.
    static let dialogFixture = SessionDialog(question: "Allow running the test suite with network access?", options: [
        .init(n: 1, label: "Yes", selected: true), .init(n: 2, label: "Yes, and do not ask again"),
        .init(n: 3, label: "No, and tell Claude what to do differently"),
    ])

    static let sessionsFixture: [SessionInfo] = [
        .init(id: "11111111-aaaa-4bbb-8ccc-000000000001", engine: .claude, name: "demo-build", status: "waiting",
              cwd: "~/code/demo", tmux: "demo:@1.%1", live: true, host: "local"),
        .init(id: "11111111-aaaa-4bbb-8ccc-000000000002", engine: .claude, name: "demo-docs", status: "busy",
              cwd: "~/code/demo-docs", tmux: "demo:@2.%2", live: true, host: "local"),
        .init(id: "11111111-aaaa-4bbb-8ccc-000000000003", engine: .claude, name: "demo-idle", status: "idle",
              cwd: "~/code/demo", tmux: nil, live: true, host: "local"),
        .init(id: "thread-demo-review", engine: .codex, name: "demo-review", status: "idle",
              cwd: "~/code/demo", live: true, host: "demo-box"),
        .init(id: "manager", engine: .openclaw, name: "manager", status: "ready", live: true, host: "demo-box"),
        .init(id: "grok:demo-alpha", engine: .grok, name: "Demo-alpha", status: "waiting", live: true, host: "local"),
    ]

    static let transcriptFixture: [Turn] = [
        Turn(role: "user", ts: LooseDate(now.addingTimeInterval(-600)), uuid: "t1",
             text: "Run the demo build and tell me if anything fails."),
        Turn(role: "assistant", ts: LooseDate(now.addingTimeInterval(-590)), uuid: "t2",
             text: "Starting the build. I will run the unit tests after it compiles.",
             tools: [.object(["name": .string("Bash")])]),
        Turn(role: "tool_result", ts: LooseDate(now.addingTimeInterval(-500)), uuid: "t3", text: "Build succeeded (42 s)"),
        Turn(role: "assistant", ts: LooseDate(now.addingTimeInterval(-240)), uuid: "t4",
             text: "The build passed. The test suite needs network access. Should I allow it?"),
    ]

    static let managerTranscriptFixture: [Turn] = [
        Turn(role: "user", ts: LooseDate(now.addingTimeInterval(-420)), uuid: "m1", text: "What needs me right now?"),
        Turn(role: "assistant", ts: LooseDate(now.addingTimeInterval(-410)), uuid: "m2",
             text: "Two sessions wait on you. **demo-build** asks to run the test suite with network access, and "
                 + "**demo-review** asks whether to update the changelog. demo-docs is still rewriting the setup guide."),
        Turn(role: "user", ts: LooseDate(now.addingTimeInterval(-300)), uuid: "m3", text: "Why is demo-spare down?"),
        Turn(role: "assistant", ts: LooseDate(now.addingTimeInterval(-290)), uuid: "m4",
             text: "It stopped answering after its nightly restart. I will check it again on the next sweep."),
    ]

    func summary() async throws -> NativeSummary { try await Task.sleep(for: delay); return summaryResult }

    func notifications(since cursor: String?, wait: Int?) async throws -> NotificationFeed {
        try await Task.sleep(for: delay)
        let items: [NotificationFeed.Item] = [
            .init(id: "n1", at: LooseDate(Self.now), kind: "decision", category: "needs-you", test: nil, title: "demo-build needs you",
                  body: "Allow running the test suite with network access?",
                  sessionId: "11111111-aaaa-4bbb-8ccc-000000000001", host: "local"),
        ]
        return NotificationFeed(cursor: LooseString("c1"), items: cursor == "c1" ? [] : items)
    }

    func sessions(host: String?) async throws -> [SessionInfo] {
        try await Task.sleep(for: delay)
        let h = host ?? localHostName
        return sessionsResult.filter { ($0.host ?? localHostName) == h }
    }

    func transcript(_ ref: SessionRef, since: Int?, limit: Int) async throws -> TranscriptPage {
        try await Task.sleep(for: delay)
        let manager = ref.id == SessionRef.manager.id
        let all = manager ? Self.managerTranscriptFixture : Self.transcriptFixture
        let from = min(since ?? 0, all.count)
        return TranscriptPage(engine: manager ? .openclaw : .claude, turns: Array(all[from...].prefix(limit)), offset: all.count)
    }

    func lastReply(_ ref: SessionRef) async throws -> LastReply {
        LastReply(id: ref.id, name: "demo-build", engine: .claude, text: Self.transcriptFixture.last?.text,
                  line: Self.transcriptFixture.last?.text, ts: LooseDate(Self.now))
    }

    func message(_ ref: SessionRef, text: String) async throws -> MessageResult {
        try await Task.sleep(for: delay)
        return ref.id == SessionRef.manager.id
            ? MessageResult(ok: true, reply: "Fleet is calm: 2 waiting, 1 working. Nothing is stuck.")
            : MessageResult(ok: true, queuedBehindTurn: false)
    }

    func capture(host: String?, target: String, lines: Int) async throws -> ScreenCapture {
        try await Task.sleep(for: delay)
        return ScreenCapture(target: target, text: """
        ● The test suite needs network access.

        Allow network for this command?
        ❯ 1. Yes
          2. Yes, and don't ask again
          3. No, and tell Claude what to do differently

        Esc to cancel
        """, screen: .init(state: "dialog", reason: "a selector or permission prompt is on screen"))
    }

    func sendKeys(host: String?, target: String, keys: [PaneKey]) async throws -> PaneSendResult { PaneSendResult(ok: true) }

    /// A press on the fixture's dialog works when it carries the hash the board showed; any other `expect` means the
    /// screen changed since (a refusal, the daemon's normal answer).
    func answer(id: String, host: String?, key: String, expect: String?) async throws -> SessionAnswerResult {
        try await Task.sleep(for: delay)
        guard expect == nil || expect == "h-demo-claude-01" else {
            return SessionAnswerResult(ok: false, refused: true, reason: "the screen changed since you read it; read it again")
        }
        return SessionAnswerResult(ok: true, key: key, screenState: "idle")
    }

    func sendToPane(host: String?, target: String, text: String, enter: Bool) async throws -> PaneSendResult {
        PaneSendResult(ok: true)
    }

    func upload(_ ref: SessionRef, name: String, mime: String, data: Data) async throws -> UploadResult {
        UploadResult(path: "~/.cache/drover/uploads/\(ref.id)/\(name)", size: data.count)
    }

    func managerStatus(host: String?) async throws -> JSONValue {
        .object(["gateway": .object(["up": .bool(true)]), "unit": .object(["state": .string("active")]),
                 "model": .object(["primary": .string("demo-model"), "thinking": .string("medium"),
                                   "heartbeatEvery": .string("30m")]),
                 "cost": .object(["todayUsd": .number(0.42), "budgetUsd": .number(5)])])
    }

    func managerFeed(host: String?, limit: Int) async throws -> JSONValue {
        .array([
            .object(["type": .string("note"), "ts": .string(Self.now.addingTimeInterval(-1800).formatted(.iso8601)),
                     "text": .string("Swept 3 hosts. demo-build waits on a permission prompt.")]),
        ])
    }

    func managerSweep(host: String?) async throws -> JSONValue { .object(["ok": .bool(true)]) }

    /// The fixture's request is decided with the option pressed; any other id was answered elsewhere (409).
    func answerApproval(id: String, choice: Int, via: String) async throws -> ApprovalAnswerResult {
        try await Task.sleep(for: delay)
        guard id == Self.approvalFixture.id, let option = Self.approvalFixture.options.first(where: { $0.n == choice }) else {
            return .closed(message: "approval \(id) was answered already: Not now (web)")
        }
        return .decided(label: option.label, delivery: ApprovalDelivery(ok: true))
    }

    /// The fixture's request in full, as `GET /api/approvals?id=` gives it; other ids are not here.
    func approval(id: String) async throws -> ApprovalRequest? {
        try await Task.sleep(for: delay)
        guard id == Self.approvalFixture.id else { return nil }
        var full = Self.approvalFixture
        full.details = (full.details ?? "") + " The plan includes the demo add-ons; it can be cancelled from the demo account page."
        full.complete = true
        full.status = "pending"
        full.botName = "Demo-alpha"
        return full
    }

    func events() -> AsyncThrowingStream<ServerEvent, Error> {
        AsyncThrowingStream { c in
            c.yield(ServerEvent(name: "hello", data: "{}"))
        }
    }
}
