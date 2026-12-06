import Foundation

// Reported dialogs and answers by key, post outcomes, send warnings, error hints, engine labels, resource alerts.
// Shapes come from the shared synthetic fixtures in native/Fixtures (DROVER_REPO_FIXTURES).

private let base = URL(string: "http://127.0.0.1:7337")!

@MainActor private func model(main: String?) -> AppModel {
    let cfg = WatchConfig(defaults: scratchDefaults())
    cfg.baseURL = base
    return AppModel(vault: MemoryTokenVault(main: main, widget: "widget-tok"), config: cfg,
                    cache: SummaryCache(fileURL: scratchFile()), seen: SeenWaitingStore(defaults: scratchDefaults()),
                    session: StubURLProtocol.session())
}

private func reportedSummary() throws -> NativeSummary {
    let data = try WatchClient.unwrap(try repoFixture("native.summary.reported.json"), status: 200)
    return try JSONDecoder().decode(NativeSummary.self, from: data)
}

private func body(_ r: StubURLProtocol.Recorded) throws -> [String: Any] {
    try (JSONSerialization.jsonObject(with: r.body) as? [String: Any]).unwrapOrThrow()
}

private func decided(_ fixture: String) throws -> ApprovalAnswerResult {
    try WatchClient.approvalResult(try repoFixture(fixture), status: 200)
}

