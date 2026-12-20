import DroverKit
import Foundation

/// One session on the Mac (CONTRACT "One session"): the board's activity, the request card answered by id, one composer
/// whose Send is always sessions.message, Stop, receipts, done per client, and the fallbacks for an older daemon. Synthetic
/// data only; HTTP goes to a stub (`OneSessionStub`), never a daemon.
@MainActor
enum OneSessionTests {
    static func model(_ svc: any DroverService = MockDroverService()) -> AppModel {
        AppModel(settings: AppSettings(defaults: UserDefaults(suiteName: "harness-\(UUID())")!, group: nil),
                 tokens: MemoryTokenStore("x"), service: svc, managerDefaults: UserDefaults(suiteName: "harness-\(UUID())")!,
                 doneDefaults: .some(nil))
    }

    static let boardJSON = #"""
    {"generatedAt":"2026-12-20T06:00:00.000Z","hosts":[{"name":"local","up":true,"waiting":1,"working":1,"idle":1}],
     "strips":[
      {"id":"s-approve","host":"local","name":"demo-approve","engine":"claude","lane":"wait","status":"waiting","kind":"decision","tmux":"demo:@1.%1",
       "answer":"keys","reported":true,"hash":"rq_1","keys":["1","2","3"],"dialog":{"question":"Do you want to proceed?","options":[{"n":1,"label":"Yes"},{"n":2,"label":"No"}]},
       "activity":{"state":"needs-you","source":"hook","request":{"id":"rq_1","kind":"approval","tool":"Bash","title":"Bash command","summary":"rm -rf dist","detail":"rm -rf dist","via":"hook","answer":"hook"}}},
      {"id":"s-work","host":"local","name":"demo-work","engine":"claude","lane":"work","status":"busy","tmux":"demo:@2.%2",
       "activity":{"state":"working","since":"2026-12-20T05:58:48.000Z","turn":{"startedAt":"2026-12-20T05:58:48.000Z"},"tool":{"name":"Bash","summary":"npm test"}}},
      {"id":"demo:@3","host":"local","name":"demo-cursor","engine":"cursor","lane":"idle","status":"idle","kind":"window","faded":true,"tmux":"demo:@3"},
      {"id":"s-old","host":"local","name":"demo-old","engine":"antigravity","lane":"wait","status":"waiting","screen":"dialog","tmux":"demo:@4",
       "answer":"keys","hash":"h-old","keys":["1","2"],"dialog":{"question":"Allow it?","options":[{"n":1,"label":"Yes"},{"n":2,"label":"No"}]}}
     ],"totals":{"waiting":2,"working":1,"idle":1,"hosts":1},"manager":{"up":false}}
    """#

    static func run() async {
        await T.suite("one session: the board decodes activity and requests; an older strip keeps its key card") {
            let b = BoardDecoder.snapshot(T.json(boardJSON))
            let approve = b.sessions[0], work = b.sessions[1], window = b.sessions[2], old = b.sessions[3]
            T.eq(approve.state, .needsYou); T.eq(approve.answerMode, .keys, "the strip keeps its keys for older clients"); T.check(approve.reported)
            T.eq(approve.requestCard?.id, "rq_1"); T.eq(approve.requestCard?.summary, "rm -rf dist")
            T.check(!approve.answersWithKeys, "a request is answered by id, never with the dialog's keys")
            T.eq(work.state, .working); T.check(work.isWorking)
            T.eq(work.activityLine(now: Date(timeIntervalSince1970: 1_797_746_400)), "working · 1m 12s · Bash npm test")
            T.check(window.windowOnly); T.eq(window.messageId, "demo:@3", "a window-only agent is messaged by its window target")
            T.eq(approve.messageId, "s-approve")
            T.check(old.activity == nil && old.requestCard == nil && old.answersWithKeys, "an older daemon's dialog: keys, as today")
            T.eq(old.state, .needsYou, "its lane decides")
        }

        await T.suite("one session: activity events move a row at once and clear what is no longer on screen") {
            let m = model()
            m.apply(board: BoardDecoder.snapshot(T.json(boardJSON)))
            // The approval was answered in the pane: the session works again.
            m.apply(activity: ActivityEvent(host: "local", id: "s-approve", activity: SessionActivity(state: .working, tool: .init(name: "Bash", summary: "rm -rf dist"))))
            let s = m.session(forKey: "local|s-approve")
            T.eq(s?.lane, .working); T.eq(s?.state, .working)
            T.check(s?.requestCard == nil && s?.keys.isEmpty == true && s?.dialog == nil, "no card, no stale keys")
            T.check(s.flatMap { m.requestCard(for: $0) } == nil)
            // It finishes while the owner is not looking: done, until opened.
            m.apply(activity: ActivityEvent(host: nil, id: "s-approve", activity: SessionActivity(state: .idle)))
            T.eq(m.session(forKey: "local|s-approve").map { m.shownState($0) }, .done)
            m.select(m.session(forKey: "local|s-approve"))
            T.eq(m.session(forKey: "local|s-approve").map { m.shownState($0) }, .idle, "opened: seen")
            // A request arrives by event.
            let q = SessionRequest(id: "rq_q", kind: .question, questions: [.init(question: "Which?", options: [.init(label: "A"), .init(label: "B")])])
            m.apply(activity: ActivityEvent(host: "local", id: "s-work", activity: SessionActivity(state: .needsYou, request: q)))
            let w = m.session(forKey: "local|s-work")
            T.eq(w?.lane, .waiting); T.eq(w?.waitKind, .question); T.eq(w?.answerMode, .request); T.eq(w.flatMap { m.requestCard(for: $0) }?.id, "rq_q")
            // An event for a session the board does not show, or a host it does not name, changes nothing.
            let before = m.board
            m.apply(activity: ActivityEvent(host: "box-z", id: "s-work", activity: SessionActivity(state: .idle)))
            m.apply(activity: ActivityEvent(host: "local", id: "nope", activity: SessionActivity(state: .idle)))
            T.check(m.board == before)
            // An unknown state leaves the lane alone.
            m.apply(activity: ActivityEvent(host: "local", id: "s-work", activity: SessionActivity(state: ActivityState("paused"))))
            T.eq(m.session(forKey: "local|s-work")?.lane, .waiting)
        }

        await T.suite("one session: a request card is answered by id, once") {
            let svc = MockDroverService()
            let m = model(svc)
            m.apply(board: MockDroverService.oneSessionSnapshot)
            let s = MockDroverService.requestSession
            guard let card = m.requestCard(for: s) else { T.fail("no card"); return }
            T.eq(card.title, "Bash command"); T.check(card.isApproval)
            await m.answerRequest(s, card, .deny, message: "not on main")
            T.check(svc.messagesSent.last == "request 66666666-demo-clean rq_demo_0001 deny (not on main)", "got \(svc.messagesSent)")
            T.check(m.requestCard(for: s) == nil, "answered here: the card goes until the board drops it")
            T.eq(m.toast?.text, "demo-clean: denied")
            await m.answerRequest(s, card, .allow)
            T.eq(svc.messagesSent.filter { $0.hasPrefix("request") }.count, 1, "never a second answer")
            // A question: option 2 by label.
            let qs = MockDroverService.questionSession
            guard let qc = m.requestCard(for: qs) else { T.fail("no question card"); return }
            await m.answerRequest(qs, qc, .option(2))
            T.eq(svc.messagesSent.last, "request 77777777-demo-badge rq_demo_0002 Which color should the demo badge be?=label(\"Steel\")")
            T.eq(AppModel.answeredText(qc, try! ActivityModel.requestAnswer(qc, .option(2))), "answered Steel")
            // Answered in the pane first: refused, and the card goes all the same.
            var gone = MockDroverService.requestSession
            gone.id = "99999999-demo-gone"
            gone.activity?.request?.id = MockDroverService.goneRequestId
            guard let gc = gone.requestCard else { T.fail("no gone card"); return }
            await m.answerRequest(gone, gc, .allow)
            T.check(m.settledRequests[gc.id]?.contains("already answered in the pane") == true)
            T.check(m.requestCard(for: gone) == nil)
            // The board drops the request: its settled note goes too.
            m.apply(board: MockDroverService.snapshot)
            T.check(m.settledRequests.isEmpty)
        }

        await T.suite("one session: Send is sessions.message; a pending request takes the composer's place") {
            let svc = MockDroverService()
            let m = model(svc)
            m.apply(board: MockDroverService.oneSessionSnapshot)
            let s = MockDroverService.requestSession
            let r = try await svc.sendMessage(to: s, text: "hi", force: false)
            switch ComposerLogic.outcome(r, body: "hi", hasPane: true) {
            case .request(let req): T.eq(req.id, "rq_demo_0001"); m.noteRefusal(req, for: s)
            default: T.fail("a send into a request is refused with the request")
            }
            T.eq(r.receipt.kind, .refused)
            let forced = try await svc.sendMessage(to: s, text: "hi", force: true)
            T.check(!forced.refused, "force sends past it"); T.eq(svc.messagesSent.last, "message 66666666-demo-clean force: hi")
            let typed = try await svc.sendMessage(to: MockDroverService.workingSession, text: "/compact", force: false)
            T.eq(typed.receipt, Receipt("typed into the pane", .ok))
            let queued = try await svc.sendMessage(to: MockDroverService.workingSession, text: "next", force: false)
            T.eq(queued.receipt, Receipt("queued: it runs after the current turn", .queued))
            // Other refusals offer Send anyway; a delivered warning offers its text to Terminal, only with a pane.
            let other = MessageResult(queuedBehindTurn: false, reply: nil, delivery: MessageDelivery(ok: false, refused: "true", reason: "the input box is not empty"))
            T.eq(ComposerLogic.outcome(other, body: "x", hasPane: true), .refused("the input box is not empty"))
            let warned = MessageResult(queuedBehindTurn: false, reply: nil, warning: "arrived as text", delivery: MessageDelivery(ok: true, warning: "arrived as text"))
            T.eq(ComposerLogic.outcome(warned, body: "/compact", hasPane: true), .sent(warning: .init(text: "arrived as text", terminalText: "/compact"), waitingOn: nil))
            T.eq(ComposerLogic.outcome(warned, body: "/compact", hasPane: false), .sent(warning: .init(text: "arrived as text", terminalText: nil), waitingOn: nil))
            // A plain message to a session that waits on a request is delivered; it runs after the request.
            let brief = SessionRequest(id: "rq_1", kind: .approval, tool: "Bash", summary: "rm -rf dist")
            let behind = MessageResult(queuedBehindTurn: true, reply: nil, delivery: MessageDelivery(ok: true, via: "inbox", queuedBehindTurn: true, waitingOn: brief))
            T.eq(ComposerLogic.outcome(behind, body: "x", hasPane: true), .sent(warning: nil, waitingOn: brief))
            T.eq(ComposerLogic.waitingNote(brief), "Delivered: it runs after Bash (rm -rf dist) is answered.")
            m.noteReceipt(typed.receipt, text: "/compact", for: MockDroverService.workingSession)
            T.eq(m.receipts[MockDroverService.workingSession.key]?.receipt.text, "typed into the pane")
            T.eq(ReceiptLine.excerpt("first line\nsecond"), "first line")
        }

        await T.suite("one session: Stop and the live service's fallbacks for an older daemon") {
            let m = model()
            m.apply(board: MockDroverService.oneSessionSnapshot)
            await m.interrupt(MockDroverService.workingSession)
            T.eq(m.toast?.text, "demo-tests: stopped")

            // The live client against a stub: what goes over the wire.
            let stub = OneSessionStub.make()
            let live = LiveDroverService(baseURL: URL(string: "http://stub.invalid")!, tokens: MemoryTokenStore("x"), session: stub)
            OneSessionStub.reset(["sessions.interrupt": (400, #"{"ok":false,"error":"unknown op sessions.interrupt"}"#),
                                  "tmux.keys": (200, #"{"ok":true,"result":{"ok":true}}"#)])
            let via = try await live.interrupt(MockDroverService.workingSession)
            T.eq(via, "keys", "an older daemon: Escape in the pane")
            T.eq(OneSessionStub.calls.map(\.op), ["sessions.interrupt", "tmux.keys"])
            T.eq(OneSessionStub.calls.last?.body["keys"], .array([.string("Escape")]))

            OneSessionStub.reset(["sessions.message": (404, #"{"ok":false,"error":"session not found: demo:@3"}"#),
                                  "tmux.send": (200, #"{"ok":true,"result":{"ok":true}}"#)])
            let window = BoardDecoder.snapshot(T.json(boardJSON)).sessions[2]
            let sent = try await live.sendMessage(to: window, text: "go on", force: false)
            T.eq(OneSessionStub.calls.map(\.op), ["sessions.message", "tmux.send"], "a window-only agent on an older daemon: typed, that case only")
            T.eq(OneSessionStub.calls.first?.body["id"], .string("demo:@3"))
            T.eq(sent.receipt, Receipt("typed into the pane", .ok))

            OneSessionStub.reset(["sessions.message": (404, #"{"ok":false,"error":"session not found"}"#)])
            let session = BoardDecoder.snapshot(T.json(boardJSON)).sessions[1]
            do { _ = try await live.sendMessage(to: session, text: "x", force: false); T.fail("a session is never typed into on not found") }
            catch { T.eq(OneSessionStub.calls.map(\.op), ["sessions.message"]) }

            OneSessionStub.reset(["sessions.message": (200, #"{"ok":true,"result":{"ok":false,"refused":"request","reason":"waiting on rq_1","request":{"id":"rq_1","kind":"approval"}}}"#)])
            let refused = try await live.sendMessage(to: session, text: "x", force: true)
            T.eq(OneSessionStub.calls.first?.body["force"], .bool(true))
            T.check(refused.refusedForRequest); T.eq(refused.delivery?.request?.id, "rq_1"); T.eq(refused.receipt.text, "waiting on rq_1")

            OneSessionStub.reset(["sessions.answer": (200, #"{"ok":true,"result":{"ok":true,"via":"hook"}}"#)])
            let card = BoardDecoder.snapshot(T.json(boardJSON)).sessions[0].requestCard!
            let ans = try await live.answerRequest(try ActivityModel.requestAnswer(card, .allow))
            T.check(ans.ok); T.eq(ans.via, "hook")
            let body = OneSessionStub.calls.first?.body ?? .null
            T.eq(body["request"], .string("rq_1")); T.eq(body["decision"], .string("allow")); T.eq(body["id"], .string("s-approve"))
            T.check(body["key"] == nil, "by id, not by key")
        }

        await T.suite("one session: done is per client and survives a relaunch") {
            let suite = "harness-done-\(UUID())"
            let defaults = UserDefaults(suiteName: suite)!
            defer { defaults.removePersistentDomain(forName: suite) }
            let a = AppModel(settings: AppSettings(defaults: UserDefaults(suiteName: "harness-\(UUID())")!, group: nil),
                             tokens: MemoryTokenStore("x"), service: MockDroverService(), doneDefaults: .some(defaults))
            a.apply(board: MockDroverService.oneSessionSnapshot)
            a.apply(activity: ActivityEvent(host: "studio", id: MockDroverService.workingSession.id, activity: SessionActivity(state: .idle)))
            T.eq(a.session(forKey: MockDroverService.workingSession.key).map { a.shownState($0) }, .done)
            let b = AppModel(settings: AppSettings(defaults: UserDefaults(suiteName: "harness-\(UUID())")!, group: nil),
                             tokens: MemoryTokenStore("x"), service: MockDroverService(), doneDefaults: .some(defaults))
            T.check(b.doneKeys.contains(MockDroverService.workingSession.key), "read back from the defaults")
            T.check(defaults.data(forKey: AppModel.doneKey) != nil, "kept under the Mac app's own key")
        }

        await T.suite("one session: the Terminal tab replaces Screen, and old names still open it") {
            T.eq(DetailTab.allCases.map(\.title), ["Chat", "Terminal", "Info"])
            T.eq(DetailTab(name: "screen"), .terminal); T.eq(DetailTab(name: "terminal"), .terminal); T.check(DetailTab(name: "nope") == nil)
            T.eq(DetailView.chipLabel(MockDroverService.requestSession, state: .needsYou), "Needs your approval")
            T.eq(DetailView.chipLabel(MockDroverService.questionSession, state: .needsYou), "Asks you")
            T.eq(DetailView.chipLabel(MockDroverService.sessions[0], state: .needsYou), "Dialog on screen")
            T.eq(DetailView.chipLabel(MockDroverService.workingSession, state: .done), "Done")
        }
    }
}

/// A URLProtocol that answers `/api/op/<op>` from a table and records each call's op and JSON body.
final class OneSessionStub: URLProtocol, @unchecked Sendable {
    struct Call { var op: String; var body: JSONValue }
    nonisolated(unsafe) static var table: [String: (Int, String)] = [:]
    nonisolated(unsafe) static var calls: [Call] = []
    static let lock = NSLock()

    static func make() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [OneSessionStub.self]
        return URLSession(configuration: config)
    }

    static func reset(_ t: [String: (Int, String)]) { lock.withLock { table = t; calls = [] } }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let op = request.url?.lastPathComponent ?? ""
        var data = request.httpBody
        if data == nil, let stream = request.httpBodyStream {
            stream.open(); defer { stream.close() }
            var buf = [UInt8](repeating: 0, count: 65536), out = Data()
            while stream.hasBytesAvailable { let n = stream.read(&buf, maxLength: buf.count); if n <= 0 { break }; out.append(buf, count: n) }
            data = out
        }
        let body = data.flatMap { try? JSONValue.parse($0) } ?? .null
        let answer = Self.lock.withLock { () -> (Int, String) in
            Self.calls.append(Call(op: op, body: body))
            return Self.table[op] ?? (400, #"{"ok":false,"error":"unknown op \#(op)"}"#)
        }
        let resp = HTTPURLResponse(url: request.url!, statusCode: answer.0, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(answer.1.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}
