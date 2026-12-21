import Foundation

// A waiting item whose session's hook holds a request (CONTRACT "Agents"): answered by its id with agents.answer,
// Allow and Deny for an approval, the option's digit for a question, never the dialog's keys beside them. An item
// without a request keeps its keys. Synthetic items only.
extension Suites {
    static var requestSuites: [(String, () async throws -> Void)] {
        [("request buttons", requestButtons), ("request http", requestHTTP)]
    }

    static let requestSummaryJSON = #"""
    {"ok":true,"result":{"generatedAt":"2026-12-20T10:00:00.000Z","hosts":[],"working":[],"totals":{"waiting":2,"working":0,"idle":0,"hosts":1},
     "waiting":[
      {"id":"s1","name":"demo-clean","host":"demo-box","engine":"claude","kind":"decision","headline":"Run a command: rm -rf dist",
       "answer":"keys","reported":true,"hash":"rq_0a1b2c3d","keys":["1","2","Enter","Escape"],
       "dialog":{"question":"Run a command: rm -rf dist","options":[{"n":1,"label":"Allow"},{"n":2,"label":"Deny"}]},
       "request":{"id":"rq_0a1b2c3d","kind":"approval","tool":"Bash","summary":"rm -rf dist"}},
      {"id":"s2","name":"demo-badge","host":"local","engine":"claude","kind":"question","headline":"Which color?",
       "answer":"keys","reported":true,"hash":"rq_99aa88bb","keys":["1","2","Escape"],
       "dialog":{"question":"Which color?","options":[{"n":1,"label":"Amber"},{"n":2,"label":"Steel"}]},
       "request":{"id":"rq_99aa88bb","kind":"question","tool":"AskUserQuestion","summary":"Which color?"}}]}}
    """#

    static func requestSummary() throws -> NativeSummary {
        try HTTPDroverAPI.decodeResult(Data(requestSummaryJSON.utf8), op: "native.summary", as: NativeSummary.self)
    }

    static func requestButtons() throws {
        let s = try requestSummary()
        let a = s.waiting[0], q = s.waiting[1]
        expect(a.request == RequestBrief(id: "rq_0a1b2c3d", kind: "approval", tool: "Bash", summary: "rm -rf dist"), "the summary's request decodes: \(String(describing: a.request))")
        expect(DialogAnswer.buttons(for: a).map(\.key) == ["allow", "deny"], "an approval is Allow and Deny, not the dialog's keys")
        expect(DialogAnswer.question(a) == "Bash: rm -rf dist", "it says what it runs")
        expect(DialogAnswer.buttons(for: q).map(\.key) == ["1", "2"] && DialogAnswer.buttons(for: q).map(\.title) == ["Amber", "Steel"], "a question is its options")
        var plain = a; plain.request = nil
        expect(DialogAnswer.buttons(for: plain).map(\.key) == ["1", "2", "Enter", "Escape"], "no request: the dialog's keys, as before")
        let odd = try JSONDecoder().decode(NativeSummary.WaitingItem.self, from: Data(#"{"id":"s","request":{"id":"rq","kind":"upload"}}"#.utf8))
        expect(odd.request == nil, "a kind this build does not answer is no request")
        expect(DialogAnswer.label(forKey: "deny", dialog: nil) == "Deny", "a decision says itself")
    }

    static func requestHTTP() async throws {
        let api = HTTPDroverAPI(baseURL: URL(string: "http://127.0.0.1:7337")!, token: { "tok-SECRET-9" }, session: ApprovalStub.session())
        ApprovalStub.reply = (200, #"{"ok":true,"result":{"ok":true,"via":"hook","request":"rq_0a1b2c3d","decision":"allow"}}"#)
        let r = try await api.answerRequest(id: "s1", host: "demo-box", request: "rq_0a1b2c3d", choice: "allow")
        expect(r.ok == true, "answered: \(r)")
        let req = ApprovalStub.recorded.last
        expect(req?.url == "http://127.0.0.1:7337/api/op/agents.answer" && req?.auth == "Bearer tok-SECRET-9", "agents.answer with the main token")
        let body = try JSONSerialization.jsonObject(with: req?.body ?? Data()) as? [String: Any] ?? [:]
        expect(body["id"] as? String == "s1" && body["host"] as? String == "demo-box" && body["request"] as? String == "rq_0a1b2c3d"
               && body["decision"] as? String == "allow" && body["actor"] as? String == DroverIDs.actor && body["key"] == nil && body["expect"] == nil,
               "by its id, a decision, no key or hash: \(body)")
        let q = HTTPDroverAPI.answerRequestArgs(id: "s2", host: nil, request: "rq_99aa88bb", choice: "2")
        expect(q["key"] == .string("2") && q["decision"] == nil && q["host"] == nil, "a question's option goes as its digit")
        ApprovalStub.reply = (200, #"{"ok":true,"result":{"ok":false,"refused":true,"reason":"that request was already settled (answered in the pane)"}}"#)
        let gone = try await api.answerRequest(id: "s1", host: nil, request: "rq_0a1b2c3d", choice: "deny")
        expect(gone.refused == true && gone.reason == "that request was already settled (answered in the pane)", "a refusal is a normal answer")
        let o = DialogAnswer.outcome(.success(gone), key: "deny", dialog: nil)
        expect(o.isError && o.text == "Not answered: that request was already settled (answered in the pane).", "said as it is: \(o.text)")
    }
}
