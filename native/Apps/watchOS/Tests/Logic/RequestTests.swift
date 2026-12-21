import Foundation

// A waiting item whose session's hook holds a request (CONTRACT "Agents"), answered by its id: Allow or Deny for an
// approval, an option's digit for a question (the daemon maps it to that option's label). Never a message, never the
// dialog's keys. Synthetic items only.

private let base = URL(string: "http://127.0.0.1:7337")!

/// native.summary as the daemon sends it: an approval and a question, each with its one-line request beside the keys
/// that press the request's own card on older watches.
private let summaryJSON = #"""
{"generatedAt":"2026-12-20T10:00:00.000Z","hosts":[{"name":"local","up":true,"waiting":2,"working":0,"idle":0}],
 "waiting":[
  {"id":"s1","name":"demo-clean","host":"local","engine":"claude","kind":"decision","headline":"Run a command: rm -rf dist",
   "answer":"keys","reported":true,"hash":"rq_0a1b2c3d","keys":["1","2","Enter","Escape"],
   "dialog":{"question":"Run a command: rm -rf dist","options":[{"n":1,"label":"Allow"},{"n":2,"label":"Deny"}]},
   "request":{"id":"rq_0a1b2c3d","kind":"approval","tool":"Bash","summary":"rm -rf dist"}},
  {"id":"s2","name":"demo-badge","host":"local","engine":"claude","kind":"question","headline":"Which color?",
   "answer":"keys","reported":true,"hash":"rq_99aa88bb","keys":["1","2","Escape"],
   "dialog":{"question":"Which color should the demo badge be?","options":[{"n":1,"label":"Amber"},{"n":2,"label":"Steel"}]},
   "request":{"id":"rq_99aa88bb","kind":"question","tool":"AskUserQuestion","summary":"Which color should the demo badge be?"}}],
 "working":[],"totals":{"waiting":2,"working":0,"idle":0,"hosts":1}}