let reportedTests: [TestCase] = [
    TestCase("reported: dialog, hash, keys, reported and answer decode from the shared fixture; new engines are kept") {
        let s = try reportedSummary()
        try expectEqual(s.waiting.map(\.engine), ["hermes", "hermes", "antigravity", "claude"])
        let hermes = s.waiting[0]
        try expectEqual(hermes.answer, "keys")
        try expectEqual(hermes.reported, true)
        try expectEqual(hermes.hash, "h-demo-hermes-01")
        try expectEqual(hermes.keys, ["1", "2", "3", "4"])
        try expectEqual(hermes.dialog?.question, "Run the demo migration script?")
        try expectEqual(hermes.dialog?.options.map(\.label), ["Allow once", "Allow this session", "Always allow", "Deny"])
        try expectEqual(s.waiting[2].dialog?.options.first?.selected, true)
        try expect(s.waiting[2].reported == nil)
        let ask = s.waiting[1]
        try expectEqual(ask.answer, "reply")
        try expectEqual(ask.dialog?.options, [])
        try expectEqual(ask.keys, nil)
        try expectEqual(s.working.map(\.engine), ["cursor", "grok"])
    },
    TestCase("reported: malformed dialog fields never fail the summary") {
        let json = """
        {"waiting":[{"id":"a","dialog":"no","hash":7,"keys":"1","reported":"yes"},
                    {"id":"b","dialog":{"question":3,"options":[{"n":"2","label":"Two"},{"n":0},{"label":"x"},{"n":2,"label":"dupe"}]},"keys":["1",3]},
                    {"id":"c","hash":"","keys":["","2"]}],"totals":{"waiting":3}}
        """
        let s = try JSONDecoder().decode(NativeSummary.self, from: Data(json.utf8))
        try expectEqual(s.waiting.map(\.id), ["a", "b", "c"])
        try expect(s.waiting[0].dialog == nil && s.waiting[0].hash == nil && s.waiting[0].keys == nil && s.waiting[0].reported == nil)
        try expectEqual(s.waiting[1].dialog?.question, "")
        try expectEqual(s.waiting[1].dialog?.options, [.init(n: 2, label: "Two")])
        try expect(s.waiting[1].keys == nil, "a keys list with a number in it reads as absent")
        try expect(s.waiting[2].hash == nil)
        try expectEqual(s.waiting[2].keys, ["2"])
    },
    TestCase("answer client: sessions.answer with id, host, key, expect and actor, main token") {
        StubURLProtocol.responses["sessions.answer"] = (200, try repoFixture("sessions.answer.json"))
        let client = WatchClient(baseURL: base, session: StubURLProtocol.session())
        let r = try await client.answer(id: "00000000-demo-4000-8000-000000000001", host: "demo-box", key: "1",
                                        expect: "h-demo-claude-01", token: "tok-SECRET-1")
        try expectEqual(r, .answered(key: "1"))
        let sent = try StubURLProtocol.recorded.first.unwrapOrThrow()
        try expectEqual(sent.url.absoluteString, "http://127.0.0.1:7337/api/op/sessions.answer")
        try expectEqual(sent.method, "POST")
        try expectEqual(sent.headers["Authorization"], "Bearer tok-SECRET-1")
        let b = try body(sent)
        try expectEqual(b["id"] as? String, "00000000-demo-4000-8000-000000000001")
        try expectEqual(b["host"] as? String, "demo-box")
        try expectEqual(b["key"] as? String, "1")
        try expectEqual(b["expect"] as? String, "h-demo-claude-01")
        try expectEqual(b["actor"] as? String, "watch")
        try expectEqual(b.count, 5)
        StubURLProtocol.reset()
        StubURLProtocol.responses["sessions.answer"] = (200, try repoFixture("sessions.answer.json"))
        _ = try await client.answer(id: "s1", host: "local", key: "Enter", expect: nil, token: "t")
        let local = try body(try StubURLProtocol.recorded.first.unwrapOrThrow())
        try expect(local["host"] == nil && local["expect"] == nil, "local host and no hash are left out")
    },
    TestCase("answer client: a refusal is an answer with its reason, a daemon error throws") {
        StubURLProtocol.responses["sessions.answer"] = (200, try repoFixture("sessions.answer.refused.json"))
        let client = WatchClient(baseURL: base, session: StubURLProtocol.session())
        let r = try await client.answer(id: "s1", host: nil, key: "1", expect: "h-old", token: "t")
        try expectEqual(r, .refused(reason: "the screen changed since you read it; read it again"))
        StubURLProtocol.responses["sessions.answer"] = (200, Data(#"{"ok":true,"result":{"ok":false}}"#.utf8))
        let bare = try await client.answer(id: "s1", host: nil, key: "1", expect: nil, token: "t")
        try expectEqual(bare, .refused(reason: "The dialog did not take that answer"))
        StubURLProtocol.responses["sessions.answer"] = (200, try repoFixture("error.op.json"))
        try await expectThrows(WatchClientError.server("session not found")) {
            _ = try await client.answer(id: "s1", host: nil, key: "1", expect: nil, token: "t")
        }
    },
    TestCase("answer choices: keys in display order, labelled from the dialog, y and n only when nothing numbered") {
        let s = try reportedSummary()
        try expectEqual(AnswerFormat.choices(for: s.waiting[0]).map(\.key), ["1", "2", "3", "4"])
        try expectEqual(AnswerFormat.choices(for: s.waiting[0]).map(\.label), ["Allow once", "Allow this session", "Always allow", "Deny"])
        let agy = AnswerFormat.choices(for: s.waiting[2])
        try expectEqual(agy.map(\.key), ["1", "2"], "y and n repeat the numbered Yes and No")
        try expectEqual(agy.map(\.selected), [true, false])
        let claude = AnswerFormat.choices(for: s.waiting[3])
        try expectEqual(claude.map(\.label), ["Yes", "Yes, and do not ask again", "No"])
        let yn = WaitingItem(id: "a", name: "a", answer: "keys", dialog: SessionDialog(question: "Continue? (y/n)"), hash: "h", keys: ["y", "n", "Up", "Tab"])
        try expectEqual(AnswerFormat.choices(for: yn), [AnswerChoice(key: "y", label: "Yes", selected: false), AnswerChoice(key: "n", label: "No", selected: false)])
        let noKeys = WaitingItem(id: "a", name: "a", answer: "keys", dialog: SessionDialog(question: "q", options: [.init(n: 1, label: "Go"), .init(n: 2, label: "Stop")]), hash: "h")
        try expectEqual(AnswerFormat.choices(for: noKeys).map(\.key), ["1", "2"], "no keys: the dialog's options stand in")
        let enter = WaitingItem(id: "a", name: "a", answer: "keys", dialog: SessionDialog(question: "q", options: [.init(n: 1, label: "Allow", selected: true)]), hash: "h", keys: ["Enter", "Escape"])
        try expectEqual(AnswerFormat.choices(for: enter).map(\.label), ["Allow", "Escape"])
    },
    TestCase("answer mode: keys answer by key, reply keeps the reply bar, no hash or token is read-only") {
        let s = try reportedSummary()
        guard case .keys(let choices, let hash) = AnswerFormat.mode(for: s.waiting[0], canAnswer: true) else {
            throw TestFailure(description: "a keys item answers with keys")
        }
        try expectEqual(hash, "h-demo-hermes-01")
        try expectEqual(choices.count, 4)
        try expectEqual(AnswerFormat.mode(for: s.waiting[1], canAnswer: true), .reply)
        try expectEqual(AnswerFormat.mode(for: WaitingItem(id: "a", name: "a"), canAnswer: true), .reply)
        try expectEqual(AnswerFormat.mode(for: s.waiting[0], canAnswer: false), .blocked("Answer on your iPhone"))
        var noHash = s.waiting[0]
        noHash.hash = nil
        if case .blocked = AnswerFormat.mode(for: noHash, canAnswer: true) {} else { throw TestFailure(description: "no hash: no buttons") }
        var noChoices = s.waiting[0]
        noChoices.keys = []
        if case .blocked = AnswerFormat.mode(for: noChoices, canAnswer: true) {} else { throw TestFailure(description: "no choices: no buttons") }
        try expectEqual(AnswerFormat.question(of: s.waiting[1]), s.waiting[1].dialog?.question)
        try expectEqual(AnswerFormat.question(of: WaitingItem(id: "a", name: "a", headline: "Waiting")), "Waiting")
    },
    TestCase("answer flow: one press at a time, a refusal leaves the buttons, an answer ends them") {
        let yes = AnswerChoice(key: "1", label: "Yes", selected: false)
        var f = AnswerFlow()
        try expectEqual(f.press("1"), "1")
        try expect(f.isBusy && f.sending == "1")
        try expectEqual(f.press("2"), nil, "busy")
        f.finished(.success(.refused(reason: "the screen changed since you read it; read it again")), choice: yes)
        try expectEqual(f.phase, .failed("Not answered: the screen changed since you read it; read it again."))
        try expect(f.showsButtons && !f.isBusy)
        try expectEqual(f.press("1"), "1")
        f.finished(.success(.answered(key: "1")), choice: yes)
        try expectEqual(f.phase, .answered("Answered \"Yes\"."))
        try expect(!f.showsButtons)
        try expectEqual(f.press("1"), nil, "answered: no second key")
        var g = AnswerFlow()
        _ = g.press("1")
        g.finished(.failure(WatchClientError.transport("Server unreachable")), choice: yes)
        try expectEqual(g.phase, .failed("Not answered: Server unreachable."))
        var h = AnswerFlow()
        h.finished(.success(.answered(key: "1")), choice: yes)
        try expectEqual(h.phase, .idle, "nothing pressed, nothing finished")
    },
    TestCase("answer model: sends the item's hash and host, never sessions.message, then refreshes to the new screen") {
        StubURLProtocol.responses["sessions.answer"] = (200, try repoFixture("sessions.answer.refused.json"))
        let m = model(main: "main-tok")
        let item = WaitingItem(id: "s1", name: "demo-build", host: "demo-box", answer: "keys",
                               dialog: SessionDialog(question: "q", options: [.init(n: 1, label: "Yes")]), hash: "h-old", keys: ["1"])
        StubURLProtocol.responses["native.summary"] = (200, envelope(#"{"waiting":[{"id":"s1","name":"demo-build","host":"demo-box","kind":"decision","answer":"keys","hash":"h-new","keys":["1"],"dialog":{"question":"q","options":[{"n":1,"label":"Yes"}]}}],"totals":{"waiting":1}}"#))
        let r = try await m.answer(item, key: "1")
        try expectEqual(r, .refused(reason: "the screen changed since you read it; read it again"))
        try expectEqual(StubURLProtocol.recorded.map(\.url.lastPathComponent), ["sessions.answer", "native.summary"])
        let b = try body(try StubURLProtocol.recorded.first.unwrapOrThrow())
        try expectEqual(b["expect"] as? String, "h-old")
        try expectEqual(b["host"] as? String, "demo-box")
        try expectEqual(m.item(id: "s1", host: "demo-box")?.hash, "h-new", "the refused press leaves the new hash to the next one")
        let ro = model(main: nil)
        try await expectThrows(WatchClientError.missingToken(.main)) { _ = try await ro.answer(item, key: "1") }
        let offline = try await AppModel.preview().answer(item, key: "1")
        try expectEqual(offline, .answered(key: "1"))
    },
    TestCase("errors: nothing cuts the daemon's resend hint at 120 characters") {
        StubURLProtocol.responses["sessions.message"] = (200, try repoFixture("error.elsewhere.json"))
        let client = WatchClient(baseURL: base, session: StubURLProtocol.session())
        do {
            try await client.sendMessage(id: "x", host: nil, text: "yes", token: "t")
            throw TestFailure(description: "did not throw")
        } catch let e as WatchClientError {
            try expect(e.message.count > 120, "longer than the old cut: \(e.message.count)")
            try expect(e.message.hasSuffix("resend with host \"demo-box\""), e.message)
            try expect(e.message.contains("session not found (asked local)"))
        }
        let long = String(repeating: "x", count: 5000)
        try expectEqual(WatchClientError.server(long).message.count, WatchClientError.maxMessage)
        try expect(WatchClientError.maxMessage >= 400)
        try expectEqual(WatchClientError.transport(String(repeating: "y", count: 300)).message.count, 300)
    },
    TestCase("sessions.message: the warning is returned, shown beside Sent, and cleared by the next send") {
        StubURLProtocol.responses["sessions.message"] = (200, try repoFixture("sessions.message.warning.json"))
        let client = WatchClient(baseURL: base, session: StubURLProtocol.session())
        let w = try await client.sendMessage(id: "x", host: nil, text: "/compact", token: "t")
        try expect(w?.hasPrefix("/compact was delivered through the session's inbox") == true, w ?? "nil")
        try expect(w?.hasSuffix("(its window is demo:@1).") == true)
        StubURLProtocol.responses["sessions.message"] = (200, try repoFixture("sessions.message.json"))
        let none = try await client.sendMessage(id: "x", host: nil, text: "yes", token: "t")
        try expect(none == nil, "no warning, none shown")
        StubURLProtocol.responses["sessions.message"] = (200, envelope(#"{"ok":true,"warning":"  "}"#))
        let blank = try await client.sendMessage(id: "x", host: nil, text: "yes", token: "t")
        try expect(blank == nil, "a blank warning is none")

        StubURLProtocol.responses["sessions.message"] = (200, try repoFixture("sessions.message.warning.json"))
        StubURLProtocol.responses["native.summary"] = (200, envelope(#"{"waiting":[],"totals":{}}"#))
        let m = model(main: "main-tok")
        let warning = try await m.send("/compact", to: WaitingItem(id: "x", name: "demo-build"))
        try expect(warning != nil, "the model passes it on")
        var flow = ReplyFlow()
        flow.dictated("/compact")
        let t = flow.confirm()
        try expectEqual(t, "/compact")
        flow.succeeded(warning: warning)
        try expectEqual(flow.phase, .sent("/compact"))
        try expectEqual(flow.warning, warning)
        _ = flow.tap(.yes)
        try expect(flow.warning == nil, "the next send starts clean")
        flow.succeeded()
        try expect(flow.warning == nil)
    },
    TestCase("post outcome: posted only when ok is true, a failure and an unknown say so, a running one says posting") {
        let ok = try decided("approvals.answer.post.json")
        guard case .decided(let label, _, _, let okOutcome) = ok else { throw TestFailure(description: "decided") }
        try expectEqual(label, "Post it")
        try expectEqual(okOutcome?.ok, true)
        try expectEqual(okOutcome?.done, "posted to team")
        let okText = ApprovalFormat.outcome(.success(ok), botName: "Demo-alpha")
        try expectEqual(okText.text, "Answered \"Post it\". Posted to team.")
        try expect(!okText.isError)

        let failed = try decided("approvals.answer.post-failed.json")
        let failedText = ApprovalFormat.outcome(.success(failed), botName: "Demo-alpha")
        try expectEqual(failedText.text, "Answered \"Post it\". Not sent: the channel's webhook answered HTTP 404.")
        try expect(failedText.isError)
        try expect(!failedText.text.lowercased().contains("posted"), "ok false never says posted")

        let unknown = try decided("approvals.answer.post-unknown.json")
        guard case .decided(_, _, _, let unknownOutcome) = unknown else { throw TestFailure(description: "decided") }
        try expectEqual(unknownOutcome?.ok, nil)
        try expectEqual(unknownOutcome?.unknown, true)
        let unknownText = ApprovalFormat.outcome(.success(unknown), botName: "Demo-alpha")
        try expectEqual(unknownText.text, "Answered \"Post it\". It may have gone out: the channel's webhook did not answer in time. Check the channel before you try again.")
        try expect(unknownText.isError)
        try expect(!unknownText.text.lowercased().contains("posted"), "unknown never says posted")

        let data = try WatchClient.unwrap(try repoFixture("approvals.list.post-running.json"), status: 200)
        let running = try JSONDecoder().decode(ApprovalListFixture.self, from: data).items[0]
        try expectEqual(running.outcome?.running, true)
        try expectEqual(running.outcome?.state, .running)
        try expectEqual(ApprovalFormat.closedText(running), "Answered already: \"Post it\" (menubar). Posting now.")
        try expect(!(ApprovalFormat.closedText(running) ?? "").lowercased().contains("posted"))
    },
    TestCase("post outcome: settled text carries it, a plain answer has none, an outcome without ok is never posted") {
        try expectEqual(ApprovalFormat.settledText(try decided("approvals.answer.post-failed.json")),
                        "Answered \"Post it\". Not sent: the channel's webhook answered HTTP 404.")
        try expectEqual(ApprovalFormat.settledText(try decided("approvals.answer.post.json")), "Answered \"Post it\". Posted to team.")
        try expectEqual(ApprovalFormat.settledText(.decided(label: "Buy it", told: true, queued: false)), "Answered \"Buy it\".")
        try expectEqual(ApprovalOutcome().state, .unknown)
        try expectEqual(ApprovalOutcome(ok: true).state, .posted)
        try expectEqual(ApprovalOutcome(ok: true).state == .posted ? ApprovalFormat.outcomeText(ApprovalOutcome(ok: true)) : "", "Posted.")
        let odd = try JSONDecoder().decode(ApprovalOutcome.self, from: Data(#"{"ok":"yes","done":3,"unknown":"x"}"#.utf8))
        try expect(odd.state != .posted, "a malformed ok is not a post")
        try expectEqual(ApprovalFormat.heading(kind: "post"), "Asks to post")
        try expectEqual(ApprovalFormat.heading(kind: "purchase"), "Asks to buy")
        try expectEqual(ApprovalFormat.heading(kind: "action"), "Asks for your approval")
        let n = try NotificationContent.make(for: [WaitingItem(id: "grok:a", name: "A", kind: .decision, answer: "approval",
            approval: ApprovalRequest(id: "ap_1", bot: "grok:a", kind: "post", question: "Post this?", options: []))]).unwrapOrThrow()
        try expectEqual(n.body, "Asks to post: Post this?")
    },
    TestCase("approvals answer: the request waits at least 75 seconds, other ops keep their own timeout") {
        let client = WatchClient(baseURL: base, session: StubURLProtocol.session())
        let req = try client.approvalRequest(id: "ap_1", choice: 1, token: "t")
        try expect(req.timeoutInterval >= 75, "\(req.timeoutInterval)")
        try expect(client.timeout < 75, "reads stay short")
        StubURLProtocol.failWith = URLError(.timedOut)
        do {
            _ = try await client.answerApproval(id: "ap_1", choice: 1, token: "t")
            throw TestFailure(description: "did not throw")
        } catch let e as WatchClientError {
            try expect(e.message.hasPrefix("Server timed out"), e.message)
            try expect(e.message.contains("may have gone through"), "a timeout does not say it was not answered")
        }
    },
    TestCase("engine labels: clean names for every engine, unknown capitalized") {
        let all = ["claude", "codex", "hermes", "antigravity", "cursor", "grok", "openclaw", "headless", "shell"].map(EngineLabel.human)
        try expectEqual(all, ["Claude", "Codex", "Hermes", "Antigravity", "Cursor", "Grok", "OpenClaw", "Headless", "Shell"])
        try expectEqual(EngineLabel.human("mystery"), "Mystery")
        try expectEqual(EngineLabel.human("GROK"), "Grok")
        try expectEqual(EngineLabel.human(" "), "Agent")
        try expectEqual(EngineLabel.human(nil), "Agent")
    },
    TestCase("model: clearData also lets go of settled approvals") {
        StubURLProtocol.responses["answer"] = (200, try repoFixture("approvals.answer.post.json"))
        StubURLProtocol.responses["native.summary"] = (200, envelope(#"{"waiting":[{"id":"grok:demo-alpha","name":"Demo-alpha","host":"local","kind":"decision","approval":{"id":"ap_1","question":"q","options":[{"n":1,"label":"Post it"}],"complete":true}}],"totals":{"waiting":1}}"#))
        let m = model(main: "main-tok")
        _ = try await m.answerApproval(ApprovalRequest(id: "ap_1", question: "q", options: [.init(n: 1, label: "Post it")], complete: true), choice: 1)
        try expectEqual(m.settledApprovals["ap_1"], "Answered \"Post it\". Posted to team.")
        m.clearData()
        try expect(m.settledApprovals.isEmpty, "unpair or a server change leaves no stale card")
        try expect(m.summary == nil)
    },
    TestCase("resource alerts: a resource kind is tolerated and labelled, never read as a dialog") {
        let s = try JSONDecoder().decode(NativeSummary.self, from: Data(#"{"waiting":[{"id":"r","name":"demo-box","host":"demo-box","kind":"resource","headline":"1.2 GB free of 16 GB"}],"totals":{"waiting":1}}"#.utf8))
        let item = try s.waiting.first.unwrapOrThrow()
        try expectEqual(item.kind, .resource)
        try expectEqual(ListFormatting.kindLabel(item), "Resource alert")
        try expectEqual(ListFormatting.accessibilityLabel(item, now: Date()), "demo-box, resource alert, 1.2 GB free of 16 GB")
        try expectEqual(AnswerFormat.mode(for: item, canAnswer: true), .reply)
        let other = try JSONDecoder().decode(WaitingItem.self, from: Data(#"{"id":"o","kind":"somethingnew"}"#.utf8))
        try expectEqual(other.kind, .other)
    },
]

private struct ApprovalListFixture: Decodable {
    var items: [ApprovalRequest]
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        items = try c.decode([ApprovalRequest].self, forKey: .items)
    }
    enum CodingKeys: String, CodingKey { case items }
}
