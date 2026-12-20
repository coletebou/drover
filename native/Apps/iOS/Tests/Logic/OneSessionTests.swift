import DroverKit
import Foundation

/// One session on iOS (CONTRACT "One session"): rows carry activity, the request card is answered by id, one composer
/// whose Send is always sessions.message (no Pane send, so no silent fallthrough), Stop with its older-daemon fallback,
/// receipts, and done per client. Synthetic data only; HTTP goes to `OneSessionStub`, never a daemon.
extension Suites {
    static var oneSessionSuites: [(String, () async throws -> Void)] {
        [("one session: decoding", oneSessionDecoding), ("one session: model", oneSessionModel),
         ("one session: http", oneSessionHTTP), ("one session: words", oneSessionWords)]
    }

    static func oneSessionDecoding() async throws {
        let row = try decode(SessionInfo.self, #"""
        {"id":"s1","engine":"claude","name":"demo-clean","status":"waiting","tmux":"demo:@1.%1","live":true,
         "activity":{"state":"needs-you","source":"hook","request":{"id":"rq_1","kind":"approval","tool":"Bash","summary":"rm -rf dist"}}}
        """#)
        expect(row.state == .needsYou && row.requestCard?.id == "rq_1" && row.requestCard?.choices.map(\.id) == ["allow", "deny"], "a row's request: \(row)")
        let old = try decode(SessionInfo.self, #"{"id":"s2","engine":"claude","status":"busy","live":true}"#)
        expect(old.activity == nil && old.state == .working && old.requestCard == nil, "an older daemon's row: its status decides")
        let odd = try decode(SessionInfo.self, #"{"id":"s3","engine":"claude","status":"idle","activity":{"state":"paused","background":"x"}}"#)
        expect(odd.state == .idle && odd.activity?.background == nil, "an unknown state reads the status; a malformed field drops alone")

        let summary: NativeSummary = try HTTPDroverAPI.decodeResult(try need(FixtureTests.data("native.summary.request.json")), op: "native.summary")
        expect(summary.waiting.first?.request?.id == "rq_demo_0001" && summary.waiting.first?.answer == "keys", "summary items carry the one-line request and keep their keys")

        let typed: MessageResult = try HTTPDroverAPI.decodeResult(try need(FixtureTests.data("sessions.message.typed.json")), op: "sessions.message")
        expect(typed.receipt == Receipt("typed into the pane", .ok) && RequestText.outcome(typed) == .sent(waitingOn: nil), "typed: \(typed)")
        let refused: MessageResult = try HTTPDroverAPI.decodeResult(try need(FixtureTests.data("sessions.message.refused.json")), op: "sessions.message")
        expect(refused.refusedForRequest && refused.ok == false, "refused for a request: \(refused)")
        if case .request(let r) = RequestText.outcome(refused) { expect(r.id == "rq_demo_0001", "the request it ran into") } else { expect(false, "refused is .request") }
        let waiting: MessageResult = try HTTPDroverAPI.decodeResult(try need(FixtureTests.data("sessions.message.waiting.json")), op: "sessions.message")
        expect(RequestText.outcome(waiting) == .sent(waitingOn: waiting.outcome?.waitingOn) && waiting.outcome?.waitingOn?.id == "rq_demo_0001", "waitingOn")
        let dialog = try decode(MessageResult.self, #"{"ok":false,"refused":"dialog","reason":"a dialog is on screen"}"#)
        expect(RequestText.outcome(dialog) == .refused("a dialog is on screen"), "another refusal offers Send anyway")
        let older: MessageResult = try HTTPDroverAPI.decodeResult(try need(FixtureTests.data("sessions.message.json")), op: "sessions.message")
        expect(older.receipt == Receipt("sent", .ok) && !older.refused, "an older daemon's result")
    }

    @MainActor
    static func oneSessionModel() async throws {
        var api = MockDroverAPI(delay: .zero)
        api.sessionsResult = MockDroverAPI.sessionsFixture + MockDroverAPI.oneSessionFixtures
        let m = AppModel(api: api)
        await m.refreshAll()
        let clean = SessionRef(id: "11111111-aaaa-4bbb-8ccc-000000000011", host: "local")
        let badge = SessionRef(id: "11111111-aaaa-4bbb-8ccc-000000000012", host: "demo-box")
        let tests = SessionRef(id: "11111111-aaaa-4bbb-8ccc-000000000013", host: "local")
        guard let card = m.requestCard(for: clean) else { expect(false, "no card"); return }
        expect(card.title == "Bash command" && card.host == "local" && card.sessionId == clean.id, "the card from the row's activity: \(card)")
        expect(m.requestCard(for: badge)?.host == "demo-box", "a remote session's card answers on its host")
        expect(m.shownState(tests) == .working && m.shownState(clean) == .needsYou, "states")

        await m.answerRequest(clean, card, .deny, message: "not on main")
        expect(api.log.calls.last == "request \(clean.id) rq_demo_0001 deny", "answered by id: \(api.log.calls)")
        expect(m.requestCard(for: clean) == nil, "the card goes once answered (until the list drops the request)")
        await m.answerRequest(clean, card, .allow)
        expect(api.log.calls.filter { $0.hasPrefix("request") }.count == 1, "never a second answer")

        // A send into a request is refused with it; force sends anyway.
        let r = try await api.message(badge, text: "hi", force: false)
        if case .request(let req) = RequestText.outcome(r) { m.noteRefusal(req, for: badge) } else { expect(false, "refused with the request") }
        let f = try await api.message(badge, text: "hi", force: true)
        expect(!f.refused && api.log.calls.last == "message \(badge.id) force: hi", "force: \(api.log.calls)")
        let q = try await api.message(tests, text: "next", force: false)
        expect(q.receipt == Receipt("queued: it runs after the current turn", .queued), "queued behind the turn: \(q.receipt)")

        // Stop.
        let stopError = await m.interrupt(tests)
        expect(stopError == nil && api.log.calls.last == "interrupt \(tests.id)", "Stop: \(api.log.calls)")

        // Activity events move the row; a finished turn is done until opened.
        m.apply(activity: ActivityEvent(host: nil, id: tests.id, activity: SessionActivity(state: .idle)))
        expect(m.session(for: tests)?.state == .idle && m.shownState(tests) == .done, "done after working: \(m.shownState(tests))")
        m.open(tests)
        expect(m.shownState(tests) == .idle, "opened: seen")
        m.apply(activity: ActivityEvent(host: "local", id: clean.id, activity: SessionActivity(state: .working)))
        expect(m.session(for: clean)?.requestCard == nil && m.requestCard(for: clean) == nil, "answered in the pane: no card")
        m.apply(activity: ActivityEvent(host: "box-z", id: tests.id, activity: SessionActivity(state: .working)))
        expect(m.session(for: tests)?.state == .idle, "an event for another host changes nothing")
        expect(LiveEventKind(name: "activity") == .activity, "the stream's activity events are applied")
    }

    static func oneSessionHTTP() async throws {
        let api = HTTPDroverAPI(baseURL: URL(string: "http://127.0.0.1:7337")!, token: { "tok-x" }, session: OneSessionStub.session())
        let ref = SessionRef(id: "s1", host: "demo-box")

        OneSessionStub.reset(["sessions.message": (200, #"{"ok":true,"result":{"ok":true,"via":"typed"}}"#)])
        let sent = try await api.message(ref, text: "/compact", force: true)
        let body = OneSessionStub.calls.last?.body ?? [:]
        expect(OneSessionStub.calls.map(\.op) == ["sessions.message"], "Send is sessions.message, never tmux.send")
        expect(body["id"] as? String == "s1" && body["host"] as? String == "demo-box" && body["force"] as? Bool == true && body["text"] as? String == "/compact", "args: \(body)")
        expect(sent.receipt.text == "typed into the pane", "receipt")
        expect(HTTPDroverAPI.messageArgs(SessionRef(id: "s", host: nil), text: "x", force: false)["force"] == nil, "force only when set")

        OneSessionStub.reset(["sessions.answer": (200, #"{"ok":true,"result":{"ok":true,"via":"hook"}}"#)])
        let card = ActivityModel.requestModel(ActivityRow(host: "demo-box", id: "s1", request: SessionRequest(id: "rq_1", kind: .approval)))!
        let a = try await api.answerRequest(try ActivityModel.requestAnswer(card, .allow))
        let ab = OneSessionStub.calls.last?.body ?? [:]
        expect(a.ok == true && a.via == "hook" && !a.wasRefused, "answered: \(a)")
        expect(ab["request"] as? String == "rq_1" && ab["decision"] as? String == "allow" && ab["host"] as? String == "demo-box" && ab["key"] == nil, "by id: \(ab)")

        OneSessionStub.reset(["sessions.interrupt": (400, #"{"ok":false,"error":"unknown op sessions.interrupt"}"#),
                              "tmux.keys": (200, #"{"ok":true,"result":{"ok":true}}"#)])
        let via = try await api.interrupt(ref, tmux: "demo:@1.%1")
        expect(via == "keys" && OneSessionStub.calls.map(\.op) == ["sessions.interrupt", "tmux.keys"], "an older daemon: Escape in the pane: \(OneSessionStub.calls.map(\.op))")
        expect((OneSessionStub.calls.last?.body["keys"] as? [String]) == ["Escape"], "Escape")

        OneSessionStub.reset(["sessions.interrupt": (200, #"{"ok":true,"result":{"ok":true,"via":"keys"}}"#)])
        let stopped = try await api.interrupt(ref, tmux: nil)
        expect(stopped == "keys" && OneSessionStub.calls.count == 1, "the new daemon stops it itself")
        OneSessionStub.reset(["sessions.interrupt": (400, #"{"ok":false,"error":"unknown op sessions.interrupt"}"#)])
        do { _ = try await api.interrupt(ref, tmux: nil); expect(false, "no pane, no fallback") }
        catch { expect(error.localizedDescription.contains("no pane"), "says why: \(error.localizedDescription)") }
    }

    static func oneSessionWords() async throws {
        let card = ActivityModel.requestModel(ActivityRow(host: "local", id: "s", request: MockDroverAPI.questionRequestFixture))!
        let amber = try ActivityModel.requestAnswer(card, .option(1))
        expect(RequestText.answered(amber) == "answered Amber", "answered words")
        let ap = ActivityModel.requestModel(ActivityRow(host: "local", id: "s", request: MockDroverAPI.approvalRequestFixture))!
        let deny = try ActivityModel.requestAnswer(ap, .deny)
        expect(RequestText.answered(deny) == "denied", "denied")
        expect(RequestText.chip(.needsYou, card: ap) == "Needs your approval" && RequestText.chip(.needsYou, card: card) == "Asks you"
               && RequestText.chip(.working, card: nil) == "Working", "chips")
        expect(RequestText.via(ap, name: "demo-clean") == "Answered through demo-clean's hook: nothing is typed into its pane.", "via")
        expect(RequestText.waiting(SessionRequest(id: "r", kind: .approval, tool: "Bash", summary: "ls")) == "Delivered: it runs after Bash (ls) is answered.", "waiting")
        var p = ChatPending(text: "x", status: .sent)
        p.receipt = Receipt("typed into the pane", .ok)
        expect(p.statusLabel == "Typed into the pane", "the receipt under the sent message: \(p.statusLabel)")
        expect(ChatPending(text: "x", status: .sending).statusLabel == "Sending", "sending keeps its word")
    }
}

/// Answers `/api/op/<op>` from a table, recording each call's op and JSON body.
final class OneSessionStub: URLProtocol, @unchecked Sendable {
    struct Call { var op: String; var body: [String: Any] }
    nonisolated(unsafe) static var table: [String: (Int, String)] = [:]
    nonisolated(unsafe) static var calls: [Call] = []

    static func session() -> URLSession {
        let c = URLSessionConfiguration.ephemeral
        c.protocolClasses = [OneSessionStub.self]
        return URLSession(configuration: c)
    }

    static func reset(_ t: [String: (Int, String)]) { table = t; calls = [] }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let op = request.url?.lastPathComponent ?? ""
        var data = request.httpBody
        if data == nil, let s = request.httpBodyStream {
            s.open(); defer { s.close() }
            var out = Data(), buf = [UInt8](repeating: 0, count: 65536)
            while s.hasBytesAvailable { let n = s.read(&buf, maxLength: buf.count); if n <= 0 { break }; out.append(buf, count: n) }
            data = out
        }
        let body = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        Self.calls.append(Call(op: op, body: body))
        let (code, text) = Self.table[op] ?? (400, #"{"ok":false,"error":"unknown op \#(op)"}"#)
        let resp = HTTPURLResponse(url: request.url!, statusCode: code, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(text.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}
