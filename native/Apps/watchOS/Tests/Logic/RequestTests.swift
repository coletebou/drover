import Foundation

// One session on the watch (CONTRACT "One session"): a waiting item's request, answered by its id: Allow or Deny for an
// approval, an option's digit for a question. Shapes come from the shared synthetic fixtures (DROVER_REPO_FIXTURES).

private let base = URL(string: "http://127.0.0.1:7337")!

private func requestSummary() throws -> NativeSummary {
    let data = try WatchClient.unwrap(try repoFixture("native.summary.request.json"), status: 200)
    return try JSONDecoder().decode(NativeSummary.self, from: data)
}

@MainActor private func model(main: String?) -> AppModel {
    let cfg = WatchConfig(defaults: scratchDefaults())
    cfg.baseURL = base
    return AppModel(vault: MemoryTokenVault(main: main, widget: "widget-tok"), config: cfg,
                    cache: SummaryCache(fileURL: scratchFile()), seen: SeenWaitingStore(defaults: scratchDefaults()),
                    session: StubURLProtocol.session())
}

let requestTests: [TestCase] = [
    TestCase("request: the summary's one-line request decodes; the strip keeps its keys for older watches") {
        let s = try requestSummary()
        let approval = s.waiting[0], question = s.waiting[1]
        try expectEqual(approval.request, RequestBrief(id: "rq_demo_0001", kind: "approval", tool: "Bash", summary: "rm -rf dist"))
        try expectEqual(approval.answer, "keys")
        try expectEqual(question.request?.kind, "question")
        try expectEqual(question.dialog?.options.map(\.label), ["Amber", "Steel"])
        // An older summary has none: nothing changes.
        let old = try JSONDecoder().decode(NativeSummary.self, from: WatchClient.unwrap(try repoFixture("native.summary.reported.json"), status: 200))
        try expect(old.waiting.allSatisfy { $0.request == nil })
        // An unknown kind or an empty id is not a request the watch answers.
        let odd = try JSONDecoder().decode(WaitingItem.self, from: Data(#"{"id":"s","kind":"decision","request":{"id":"rq","kind":"upload"}}"#.utf8))
        try expect(odd.request == nil)
    },
    TestCase("request: an approval is Allow and Deny, a question its options; read-only blocks") {
        let s = try requestSummary()
        guard case .request(let a, let r) = AnswerFormat.mode(for: s.waiting[0], canAnswer: true) else { throw Missing("approval mode") }
        try expectEqual(a.map(\.key), ["allow", "deny"])
        try expectEqual(r.id, "rq_demo_0001")
        try expectEqual(AnswerFormat.requestLine(r, item: s.waiting[0]), "Bash: rm -rf dist")
        guard case .request(let q, let qr) = AnswerFormat.mode(for: s.waiting[1], canAnswer: true) else { throw Missing("question mode") }
        try expectEqual(q.map(\.key), ["1", "2"]); try expectEqual(q.map(\.label), ["Amber", "Steel"])
        try expectEqual(AnswerFormat.requestLine(qr, item: s.waiting[1]), "Which color should the demo badge be?")
        try expectEqual(AnswerFormat.mode(for: s.waiting[0], canAnswer: false), .blocked("Answer on your iPhone"))
        var bare = s.waiting[1]; bare.dialog = nil
        if case .blocked = AnswerFormat.mode(for: bare, canAnswer: true) {} else { throw Missing("a question without options is answered on the iPhone") }
    },
    TestCase("request: sessions.answer by id, a decision or the option's digit, never a message") {
        try expectEqual(WatchClient.answerRequestArgs(id: "s1", host: "demo-box", request: "rq_1", choice: "deny"),
                        ["id": "s1", "host": "demo-box", "request": "rq_1", "decision": "deny"])
        try expectEqual(WatchClient.answerRequestArgs(id: "s1", host: "local", request: "rq_2", choice: "2"),
                        ["id": "s1", "request": "rq_2", "key": "2"])
        StubURLProtocol.responses["sessions.answer"] = (200, try repoFixture("sessions.answer.request.json"))
        let m = await model(main: "tok-main")
        let s = try requestSummary()
        let r = try await m.answerRequest(s.waiting[0], request: s.waiting[0].request!, choice: "allow")
        try expectEqual(r, .answered(key: "allow"))
        let sent = try StubURLProtocol.recorded.first { $0.url.lastPathComponent == "sessions.answer" }.unwrapOrThrow()
        let b = try (JSONSerialization.jsonObject(with: sent.body) as? [String: Any]).unwrapOrThrow()
        try expectEqual(b["request"] as? String, "rq_demo_0001"); try expectEqual(b["decision"] as? String, "allow")
        try expectEqual(b["actor"] as? String, "watch"); try expect(b["key"] == nil && b["text"] == nil)
        try expectEqual(sent.headers["Authorization"], "Bearer tok-main")
        try expect(!StubURLProtocol.recorded.contains { $0.url.lastPathComponent == "sessions.message" }, "never typed into the inbox")
        // Answered in the pane first: a refusal, said as it is.
        StubURLProtocol.responses["sessions.answer"] = (200, try repoFixture("sessions.answer.request-refused.json"))
        let gone = try await m.answerRequest(s.waiting[1], request: s.waiting[1].request!, choice: "1")
        try expectEqual(gone, .refused(reason: "that request was already answered in the pane"))
    },
]

/// A required case did not hold.
private struct Missing: Error, CustomStringConvertible {
    var description: String
    init(_ d: String) { description = d }
}