"""#

private func requestSummary() throws -> NativeSummary {
    try JSONDecoder().decode(NativeSummary.self, from: Data(summaryJSON.utf8))
}

@MainActor private func model(main: String?) -> AppModel {
    let cfg = WatchConfig(defaults: scratchDefaults())
    cfg.baseURL = base
    return AppModel(vault: MemoryTokenVault(main: main, widget: "widget-tok"), config: cfg,
                    cache: SummaryCache(fileURL: scratchFile()), seen: SeenWaitingStore(defaults: scratchDefaults()),
                    session: StubURLProtocol.session())
}

let requestTests: [TestCase] = [
    TestCase("request: the summary's one-line request decodes; the item keeps its keys for older watches") {
        let s = try requestSummary()
        let approval = s.waiting[0], question = s.waiting[1]
        try expectEqual(approval.request, RequestBrief(id: "rq_0a1b2c3d", kind: "approval", tool: "Bash", summary: "rm -rf dist"))
        try expectEqual(approval.answer, "keys")
        try expectEqual(question.request?.kind, "question")
        // No request: nothing changes. An unknown kind or an empty id is not a request the watch answers.
        let plain = try JSONDecoder().decode(WaitingItem.self, from: Data(#"{"id":"s","name":"x","kind":"decision","answer":"keys","hash":"h1","keys":["1","Enter"]}"#.utf8))
        try expect(plain.request == nil)
        let odd = try JSONDecoder().decode(WaitingItem.self, from: Data(#"{"id":"s","name":"x","kind":"decision","request":{"id":"rq","kind":"upload"}}"#.utf8))
        try expect(odd.request == nil)
    },
    TestCase("request: an approval is Allow and Deny, a question its options; read-only blocks; no request keeps the keys") {
        let s = try requestSummary()
        guard case .request(let a, let r) = AnswerFormat.mode(for: s.waiting[0], canAnswer: true) else { throw Missing("approval mode") }
        try expectEqual(a.map(\.key), ["allow", "deny"])
        try expectEqual(r.id, "rq_0a1b2c3d")
        try expectEqual(AnswerFormat.requestLine(r, item: s.waiting[0]), "Bash: rm -rf dist")
        guard case .request(let q, let qr) = AnswerFormat.mode(for: s.waiting[1], canAnswer: true) else { throw Missing("question mode") }
        try expectEqual(q.map(\.key), ["1", "2"]); try expectEqual(q.map(\.label), ["Amber", "Steel"])
        try expectEqual(AnswerFormat.requestLine(qr, item: s.waiting[1]), "Which color should the demo badge be?")
        try expectEqual(AnswerFormat.mode(for: s.waiting[0], canAnswer: false), .blocked("Answer on your iPhone"))
        var bare = s.waiting[1]; bare.dialog = nil
        if case .blocked = AnswerFormat.mode(for: bare, canAnswer: true) {} else { throw Missing("a question without options is answered on the iPhone") }
        var keysOnly = s.waiting[0]; keysOnly.request = nil
        guard case .keys(let k, let hash) = AnswerFormat.mode(for: keysOnly, canAnswer: true) else { throw Missing("keys mode without a request") }
        try expectEqual(k.map(\.key), ["1", "2"], "the dialog's own choices, pressed with its hash, as before")
        try expectEqual(hash, "rq_0a1b2c3d")
    },
    TestCase("request: agents.answer by id, a decision or the option's digit, never a message; sessions.answer on an older daemon") {
        try expectEqual(WatchClient.answerRequestArgs(id: "s1", host: "demo-box", request: "rq_1", choice: "deny"),
                        ["id": "s1", "host": "demo-box", "request": "rq_1", "decision": "deny"])
        try expectEqual(WatchClient.answerRequestArgs(id: "s1", host: "local", request: "rq_2", choice: "2"),
                        ["id": "s1", "request": "rq_2", "key": "2"])
        StubURLProtocol.reset()
        StubURLProtocol.responses["agents.answer"] = (200, Data(#"{"ok":true,"result":{"ok":true,"via":"hook","request":"rq_0a1b2c3d","decision":"allow"}}"#.utf8))
        StubURLProtocol.responses["native.summary"] = (200, Data(#"{"ok":true,"result":{"waiting":[],"totals":{}}}"#.utf8))
        let m = await model(main: "tok-main")
        let s = try requestSummary()
        let r = try await m.answerRequest(s.waiting[0], request: s.waiting[0].request!, choice: "allow")
        try expectEqual(r, .answered(key: "allow"))
        let sent = try StubURLProtocol.recorded.first { $0.url.lastPathComponent == "agents.answer" }.unwrapOrThrow()
        let b = try (JSONSerialization.jsonObject(with: sent.body) as? [String: Any]).unwrapOrThrow()
        try expectEqual(b["request"] as? String, "rq_0a1b2c3d"); try expectEqual(b["decision"] as? String, "allow")
        try expectEqual(b["actor"] as? String, "watch"); try expect(b["key"] == nil && b["text"] == nil)
        try expectEqual(sent.headers["Authorization"], "Bearer tok-main")
        try expect(!StubURLProtocol.recorded.contains { $0.url.lastPathComponent == "sessions.message" }, "never typed into the inbox")
        // Answered in the pane first: a refusal, said as it is.
        StubURLProtocol.responses["agents.answer"] = (200, Data(#"{"ok":true,"result":{"ok":false,"refused":true,"reason":"that request was already settled (answered in the pane)"}}"#.utf8))
        let gone = try await m.answerRequest(s.waiting[1], request: s.waiting[1].request!, choice: "1")
        try expectEqual(gone, .refused(reason: "that request was already settled (answered in the pane)"))
        // A daemon from before agents.answer: the same fields through sessions.answer.
        StubURLProtocol.responses["agents.answer"] = (400, Data(#"{"ok":false,"error":"unknown op agents.answer"}"#.utf8))
        StubURLProtocol.responses["sessions.answer"] = (200, Data(#"{"ok":true,"result":{"ok":true,"key":"deny"}}"#.utf8))
        let old = try await m.answerRequest(s.waiting[0], request: s.waiting[0].request!, choice: "deny")
        try expectEqual(old, .answered(key: "deny"))
        let fell = try StubURLProtocol.recorded.last { $0.url.lastPathComponent == "sessions.answer" }.unwrapOrThrow()
        let fb = try (JSONSerialization.jsonObject(with: fell.body) as? [String: Any]).unwrapOrThrow()
        try expectEqual(fb["request"] as? String, "rq_0a1b2c3d"); try expectEqual(fb["decision"] as? String, "deny")
    },
]

/// A required case did not hold.
private struct Missing: Error, CustomStringConvertible {
    var description: String
    init(_ d: String) { description = d }
}
